import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
  InboxClaim,
} from '../src/services/durable-coordination.js';
import {
  createDefaultAuxiliaryGcNamespaces,
  createDurableAuxiliaryGc,
  SESSION_CONTROL_EFFECT_FENCE_POST_COMPLETION_GRACE_MS,
  SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS,
} from '../src/services/durable-auxiliary-gc.js';
import {
  durableLarkSessionControlEvent,
  durableLarkSessionControlEventId,
  durableLarkSessionControlPartition,
  parseDurableLarkSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import { parseDurableLarkOutboxRecord } from '../src/services/durable-lark-outbox.js';
import { createDurableLarkSessionControlRuntime } from '../src/services/durable-lark-session-control-runtime.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import {
  armDurableCloseBeforeEffect,
  DURABLE_SESSION_CONTROL_EFFECT_FENCE_TYPE,
  durableSessionControlEffectFenceKey,
  markDurableCloseEffectEntered,
  parseDurableCloseEffectFence,
  readDurableCloseEffectFence,
} from '../src/services/durable-session-control-effect-fence.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import {
  admitDurableLarkSession,
  canonicalPrimarySession,
} from '../src/services/durable-session-primary.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-close-before-effect-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now });
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    larkAppId: 'cli_test',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    streamCardId: 'om_card',
    title: 'Close Test',
    status: 'active',
    cliType: 'claude',
    workingDir: '/tmp/work',
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeAdmissionMessage() {
  return {
    eventId: 'im.message.receive_v1:cli_test:om_root',
    larkAppId: 'cli_test',
    messageId: 'om_root',
    chatId: 'oc_chat',
    rootId: 'om_root',
    partitionKey: 'lark-message-routing:cli_test:oc_chat:om_root',
    event: { message: { message_id: 'om_root', chat_id: 'oc_chat' } },
  };
}

function makeCloseControl(eventId = 'evt_close_1', createdAt = 10) {
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', eventId),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data: {
      event_id: eventId,
      action: { value: { action: 'close', session_id: 'session-1', root_id: 'om_root' } },
      operator: { open_id: 'ou_operator' },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' },
    },
    now: createdAt,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: createdAt + 60_000,
    attempts: 1,
  };
  return {
    claim,
    control: parseDurableLarkSessionControlClaim(claim),
  };
}

function makeResumeControl(eventId = 'evt_resume_1', createdAt = 10) {
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', eventId),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data: {
      event_id: eventId,
      action: { value: { action: 'resume', session_id: 'session-1', root_id: 'om_root' } },
      operator: { open_id: 'ou_operator' },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' },
    },
    now: createdAt,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: createdAt + 60_000,
    attempts: 1,
  };
  return {
    claim,
    control: parseDurableLarkSessionControlClaim(claim),
  };
}

