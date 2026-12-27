import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import type {
  DurableJson,
  InboxClaim,
  SessionLease,
} from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import {
  durableDirectSessionControlEvent,
  durableLarkSessionControlEvent,
  durableLarkSessionControlEventId,
  durableLarkSessionControlPartition,
  parseDurableLarkSessionControlClaim,
  parseDurableSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import { createDurableLarkSessionControlRuntime } from '../src/services/durable-lark-session-control-runtime.js';
import { DurableSessionControlOwnerHandoffError } from '../src/services/durable-session-control-errors.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import {
  admitDurableLarkSession,
  canonicalPrimarySession,
  parseDurablePrimarySessionRecord,
} from '../src/services/durable-session-primary.js';

const tempDirs: string[] = [];

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    chatId: 'oc_chat',
    chatType: 'group',
    rootMessageId: 'om_root',
    scope: 'thread',
    title: 'Control Session',
    status: 'active',
    createdAt: '2026-10-09T00:00:00.000Z',
    larkAppId: 'cli_test',
    ownerOpenId: 'ou_owner',
    streamCardId: 'om_card',
    ...overrides,
  };
}

function makeMessage(messageId = 'om_turn'): DurableLarkMessageClaim {
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: `im.message.receive_v1:cli_test:${messageId}`,
    partitionKey: 'lark-message-routing:cli_test:oc_chat',
    larkAppId: 'cli_test',
    messageId,
    attempts: 1,
    data: { message: { message_id: messageId } },
  };
}

function makeControl(
  action: 'close' | 'resume' = 'close',
  valueOverrides: Record<string, string> = {},
  eventKey = action,
  cardMessageId = 'om_card',
) {
  const data = {
    event_id: `evt_${eventKey}`,
    action: { value: { action, session_id: 'session-1', root_id: 'om_root', ...valueOverrides } },
    operator: { open_id: 'ou_operator' },
    context: { open_message_id: cardMessageId },
  };
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', `evt_${eventKey}`),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data,
    now: 2,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
  return { data, claim, control: parseDurableLarkSessionControlClaim(claim) };
}

function makeDisplayControl(target: 'hidden' | 'screenshot' = 'screenshot', eventKey = `display_${target}`) {
  const data = {
    event_id: `evt_${eventKey}`,
    action: {
      value: {
        action: 'toggle_display',
        target_display_mode: target,
        session_id: 'session-1',
        root_id: 'om_root',
      },
    },
    operator: { open_id: 'ou_operator' },
    context: { open_message_id: 'om_card' },
  };
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', `evt_${eventKey}`),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data,
    now: 2,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
  return { data, claim, control: parseDurableLarkSessionControlClaim(claim) };
}

