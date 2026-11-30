import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { admitDurableLarkSession, parseDurablePrimarySessionRecord } from '../src/services/durable-session-primary.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import { createDurableRemoteControlResolver } from '../src/services/durable-remote-control-resolver.js';
import {
  durableDirectSessionControlEvent,
  parseDurableSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import { durableRemoteOrphanOperationId, durableRemoteOrphanScanEpoch } from '../src/services/durable-remote-orphan-reconciler.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRemoteSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-remote-1',
    chatId: 'oc_chat',
    rootMessageId: 'om_root_1',
    larkAppId: 'cli_app',
    scope: 'thread',
    title: 'Remote Session',
    workingDir: '/tmp',
    cliId: 'remote-runner',
    backendType: 'remote-runner',
    status: 'active',
    createdAt: '2026-11-01T00:00:00.000Z',
    lastMessageAt: '2026-11-01T00:00:00.000Z',
    remoteBackendState: {
      version: 1,
      provider: 'demo',
      generation: 1,
      remoteSessionId: 'rs-1',
    },
    ...overrides,
  } as Session;
}

describe('durable remote control resolver (handoff & terminalize_orphan)', () => {
  it('settles terminalize_orphan via read-only precheck without taking over or starting a worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-precheck-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const seedFacade = createDurableSessionFacade({ store, ownerId: 'seed' });
    const canonical = makeRemoteSession();
    await admitDurableLarkSession({
      facade: seedFacade,
      session: canonical,
      message: {
        eventId: 'im.message.receive_v1:cli_app:om_root_1',
        partitionKey: 'lark-message-routing:cli_app:om_root_1',
        larkAppId: 'cli_app',
        messageId: 'om_root_1',
        chatId: 'oc_chat',
        data: {},
        attempts: 1,
      },
    });
    await seedFacade.stop(1_000);

    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const takeOver = vi.fn();
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app',
      privateCard: false,
      store,
      facade: () => peerFacade,
      findActiveSession: () => undefined,
      getPersistedSession: () => undefined,
      materializeClosedSession: s => s,
      takeOverActiveSession: takeOver,
      abandonOrphanTakeover: vi.fn(async () => {}),
      terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      precheckRemoteOrphan: async () => ({ verdict: 'not_orphan', reason: 'remote_resumable' }),
      isResumeReady: () => true,
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: peerFacade.ownerId,
      resolve: resolver.resolve,
    });

    const event = durableDirectSessionControlEvent({
      source: 'trusted-host',
      larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({
        larkAppId: 'cli_app',
        sessionId: canonical.sessionId,
        generation: 1,
        epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId),
      }),
      action: 'terminalize_orphan',
      sessionId: canonical.sessionId,
      rootId: 'om_root_1',
      now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const outcome = await dispatch(parseDurableSessionControlClaim(claim), {
      claim,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ kind: 'settled' });
    expect(takeOver).not.toHaveBeenCalled();

    const stored = await store.readSession(sessionKey('om_root_1', 'cli_app'));
    expect(parseDurablePrimarySessionRecord(stored!).session.status).toBe('active');
    // Lease must be released immediately after a read-only precheck settle so peer replicas are never blocked.
    const peerAcquire = await store.acquireSessionLease({
      sessionKey: sessionKey('om_root_1', 'cli_app'),
      ownerId: 'peer-3',
      leaseDurationMs: 30_000,
    });
    expect(peerAcquire.kind).toBe('acquired');
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('abandons orphan-reconcile proof owner when the control claim aborts mid-proof', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-abort-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const seedFacade = createDurableSessionFacade({ store, ownerId: 'seed' });
    const canonical = makeRemoteSession();
    await admitDurableLarkSession({
      facade: seedFacade,
      session: canonical,
      message: {
        eventId: 'im.message.receive_v1:cli_app:om_root_1',
        partitionKey: 'lark-message-routing:cli_app:om_root_1',
        larkAppId: 'cli_app',
        messageId: 'om_root_1',
        chatId: 'oc_chat',
        data: {},
        attempts: 1,
      },
    });
    await seedFacade.stop(1_000);

    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const proofOwner = {
      session: structuredClone(canonical),
      initConfig: { remoteResumeMode: 'orphan-reconcile' },
      workerReady: false,
    } as unknown as DaemonSession;
    let active: DaemonSession | undefined;
    let abandoned = 0;
    const abort = new AbortController();
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app',
      privateCard: false,
      store,
      facade: () => peerFacade,
      findActiveSession: id => (active?.session.sessionId === id ? active : undefined),
      getPersistedSession: id => (active?.session.sessionId === id ? active.session : undefined),
      materializeClosedSession: s => s,
      takeOverActiveSession: async () => {
        active = proofOwner;
        return { session: proofOwner.session, owner: proofOwner };
      },
      abandonOrphanTakeover: async () => {
        abandoned += 1;
        active = undefined;
      },
      terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      isResumeReady: ds => ds.workerReady === true,
      wait: async (_ms, signal) => {
        abort.abort(new Error('claim lost'));
        if (signal.aborted) throw signal.reason;
      },
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: peerFacade.ownerId,
      resolve: resolver.resolve,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host',
      larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({
        larkAppId: 'cli_app',
        sessionId: canonical.sessionId,
        generation: 1,
        epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId),
      }),
      action: 'terminalize_orphan',
      sessionId: canonical.sessionId,
      rootId: 'om_root_1',
      now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    await expect(dispatch(parseDurableSessionControlClaim(claim), {
      claim,
      signal: abort.signal,
    })).rejects.toThrow('claim lost');
    expect(abandoned).toBe(1);
    expect(active).toBeUndefined();
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('waits for re-delivered final acks before abandoning a not_orphan proof owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-verdict-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const seedFacade = createDurableSessionFacade({ store, ownerId: 'seed' });
    const canonical = makeRemoteSession();
    await admitDurableLarkSession({
      facade: seedFacade,
      session: canonical,
      message: {
        eventId: 'im.message.receive_v1:cli_app:om_root_1',
        partitionKey: 'lark-message-routing:cli_app:om_root_1',
        larkAppId: 'cli_app',
        messageId: 'om_root_1',
        chatId: 'oc_chat',
        data: {},
        attempts: 1,
      },
    });
    await seedFacade.stop(1_000);

    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const order: string[] = [];
    const proofOwner = {
      session: structuredClone(canonical),
      initConfig: { remoteResumeMode: 'orphan-reconcile' },
      workerReady: true,
      remoteOrphanVerdict: { verdict: 'not_orphan', reason: 'remote_alive' },
    } as unknown as DaemonSession;
    let active: DaemonSession | undefined;
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app',
      privateCard: false,
      store,
      facade: () => peerFacade,
      findActiveSession: id => (active?.session.sessionId === id ? active : undefined),
      getPersistedSession: id => (active?.session.sessionId === id ? active.session : undefined),
      materializeClosedSession: s => s,
      takeOverActiveSession: async () => {
        active = proofOwner;
        order.push('takeover');
        return { session: proofOwner.session, owner: proofOwner };
      },
      awaitRedeliveredFinalAcks: async () => {
        order.push('await_final_acks');
        return true;
      },
      abandonOrphanTakeover: async () => {
        order.push('abandon');
        active = undefined;
      },
      terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      orphanReconciliationVerdict: ds => ds.remoteOrphanVerdict,
      isResumeReady: ds => ds.workerReady === true,
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: peerFacade.ownerId,
      resolve: resolver.resolve,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host',
      larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({
        larkAppId: 'cli_app',
        sessionId: canonical.sessionId,
        generation: 1,
        epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId),
      }),
      action: 'terminalize_orphan',
      sessionId: canonical.sessionId,
      rootId: 'om_root_1',
      now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const outcome = await dispatch(parseDurableSessionControlClaim(claim), {
      claim,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ kind: 'settled' });
    expect(order).toEqual(['takeover', 'await_final_acks', 'abandon']);
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('re-attaches an active Remote Runner session on trusted-host handoff including unrecorded first-turn remote state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-handoff-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const seedFacade = createDurableSessionFacade({ store, ownerId: 'retiring-1' });
    const canonical = makeRemoteSession({ remoteBackendState: undefined });
    await admitDurableLarkSession({
      facade: seedFacade,
      session: canonical,
      message: {
        eventId: 'im.message.receive_v1:cli_app:om_root_1',
        partitionKey: 'lark-message-routing:cli_app:om_root_1',
        larkAppId: 'cli_app',
        messageId: 'om_root_1',
        chatId: 'oc_chat',
        data: {},
        attempts: 1,
      },
    });
    await seedFacade.stop(1_000);

    const peerFacade = createDurableSessionFacade({ store, ownerId: 'successor-2' });
    let active: DaemonSession | undefined;
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app',
      privateCard: false,
      store,
      facade: () => peerFacade,
      findActiveSession: id => (active?.session.sessionId === id ? active : undefined),
      getPersistedSession: id => (active?.session.sessionId === id ? active.session : undefined),
      materializeClosedSession: s => s,
      takeOverActiveSession: async (_key, session) => {
        const adopted = {
          ...structuredClone(session),
          remoteBackendState: {
            version: 1 as const,
            provider: 'demo',
            generation: 1,
            remoteSessionId: 'rs-recovered-1',
          },
        };
        active = {
          session: adopted,
          workerReady: true,
          suppressRecoveryCard: true,
        } as unknown as DaemonSession;
        return { session: adopted, owner: active };
      },
      abandonOrphanTakeover: async () => {},
      terminalizeOrphanSession: async () => ({ ok: true }),
      isResumeReady: ds => ds.workerReady === true,
      resumeReadinessStabilityMs: 0,
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: peerFacade.ownerId,
      resolve: resolver.resolve,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host',
      larkAppId: 'cli_app',
      operationId: 'trusted-host.session-control:cli_app:sess-remote-1:retiring-1:handoff',
      action: 'handoff',
      sessionId: canonical.sessionId,
      rootId: 'om_root_1',
      retiringOwnerId: 'retiring-1',
      now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const outcome = await dispatch(parseDurableSessionControlClaim(claim), {
      claim,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ kind: 'settled' });
    expect(active?.suppressRecoveryCard).toBeUndefined();
    const stored = await store.readSession(sessionKey('om_root_1', 'cli_app'));
    expect(parseDurablePrimarySessionRecord(stored!).session.remoteBackendState?.remoteSessionId).toBe('rs-recovered-1');
    await peerFacade.stop(1_000);
    await store.close();
  });
});