describe('durable close before-effect crash recovery and bounded ambiguity (#5284)', () => {
  it('proves not_applied via before_effect fence when owner A crashes before closeSession, reopens to pending, and closes on owner B', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade: facadeA, message: makeAdmissionMessage(), session: initial });

    let persistedA: Session | undefined = initial;
    let activeA: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const closeSessionA = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));

    // Simulate Owner A dying (SIGKILL) immediately after beginControlOperationAttempt
    // (before markDurableCloseEffectEntered or closeSession ever runs) by throwing inside
    // buildClosedCard while blocking markControlOperationAmbiguous so the store row stays
    // in `attempting@epoch1`, matching a hard process crash.
    const crashingStoreA = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      markControlOperationAmbiguous: async () => {
        throw new Error('simulated_hard_crash_after_begin');
      },
    }) as DurableCoordinationStore;

    const runtimeA = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store: crashingStoreA,
      facade: () => facadeA,
      listActiveSessions: () => activeA ? [activeA] : [],
      findActiveSession: () => activeA,
      listPersistedSessions: () => persistedA ? [persistedA] : [],
      getPersistedSession: () => persistedA,
      materializeClosedSession: v => { persistedA = v; return v; },
      canOperate: () => true,
      closeSession: closeSessionA,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => { throw new Error('crash_during_card_build_before_effect'); },
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      now: () => now,
    });
    const dispatchA = createDurableSessionControlDispatch({
      store: crashingStoreA,
      sessionOwnerId: facadeA.ownerId,
      resolve: runtimeA.resolve,
    });
    const input = makeCloseControl('evt_close_before_effect', now);

    await expect(dispatchA(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('simulated_hard_crash_after_begin');
    expect(closeSessionA).not.toHaveBeenCalled();

    // Verify hard-crash state: operation is stuck in `attempting@1`, canonical is still `active`,
    // and the durable fence proves `before_effect@1`.
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'attempting',
      attempts: 1,
    });
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');
    expect(await readDurableCloseEffectFence(store, {
      operationId: input.control.operationId,
      sessionKey: 'om_root::cli_test',
    })).toMatchObject({
      kind: 'present',
      fence: { attempt: 1, phase: 'before_effect' },
    });
    await facadeA.stop();

    // Lease expires; fresh Owner B takes over the active Session and retries.
    now = 100_000;
    const facadeB = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    let persistedB: Session | undefined;
    let activeB: DaemonSession | undefined;
    const closeSessionB = vi.fn(async () => {
      persistedB = { ...initial, status: 'closed', closedAt: '2026-12-15T00:05:00.000Z' };
      activeB = undefined;
      return { ok: true as const, outcome: 'closed' as const };
    });
    const runtimeB = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facadeB,
      listActiveSessions: () => activeB ? [activeB] : [],
      findActiveSession: () => activeB,
      listPersistedSessions: () => persistedB ? [persistedB] : [],
      getPersistedSession: () => persistedB,
      materializeClosedSession: v => { persistedB = v; return v; },
      takeOverActiveSession: async (_key, canonical) => {
        persistedB = structuredClone(canonical);
        activeB = {
          session: persistedB,
          larkAppId: 'cli_test',
          chatId: 'oc_chat',
          streamCardId: 'om_card',
        } as DaemonSession;
        return persistedB;
      },
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed-by-b' }),
      buildActiveCard: () => JSON.stringify({ card: 'active-b' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      now: () => now,
    });
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeB.resolve,
    });

    // Claim 1 on Owner B: fences attempting@1 -> ambiguous, proves not_applied via before_effect@1,
    // reopens operation to pending without calling closeSession yet.
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('durable session control backend proved not-applied; retrying safely');
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'pending',
      attempts: 1,
    });

    // Claim 2 on Owner B: arms before_effect@2 -> begins attempt 2 -> marks effect_entered@2 ->
    // invokes closeSession once -> commits canonical closed + outbox cleanly!
    now = 105_000;
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });

    expect(closeSessionB).toHaveBeenCalledOnce();
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      attempts: 2,
    });
    expect(await readDurableCloseEffectFence(store, {
      operationId: input.control.operationId,
      sessionKey: 'om_root::cli_test',
    })).toMatchObject({
      kind: 'present',
      fence: { attempt: 2, phase: 'effect_entered' },
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const cardOutbox = await store.readOutbox(`control_update_${digest}`);
    expect(cardOutbox).toBeDefined();
    expect(parseDurableLarkOutboxRecord(cardOutbox!)).toMatchObject({
      target: { kind: 'update', messageId: 'om_card' },
      content: JSON.stringify({ card: 'closed-by-b' }),
    });
    expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
    await facadeB.stop();
    await store.close();
  });

  it('never blind-replays when owner A crashed AFTER crossing effect_entered, and settles into a bounded refusal with visible warning past timeout', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade: facadeA, message: makeAdmissionMessage(), session: initial });

    let persistedA: Session | undefined = initial;
    let activeA: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const closeSessionA = vi.fn(async () => {
      throw new Error('crash_mid_close_effect');
    });

    const crashingStoreA = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      markControlOperationAmbiguous: async () => {
        throw new Error('simulated_hard_crash_mid_effect');
      },
    }) as DurableCoordinationStore;

    const runtimeA = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store: crashingStoreA,
      facade: () => facadeA,
      listActiveSessions: () => activeA ? [activeA] : [],
      findActiveSession: () => activeA,
      listPersistedSessions: () => persistedA ? [persistedA] : [],
      getPersistedSession: () => persistedA,
      materializeClosedSession: v => { persistedA = v; return v; },
      canOperate: () => true,
      closeSession: closeSessionA,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      now: () => now,
    });
    const dispatchA = createDurableSessionControlDispatch({
      store: crashingStoreA,
      sessionOwnerId: facadeA.ownerId,
      resolve: runtimeA.resolve,
    });
    const input = makeCloseControl('evt_close_mid_effect', now);

    await expect(dispatchA(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('simulated_hard_crash_mid_effect');
    expect(closeSessionA).toHaveBeenCalledOnce();
    expect(await readDurableCloseEffectFence(store, {
      operationId: input.control.operationId,
      sessionKey: 'om_root::cli_test',
    })).toMatchObject({
      kind: 'present',
      fence: { attempt: 1, phase: 'effect_entered' },
    });
    await facadeA.stop();

    // Lease expires; Owner B takes over.
    now = 100_000;
    const facadeB = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    let persistedB: Session | undefined;
    let activeB: DaemonSession | undefined;
    const warnings: string[] = [];
    const closeSessionB = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));
    const runtimeB = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facadeB,
      listActiveSessions: () => activeB ? [activeB] : [],
      findActiveSession: () => activeB,
      listPersistedSessions: () => persistedB ? [persistedB] : [],
      getPersistedSession: () => persistedB,
      materializeClosedSession: v => { persistedB = v; return v; },
      takeOverActiveSession: async (_key, canonical) => {
        persistedB = structuredClone(canonical);
        activeB = {
          session: persistedB,
          larkAppId: 'cli_test',
          chatId: 'oc_chat',
          streamCardId: 'om_card',
        } as DaemonSession;
        return persistedB;
      },
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed-b' }),
      buildActiveCard: () => JSON.stringify({ card: 'active-b' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      ambiguousCloseTimeoutMs: 60_000,
      onWarn: msg => warnings.push(msg),
      now: () => now,
    });
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeB.resolve,
    });

    // At t=100_000: fences attempting@1 -> ambiguous (updatedAt=100_000), must stay unknown!
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(0);
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'ambiguous',
      attempts: 1,
      updatedAt: 100_000,
    });

    // 1ms before the 60s ambiguity horizon: STILL unknown, NEVER replays closeSession!
    now = 159_999;
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(0);

    // At exactly 60s past ambiguous.updatedAt: settles as bounded refusal with visible warning & notice!
    now = 160_000;
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(input.control.operationId);
    expect(warnings[0]).toContain('effect_entered@1');
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      result: expect.objectContaining({
        status: 'active',
        applied: false,
        error: 'close_ambiguous_timeout',
        noticeText: 'refused:close_ambiguous_timeout',
      }),
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const noticeOutbox = await store.readOutbox(`control_notice_${digest}`);
    expect(noticeOutbox).toBeDefined();
    expect(parseDurableLarkOutboxRecord(noticeOutbox!)).toMatchObject({
      msgType: 'text',
      content: 'refused:close_ambiguous_timeout',
    });
    // Active Session lease must remain held (status stayed active)!
    expect(await store.readSessionLease('om_root::cli_test')).toMatchObject({
      ownerId: 'owner-b',
    });

    await facadeB.stop();
    await store.close();
  });

  it('stays fail-closed for legacy attempting close rows without any fence marker (rolling upgrade) and settles only past ambiguity timeout', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade: facadeA, message: makeAdmissionMessage(), session: initial });

    const input = makeCloseControl('evt_close_legacy_no_fence', now);
    const facadeB = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    let persistedB: Session | undefined = initial;
    let activeB: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const warnings: string[] = [];
    const closeSessionB = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));
    const runtimeB = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facadeB,
      listActiveSessions: () => activeB ? [activeB] : [],
      findActiveSession: () => activeB,
      listPersistedSessions: () => persistedB ? [persistedB] : [],
      getPersistedSession: () => persistedB,
      materializeClosedSession: v => { persistedB = v; return v; },
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      ambiguousCloseTimeoutMs: 30_000,
      onWarn: msg => warnings.push(msg),
      now: () => now,
    });
    const resolved = await runtimeB.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');

    // Simulate an old-binary Owner A that wrote enqueue + begin WITHOUT arming any fence marker.
    const leaseA = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'owner-a',
      leaseDurationMs: 1_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected leaseA');
    await store.enqueueControlOperation({
      lease: leaseA.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: resolved.target.operationPayload,
        createdAt: now,
      },
    });
    await store.beginControlOperationAttempt({
      lease: leaseA.lease,
      operationId: input.control.operationId,
    });
    await facadeA.stop();

    now = 50_000;
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeB.resolve,
    });

    // Absent fence must NOT be treated as before_effect!
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeSessionB).not.toHaveBeenCalled();

    // If readStoreTime fails, bounded timeout must fail closed and NOT settle early.
    const brokenClockStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readStoreTime: async () => { throw new Error('store_clock_unavailable'); },
    }) as DurableCoordinationStore;
    const runtimeBrokenClock = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store: brokenClockStore,
      facade: () => facadeB,
      listActiveSessions: () => activeB ? [activeB] : [],
      findActiveSession: () => activeB,
      listPersistedSessions: () => persistedB ? [persistedB] : [],
      getPersistedSession: () => persistedB,
      materializeClosedSession: v => { persistedB = v; return v; },
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      ambiguousCloseTimeoutMs: 30_000,
      now: () => now,
    });
    const dispatchBrokenClock = createDurableSessionControlDispatch({
      store: brokenClockStore,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeBrokenClock.resolve,
    });
    now = 90_000;
    await expect(dispatchBrokenClock(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeSessionB).not.toHaveBeenCalled();

    // With healthy store clock past the 30s horizon, settles into bounded refusal with fence=absent.
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('fence=absent');

    await facadeB.stop();
    await store.close();
  });

  it('aborts close before calling closeSession when recording effect_entered fails, returning safely to pending', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facade = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: initial });

    let persisted: Session | undefined = initial;
    let active: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const closeSession = vi.fn(async () => {
      persisted = { ...initial, status: 'closed', closedAt: '2026-12-15T00:01:00.000Z' };
      active = undefined;
      return { ok: true as const, outcome: 'closed' as const };
    });

    let failEffectEnteredOnce = true;
    const flakyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      // The production fence commit uses the atomic session-lease conditional
      // write; inject the transient failure at that seam.
      writeAuxiliaryStateConditionalOnLease: async (
        arg: Parameters<SqliteDurableCoordinationStore['writeAuxiliaryStateConditionalOnLease']>[0],
      ) => {
        const val = arg.value as { phase?: string } | undefined;
        if (failEffectEnteredOnce && val?.phase === 'effect_entered') {
          failEffectEnteredOnce = false;
          throw new Error('aux_write_transient_error');
        }
        return store.writeAuxiliaryStateConditionalOnLease(arg);
      },
    }) as DurableCoordinationStore;

    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store: flakyStore,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession: v => { persisted = v; return v; },
      canOperate: () => true,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store: flakyStore,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    const input = makeCloseControl('evt_close_marker_fail', now);

    // Attempt 1 fails to persist effect_entered -> closeSession NOT called -> safe retry back to pending.
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('close effect boundary could not be recorded: aux_write_transient_error');
    expect(closeSession).not.toHaveBeenCalled();
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'pending',
      attempts: 1,
    });

    // Attempt 2 succeeds cleanly.
    now = 2_000;
    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSession).toHaveBeenCalledOnce();
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');

    await facade.stop();
    await store.close();
  });

  it('enforces close effect fence monotonicity and strict fail-closed parsing', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const opId = 'op_monotonic_1';
    const key = 'om_root::cli_test';

    await armDurableCloseBeforeEffect({ store, operationId: opId, sessionKey: key, attempt: 1, ownerId: 'o1', now });
    // Idempotent arm on same attempt succeeds.
    await armDurableCloseBeforeEffect({ store, operationId: opId, sessionKey: key, attempt: 1, ownerId: 'o1', now });
    await markDurableCloseEffectEntered({ store, operationId: opId, sessionKey: key, attempt: 1, ownerId: 'o1', now });
    // Downgrading effect_entered -> before_effect on same attempt MUST fail!
    await expect(armDurableCloseBeforeEffect({
      store, operationId: opId, sessionKey: key, attempt: 1, ownerId: 'o2', now,
    })).rejects.toThrow(/already crossed the side-effect boundary/);
    // Advancing to attempt 2 succeeds, and regressing back to attempt 1 fails.
    await armDurableCloseBeforeEffect({ store, operationId: opId, sessionKey: key, attempt: 2, ownerId: 'o2', now });
    await expect(armDurableCloseBeforeEffect({
      store, operationId: opId, sessionKey: key, attempt: 1, ownerId: 'o1', now,
    })).rejects.toThrow(/already advanced to a newer attempt/);
    await expect(markDurableCloseEffectEntered({
      store, operationId: opId, sessionKey: key, attempt: 1, ownerId: 'o1', now,
    })).rejects.toThrow(/already advanced to a newer attempt/);

    // Strict parser checks (with matching SHA-256 keys so each guard is independently pinned!).
    const validKey = durableSessionControlEffectFenceKey(opId);
    const validRecord = (
      stateKey: string,
      value: unknown,
      updatedAt = 1_000,
    ): DurableAuxiliaryStateRecord => ({
      stateKey,
      revision: 1,
      value: value as DurableJson,
      updatedAt,
    });
    const baseValue = {
      version: 1,
      type: DURABLE_SESSION_CONTROL_EFFECT_FENCE_TYPE,
      operationId: opId,
      sessionKey: key,
      action: 'close',
      attempt: 1,
      phase: 'before_effect',
      updatedAt: 1_000,
    };

    expect(parseDurableCloseEffectFence(validRecord(validKey, baseValue))).toMatchObject({
      operationId: opId,
      sessionKey: key,
      attempt: 1,
      phase: 'before_effect',
    });
    // Empty and whitespace operationId with matching keys must fail non-empty guard.
    for (const invalidOpId of ['', '   ']) {
      expect(parseDurableCloseEffectFence(validRecord(
        durableSessionControlEffectFenceKey(invalidOpId),
        { ...baseValue, operationId: invalidOpId },
      ))).toBeUndefined();
    }
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, sessionKey: '  ' }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(durableSessionControlEffectFenceKey('other'), baseValue))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, version: 2 }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, type: 'wrong' }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, action: 'resume' }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, attempt: 0 }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, attempt: 1.5 }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, phase: 'unknown' }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, { ...baseValue, updatedAt: '1000' }))).toBeUndefined();
    expect(parseDurableCloseEffectFence(validRecord(validKey, baseValue, -1))).toBeUndefined();

    await store.close();
  });

  it('prunes expired session-control-effect fence rows only when their control operation is completed past grace (unified auxiliary GC)', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    const sessionKey = 'om_root::cli_test';
    const lease = await store.acquireSessionLease({ sessionKey, ownerId: 'owner-gc', leaseDurationMs: 60_000 });
    if (lease.kind !== 'acquired') throw new Error('expected lease');

    const completedOp = 'op_gc_completed';
    const ambiguousOp = 'op_gc_ambiguous';
    const missingOp = 'op_gc_missing';

    for (const opId of [completedOp, ambiguousOp]) {
      await store.enqueueControlOperation({
        lease: lease.lease,
        operation: { operationId: opId, sessionKey, payload: { action: 'close' }, createdAt: now },
      });
      await armDurableCloseBeforeEffect({ store, operationId: opId, sessionKey, attempt: 1, ownerId: 'owner-gc', now });
      const begun = await store.beginControlOperationAttempt({ lease: lease.lease, operationId: opId });
      if (begun.kind !== 'applied') throw new Error('expected begun');
      await markDurableCloseEffectEntered({ store, operationId: opId, sessionKey, attempt: 1, ownerId: 'owner-gc', now });
      if (opId === completedOp) {
        await store.completeControlOperationAttempt({ attempt: begun.attempt, result: { status: 'closed' } });
      } else {
        await store.markControlOperationAmbiguous({ attempt: begun.attempt, error: 'stuck' });
      }
    }
    await armDurableCloseBeforeEffect({ store, operationId: missingOp, sessionKey, attempt: 1, ownerId: 'owner-gc', now });
    await store.releaseSessionLease(lease.lease);

    const namespaces = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'session-control-effect');
    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-fence', now: () => now, namespaces });

    // 1ms before 7-day boundary -> all retained.
    now = 1_700_000_000_000 + SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS - 1;
    expect((await gc.sweepOnce()).byNamespace['session-control-effect']).toEqual({
      scanned: 3,
      deleted: 0,
      skippedLive: 3,
      skippedConflict: 0,
      skippedOccupied: 0,
    });

    // At 7-day boundary (+ post-completion grace already satisfied since completed at T0):
    // ONLY completedOp is deleted; ambiguousOp (skippedLive) and missingOp (skippedConflict) stay retained!
    now = 1_700_000_000_000 + SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS + SESSION_CONTROL_EFFECT_FENCE_POST_COMPLETION_GRACE_MS;
    expect((await gc.sweepOnce()).byNamespace['session-control-effect']).toEqual({
      scanned: 3,
      deleted: 1,
      skippedLive: 1,
      skippedConflict: 1,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableSessionControlEffectFenceKey(completedOp))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableSessionControlEffectFenceKey(ambiguousOp))).toBeDefined();
    expect(await store.readAuxiliaryState(durableSessionControlEffectFenceKey(missingOp))).toBeDefined();

    // Validate option bounds.
    expect(() => createDefaultAuxiliaryGcNamespaces({ sessionControlEffectFenceRetentionMs: -1 }))
      .toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ sessionControlEffectFenceRetentionMs: Number.NaN }))
      .toThrow(/non-negative finite/);

    await store.close();
  });

  it('does not prove not_applied from a before_effect fence whose attempt mismatches the ambiguous attempt', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade: facadeA, message: makeAdmissionMessage(), session: initial });

    const input = makeCloseControl('evt_close_attempt_mismatch', now);
    const sessionKey = 'om_root::cli_test';

    const facadeB = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    let persistedB: Session | undefined = initial;
    let activeB: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const warnings: string[] = [];
    const closeSessionB = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));
    const runtimeB = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facadeB,
      listActiveSessions: () => activeB ? [activeB] : [],
      findActiveSession: () => activeB,
      listPersistedSessions: () => persistedB ? [persistedB] : [],
      getPersistedSession: () => persistedB,
      materializeClosedSession: v => { persistedB = v; return v; },
      canOperate: () => true,
      closeSession: closeSessionB,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed-b' }),
      buildActiveCard: () => JSON.stringify({ card: 'active-b' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      ambiguousCloseTimeoutMs: 60_000,
      onWarn: msg => warnings.push(msg),
      now: () => now,
    });
    const resolved = await runtimeB.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');

    // Seed a divergence: attempt 1 arms before_effect@1, is safely retried to
    // pending, then attempt 2 is begun and fenced ambiguous WITHOUT a matching
    // fence@2. The only fence row still says attempt 1.
    const seedLease = await store.acquireSessionLease({
      sessionKey,
      ownerId: 'owner-a',
      leaseDurationMs: 1_000,
    });
    if (seedLease.kind !== 'acquired') throw new Error('expected seed lease');
    await store.enqueueControlOperation({
      lease: seedLease.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey,
        payload: resolved.target.operationPayload,
        createdAt: now,
      },
    });
    const begun1 = await store.beginControlOperationAttempt({
      lease: seedLease.lease,
      operationId: input.control.operationId,
    });
    if (begun1.kind !== 'applied') throw new Error('expected begun1');
    await armDurableCloseBeforeEffect({
      store, operationId: input.control.operationId, sessionKey, attempt: 1, ownerId: 'owner-a', now,
    });
    await store.retryControlOperationAttempt({ attempt: begun1.attempt, error: 'safe retry' });
    const begun2 = await store.beginControlOperationAttempt({
      lease: seedLease.lease,
      operationId: input.control.operationId,
    });
    if (begun2.kind !== 'applied') throw new Error('expected begun2');
    const ambiguous2 = await store.markControlOperationAmbiguous({
      attempt: begun2.attempt,
      error: 'divergent fence generation',
    });
    if (ambiguous2.kind !== 'applied') throw new Error('expected ambiguous2');
    await facadeA.stop();

    now = 20_000;
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facadeB.ownerId,
      resolve: runtimeB.resolve,
    });

    // Within the horizon the mismatched fence must NOT prove not_applied.
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(0);
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'ambiguous',
      attempts: 2,
    });

    // Past the horizon it settles as the bounded refusal, tagging the stale fence.
    now = 70_000;
    await expect(dispatchB(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSessionB).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('before_effect@1');
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      result: expect.objectContaining({ status: 'active', applied: false, error: 'close_ambiguous_timeout' }),
    });

    await facadeB.stop();
    await store.close();
  });

  it('anchors an active close refusal on the canonical snapshot when the local owned row is absent', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facade = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: initial });

    // A live in-memory session exists, but this replica has no owned local row
    // (commit-only replay / takeover shape). getPersistedSession stays undefined.
    const active: DaemonSession = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const closeSession = vi.fn(async () => ({
      ok: false as const,
      error: 'worker_close_result_timeout',
    }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => [active],
      findActiveSession: () => active,
      listPersistedSessions: () => [],
      getPersistedSession: () => undefined,
      materializeClosedSession: v => v,
      canOperate: () => true,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    const input = makeCloseControl('evt_close_missing_local_row', now);

    await expect(dispatch(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(closeSession).toHaveBeenCalledOnce();
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const noticeOutbox = await store.readOutbox(`control_notice_${digest}`);
    expect(noticeOutbox).toBeDefined();
    expect(parseDurableLarkOutboxRecord(noticeOutbox!)).toMatchObject({
      msgType: 'text',
      content: 'refused:worker_close_result_timeout',
    });

    await facade.stop();
    await store.close();
  });

  it('treats a stale timeout refusal replay as superseded no-op once a newer close closed canonical', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facade = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: initial });

    let persisted: Session | undefined = initial;
    let active: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const closeSession = vi.fn(async () => {
      persisted = { ...initial, status: 'closed', closedAt: '2026-12-15T00:05:00.000Z' };
      active = undefined;
      return { ok: true as const, outcome: 'closed' as const };
    });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession: v => { persisted = v; return v; },
      canOperate: () => true,
      closeSession,
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      ambiguousCloseTimeoutMs: 60_000,
      now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });

    // op1: effect_entered crash shape -> bounded timeout refusal settles active/false.
    const op1 = makeCloseControl('evt_stale_timeout_op1', now);
    const resolved1 = await runtime.resolve(op1.control, {
      claim: op1.claim,
      signal: new AbortController().signal,
    });
    if (resolved1.kind !== 'target') throw new Error('expected target');
    const lease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test', ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: lease.lease,
      operation: {
        operationId: op1.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: resolved1.target.operationPayload,
        createdAt: now,
      },
    });
    await armDurableCloseBeforeEffect({
      store, operationId: op1.control.operationId, sessionKey: 'om_root::cli_test',
      attempt: 1, ownerId: 'owner-b', now,
    });
    const begun = await store.beginControlOperationAttempt({
      lease: lease.lease, operationId: op1.control.operationId,
    });
    if (begun.kind !== 'applied') throw new Error('expected begun');
    await markDurableCloseEffectEntered({
      store, operationId: op1.control.operationId, sessionKey: 'om_root::cli_test',
      attempt: 1, ownerId: 'owner-b', now,
    });
    await store.markControlOperationAmbiguous({ attempt: begun.attempt, error: 'crash' });
    await store.releaseSessionLease(lease.lease);

    now = 61_000;
    await expect(dispatch(op1.control, {
      claim: op1.claim, signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('active');

    // op2: user retries close and the canonical Session advances to closed.
    now = 62_000;
    const op2 = makeCloseControl('evt_stale_timeout_op2', now);
    await expect(dispatch(op2.control, {
      claim: op2.claim, signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');

    // op1's claim is redelivered (completion lost after its first settle): it must
    // converge as a superseded no-op instead of throwing and poisoning the FIFO.
    now = 67_000;
    await expect(dispatch(op1.control, {
      claim: op1.claim, signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(canonicalPrimarySession(await store.readSession('om_root::cli_test'))?.status).toBe('closed');
    // The superseded replay must release the Session lease it acquired so a
    // later takeover is not blocked until the TTL (Kimi P2-3).
    expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
    const op1Record = await store.readControlOperation(op1.control.operationId);
    expect(op1Record?.state).toBe('completed');
    const digest1 = createHash('sha256').update(op1.control.operationId).digest('hex');
    const noticeRows = (store as unknown as {
      db: { prepare: (sql: string) => { get: (...a: unknown[]) => { c: number } } };
    }).db.prepare('SELECT COUNT(*) AS c FROM durable_outbox WHERE message_id = ?')
      .get(`control_notice_${digest1}`);
    expect(noticeRows.c).toBe(1);

    await facade.stop();
    await store.close();
  });

  it('still settles the bounded timeout with its notice when the active card builder throws', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facade = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: initial });

    let persisted: Session | undefined = initial;
    let active: DaemonSession | undefined = {
      session: initial,
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      streamCardId: 'om_card',
    } as DaemonSession;
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test',
      privateCard: false,
      store,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [],
      findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [],
      getPersistedSession: () => persisted,
      materializeClosedSession: v => { persisted = v; return v; },
      canOperate: () => true,
      closeSession: async () => ({ ok: true as const, outcome: 'closed' as const }),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => { throw new Error('active_card_serializer_boom'); },
      closeResidualText: () => 'residual',
      closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err,
      ambiguousCloseTimeoutMs: 60_000,
      now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: facade.ownerId,
      resolve: runtime.resolve,
    });
    const input = makeCloseControl('evt_timeout_card_throw', now);
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim,
      signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');
    const lease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test', ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: lease.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: resolved.target.operationPayload,
        createdAt: now,
      },
    });
    await armDurableCloseBeforeEffect({
      store, operationId: input.control.operationId, sessionKey: 'om_root::cli_test',
      attempt: 1, ownerId: 'owner-b', now,
    });
    const begun = await store.beginControlOperationAttempt({
      lease: lease.lease, operationId: input.control.operationId,
    });
    if (begun.kind !== 'applied') throw new Error('expected begun');
    await markDurableCloseEffectEntered({
      store, operationId: input.control.operationId, sessionKey: 'om_root::cli_test',
      attempt: 1, ownerId: 'owner-b', now,
    });
    await store.markControlOperationAmbiguous({ attempt: begun.attempt, error: 'crash' });
    await store.releaseSessionLease(lease.lease);

    now = 61_000;
    await expect(dispatch(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      result: expect.objectContaining({ status: 'active', applied: false, error: 'close_ambiguous_timeout' }),
    });
    const digest = createHash('sha256').update(input.control.operationId).digest('hex');
    const notice = await store.readOutbox(`control_notice_${digest}`);
    expect(notice).toBeDefined();
    expect(parseDurableLarkOutboxRecord(notice!)).toMatchObject({ content: 'refused:close_ambiguous_timeout' });

    await facade.stop();
    await store.close();
  });

  it('rejects a stale zombie attempt fence write after the Session lease was taken over (P2-1)', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const sessionKey = 'om_root::cli_test';

    const leaseA = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-a', leaseDurationMs: 60_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected leaseA');
    await armDurableCloseBeforeEffect({
      store, operationId: 'op_zombie', sessionKey, attempt: 1,
      ownerId: 'owner-a', leaseEpoch: leaseA.lease.epoch, now,
    });
    // A's lease expires and B takes over with a new epoch.
    await store.releaseSessionLease(leaseA.lease);
    now = 5_000;
    const leaseB = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (leaseB.kind !== 'acquired') throw new Error('expected leaseB');
    expect(leaseB.lease.epoch).not.toBe(leaseA.lease.epoch);

    // The zombie A resumes with its stale exact attempt token: it must not be
    // able to upgrade the fence to effect_entered (which would let it close).
    await expect(markDurableCloseEffectEntered({
      store, operationId: 'op_zombie', sessionKey, attempt: 1,
      ownerId: 'owner-a', leaseEpoch: leaseA.lease.epoch, now,
    })).rejects.toThrow(/lease is no longer current/);

    const fence = await readDurableCloseEffectFence(store, {
      operationId: 'op_zombie', sessionKey,
    });
    expect(fence).toMatchObject({ kind: 'present', fence: { phase: 'before_effect', attempt: 1 } });

    await store.close();
  });

  it('does not prove not_applied when the fence identity differs from the fenced attempt owner/epoch (P2-2)', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facadeA = createDurableSessionFacade({ store, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade: facadeA, message: makeAdmissionMessage(), session: initial });
    const sessionKey = 'om_root::cli_test';

    let persisted: Session | undefined = initial;
    let active: DaemonSession | undefined = {
      session: initial, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card',
    } as DaemonSession;
    const closeC = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));
    const facadeC = createDurableSessionFacade({ store, ownerId: 'owner-c' });
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facadeC,
      listActiveSessions: () => active ? [active] : [], findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: v => { persisted = v; return v; },
      canOperate: () => true, closeSession: closeC, resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual', closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err, ambiguousCloseTimeoutMs: 60_000, now: () => now,
    });
    const input = makeCloseControl('evt_p22_identity', now);
    const opId = input.control.operationId;
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');

    // New replica A armed before_effect@1 under its own lease generation, then
    // crashed before begin.
    const leaseA = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-a', leaseDurationMs: 60_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected leaseA');
    await armDurableCloseBeforeEffect({
      store, operationId: opId, sessionKey, attempt: 1,
      ownerId: 'owner-a', leaseEpoch: leaseA.lease.epoch, now,
    });
    await store.releaseSessionLease(leaseA.lease);

    // Legacy B begins the SAME attempt number 1 under a different owner/epoch,
    // closes without writing effect_entered, and crashes before settling.
    now = 5_000;
    const leaseB = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (leaseB.kind !== 'acquired') throw new Error('expected leaseB');
    await store.enqueueControlOperation({
      lease: leaseB.lease,
      operation: { operationId: opId, sessionKey, payload: resolved.target.operationPayload, createdAt: now },
    });
    const begunB = await store.beginControlOperationAttempt({ lease: leaseB.lease, operationId: opId });
    if (begunB.kind !== 'applied') throw new Error('expected begunB');
    await store.releaseSessionLease(leaseB.lease);
    await facadeA.stop();

    // C takes over and reconciles within the horizon: identity mismatch must NOT
    // reopen as not_applied (which would replay close).
    now = 6_000;
    const dispatch = createDurableSessionControlDispatch({
      store, sessionOwnerId: 'owner-c', resolve: runtime.resolve,
    });
    await expect(dispatch(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeC).not.toHaveBeenCalled();
    expect(await store.readControlOperation(opId)).toMatchObject({ state: 'ambiguous', attempts: 1 });

    await facadeC.stop();
    await store.close();
  });

  it('still reaches the bounded timeout when the closed-card builder throws during reconcile (#4)', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facade = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: initial });

    let persisted: Session | undefined = initial;
    let active: DaemonSession | undefined = {
      session: initial, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card',
    } as DaemonSession;
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => active ? [active] : [], findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: v => { persisted = v; return v; },
      canOperate: () => true,
      closeSession: async () => ({ ok: true as const, outcome: 'closed' as const }),
      resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => { throw new Error('closed_card_serializer_boom'); },
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual', closeRefusedText: err => `refused:${err}`,
      resumeRefusedText: err => err, ambiguousCloseTimeoutMs: 60_000, now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store, sessionOwnerId: facade.ownerId, resolve: runtime.resolve,
    });
    const input = makeCloseControl('evt_closed_card_throw', now);
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');
    const lease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test', ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: lease.lease,
      operation: { operationId: input.control.operationId, sessionKey: 'om_root::cli_test', payload: resolved.target.operationPayload, createdAt: now },
    });
    await armDurableCloseBeforeEffect({
      store, operationId: input.control.operationId, sessionKey: 'om_root::cli_test',
      attempt: 1, ownerId: 'owner-b', leaseEpoch: lease.lease.epoch, now,
    });
    const begun = await store.beginControlOperationAttempt({ lease: lease.lease, operationId: input.control.operationId });
    if (begun.kind !== 'applied') throw new Error('expected begun');
    await markDurableCloseEffectEntered({
      store, operationId: input.control.operationId, sessionKey: 'om_root::cli_test',
      attempt: 1, ownerId: 'owner-b', leaseEpoch: lease.lease.epoch, now,
    });
    await store.markControlOperationAmbiguous({ attempt: begun.attempt, error: 'crash' });
    await store.releaseSessionLease(lease.lease);

    now = 61_000;
    await expect(dispatch(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      result: expect.objectContaining({ status: 'active', applied: false, error: 'close_ambiguous_timeout' }),
    });

    await facade.stop();
    await store.close();
  });

  it('commits a fence only when the Session lease is still current, atomically (TOCTOU P2-1)', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const sessionKey = 'om_root::cli_test';
    const stateKey = 'auxiliary::session-control-effect::toctou';

    const leaseA = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-a', leaseDurationMs: 60_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected leaseA');
    const tokenA = { sessionKey, ownerId: 'owner-a', epoch: leaseA.lease.epoch, leaseUntil: 0 };
    const first = await store.writeAuxiliaryStateConditionalOnLease!({
      lease: tokenA, stateKey, expectedRevision: null, value: { v: 1 },
    });
    expect(first.kind).toBe('written');

    // A's lease expires and B takes the generation. A's delayed commit must be
    // rejected inside the same transaction and must not overwrite the row.
    await store.releaseSessionLease(leaseA.lease);
    now = 5_000;
    const leaseB = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (leaseB.kind !== 'acquired') throw new Error('expected leaseB');
    const stale = await store.writeAuxiliaryStateConditionalOnLease!({
      lease: tokenA, stateKey, expectedRevision: first.kind === 'written' ? first.record.revision : null,
      value: { v: 2 },
    });
    expect(stale.kind).toBe('stale_lease');
    const row = await store.readAuxiliaryState(stateKey);
    expect(row?.value).toMatchObject({ v: 1 });

    // B's own current generation commits.
    const current = { sessionKey, ownerId: 'owner-b', epoch: leaseB.lease.epoch, leaseUntil: 0 };
    const ok = await store.writeAuxiliaryStateConditionalOnLease!({
      lease: current, stateKey, expectedRevision: first.kind === 'written' ? first.record.revision : null,
      value: { v: 3 },
    });
    expect(ok.kind).toBe('written');
    expect(await store.readAuxiliaryState(stateKey)).toMatchObject({ value: { v: 3 } });

    await store.close();
  });

  it('does not strand prepare when the store lacks readSessionLease/atomic capability (external provider P2-2)', async () => {
    let now = 1_000;
    const real = createStore(() => now);
    // Mask the capability methods as an old external provider would.
    const masked = Object.create(Object.getPrototypeOf(real)) as SqliteDurableCoordinationStore;
    Object.assign(masked, real);
    (masked as { writeAuxiliaryStateConditionalOnLease?: unknown }).writeAuxiliaryStateConditionalOnLease = undefined;
    (masked as { readSessionLease?: unknown }).readSessionLease = undefined;

    await armDurableCloseBeforeEffect({
      store: masked as unknown as DurableCoordinationStore,
      operationId: 'op_legacy_cap', sessionKey: 'om_root::cli_test', attempt: 1,
      ownerId: 'owner-a', leaseEpoch: 1, now,
    });
    await markDurableCloseEffectEntered({
      store: masked as unknown as DurableCoordinationStore,
      operationId: 'op_legacy_cap', sessionKey: 'om_root::cli_test', attempt: 1,
      ownerId: 'owner-a', leaseEpoch: 1, now,
    });
    const fence = await readDurableCloseEffectFence(real, {
      operationId: 'op_legacy_cap', sessionKey: 'om_root::cli_test',
    });
    expect(fence).toMatchObject({ kind: 'present', fence: { phase: 'effect_entered', attempt: 1 } });
    // A non-atomic fallback row must stay unproven: no attempt identity, so
    // reconcile can never use it as a safe not_applied reopen proof.
    expect(fence && fence.kind === 'present' ? fence.fence.attemptOwnerId : 'missing').toBeUndefined();
    expect(fence && fence.kind === 'present' ? fence.fence.attemptEpoch : 'missing').toBeUndefined();

    await real.close();
  });

  it('never reopens a non-atomic fallback fence as not_applied even when the attempt matches (round-4 double-close)', async () => {
    let now = 1_000;
    const real = createStore(() => now);
    // Legacy external provider: no atomic conditional write, no readSessionLease.
    const store = Object.create(Object.getPrototypeOf(real)) as SqliteDurableCoordinationStore;
    Object.assign(store, real);
    (store as { writeAuxiliaryStateConditionalOnLease?: unknown }).writeAuxiliaryStateConditionalOnLease = undefined;
    (store as { readSessionLease?: unknown }).readSessionLease = undefined;
    const facade = createDurableSessionFacade({ store: real, ownerId: 'owner-a' });
    const initial = makeSession();
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: initial });
    await facade.stop();
    const sessionKey = 'om_root::cli_test';

    let persisted: Session | undefined = initial;
    let active: DaemonSession | undefined = {
      session: initial, larkAppId: 'cli_test', chatId: 'oc_chat', streamCardId: 'om_card',
    } as DaemonSession;
    const closeC = vi.fn(async () => ({ ok: true as const, outcome: 'closed' as const }));
    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store: store as unknown as DurableCoordinationStore,
      facade: () => facade,
      listActiveSessions: () => active ? [active] : [], findActiveSession: () => active,
      listPersistedSessions: () => persisted ? [persisted] : [], getPersistedSession: () => persisted,
      materializeClosedSession: v => { persisted = v; return v; },
      canOperate: () => true, closeSession: closeC, resumeSession: async () => ({ ok: false, error: 'not_closed' }),
      buildClosedCard: () => JSON.stringify({ card: 'closed' }),
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual', closeRefusedText: e => `refused:${e}`,
      resumeRefusedText: e => e, ambiguousCloseTimeoutMs: 60_000, now: () => now,
    });
    const input = makeCloseControl('evt_fallback_unproven', now);
    const opId = input.control.operationId;
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');

    // A arms via the non-atomic fallback (identity omitted) and begins attempt 1.
    const leaseA = await real.acquireSessionLease({
      sessionKey, ownerId: 'owner-a', leaseDurationMs: 1000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected leaseA');
    await armDurableCloseBeforeEffect({
      store: store as unknown as DurableCoordinationStore, operationId: opId, sessionKey,
      attempt: 1, ownerId: 'owner-a', leaseEpoch: leaseA.lease.epoch, now,
    });
    await real.enqueueControlOperation({
      lease: leaseA.lease,
      operation: { operationId: opId, sessionKey, payload: resolved.target.operationPayload, createdAt: now },
    });
    const begunA = await real.beginControlOperationAttempt({ lease: leaseA.lease, operationId: opId });
    if (begunA.kind !== 'applied') throw new Error('expected begunA');

    // A expires; B takes over and reconciles the fenced attempt.
    now = 5_000;
    const leaseB = await real.acquireSessionLease({
      sessionKey, ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (leaseB.kind !== 'acquired') throw new Error('expected leaseB');
    await real.releaseSessionLease(leaseB.lease);

    now = 6_000;
    const dispatch = createDurableSessionControlDispatch({
      store: store as unknown as DurableCoordinationStore, sessionOwnerId: 'owner-c', resolve: runtime.resolve,
    });
    // Must stay unknown (not the not_applied reopen) because the fallback fence
    // carries no provable identity.
    await expect(dispatch(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    })).rejects.toThrow('backend cannot yet prove the lifecycle outcome');
    expect(closeC).not.toHaveBeenCalled();
    expect(await real.readControlOperation(opId)).toMatchObject({ state: 'ambiguous', attempts: 1 });

    await real.close();
  });

  it('rebinds a same-phase fence to the new attempt generation on takeover (P2-3)', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const sessionKey = 'om_root::cli_test';
    const opId = 'op_rebind';

    const leaseA = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-a', leaseDurationMs: 60_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected leaseA');
    await armDurableCloseBeforeEffect({
      store, operationId: opId, sessionKey, attempt: 1,
      ownerId: 'owner-a', leaseEpoch: leaseA.lease.epoch, now,
    });
    await store.releaseSessionLease(leaseA.lease);

    now = 5_000;
    const leaseB = await store.acquireSessionLease({
      sessionKey, ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (leaseB.kind !== 'acquired') throw new Error('expected leaseB');
    // B re-arms the same attempt number/phase after A crashed before begin.
    await armDurableCloseBeforeEffect({
      store, operationId: opId, sessionKey, attempt: 1,
      ownerId: 'owner-b', leaseEpoch: leaseB.lease.epoch, now,
    });
    const fence = await readDurableCloseEffectFence(store, { operationId: opId, sessionKey });
    expect(fence).toMatchObject({
      kind: 'present',
      fence: { phase: 'before_effect', attempt: 1, attemptOwnerId: 'owner-b', attemptEpoch: leaseB.lease.epoch },
    });

    await store.close();
  });

  it('does not swallow closed-card build failures for resume reconciliation (catch scoped to close)', async () => {
    let now = 1_000;
    const store = createStore(() => now);
    const facade = createDurableSessionFacade({ store, ownerId: 'owner-b' });
    // Resume only reaches reconciliation for a closed canonical Session.
    const closedSession = makeSession({ status: 'closed' });
    await admitDurableLarkSession({ facade, message: makeAdmissionMessage(), session: closedSession });

    const runtime = createDurableLarkSessionControlRuntime({
      larkAppId: 'cli_test', privateCard: false, store, facade: () => facade,
      listActiveSessions: () => [], findActiveSession: () => undefined,
      listPersistedSessions: () => [closedSession], getPersistedSession: () => closedSession,
      materializeClosedSession: v => v, canOperate: () => true,
      closeSession: async () => ({ ok: true as const, outcome: 'closed' as const }),
      resumeSession: async () => ({ ok: true as const }),
      // The global reconcile catch must NOT cover resume: this must propagate.
      buildClosedCard: () => { throw new Error('resume_card_serializer_boom'); },
      buildActiveCard: () => JSON.stringify({ card: 'active' }),
      closeResidualText: () => 'residual', closeRefusedText: e => e, resumeRefusedText: e => e,
      now: () => now,
    });
    const dispatch = createDurableSessionControlDispatch({
      store, sessionOwnerId: facade.ownerId, resolve: runtime.resolve,
    });
    const input = makeResumeControl('evt_resume_card_throw', now);
    const resolved = await runtime.resolve(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    });
    if (resolved.kind !== 'target') throw new Error('expected target');
    const lease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test', ownerId: 'owner-b', leaseDurationMs: 60_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: lease.lease,
      operation: { operationId: input.control.operationId, sessionKey: 'om_root::cli_test', payload: resolved.target.operationPayload, createdAt: now },
    });
    const begun = await store.beginControlOperationAttempt({ lease: lease.lease, operationId: input.control.operationId });
    if (begun.kind !== 'applied') throw new Error('expected begun');
    await store.markControlOperationAmbiguous({ attempt: begun.attempt, error: 'crash' });
    await store.releaseSessionLease(lease.lease);

    // Resume reconciliation keeps the fail-and-retry behavior; it must not settle
    // a card-less completed closed result under the close-only tolerance.
    await expect(dispatch(input.control, {
      claim: input.claim, signal: new AbortController().signal,
    })).rejects.toThrow('resume_card_serializer_boom');

    await facade.stop();
    await store.close();
  });
});