function makeDirectControl(
  source: 'lark-command' | 'trusted-host',
  action: 'close' | 'resume' = 'close',
  operationId?: string,
) {
  const event = durableDirectSessionControlEvent({
    source,
    larkAppId: 'cli_test',
    operationId: operationId ?? `${source}.session-control:cli_test:session-1:1:${action}`,
    action,
    sessionId: 'session-1',
    rootId: 'om_root',
    ...(source === 'lark-command' ? { operatorOpenId: 'ou_operator' } : {}),
    cardMessageId: 'om_card',
    now: 2,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
  return { claim, control: parseDurableSessionControlClaim(claim) };
}

function keepActiveLeaseAlive(value: DurableJson): boolean {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  const session = record?.session && typeof record.session === 'object' && !Array.isArray(record.session)
    ? record.session as Record<string, unknown>
    : undefined;
  return session?.status === 'active';
}

function makeStore(prefix: string, nowFn: () => number = () => 10) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const dbPath = join(dir, 'coordination.db');
  const store = new SqliteDurableCoordinationStore(dbPath, { now: nowFn });
  return { dir, dbPath, store };
}

async function seedCompletedResumeOperation(
  store: SqliteDurableCoordinationStore,
  ownerId: string,
  operationId: string,
  cardJson = '{"card":"resumed-active"}',
): Promise<void> {
  const acquired = await store.acquireSessionLease({
    sessionKey: 'om_root::cli_test',
    ownerId,
    leaseDurationMs: 60_000,
  });
  if (acquired.kind !== 'acquired') throw new Error(`expected lease, got ${acquired.kind}`);
  await store.enqueueControlOperation({
    lease: acquired.lease,
    operation: {
      operationId,
      sessionKey: 'om_root::cli_test',
      payload: {
        version: 1,
        type: 'botmux.lark.session-control-operation',
        larkAppId: 'cli_test',
        action: 'resume',
        sessionId: 'session-1',
        rootId: 'om_root',
        operatorOpenId: 'ou_operator',
        cardMessageId: 'om_card',
      } as unknown as DurableJson,
      createdAt: 2,
    },
  });
  const begun = await store.beginControlOperationAttempt({
    lease: acquired.lease,
    operationId,
  });
  if (begun.kind !== 'applied') throw new Error(`expected applied begin, got ${begun.kind}`);
  await store.completeControlOperationAttempt({
    attempt: begun.attempt,
    result: {
      version: 1,
      type: 'botmux.lark.session-control-result',
      action: 'resume',
      sessionId: 'session-1',
      status: 'active',
      cardJson,
    } as unknown as DurableJson,
  });
  await store.releaseSessionLease(acquired.lease);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('durable Lark session control runtime reliability', () => {
  describe('group 1: completed resume replay resurrection & standby zombie lease cleanup', () => {
    it.each(['closed', 'replaced', 'deleted'] as const)(
      'does not resurrect canonical state on completed resume replay when canonical became %s and releases leases',
      async mutation => {
        const { dbPath, store } = makeStore('botmux-dur-ctrl-resume-resurrect-');
        const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
        await admitDurableLarkSession({
          facade: setupFacade,
          message: makeMessage('om_turn_1'),
          session: makeSession({ status: 'active', title: 'active-before-close' }),
        });
        await setupFacade.stop();

        const resumeInput = makeControl('resume', {}, `resume_${mutation}`);
        await seedCompletedResumeOperation(store, 'owner-setup', resumeInput.control.operationId);

        const standbyFacade = createDurableSessionFacade({
          store,
          ownerId: 'owner-standby',
          keepLeaseAlive: keepActiveLeaseAlive,
        });
        const runtime = createDurableLarkSessionControlRuntime({
          larkAppId: 'cli_test',
          privateCard: false,
          store,
          facade: () => standbyFacade,
          listActiveSessions: () => [],
          findActiveSession: () => undefined,
          listPersistedSessions: () => [],
          getPersistedSession: () => undefined,
          materializeClosedSession: value => value,
          canOperate: () => true,
          closeSession: async () => ({ ok: false, error: 'unexpected' }),
          resumeSession: async () => ({ ok: false, error: 'unexpected' }),
          buildClosedCard: () => 'closed',
          buildActiveCard: () => 'active',
          closeResidualText: () => 'residual',
          closeRefusedText: error => error,
          resumeRefusedText: error => error,
          now: () => 20,
        });

        const resolved = await runtime.resolve(resumeInput.control, {
          claim: resumeInput.claim,
          signal: new AbortController().signal,
        });
        if (resolved.kind !== 'target') throw new Error(`expected target, got ${resolved.kind}`);

        // Concurrently advance canonical before standby acquires lease & commits.
        if (mutation === 'closed') {
          const closerFacade = createDurableSessionFacade({ store, ownerId: 'owner-closer' });
          await admitDurableLarkSession({
            facade: closerFacade,
            message: makeMessage('om_turn_close'),
            session: makeSession({
              status: 'closed',
              closedAt: '2026-10-09T00:05:00.000Z',
              title: 'authoritative-closed',
            }),
          });
          await closerFacade.stop();
        } else if (mutation === 'replaced') {
          const replacerFacade = createDurableSessionFacade({ store, ownerId: 'owner-replacer' });
          await admitDurableLarkSession({
            facade: replacerFacade,
            message: makeMessage('om_turn_close_for_replace'),
            session: makeSession({ status: 'closed', closedAt: '2026-10-09T00:05:00.000Z' }),
          });
          await admitDurableLarkSession({
            facade: replacerFacade,
            message: makeMessage('om_turn_successor'),
            session: makeSession({ sessionId: 'session-2', status: 'active', title: 'successor-session' }),
          });
          await replacerFacade.stop();
        } else {
          const db = openDatabaseSyncOrThrow(dbPath);
          db.prepare('DELETE FROM durable_sessions WHERE session_key = ?').run('om_root::cli_test');
          db.close();
        }

        const beforeCommit = await store.readSession('om_root::cli_test');
        const acquired = await store.acquireSessionLease({
          sessionKey: 'om_root::cli_test',
          ownerId: standbyFacade.ownerId,
          leaseDurationMs: 60_000,
        });
        if (acquired.kind !== 'acquired') throw new Error('expected lease');

        const completedOp = await store.readControlOperation(resumeInput.control.operationId);
        await expect(resolved.target.commit(
          completedOp!.result!,
          new AbortController().signal,
          acquired.lease,
        )).resolves.toBeUndefined();

        const afterCommit = await store.readSession('om_root::cli_test');
        expect(afterCommit).toEqual(beforeCommit);
        const digest = createHash('sha256').update(resumeInput.control.operationId, 'utf8').digest('hex');
        expect(await store.readOutbox(`control_update_${digest}`)).toBeUndefined();
        expect(standbyFacade.ownsLease('om_root::cli_test')).toBe(false);
        expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

        await standbyFacade.stop();
        await store.close();
      },
    );

    it('rebases completed resume replay onto latest active canonical and releases standby lease without zombie renewal', async () => {
      const { store } = makeStore('botmux-dur-ctrl-standby-lease-');
      const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
      await admitDurableLarkSession({
        facade: setupFacade,
        message: makeMessage('om_turn_1'),
        session: makeSession({ status: 'active', title: 'active-v1' }),
      });
      await setupFacade.stop();

      const resumeInput = makeControl('resume', {}, 'resume_standby_release');
      await seedCompletedResumeOperation(store, 'owner-setup', resumeInput.control.operationId);

      const renewSpy = vi.spyOn(store, 'renewSessionLease');
      const standbyFacade = createDurableSessionFacade({
        store,
        ownerId: 'owner-standby',
        leaseDurationMs: 1_000,
        keepLeaseAlive: keepActiveLeaseAlive,
      });
      const runtime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => standbyFacade,
        listActiveSessions: () => [],
        findActiveSession: () => undefined,
        listPersistedSessions: () => [],
        getPersistedSession: () => undefined,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 20,
      });

      const resolved = await runtime.resolve(resumeInput.control, {
        claim: resumeInput.claim,
        signal: new AbortController().signal,
      });
      if (resolved.kind !== 'target') throw new Error('expected target');

      // Update canonical active metadata between resolve() and commit().
      const updaterFacade = createDurableSessionFacade({ store, ownerId: 'owner-updater' });
      await admitDurableLarkSession({
        facade: updaterFacade,
        message: makeMessage('om_turn_2'),
        session: makeSession({ status: 'active', title: 'active-v2-latest' }),
      });
      await updaterFacade.stop();

      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test',
        ownerId: standbyFacade.ownerId,
        leaseDurationMs: 60_000,
      });
      if (acquired.kind !== 'acquired') throw new Error('expected lease');

      const completedOp = await store.readControlOperation(resumeInput.control.operationId);
      await expect(resolved.target.commit(
        completedOp!.result!,
        new AbortController().signal,
        acquired.lease,
      )).resolves.toBeUndefined();

      const latestRecord = await store.readSession('om_root::cli_test');
      expect(canonicalPrimarySession(latestRecord)?.title).toBe('active-v2-latest');
      const digest = createHash('sha256').update(resumeInput.control.operationId, 'utf8').digest('hex');
      expect(await store.readOutbox(`control_update_${digest}`)).toBeDefined();

      // Standby replica must immediately drop its lease & cancel armLaneRenewal.
      expect(standbyFacade.ownsLease('om_root::cli_test')).toBe(false);
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

      // Wait past one renewal interval (333ms) to prove no zombie renewal fires.
      await new Promise(resolve => setTimeout(resolve, 420));
      expect(renewSpy).not.toHaveBeenCalled();

      await standbyFacade.stop();
      await store.close();
    });

    it('releases non-active/standby leases when enqueueOutbox throws and isolates releaseLease failures on atomic commit', async () => {
      const { store } = makeStore('botmux-dur-ctrl-outbox-err-lease-');
      const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
      await admitDurableLarkSession({
        facade: setupFacade,
        message: makeMessage('om_turn_1'),
        session: makeSession({ status: 'active' }),
      });
      await setupFacade.stop();

      // 1) Standby completed-resume replay with enqueueOutbox failure releases lease in finally.
      const resumeInput = makeControl('resume', {}, 'resume_outbox_fail');
      await seedCompletedResumeOperation(store, 'owner-setup', resumeInput.control.operationId);
      const standbyFacade = createDurableSessionFacade({
        store,
        ownerId: 'owner-standby',
        leaseDurationMs: 1_000,
        keepLeaseAlive: keepActiveLeaseAlive,
      });
      const enqueueSpy = vi.spyOn(store, 'enqueueOutbox').mockRejectedValueOnce(
        new Error('injected outbox outage'),
      );
      const standbyRuntime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => standbyFacade,
        listActiveSessions: () => [],
        findActiveSession: () => undefined,
        listPersistedSessions: () => [],
        getPersistedSession: () => undefined,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 20,
      });
      const standbyDispatch = createDurableSessionControlDispatch({
        store,
        sessionOwnerId: standbyFacade.ownerId,
        resolve: standbyRuntime.resolve,
      });
      await expect(standbyDispatch(resumeInput.control, {
        claim: resumeInput.claim,
        signal: new AbortController().signal,
      })).rejects.toThrow('injected outbox outage');
      enqueueSpy.mockRestore();
      expect(standbyFacade.ownsLease('om_root::cli_test')).toBe(false);
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
      await standbyFacade.stop();

      // 2) Atomic close whose facade.releaseLease throws still releases store lease & settles cleanly.
      const closeFacade = createDurableSessionFacade({ store, ownerId: 'owner-close' });
      vi.spyOn(closeFacade, 'releaseLease').mockRejectedValue(new Error('facade release boom'));
      let persisted: Session | undefined = makeSession({ status: 'active' });
      let active: DaemonSession | undefined = {
        session: persisted,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
      } as DaemonSession;
      const closeRuntime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => closeFacade,
        listActiveSessions: () => active ? [active] : [],
        findActiveSession: () => active,
        listPersistedSessions: () => persisted ? [persisted] : [],
        getPersistedSession: () => persisted,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => {
          persisted = { ...persisted!, status: 'closed', closedAt: '2026-10-09T00:08:00.000Z' };
          active = undefined;
          return { ok: true, outcome: 'closed' as const };
        },
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => '{"card":"closed"}',
        buildActiveCard: () => '{"card":"active"}',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 25,
      });
      const closeInput = makeControl('close', {}, 'close_release_isolated');
      const closeDispatch = createDurableSessionControlDispatch({
        store,
        sessionOwnerId: closeFacade.ownerId,
        resolve: closeRuntime.resolve,
      });
      await expect(closeDispatch(closeInput.control, {
        claim: closeInput.claim,
        signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
      await closeFacade.stop();
      await store.close();
    });

    it('drops stale bounded close refusal replay when canonical session was replaced or deleted', async () => {
      const { dbPath, store } = makeStore('botmux-dur-ctrl-refusal-replay-');
      const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
      await admitDurableLarkSession({
        facade: setupFacade,
        message: makeMessage('om_turn_1'),
        session: makeSession({ status: 'active' }),
      });
      await setupFacade.stop();

      const facade = createDurableSessionFacade({ store, ownerId: 'owner-replay' });
      const active: DaemonSession = {
        session: makeSession({ status: 'active' }),
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
      } as DaemonSession;
      const runtime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => [active],
        findActiveSession: () => active,
        listPersistedSessions: () => [active.session],
        getPersistedSession: () => active.session,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 20,
      });

      const closeInput = makeControl('close', {}, 'close_bounded_refusal');
      const resolved = await runtime.resolve(closeInput.control, {
        claim: closeInput.claim,
        signal: new AbortController().signal,
      });
      if (resolved.kind !== 'target') throw new Error('expected target');

      // Delete canonical row before commit().
      const db = openDatabaseSyncOrThrow(dbPath);
      db.prepare('DELETE FROM durable_sessions WHERE session_key = ?').run('om_root::cli_test');
      db.close();

      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test',
        ownerId: facade.ownerId,
        leaseDurationMs: 60_000,
      });
      if (acquired.kind !== 'acquired') throw new Error('expected lease');

      await expect(resolved.target.commit({
        version: 1,
        type: 'botmux.lark.session-control-result',
        action: 'close',
        sessionId: 'session-1',
        status: 'active',
        applied: false,
        error: 'close_ambiguous_timeout',
      } as unknown as DurableJson, new AbortController().signal, acquired.lease)).resolves.toBeUndefined();

      expect(await store.readSession('om_root::cli_test')).toBeUndefined();
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
      await facade.stop();
      await store.close();
    });
  });

  describe('group 2: stale local closed takeover bypass, deferred neverStartedRemote & observed()', () => {
    it('forces takeOverActiveSession even when local store has a stale closed row, and skips takeover only on completed close replay', async () => {
      const { store } = makeStore('botmux-dur-ctrl-stale-closed-takeover-');
      const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
      await admitDurableLarkSession({
        facade: setupFacade,
        message: makeMessage('om_turn_1'),
        session: makeSession({ status: 'active', sessionContractRevision: 5 }),
      });
      await setupFacade.stop();

      const facade = createDurableSessionFacade({ store, ownerId: 'owner-replica' });
      let persisted: Session | undefined = makeSession({
        status: 'closed',
        closedAt: '2026-10-09T00:01:00.000Z',
        sessionContractRevision: 2,
      });
      let active: DaemonSession | undefined;

      const takeOverRetry = vi.fn(async () => ({
        kind: 'retry' as const,
        reason: 'active owner lease still alive',
      }));
      const closeSession = vi.fn(async () => {
        persisted = makeSession({
          status: 'closed',
          closedAt: '2026-10-09T00:09:00.000Z',
          sessionContractRevision: 6,
        });
        active = undefined;
        return { ok: true as const, outcome: 'closed' as const };
      });
      const runtimeRetry = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => active ? [active] : [],
        findActiveSession: () => active,
        listPersistedSessions: () => persisted ? [persisted] : [],
        getPersistedSession: () => persisted,
        materializeClosedSession: value => value,
        takeOverActiveSession: takeOverRetry,
        canOperate: () => true,
        closeSession,
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => '{"card":"closed"}',
        buildActiveCard: () => '{"card":"active"}',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 30,
      });

      const freshClose = makeControl('close', {}, 'fresh_close_with_stale_local');
      await expect(runtimeRetry.resolve(freshClose.control, {
        claim: freshClose.claim,
        signal: new AbortController().signal,
      })).rejects.toBeInstanceOf(DurableSessionControlOwnerHandoffError);
      expect(takeOverRetry).toHaveBeenCalledOnce();
      expect(closeSession).not.toHaveBeenCalled();

      // Once takeover succeeds, closeSession actually executes and commits canonical closed.
      const takeOverSuccess = vi.fn(async (_key: string, canonical: Session) => {
        persisted = structuredClone(canonical);
        active = {
          session: persisted,
          larkAppId: 'cli_test',
          chatId: 'oc_chat',
          streamCardId: 'om_card',
        } as DaemonSession;
        return persisted;
      });
      const runtimeSuccess = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => active ? [active] : [],
        findActiveSession: () => active,
        listPersistedSessions: () => persisted ? [persisted] : [],
        getPersistedSession: () => persisted,
        materializeClosedSession: value => value,
        takeOverActiveSession: takeOverSuccess,
        canOperate: () => true,
        closeSession,
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => '{"card":"closed"}',
        buildActiveCard: () => '{"card":"active"}',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 30,
      });
      const dispatch = createDurableSessionControlDispatch({
        store,
        sessionOwnerId: facade.ownerId,
        resolve: runtimeSuccess.resolve,
      });
      await expect(dispatch(freshClose.control, {
        claim: freshClose.claim,
        signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      expect(takeOverSuccess).toHaveBeenCalledOnce();
      expect(closeSession).toHaveBeenCalledOnce();
      expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');

      // Seed a completed close operation while canonical is still active: resolve() skips takeover & reuses readControlOperation.
      const { store: replayStore } = makeStore('botmux-dur-ctrl-completed-close-skip-');
      const replaySetup = createDurableSessionFacade({ store: replayStore, ownerId: 'owner-1' });
      await admitDurableLarkSession({
        facade: replaySetup,
        message: makeMessage('om_turn_r'),
        session: makeSession({ status: 'active' }),
      });
      await replaySetup.stop();
      const replayClose = makeControl('close', {}, 'completed_close_replay');
      const lease = await replayStore.acquireSessionLease({
        sessionKey: 'om_root::cli_test',
        ownerId: 'owner-1',
        leaseDurationMs: 60_000,
      });
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      await replayStore.enqueueControlOperation({
        lease: lease.lease,
        operation: {
          operationId: replayClose.control.operationId,
          sessionKey: 'om_root::cli_test',
          payload: { version: 1 } as unknown as DurableJson,
          createdAt: 2,
        },
      });
      const begun = await replayStore.beginControlOperationAttempt({
        lease: lease.lease,
        operationId: replayClose.control.operationId,
      });
      if (begun.kind !== 'applied') throw new Error('expected begin');
      await replayStore.completeControlOperationAttempt({
        attempt: begun.attempt,
        result: {
          version: 1,
          type: 'botmux.lark.session-control-result',
          action: 'close',
          sessionId: 'session-1',
          status: 'closed',
        } as unknown as DurableJson,
      });
      await replayStore.releaseSessionLease(lease.lease);

      const readOpSpy = vi.spyOn(replayStore, 'readControlOperation');
      const skipTakeover = vi.fn();
      const replayFacade = createDurableSessionFacade({ store: replayStore, ownerId: 'owner-2' });
      const replayRuntime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store: replayStore,
        facade: () => replayFacade,
        listActiveSessions: () => [],
        findActiveSession: () => undefined,
        listPersistedSessions: () => [],
        getPersistedSession: () => undefined,
        materializeClosedSession: value => value,
        takeOverActiveSession: skipTakeover,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 30,
      });
      const replayResolved = await replayRuntime.resolve(replayClose.control, {
        claim: replayClose.claim,
        signal: new AbortController().signal,
      });
      expect(replayResolved.kind).toBe('target');
      expect(skipTakeover).not.toHaveBeenCalled();
      expect(readOpSpy).toHaveBeenCalledTimes(1);

      await replayFacade.stop();
      await replayStore.close();
      await facade.stop();
      await store.close();
    });

    it('defers neverStartedRemote close materialization until execute() under lease and respects signal.aborted', async () => {
      const { store } = makeStore('botmux-dur-ctrl-never-started-deferred-');
      const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
      const canonical = makeSession({
        status: 'active',
        remoteBackendState: {
          version: 1,
          provider: 'tae-traex',
          generation: 0,
          providerState: { sessionKey: 'bmx1-unstarted' },
        },
      });
      await admitDurableLarkSession({
        facade: setupFacade,
        message: makeMessage('om_turn_1'),
        session: canonical,
      });
      await setupFacade.stop();

      let persisted: Session | undefined;
      const materializeClosedSession = vi.fn((value: Session) => {
        persisted = structuredClone(value);
        return persisted;
      });
      const closeSession = vi.fn();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-close' });
      const runtime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => [],
        findActiveSession: () => undefined,
        listPersistedSessions: () => persisted ? [persisted] : [],
        getPersistedSession: () => persisted,
        materializeClosedSession,
        takeOverActiveSession: vi.fn(async () => {
          throw new Error('must not take over unstarted remote session');
        }),
        canOperate: () => true,
        closeSession,
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => '{"card":"closed"}',
        buildActiveCard: () => '{"card":"active"}',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 40,
      });

      const input = makeDirectControl('trusted-host', 'close');

      // 1) resolve() alone must NOT write local state before acquiring the distributed lease.
      const resolved = await runtime.resolve(input.control, {
        claim: input.claim,
        signal: new AbortController().signal,
      });
      expect(resolved.kind).toBe('target');
      expect(materializeClosedSession).not.toHaveBeenCalled();
      expect(persisted).toBeUndefined();

      // 2) Occupied distributed lease must reject without touching local state.
      const peerLease = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test',
        ownerId: 'owner-other',
        leaseDurationMs: 60_000,
      });
      if (peerLease.kind !== 'acquired') throw new Error('expected peer lease');
      const dispatch = createDurableSessionControlDispatch({
        store,
        sessionOwnerId: facade.ownerId,
        resolve: runtime.resolve,
      });
      await expect(dispatch(input.control, {
        claim: input.claim,
        signal: new AbortController().signal,
      })).rejects.toBeInstanceOf(DurableSessionControlOwnerHandoffError);
      expect(materializeClosedSession).not.toHaveBeenCalled();

      // 3) Aborted signal inside execute() must not materialize local state.
      if (resolved.kind !== 'target') throw new Error('expected target');
      const aborted = new AbortController();
      aborted.abort(new Error('claim lost before unstarted close'));
      await expect(resolved.target.execute(aborted.signal, {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        attempt: 1,
        ownerId: facade.ownerId,
        leaseEpoch: 1,
      })).resolves.toEqual({ kind: 'not_applied', error: 'control claim aborted before effect' });
      expect(materializeClosedSession).not.toHaveBeenCalled();

      // 4) Once peer lease is released, dispatch acquires lease, materializes in execute(), and commits closed.
      await store.releaseSessionLease(peerLease.lease);
      await expect(dispatch(input.control, {
        claim: input.claim,
        signal: new AbortController().signal,
      })).resolves.toEqual({ kind: 'settled' });
      expect(materializeClosedSession).toHaveBeenCalledOnce();
      expect(closeSession).not.toHaveBeenCalled();
      expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

      await facade.stop();
      await store.close();
    });

    it('excludes pre-resolve stale local closed rows in observed() while still recognizing fresh closes', async () => {
      const { store } = makeStore('botmux-dur-ctrl-observed-stale-closed-');
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-live' });
      const activeCanonical = makeSession({ status: 'active', sessionContractRevision: 4 });
      await admitDurableLarkSession({
        facade,
        message: makeMessage('om_turn_1'),
        session: activeCanonical,
      });

      // Local persisted row lags behind live memory with a stale closed snapshot from before resolve().
      let persisted: Session = makeSession({
        status: 'closed',
        closedAt: '2026-10-09T00:01:00.000Z',
        sessionContractRevision: 2,
      });
      const live: DaemonSession = {
        session: activeCanonical,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
      } as DaemonSession;
      const closeSession = vi.fn(async () => ({ ok: false as const, error: 'busy_worker' }));
      const runtime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => [live],
        findActiveSession: () => live,
        listPersistedSessions: () => [persisted],
        getPersistedSession: () => persisted,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession,
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => '{"card":"closed"}',
        buildActiveCard: () => '{"card":"active"}',
        closeResidualText: () => 'residual',
        closeRefusedText: error => `refused:${error}`,
        resumeRefusedText: error => error,
        now: () => 50,
      });

      const closeInput = makeControl('close', {}, 'close_stale_observed');
      const resolved = await runtime.resolve(closeInput.control, {
        claim: closeInput.claim,
        signal: new AbortController().signal,
      });
      if (resolved.kind !== 'target') throw new Error('expected target');

      // execute() must NOT short-circuit on stale pre-resolve closed row; must call closeSession and return active refusal.
      const execResult = await resolved.target.execute(new AbortController().signal, {
        operationId: closeInput.control.operationId,
        sessionKey: 'om_root::cli_test',
        attempt: 1,
        ownerId: facade.ownerId,
        leaseEpoch: 1,
      });
      expect(closeSession).toHaveBeenCalledOnce();
      expect(execResult).toMatchObject({
        kind: 'completed',
        result: { status: 'active', applied: false, error: 'busy_worker' },
      });

      // reconcile() must also ignore the pre-resolve stale closed row.
      const staleReconcile = await resolved.target.reconcile(new AbortController().signal, {
        operationId: closeInput.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: {} as DurableJson,
        state: 'ambiguous',
        attempts: 1,
        createdAt: 2,
        updatedAt: 40,
      });
      expect(staleReconcile.kind).toBe('unknown');

      // Once a fresh close writes a new closed snapshot in this cycle, reconcile() accepts it.
      persisted = makeSession({
        status: 'closed',
        closedAt: '2026-10-09T00:09:00.000Z',
        sessionContractRevision: 5,
      });
      const freshReconcile = await resolved.target.reconcile(new AbortController().signal, {
        operationId: closeInput.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: {} as DurableJson,
        state: 'ambiguous',
        attempts: 1,
        createdAt: 2,
        updatedAt: 40,
      });
      expect(freshReconcile).toMatchObject({
        kind: 'completed',
        result: { status: 'closed' },
      });

      await facade.stop();
      await store.close();
    });
  });

  describe('group 3: resume stale local refresh, preflight checks & signal.aborted guards', () => {
    it.each(['missing', 'stale_active', 'stale_closed_at', 'stale_contract_revision'] as const)(
      'refreshes %s local row from canonical closed snapshot post-lease in execute() before resumeSession',
      async localKind => {
        const { store } = makeStore(`botmux-dur-ctrl-resume-refresh-${localKind}-`);
        const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
        const canonicalClosed = makeSession({
          status: 'closed',
          closedAt: '2026-10-09T00:05:00.000Z',
          sessionContractRevision: 6,
          title: 'canonical-closed-v6',
        });
        await admitDurableLarkSession({
          facade: setupFacade,
          message: makeMessage('om_turn_1'),
          session: canonicalClosed,
        });
        await setupFacade.stop();

        let persisted: Session | undefined = localKind === 'missing'
          ? undefined
          : localKind === 'stale_active'
            ? makeSession({ status: 'active', sessionContractRevision: 5, title: 'stale-active-v5' })
            : localKind === 'stale_closed_at'
              ? makeSession({
                  status: 'closed',
                  closedAt: '2026-10-09T00:01:00.000Z',
                  sessionContractRevision: 6,
                  title: 'stale-closed-at',
                })
              : makeSession({
                  status: 'closed',
                  closedAt: '2026-10-09T00:05:00.000Z',
                  sessionContractRevision: 3,
                  title: 'stale-rev-3',
                });
        let active: DaemonSession | undefined;
        const materializeClosedSession = vi.fn((value: Session) => {
          persisted = structuredClone(value);
          return persisted;
        });
        const resumeSession = vi.fn(async () => {
          expect(persisted).toMatchObject({
            sessionId: 'session-1',
            status: 'closed',
            closedAt: '2026-10-09T00:05:00.000Z',
            sessionContractRevision: 6,
            title: 'canonical-closed-v6',
          });
          persisted = { ...persisted!, status: 'active', closedAt: undefined, sessionContractRevision: 7 };
          active = {
            session: persisted,
            larkAppId: 'cli_test',
            chatId: 'oc_chat',
            streamCardId: 'om_card',
          } as DaemonSession;
          return { ok: true as const, ds: active };
        });

        const facade = createDurableSessionFacade({ store, ownerId: 'owner-resumer' });
        const runtime = createDurableLarkSessionControlRuntime({
          larkAppId: 'cli_test',
          privateCard: false,
          store,
          facade: () => facade,
          listActiveSessions: () => active ? [active] : [],
          findActiveSession: () => active,
          listPersistedSessions: () => persisted ? [persisted] : [],
          getPersistedSession: () => persisted,
          materializeClosedSession,
          canOperate: () => true,
          closeSession: async () => ({ ok: false, error: 'unexpected' }),
          resumeSession,
          buildClosedCard: () => '{"card":"closed"}',
          buildActiveCard: () => '{"card":"active"}',
          closeResidualText: () => 'residual',
          closeRefusedText: error => error,
          resumeRefusedText: error => error,
          now: () => 20,
        });

        const resumeInput = makeControl('resume', {}, `resume_refresh_${localKind}`);

        // resolve() must not fail on stale_active and must not materialize before acquiring lease.
        const resolved = await runtime.resolve(resumeInput.control, {
          claim: resumeInput.claim,
          signal: new AbortController().signal,
        });
        expect(resolved.kind).toBe('target');
        expect(materializeClosedSession).not.toHaveBeenCalled();

        // Occupied lease must block before touching local state.
        const peerLease = await store.acquireSessionLease({
          sessionKey: 'om_root::cli_test',
          ownerId: 'owner-peer',
          leaseDurationMs: 60_000,
        });
        if (peerLease.kind !== 'acquired') throw new Error('expected peer lease');
        const dispatch = createDurableSessionControlDispatch({
          store,
          sessionOwnerId: facade.ownerId,
          resolve: runtime.resolve,
        });
        await expect(dispatch(resumeInput.control, {
          claim: resumeInput.claim,
          signal: new AbortController().signal,
        })).rejects.toBeInstanceOf(DurableSessionControlOwnerHandoffError);
        expect(materializeClosedSession).not.toHaveBeenCalled();

        await store.releaseSessionLease(peerLease.lease);
        await expect(dispatch(resumeInput.control, {
          claim: resumeInput.claim,
          signal: new AbortController().signal,
        })).resolves.toEqual({ kind: 'settled' });
        expect(materializeClosedSession).toHaveBeenCalledOnce();
        expect(resumeSession).toHaveBeenCalledOnce();
        expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');

        await facade.stop();
        await store.close();
      },
    );

    it.each(['replaced_session_id', 'rev_undef_to_defined', 'rev_defined_to_undef'] as const)(
      'rejects resume preflight in execute() on %s without calling resumeSession or materializeClosedSession',
      async driftKind => {
        const { store } = makeStore(`botmux-dur-ctrl-resume-preflight-${driftKind}-`);
        const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
        const initialClosed = makeSession({
          status: 'closed',
          closedAt: '2026-10-09T00:01:00.000Z',
          sessionContractRevision: driftKind === 'rev_defined_to_undef' ? 4 : undefined,
        });
        await admitDurableLarkSession({
          facade: setupFacade,
          message: makeMessage('om_turn_1'),
          session: initialClosed,
        });

        const materializeClosedSession = vi.fn((value: Session) => value);
        const resumeSession = vi.fn(async () => ({ ok: false as const, error: 'must_not_run' }));
        const runtime = createDurableLarkSessionControlRuntime({
          larkAppId: 'cli_test',
          privateCard: false,
          store,
          facade: () => setupFacade,
          listActiveSessions: () => [],
          findActiveSession: () => undefined,
          listPersistedSessions: () => [],
          getPersistedSession: () => undefined,
          materializeClosedSession,
          canOperate: () => true,
          closeSession: async () => ({ ok: false, error: 'unexpected' }),
          resumeSession,
          buildClosedCard: () => 'closed',
          buildActiveCard: () => 'active',
          closeResidualText: () => 'residual',
          closeRefusedText: error => error,
          resumeRefusedText: error => error,
          now: () => 20,
        });

        const input = makeControl('resume', {}, `preflight_${driftKind}`);
        const resolved = await runtime.resolve(input.control, {
          claim: input.claim,
          signal: new AbortController().signal,
        });
        if (resolved.kind !== 'target') throw new Error('expected target');

        // Mutate canonical before execute().
        if (driftKind === 'replaced_session_id') {
          await admitDurableLarkSession({
            facade: setupFacade,
            message: makeMessage('om_turn_2'),
            session: makeSession({
              sessionId: 'session-2',
              status: 'closed',
              closedAt: '2026-10-09T00:02:00.000Z',
            }),
          });
        } else if (driftKind === 'rev_undef_to_defined') {
          await admitDurableLarkSession({
            facade: setupFacade,
            message: makeMessage('om_turn_2'),
            session: makeSession({
              status: 'closed',
              closedAt: '2026-10-09T00:01:00.000Z',
              sessionContractRevision: 4,
            }),
          });
        } else {
          await admitDurableLarkSession({
            facade: setupFacade,
            message: makeMessage('om_turn_2'),
            session: makeSession({
              status: 'closed',
              closedAt: '2026-10-09T00:01:00.000Z',
              sessionContractRevision: undefined,
            }),
          });
        }

        await expect(resolved.target.execute(new AbortController().signal, {
          operationId: input.control.operationId,
          sessionKey: 'om_root::cli_test',
          attempt: 1,
          ownerId: setupFacade.ownerId,
          leaseEpoch: 1,
        })).resolves.toEqual({
          kind: 'not_applied',
          error: 'resume target changed before effect',
        });
        expect(materializeClosedSession).not.toHaveBeenCalled();
        expect(resumeSession).not.toHaveBeenCalled();

        await setupFacade.stop();
        await store.close();
      },
    );

    it('guards toggle_display afterAck and commit() awaits against signal.aborted (while still releasing standby leases)', async () => {
      const { store } = makeStore('botmux-dur-ctrl-abort-guards-');
      const facade = createDurableSessionFacade({
        store,
        ownerId: 'owner-live',
        keepLeaseAlive: keepActiveLeaseAlive,
      });
      const activeSession = makeSession({ status: 'active' });
      await admitDurableLarkSession({
        facade,
        message: makeMessage('om_turn_1'),
        session: activeSession,
      });

      // 1) toggle_display: abort during handlePresentationControl prevents afterAck from running.
      const afterAck = vi.fn(async () => undefined);
      const controller1 = new AbortController();
      const live: DaemonSession = {
        session: activeSession,
        larkAppId: 'cli_test',
        chatId: 'oc_chat',
        streamCardId: 'om_card',
        displayMode: 'hidden',
      } as DaemonSession;
      const displayRuntime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => [live],
        findActiveSession: () => live,
        listPersistedSessions: () => [activeSession],
        getPersistedSession: () => activeSession,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        handlePresentationControl: async () => {
          live.displayMode = 'screenshot';
          controller1.abort(new Error('inbox claim lost before afterAck'));
          return { afterAck };
        },
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 20,
      });
      const displayInput = makeDisplayControl('screenshot');
      const resolvedDisplay = await displayRuntime.resolve(displayInput.control, {
        claim: displayInput.claim,
        signal: new AbortController().signal,
      });
      if (resolvedDisplay.kind !== 'target') throw new Error('expected target');
      await expect(resolvedDisplay.target.execute(controller1.signal, {
        operationId: displayInput.control.operationId,
        sessionKey: 'om_root::cli_test',
        attempt: 1,
        ownerId: facade.ownerId,
        leaseEpoch: 1,
      })).rejects.toThrow('inbox claim lost before afterAck');
      expect(afterAck).not.toHaveBeenCalled();
      await facade.stop();

      // 2) commit(): abort during readOutbox aborts before enqueueOutbox AND still releases standby lease in finally.
      const resumeInput = makeControl('resume', {}, 'resume_commit_abort_read_outbox');
      await seedCompletedResumeOperation(store, 'owner-live', resumeInput.control.operationId);
      const standbyFacade = createDurableSessionFacade({
        store,
        ownerId: 'owner-standby',
        keepLeaseAlive: keepActiveLeaseAlive,
      });
      const standbyRuntime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => standbyFacade,
        listActiveSessions: () => [],
        findActiveSession: () => undefined,
        listPersistedSessions: () => [],
        getPersistedSession: () => undefined,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 20,
      });
      const resolvedResume = await standbyRuntime.resolve(resumeInput.control, {
        claim: resumeInput.claim,
        signal: new AbortController().signal,
      });
      if (resolvedResume.kind !== 'target') throw new Error('expected target');

      const controller2 = new AbortController();
      const origReadOutbox = store.readOutbox.bind(store);
      const readOutboxSpy = vi.spyOn(store, 'readOutbox').mockImplementationOnce(async id => {
        const res = await origReadOutbox(id);
        controller2.abort(new Error('claim lost during commit readOutbox'));
        return res;
      });
      const enqueueSpy = vi.spyOn(store, 'enqueueOutbox');
      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test',
        ownerId: standbyFacade.ownerId,
        leaseDurationMs: 60_000,
      });
      if (acquired.kind !== 'acquired') throw new Error('expected lease');

      const op = await store.readControlOperation(resumeInput.control.operationId);
      await expect(resolvedResume.target.commit(
        op!.result!,
        controller2.signal,
        acquired.lease,
      )).rejects.toThrow('claim lost during commit readOutbox');
      readOutboxSpy.mockRestore();
      expect(enqueueSpy).not.toHaveBeenCalled();
      expect(standbyFacade.ownsLease('om_root::cli_test')).toBe(false);
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

      await standbyFacade.stop();
      await store.close();
    });
  });

  describe('group 4: terminal ignore settlement & busyCloseToastBeforeAck safeguards', () => {
    it.each(['stale_card', 'adopted_session', 'revoked_operator'] as const)(
      'settles existing pending/ambiguous control_operation on terminal ignore (%s)',
      async ignoreCase => {
        const { store } = makeStore(`botmux-dur-ctrl-terminal-ignore-${ignoreCase}-`);
        const setupFacade = createDurableSessionFacade({ store, ownerId: 'owner-setup' });
        await admitDurableLarkSession({
          facade: setupFacade,
          message: makeMessage('om_turn_1'),
          session: makeSession({
            status: 'active',
            streamCardId: ignoreCase === 'stale_card' ? 'om_newer_card' : 'om_card',
            ...(ignoreCase === 'adopted_session' ? { title: 'Adopt: external' } : {}),
          }),
        });
        await setupFacade.stop();

        const input = makeControl('close', {}, `ignore_${ignoreCase}`, 'om_card');
        // Seed an existing ambiguous control_operation from an earlier attempt.
        const seedLease = await store.acquireSessionLease({
          sessionKey: 'om_root::cli_test',
          ownerId: 'owner-prev',
          leaseDurationMs: 60_000,
        });
        if (seedLease.kind !== 'acquired') throw new Error('expected lease');
        await store.enqueueControlOperation({
          lease: seedLease.lease,
          operation: {
            operationId: input.control.operationId,
            sessionKey: 'om_root::cli_test',
            payload: { version: 1 } as unknown as DurableJson,
            createdAt: 2,
          },
        });
        const begun = await store.beginControlOperationAttempt({
          lease: seedLease.lease,
          operationId: input.control.operationId,
        });
        if (begun.kind !== 'applied') throw new Error('expected begin');
        await store.markControlOperationAmbiguous({
          attempt: begun.attempt,
          error: 'prior attempt interrupted',
        });
        await store.releaseSessionLease(seedLease.lease);

        const facade = createDurableSessionFacade({ store, ownerId: 'owner-settler' });
        const runtime = createDurableLarkSessionControlRuntime({
          larkAppId: 'cli_test',
          privateCard: false,
          store,
          facade: () => facade,
          listActiveSessions: () => [],
          findActiveSession: () => undefined,
          listPersistedSessions: () => [],
          getPersistedSession: () => undefined,
          materializeClosedSession: value => value,
          canOperate: () => ignoreCase !== 'revoked_operator',
          closeSession: async () => ({ ok: false, error: 'unexpected' }),
          resumeSession: async () => ({ ok: false, error: 'unexpected' }),
          buildClosedCard: () => 'closed',
          buildActiveCard: () => 'active',
          closeResidualText: () => 'residual',
          closeRefusedText: error => error,
          resumeRefusedText: error => error,
          now: () => 20,
        });

        const dispatch = createDurableSessionControlDispatch({
          store,
          sessionOwnerId: facade.ownerId,
          resolve: runtime.resolve,
        });
        const settled = await dispatch(input.control, {
          claim: input.claim,
          signal: new AbortController().signal,
        });
        expect(settled.kind).toBe('ignored');

        const operation = await store.readControlOperation(input.control.operationId);
        expect(operation).toMatchObject({
          state: 'completed',
          result: { applied: false, ignored: true },
        });
        expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

        await facade.stop();
        await store.close();
      },
    );

    it('rejects non-finite waitMs immediately, unrefs timers, and exits early on terminal non-success outbox rows', async () => {
      const { store } = makeStore('botmux-dur-ctrl-busy-toast-');
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-toast' });
      const runtime = createDurableLarkSessionControlRuntime({
        larkAppId: 'cli_test',
        privateCard: false,
        store,
        facade: () => facade,
        listActiveSessions: () => [],
        findActiveSession: () => undefined,
        listPersistedSessions: () => [],
        getPersistedSession: () => undefined,
        materializeClosedSession: value => value,
        canOperate: () => true,
        closeSession: async () => ({ ok: false, error: 'unexpected' }),
        resumeSession: async () => ({ ok: false, error: 'unexpected' }),
        buildClosedCard: () => 'closed',
        buildActiveCard: () => 'active',
        closeResidualText: () => 'residual',
        closeRefusedText: error => error,
        resumeRefusedText: error => error,
        now: () => 20,
      });

      const readOpSpy = vi.spyOn(store, 'readControlOperation');
      for (const badWait of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -50]) {
        await expect(runtime.busyCloseToastBeforeAck('op_bad_wait', badWait)).resolves.toBeUndefined();
      }
      expect(readOpSpy).not.toHaveBeenCalled();

      // Seed a completed busy-close operation.
      const operationId = 'op_busy_terminal_outbox';
      const cardOutboxId = `control_update_${createHash('sha256').update(operationId, 'utf8').digest('hex')}`;
      readOpSpy.mockResolvedValue({
        operationId,
        sessionKey: 'om_root::cli_test',
        payload: {} as DurableJson,
        state: 'completed',
        attempts: 1,
        result: {
          version: 1,
          type: 'botmux.lark.session-control-result',
          action: 'close',
          sessionId: 'session-1',
          status: 'active',
          applied: false,
          busyConfirmationRequired: true,
          busyCloseToast: 'Please confirm busy close',
        } as unknown as DurableJson,
        createdAt: 2,
        updatedAt: 10,
      });

      // Terminal non-success outbox rows must return undefined on the very first read without waiting for waitMs.
      for (const terminalRow of [
        {
          messageId: cardOutboxId,
          sessionKey: 'om_root::cli_test',
          payload: {} as DurableJson,
          visibleAt: 0,
          createdAt: 2,
          state: 'delivered' as const,
          originEpoch: 1,
          attempts: 1,
          receipt: { provider: 'lark', disposition: 'discarded', reason: 'message_update_expired' } as DurableJson,
          updatedAt: 10,
        },
        {
          messageId: cardOutboxId,
          sessionKey: 'om_root::cli_test',
          payload: {} as DurableJson,
          visibleAt: 0,
          createdAt: 2,
          state: 'delivered' as const,
          originEpoch: 1,
          attempts: 1,
          receipt: { kind: 'abandoned', reason: 'retry window exhausted' } as DurableJson,
          updatedAt: 10,
        },
        {
          messageId: cardOutboxId,
          sessionKey: 'om_root::cli_test',
          payload: {} as DurableJson,
          visibleAt: 0,
          createdAt: 2,
          state: 'failed' as unknown as 'delivered',
          originEpoch: 1,
          attempts: 1,
          updatedAt: 10,
        },
      ]) {
        const readOutboxSpy = vi.spyOn(store, 'readOutbox').mockResolvedValue(terminalRow);
        const startedAt = Date.now();
        await expect(runtime.busyCloseToastBeforeAck(operationId, 500)).resolves.toBeUndefined();
        expect(Date.now() - startedAt).toBeLessThan(200);
        expect(readOutboxSpy).toHaveBeenCalledTimes(1);
        readOutboxSpy.mockRestore();
      }

      // Verify both boundedRead timeout and poll sleep timers invoke .unref().
      let outboxReadCount = 0;
      const pollOutboxSpy = vi.spyOn(store, 'readOutbox').mockImplementation(async () => {
        outboxReadCount += 1;
        if (outboxReadCount === 1) {
          return {
            messageId: cardOutboxId,
            sessionKey: 'om_root::cli_test',
            payload: {} as DurableJson,
            visibleAt: 0,
            createdAt: 2,
            state: 'pending' as const,
            originEpoch: 1,
            attempts: 0,
            updatedAt: 10,
          };
        }
        return {
          messageId: cardOutboxId,
          sessionKey: 'om_root::cli_test',
          payload: {} as DurableJson,
          visibleAt: 0,
          createdAt: 2,
          state: 'delivered' as const,
          originEpoch: 1,
          attempts: 1,
          receipt: { provider: 'lark', operation: 'update', targetId: 'om_card' } as DurableJson,
          updatedAt: 12,
        };
      });
      const unrefCalls: number[] = [];
      const originalSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        handler: (...args: unknown[]) => void,
        timeout?: number,
        ...args: unknown[]
      ) => {
        const handle = originalSetTimeout(handler, timeout, ...args);
        const originalUnref = handle.unref?.bind(handle);
        if (originalUnref) {
          handle.unref = () => {
            unrefCalls.push(timeout ?? 0);
            return originalUnref();
          };
        }
        return handle;
      }) as typeof setTimeout);
      try {
        await expect(runtime.busyCloseToastBeforeAck(operationId, 200))
          .resolves.toBe('Please confirm busy close');
      } finally {
        setTimeoutSpy.mockRestore();
        pollOutboxSpy.mockRestore();
      }
      // At least 1 boundedRead timer (>20ms) and 1 poll sleep timer (<=20ms) were unref'd.
      expect(unrefCalls.some(ms => ms > 20)).toBe(true);
      expect(unrefCalls.some(ms => ms > 0 && ms <= 20)).toBe(true);

      await facade.stop();
      await store.close();
    });
  });
});
