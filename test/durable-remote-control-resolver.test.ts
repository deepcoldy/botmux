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
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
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

async function seedRemoteControlSession(
  store: SqliteDurableCoordinationStore,
  canonical: Session,
  nowMs: number,
  admissionId = canonical.rootMessageId!,
): Promise<void> {
  const facade = createDurableSessionFacade({ store, ownerId: 'seed' });
  await admitDurableLarkSession({
    facade,
    session: canonical,
    message: {
      eventId: `im.message.receive_v1:cli_app:${admissionId}`,
      partitionKey: `lark-message-routing:cli_app:${canonical.rootMessageId}`,
      larkAppId: 'cli_app',
      messageId: admissionId,
      chatId: canonical.chatId,
      data: {},
      attempts: 1,
    },
  });
  await facade.stop(1_000);
}

describe('durable remote control resolver (handoff & terminalize_orphan)', () => {
  it.each(['handoff', 'terminalize_orphan'] as const)(
    'resolves a personal-substitute lane by exact sessionId when the visible key has a legacy sibling: %s',
    async action => {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-lane-'));
      dirs.push(dir);
      const nowMs = 1_700_000_000_000;
      const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
      const lane = makeRemoteSession({
        sessionId: 'sess-owner-lane',
        personalSubstituteSessionLane: 'unrestricted',
      });
      const legacy = makeRemoteSession({ sessionId: 'sess-legacy-visible' });
      await seedRemoteControlSession(store, lane, nowMs, lane.sessionId);
      await seedRemoteControlSession(store, legacy, nowMs, legacy.sessionId);
      const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
      const resolver = createDurableRemoteControlResolver({
        larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
        findActiveSession: () => undefined, getPersistedSession: () => undefined,
        materializeClosedSession: s => s,
        takeOverActiveSession: vi.fn(), abandonOrphanTakeover: vi.fn(async () => {}),
        terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
        isResumeReady: () => true, now: () => nowMs,
      });
      const event = durableDirectSessionControlEvent({
        source: 'trusted-host', larkAppId: 'cli_app',
        operationId: action === 'terminalize_orphan'
          ? durableRemoteOrphanOperationId({
              larkAppId: 'cli_app', sessionId: lane.sessionId, generation: 1,
              epoch: durableRemoteOrphanScanEpoch(nowMs, lane.sessionId),
            })
          : 'trusted-host.session-control:cli_app:sess-owner-lane:7:handoff',
        action, sessionId: lane.sessionId, rootId: 'om_root_1',
        ...(action === 'handoff' ? { retiringOwnerId: 'retiring-owner' } : {}),
        now: nowMs,
      });
      const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
      const resolved = await resolver.resolve(parseDurableSessionControlClaim(claim), {
        claim, signal: new AbortController().signal,
      });

      expect(resolved.kind).toBe('target');
      if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);
      expect(resolved.target.sessionKey).toBe(sessionKey(
        personalSubstituteSessionRoutingAnchor('om_root_1', 'unrestricted'),
        'cli_app',
      ));
      await peerFacade.stop(1_000);
      await store.close();
    },
  );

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

  it('does not terminalize a newer remote generation after an orphan card await', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-stale-card-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession({ streamCardId: 'om_card' });
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    let releaseCard!: () => void;
    let markCardStarted!: () => void;
    const cardStarted = new Promise<void>(resolve => { markCardStarted = resolve; });
    const card = new Promise<string>(resolve => { releaseCard = () => resolve('closed'); });
    const buildOrphanedCard = vi.fn(() => { markCardStarted(); return card; });
    const terminalizeOrphanSession = vi.fn(async () => ({ ok: true }));
    const precheckRemoteOrphan = vi.fn(async () => undefined);
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
      findActiveSession: () => undefined, getPersistedSession: () => undefined,
      materializeClosedSession: s => s,
      takeOverActiveSession: vi.fn(), abandonOrphanTakeover: vi.fn(async () => {}),
      terminalizeOrphanSession, precheckRemoteOrphan, buildOrphanedCard,
      isResumeReady: () => true, now: () => nowMs,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({
        larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1,
        epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId),
      }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const control = parseDurableSessionControlClaim(claim);
    const resolved = await resolver.resolve(control, { claim, signal: new AbortController().signal });
    expect(buildOrphanedCard).not.toHaveBeenCalled();
    if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);

    const executing = resolved.target.execute(new AbortController().signal);
    await cardStarted;
    const otherFacade = createDurableSessionFacade({ store, ownerId: 'other-owner' });
    await admitDurableLarkSession({
      facade: otherFacade,
      session: makeRemoteSession({
        streamCardId: 'om_card',
        remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
      }),
      message: {
        eventId: 'im.message.receive_v1:cli_app:om_newer', partitionKey: 'lark-message-routing:cli_app:om_root_1',
        larkAppId: 'cli_app', messageId: 'om_newer', chatId: 'oc_chat', data: {}, attempts: 1,
      },
    });
    releaseCard();

    await expect(executing).resolves.toEqual({ kind: 'not_applied', error: 'orphan target changed before effect' });
    expect(terminalizeOrphanSession).not.toHaveBeenCalled();
    expect(precheckRemoteOrphan).not.toHaveBeenCalled();
    await otherFacade.stop(1_000);
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('aborts orphan control without takeover when the claim dies during card building', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-abort-card-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession({ streamCardId: 'om_card' });
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    let releaseCard!: () => void;
    let markCardStarted!: () => void;
    const cardStarted = new Promise<void>(resolve => { markCardStarted = resolve; });
    const card = new Promise<string>(resolve => { releaseCard = () => resolve('closed'); });
    const buildOrphanedCard = vi.fn(() => { markCardStarted(); return card; });
    const takeOverActiveSession = vi.fn();
    const precheckRemoteOrphan = vi.fn(async () => undefined);
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
      findActiveSession: () => undefined, getPersistedSession: () => undefined,
      materializeClosedSession: s => s, takeOverActiveSession,
      abandonOrphanTakeover: vi.fn(async () => {}), terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      precheckRemoteOrphan, buildOrphanedCard, isResumeReady: () => true, now: () => nowMs,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({
        larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1,
        epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId),
      }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const resolved = await resolver.resolve(parseDurableSessionControlClaim(claim), {
      claim, signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);
    const controller = new AbortController();
    const executing = resolved.target.execute(controller.signal);
    await cardStarted;
    controller.abort(new Error('lease lost'));
    releaseCard();

    await expect(executing).resolves.toEqual({ kind: 'not_applied', error: 'control claim aborted before effect' });
    expect(takeOverActiveSession).not.toHaveBeenCalled();
    expect(precheckRemoteOrphan).not.toHaveBeenCalled();
    await expect(resolved.target.reconcile(controller.signal)).rejects.toThrow('lease lost');
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('aborts orphan control during the post-card canonical read without takeover', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-abort-read-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession({ streamCardId: 'om_card' });
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const takeOverActiveSession = vi.fn();
    const precheckRemoteOrphan = vi.fn(async () => undefined);
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
      findActiveSession: () => undefined, getPersistedSession: () => undefined,
      materializeClosedSession: s => s, takeOverActiveSession,
      abandonOrphanTakeover: vi.fn(async () => {}), terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      precheckRemoteOrphan, buildOrphanedCard: () => 'closed', isResumeReady: () => true, now: () => nowMs,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({
        larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1,
        epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId),
      }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const resolved = await resolver.resolve(parseDurableSessionControlClaim(claim), {
      claim, signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error(`unexpected resolution: ${resolved.kind}`);
    let releaseRead!: (record: Awaited<ReturnType<typeof store.readSession>>) => void;
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => { markReadStarted = resolve; });
    const read = new Promise<Awaited<ReturnType<typeof store.readSession>>>(resolve => { releaseRead = resolve; });
    const readSpy = vi.spyOn(store, 'readSession').mockImplementationOnce(() => { markReadStarted(); return read; });
    const controller = new AbortController();
    const executing = resolved.target.execute(controller.signal);
    await readStarted;
    controller.abort(new Error('lease lost during canonical read'));
    const canonicalRecord = await store.readSession(sessionKey('om_root_1', 'cli_app'));
    readSpy.mockRestore();
    releaseRead(canonicalRecord);

    await expect(executing).resolves.toEqual({ kind: 'not_applied', error: 'control claim aborted before effect' });
    expect(takeOverActiveSession).not.toHaveBeenCalled();
    expect(precheckRemoteOrphan).not.toHaveBeenCalled();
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

  it('waits for redelivered final acks before abandoning a turn_inflight proof', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-inflight-ack-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession();
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const order: string[] = [];
    const proofOwner = {
      session: structuredClone(canonical), initConfig: { remoteResumeMode: 'orphan-reconcile' }, workerReady: true,
      remoteOrphanVerdict: { verdict: 'not_orphan', reason: 'remote_turn_inflight' },
    } as unknown as DaemonSession;
    const reattached = {
      session: structuredClone(canonical), initConfig: { remoteResumeMode: 'reattach' }, workerReady: true,
    } as unknown as DaemonSession;
    let active: DaemonSession | undefined;
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
      findActiveSession: id => active?.session.sessionId === id ? active : undefined,
      getPersistedSession: id => active?.session.sessionId === id ? active.session : undefined,
      materializeClosedSession: s => s,
      takeOverActiveSession: async (_key, _session, opts) => {
        order.push(`takeover:${opts?.remoteResumeMode}`);
        active = opts?.remoteResumeMode === 'orphan-reconcile' ? proofOwner : reattached;
        return { session: active.session, owner: active };
      },
      awaitRedeliveredFinalAcks: async () => { order.push('await_final_acks'); return true; },
      abandonOrphanTakeover: async () => { order.push('abandon'); active = undefined; },
      terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      orphanReconciliationVerdict: ds => ds.remoteOrphanVerdict,
      isResumeReady: ds => ds.workerReady === true,
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({ store, sessionOwnerId: peerFacade.ownerId, resolve: resolver.resolve });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({ larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1, epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId) }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    await expect(dispatch(parseDurableSessionControlClaim(claim), { claim, signal: new AbortController().signal })).resolves.toEqual({ kind: 'settled' });
    expect(order).toEqual(['takeover:orphan-reconcile', 'await_final_acks', 'abandon', 'takeover:reattach']);
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('drains redelivered finals before terminalizing a missing remote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-missing-ack-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession();
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const order: string[] = [];
    const proofOwner = {
      session: {
        ...structuredClone(canonical),
        remoteBackendState: { version: 1 as const, provider: 'demo', generation: 2 },
      },
      initConfig: { remoteResumeMode: 'orphan-reconcile' }, workerReady: true,
    } as unknown as DaemonSession;
    let active: DaemonSession | undefined;
    let persisted: Session = structuredClone(canonical);
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: true, store, facade: () => peerFacade,
      findActiveSession: id => active?.session.sessionId === id ? active : undefined,
      getPersistedSession: id => persisted.sessionId === id ? persisted : undefined,
      materializeClosedSession: s => s,
      takeOverActiveSession: async () => { order.push('takeover'); active = proofOwner; return { session: proofOwner.session, owner: proofOwner }; },
      awaitRedeliveredFinalPersistence: async () => { order.push('await_final_persistence'); return true; },
      abandonOrphanTakeover: async () => { order.push('abandon'); active = undefined; },
      terminalizeOrphanSession: async () => {
        order.push('terminalize');
        persisted = { ...proofOwner.session, status: 'closed', closedAt: new Date(nowMs).toISOString() };
        active = undefined;
        return { ok: true };
      },
      orphanReconciliationVerdict: ds => ds.remoteOrphanVerdict,
      isResumeReady: ds => ds.workerReady === true,
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({ store, sessionOwnerId: peerFacade.ownerId, resolve: resolver.resolve });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({ larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1, epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId) }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    await expect(dispatch(parseDurableSessionControlClaim(claim), { claim, signal: new AbortController().signal })).resolves.toEqual({ kind: 'settled' });
    expect(order).toEqual(['takeover', 'await_final_persistence', 'terminalize']);
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('retains a missing-remote proof after persistence timeout and completes it on reentry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-persist-retry-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession();
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const proofOwner = {
      session: { ...structuredClone(canonical), remoteBackendState: { version: 1 as const, provider: 'demo', generation: 2 } },
      initConfig: { remoteResumeMode: 'orphan-reconcile' }, workerReady: true,
    } as unknown as DaemonSession;
    let active: DaemonSession | undefined;
    let persisted: Session = structuredClone(canonical);
    let persistFinals = false;
    let terminalizeCalls = 0;
    const abandon = vi.fn(async () => { active = undefined; });
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: true, store, facade: () => peerFacade,
      findActiveSession: id => active?.session.sessionId === id ? active : undefined,
      getPersistedSession: id => persisted.sessionId === id ? persisted : undefined,
      materializeClosedSession: s => s,
      takeOverActiveSession: async () => { active ??= proofOwner; return { session: proofOwner.session, owner: proofOwner }; },
      awaitRedeliveredFinalPersistence: async () => persistFinals,
      abandonOrphanTakeover: abandon,
      terminalizeOrphanSession: async () => {
        terminalizeCalls += 1;
        persisted = { ...proofOwner.session, status: 'closed', closedAt: new Date(nowMs).toISOString() };
        active = undefined;
        return { ok: true };
      },
      isResumeReady: ds => ds.workerReady === true,
      now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({ store, sessionOwnerId: peerFacade.ownerId, resolve: resolver.resolve });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({ larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1, epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId) }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    await expect(dispatch(parseDurableSessionControlClaim(claim), { claim, signal: new AbortController().signal }))
      .rejects.toThrow('remote final persistence is still pending');
    expect({ terminalizeCalls, retained: active === proofOwner, abandoned: abandon.mock.calls.length })
      .toEqual({ terminalizeCalls: 0, retained: true, abandoned: 0 });

    persistFinals = true;
    const second = await dispatch(parseDurableSessionControlClaim(claim), { claim, signal: new AbortController().signal });
    expect(second).toEqual({ kind: 'settled' });
    expect(terminalizeCalls).toBe(1);
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('does not terminalize a replacement owner that arrived during final persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-replacement-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession();
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const proofOwner = {
      session: { ...structuredClone(canonical), remoteBackendState: { version: 1 as const, provider: 'demo', generation: 2 } },
      initConfig: { remoteResumeMode: 'orphan-reconcile' }, workerReady: true,
    } as unknown as DaemonSession;
    const replacement = {
      session: { ...structuredClone(canonical), remoteBackendState: { version: 1 as const, provider: 'demo', generation: 3, remoteSessionId: 'rs-3' } },
      initConfig: { remoteResumeMode: 'reattach' }, workerReady: true,
    } as unknown as DaemonSession;
    let active: DaemonSession | undefined;
    let persisted: Session = structuredClone(canonical);
    let releasePersistence!: () => void;
    let persistenceStarted = false;
    const persistence = new Promise<void>(resolve => { releasePersistence = resolve; });
    const terminalize = vi.fn(async () => ({ ok: true }));
    const abandon = vi.fn(async (_id: string, expected?: DaemonSession) => {
      if (active && (!expected || active === expected)) active = undefined;
    });
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: true, store, facade: () => peerFacade,
      findActiveSession: id => active?.session.sessionId === id ? active : undefined,
      getPersistedSession: id => persisted.sessionId === id ? persisted : undefined,
      materializeClosedSession: s => s,
      takeOverActiveSession: async () => { active = proofOwner; return { session: proofOwner.session, owner: proofOwner }; },
      awaitRedeliveredFinalPersistence: async () => { persistenceStarted = true; await persistence; return true; },
      abandonOrphanTakeover: abandon, terminalizeOrphanSession: terminalize,
      isResumeReady: ds => ds.workerReady === true, now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({ store, sessionOwnerId: peerFacade.ownerId, resolve: resolver.resolve });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({ larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1, epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId) }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const pending = dispatch(parseDurableSessionControlClaim(claim), { claim, signal: new AbortController().signal });
    await vi.waitFor(() => { expect(persistenceStarted).toBe(true); });
    active = replacement;
    persisted = replacement.session;
    releasePersistence();
    await expect(pending).rejects.toThrow('orphan proof owner changed');
    expect(terminalize).not.toHaveBeenCalled();
    expect(active).toBe(replacement);
    expect(abandon).toHaveBeenCalledWith(canonical.sessionId, proofOwner);
    await peerFacade.stop(1_000);
    await store.close();
  });

  it.each(['cleared', 'newer-input'])('does not evict a live owner with resolved/newer evidence (%s)', async scenario => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-live-resolved-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const failedTurn = {
      turnId: 'om_recovered', failedAt: new Date(nowMs - 1000).toISOString(), status: 'ambiguous' as const,
      userPrompt: 'work', cliInput: 'work', retryCount: 0,
    };
    const canonical = makeRemoteSession({ lastFailedTurn: { ...failedTurn, recoveredRemoteTurn: true } });
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'peer-2' });
    const liveRecord = scenario === 'cleared' ? failedTurn : { ...failedTurn, recoveredRemoteTurn: true as const };
    const live = {
      session: {
        ...structuredClone(canonical),
        lastFailedTurn: liveRecord,
        lastCliInputTurnId: scenario === 'newer-input' ? 'om_next' : 'om_recovered',
      },
    } as unknown as DaemonSession;
    const abandon = vi.fn(async () => {});
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
      findActiveSession: () => live,
      getPersistedSession: () => live.session,
      materializeClosedSession: s => s,
      takeOverActiveSession: vi.fn(), abandonOrphanTakeover: abandon,
      terminalizeOrphanSession: vi.fn(async () => ({ ok: true })),
      isResumeReady: () => true, now: () => nowMs,
    });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: durableRemoteOrphanOperationId({ larkAppId: 'cli_app', sessionId: canonical.sessionId, generation: 1, epoch: durableRemoteOrphanScanEpoch(nowMs, canonical.sessionId) }),
      action: 'terminalize_orphan', sessionId: canonical.sessionId, rootId: 'om_root_1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    const control = parseDurableSessionControlClaim(claim);
    await expect(resolver.resolve(control, { claim, signal: new AbortController().signal }))
      .resolves.toEqual({ kind: 'ignored', reason: 'orphan control found a live local runtime owner' });
    expect(abandon).not.toHaveBeenCalled();
    await peerFacade.stop(1_000);
    await store.close();
  });

  it('reattaches generation-zero handoff even with a durable first-turn submission proof', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-remote-ctrl-gen0-turn-'));
    dirs.push(dir);
    const nowMs = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => nowMs });
    const canonical = makeRemoteSession({
      remoteBackendState: { version: 1, provider: 'demo', generation: 0 },
      durablePrimaryInputCommits: [{
        version: 1, turnId: 'om_first_turn', workerGeneration: 1, committedAt: new Date(nowMs).toISOString(),
      }],
    });
    await seedRemoteControlSession(store, canonical, nowMs);
    const peerFacade = createDurableSessionFacade({ store, ownerId: 'successor-2' });
    let active: DaemonSession | undefined;
    let persisted: Session | undefined;
    const takeOver = vi.fn(async () => {
      const session = {
        ...structuredClone(canonical),
        remoteBackendState: { version: 1 as const, provider: 'demo', generation: 1, remoteSessionId: 'rs-recovered' },
      };
      active = { session, workerReady: true } as unknown as DaemonSession;
      persisted = session;
      return { session, owner: active };
    });
    const resolver = createDurableRemoteControlResolver({
      larkAppId: 'cli_app', privateCard: false, store, facade: () => peerFacade,
      findActiveSession: id => active?.session.sessionId === id ? active : undefined,
      getPersistedSession: id => persisted?.sessionId === id ? persisted : undefined,
      materializeClosedSession: s => { persisted = s; return s; },
      takeOverActiveSession: takeOver,
      abandonOrphanTakeover: async () => {}, terminalizeOrphanSession: async () => ({ ok: true }),
      isResumeReady: ds => ds.workerReady === true, resumeReadinessStabilityMs: 0, now: () => nowMs,
    });
    const dispatch = createDurableSessionControlDispatch({ store, sessionOwnerId: peerFacade.ownerId, resolve: resolver.resolve });
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_app',
      operationId: 'trusted-host.session-control:cli_app:sess-remote-1:retiring-1:handoff', action: 'handoff',
      sessionId: canonical.sessionId, rootId: 'om_root_1', retiringOwnerId: 'retiring-1', now: nowMs,
    });
    const claim = { event, workerId: 'ctrl', claimEpoch: 1, claimUntil: nowMs + 30_000, attempts: 1 };
    await expect(dispatch(parseDurableSessionControlClaim(claim), { claim, signal: new AbortController().signal })).resolves.toEqual({ kind: 'settled' });
    const stored = await store.readSession(sessionKey('om_root_1', 'cli_app'));
    expect({ takeovers: takeOver.mock.calls.length, status: parseDurablePrimarySessionRecord(stored!).session.status })
      .toEqual({ takeovers: 1, status: 'active' });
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
