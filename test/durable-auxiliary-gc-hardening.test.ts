import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DurableAuxiliaryStateRecord,
  DurableControlOperationRecord,
  DurableCoordinationStore,
  DurableInboxStatus,
  DurableJson,
  SessionLease,
} from '../src/services/durable-coordination.js';
import {
  createDefaultAuxiliaryGcNamespaces,
  createDurableAuxiliaryGc,
  DASHBOARD_SESSION_OUTBOX_GC_PREFIX,
  DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS,
  DASHBOARD_SESSION_TOK_GC_PREFIX,
  DURABLE_AUXILIARY_GC_CURSOR_KEY,
  DURABLE_AUXILIARY_GC_CURSOR_TYPE,
  INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS,
  INBOX_ADMISSION_EVIDENCE_RETENTION_MS,
  SESSION_CONTROL_EFFECT_FENCE_POST_COMPLETION_GRACE_MS,
  SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS,
  startDurableAuxiliaryGcRuntime,
  TERMINAL_ROUTE_GC_PREFIX,
  TERMINAL_ROUTE_RETENTION_GRACE_MS,
  type DurableAuxiliaryGcNamespacePolicy,
} from '../src/services/durable-auxiliary-gc.js';
import { durableDashboardSessionOutboxKey } from '../src/services/durable-dashboard-session.js';
import {
  durableInboxAdmissionEvidenceStateKey,
  recordDurableInboxWorkerAccepted,
} from '../src/services/durable-inbox-admission-evidence.js';
import {
  armDurableCloseBeforeEffect,
  durableSessionControlEffectFenceKey,
} from '../src/services/durable-session-control-effect-fence.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];

afterEach(() => {
  while (activeStores.length > 0) activeStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createStore(storeNow: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-aux-gc-hardening-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: storeNow });
  activeStores.push(store);
  return store;
}

async function seedAux(
  store: DurableCoordinationStore,
  stateKey: string,
  value: DurableJson,
): Promise<DurableAuxiliaryStateRecord> {
  const lease = await store.acquireSessionLease({
    sessionKey: stateKey,
    ownerId: 'hardening-seeder',
    leaseDurationMs: 10_000,
  });
  if (lease.kind !== 'acquired') throw new Error(`failed to lease ${stateKey}`);
  try {
    const existing = await store.readAuxiliaryState(stateKey);
    const written = await store.writeAuxiliaryState({
      lease: lease.lease,
      expectedRevision: existing?.revision ?? null,
      value,
    });
    if (written.kind !== 'written') throw new Error(`failed to write ${stateKey}: ${written.kind}`);
    return written.record;
  } finally {
    await store.releaseSessionLease(lease.lease);
  }
}

const VALID_TOKEN_HASH = 'f'.repeat(43);

function validTerminalRoute(sessionId: string, expiresAt: number): DurableJson {
  return {
    version: 1,
    type: 'botmux.terminal-route',
    larkAppId: 'cli_test',
    sessionId,
    ownerInstanceId: 'replica-a',
    host: '127.0.0.1',
    port: 18080,
    expiresAt,
  };
}

function validDashboardTok(expiresAt: number, tokenHash = VALID_TOKEN_HASH): DurableJson {
  return {
    version: 1,
    type: 'botmux.dashboard-session',
    tokenHash,
    authSessionId: 'sid-hardening-0001',
    userId: 'ou_user_1',
    issuedAt: expiresAt - 60_000,
    expiresAt,
    status: 'revoked',
  };
}

function makeSimpleNamespace(name: string, prefix: string): DurableAuxiliaryGcNamespacePolicy {
  return {
    name,
    prefix,
    retentionGraceMs: 0,
    corruptRetentionMs: 0,
    isExpired: (rec, now) => {
      const expiresAt = (rec.value as { expiresAt?: unknown } | null)?.expiresAt;
      return typeof expiresAt === 'number' && Number.isFinite(now) && expiresAt <= now;
    },
  };
}

function wrapStore(
  base: SqliteDurableCoordinationStore,
  overrides: Partial<DurableCoordinationStore> & Record<string, unknown>,
): DurableCoordinationStore {
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, overrides) as DurableCoordinationStore;
}

describe('durable auxiliary GC hardening: clock-skew & cluster lease renewal', () => {
  it('renews cluster lease on elapsed local time under a slow worker clock and aborts immediately when another replica takes over', async () => {
    let storeClock = 1_750_000_000_000;
    // Worker clock lags store clock by 25 seconds (nearly the entire 30s lease TTL).
    let workerClock = storeClock - 25_000;
    const store = createStore(() => storeClock);

    const k1 = `${TERMINAL_ROUTE_GC_PREFIX}slow-clock-1`;
    const k2 = `${TERMINAL_ROUTE_GC_PREFIX}slow-clock-2`;
    await seedAux(store, k1, validTerminalRoute('slow-clock-1', storeClock - 20 * 60_000));
    await seedAux(store, k2, validTerminalRoute('slow-clock-2', storeClock - 20 * 60_000));

    // Phase 1: worker clock is 25s behind; advance both clocks by 16s mid-sweep.
    // `workerClock` is still below `leaseUntil - 15_000`, yet elapsed local time >= 15s
    // MUST still trigger cluster lease renewal!
    let renewCalls = 0;
    let listCalls = 0;
    const renewingStore = wrapStore(store, {
      renewSessionLease: async input => {
        renewCalls += 1;
        return store.renewSessionLease(input);
      },
      listAuxiliaryStates: async input => {
        listCalls += 1;
        if (listCalls === 1) {
          storeClock += 16_000;
          workerClock += 16_000;
        }
        return store.listAuxiliaryStates(input);
      },
    });
    const terminalOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'terminal-route');
    const gcKeepAlive = createDurableAuxiliaryGc({
      store: renewingStore,
      ownerId: 'gc-slow-keepalive',
      now: () => workerClock,
      namespaces: terminalOnly,
      gcLeaseDurationMs: 30_000,
    });
    const keepAliveRes = await gcKeepAlive.sweepOnce();
    expect(keepAliveRes.skippedReason).toBeUndefined();
    expect(renewCalls).toBeGreaterThanOrEqual(1);
    expect(keepAliveRes.deleted).toBe(2);

    // Phase 2: worker clock lags by 40s; during a 31s stall, store lease expires
    // and replica B takes over. Even though workerClock is STILL far below
    // `activeGcLease.leaseUntil - 15_000`, elapsed local time (31s >= 15s) forces
    // renewal, detects `stale`, aborts with `lease_lost`, and does NOT touch keys or cursor!
    workerClock = storeClock - 40_000;
    const k3 = `${TERMINAL_ROUTE_GC_PREFIX}slow-takeover-a`;
    const k4 = `${TERMINAL_ROUTE_GC_PREFIX}slow-takeover-b`;
    await seedAux(store, k3, validTerminalRoute('slow-takeover-a', storeClock - 20 * 60_000));
    await seedAux(store, k4, validTerminalRoute('slow-takeover-b', storeClock - 20 * 60_000));

    let enteredList!: () => void;
    const listEntered = new Promise<void>(resolve => { enteredList = resolve; });
    let releaseList!: () => void;
    const listGate = new Promise<void>(resolve => { releaseList = resolve; });
    let slowTakeoverRenewals = 0;
    let blockedOnce = false;
    let staleKeyAcquires = 0;

    const takeoverStore = wrapStore(store, {
      renewSessionLease: async input => {
        slowTakeoverRenewals += 1;
        return store.renewSessionLease(input);
      },
      acquireSessionLease: async input => {
        if (input.ownerId === 'gc-slow-stale' && input.sessionKey.startsWith(TERMINAL_ROUTE_GC_PREFIX)) {
          staleKeyAcquires += 1;
        }
        return store.acquireSessionLease(input);
      },
      listAuxiliaryStates: async input => {
        const snapshot = await store.listAuxiliaryStates(input);
        if (!blockedOnce) {
          blockedOnce = true;
          enteredList();
          await listGate;
        }
        return snapshot;
      },
    });

    const gcStale = createDurableAuxiliaryGc({
      store: takeoverStore,
      ownerId: 'gc-slow-stale',
      now: () => workerClock,
      namespaces: terminalOnly,
      gcLeaseDurationMs: 30_000,
    });
    const staleSweep = gcStale.sweepOnce();
    await listEntered;

    // Advance 31s so store lease expires while workerClock is STILL 9s below original leaseUntil - 15s.
    storeClock += 31_000;
    workerClock += 31_000;

    // Replica B legitimately acquires cluster lease and leaves k4 intact (maxDeletesPerPass=1).
    const gcB = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-healthy-b',
      now: () => storeClock,
      namespaces: terminalOnly,
    });
    const resB = await gcB.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 1, maxPagesPerNamespace: 1 });
    expect(resB.deleted).toBe(1);
    expect(await store.readAuxiliaryState(k3)).toBeUndefined();
    expect(await store.readAuxiliaryState(k4)).toBeDefined();

    releaseList();
    const resA = await staleSweep;
    expect(slowTakeoverRenewals).toBeGreaterThanOrEqual(1);
    expect(resA.skippedReason).toBe('lease_lost');
    expect(resA.deleted).toBe(0);
    expect(staleKeyAcquires).toBe(0);
    expect(await store.readAuxiliaryState(k4)).toBeDefined();
  });

  it('forces cluster lease renewal when the local wall clock jumps backward (NTP step)', async () => {
    let storeClock = 1_750_000_000_000;
    let workerClock = storeClock;
    const store = createStore(() => storeClock);
    const key = `${TERMINAL_ROUTE_GC_PREFIX}ntp-rollback`;
    await seedAux(store, key, validTerminalRoute('ntp-rollback', storeClock - 20 * 60_000));

    let renewCalls = 0;
    let stepped = false;
    const ntpStore = wrapStore(store, {
      renewSessionLease: async input => {
        renewCalls += 1;
        return store.renewSessionLease(input);
      },
      listAuxiliaryStates: async input => {
        if (!stepped) {
          stepped = true;
          // NTP steps local wall clock backward by 5s during the list RPC.
          workerClock -= 5_000;
        }
        return store.listAuxiliaryStates(input);
      },
    });
    const terminalOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'terminal-route');
    const gc = createDurableAuxiliaryGc({
      store: ntpStore,
      ownerId: 'gc-ntp',
      now: () => workerClock,
      namespaces: terminalOnly,
      gcLeaseDurationMs: 30_000,
    });
    const res = await gc.sweepOnce();
    expect(res.skippedReason).toBeUndefined();
    expect(renewCalls).toBeGreaterThanOrEqual(1);
    expect(res.deleted).toBe(1);
  });

  it('prevents a fast local clock from pruning live/grace records both with readStoreTime and with lease-anchored fallback', async () => {
    const storeClock = 1_750_000_000_000;
    // Worker clock runs 30 minutes ahead of authoritative store time!
    const fastWorkerClock = storeClock + 30 * 60_000;

    // Scenario A: store provides readStoreTime().
    {
      const store = createStore(() => storeClock);
      const liveRouteKey = `${TERMINAL_ROUTE_GC_PREFIX}fast-live-route`;
      const expiredRouteKey = `${TERMINAL_ROUTE_GC_PREFIX}fast-expired-route`;
      const graceTokKey = `${DASHBOARD_SESSION_TOK_GC_PREFIX}${VALID_TOKEN_HASH}`;
      await seedAux(store, liveRouteKey, validTerminalRoute('fast-live-route', storeClock + 5 * 60_000));
      await seedAux(
        store,
        expiredRouteKey,
        validTerminalRoute('fast-expired-route', storeClock - TERMINAL_ROUTE_RETENTION_GRACE_MS - 60_000),
      );
      await seedAux(store, graceTokKey, validDashboardTok(storeClock - 5 * 60_000));

      const gc = createDurableAuxiliaryGc({
        store,
        ownerId: 'gc-fast-store-time',
        now: () => fastWorkerClock,
      });
      const res = await gc.sweepOnce();
      expect(res.deleted).toBe(1);
      expect(await store.readAuxiliaryState(expiredRouteKey)).toBeUndefined();
      expect(await store.readAuxiliaryState(liveRouteKey)).toBeDefined();
      expect(await store.readAuxiliaryState(graceTokKey)).toBeDefined();
    }

    // Scenario B: legacy store WITHOUT readStoreTime() -> anchored by leaseUntil lower bound!
    {
      const baseStore = createStore(() => storeClock);
      const legacyStore = wrapStore(baseStore, { readStoreTime: undefined });
      const liveRouteKey = `${TERMINAL_ROUTE_GC_PREFIX}legacy-fast-live`;
      const expiredRouteKey = `${TERMINAL_ROUTE_GC_PREFIX}legacy-fast-expired`;
      const graceTokKey = `${DASHBOARD_SESSION_TOK_GC_PREFIX}${VALID_TOKEN_HASH}`;
      await seedAux(baseStore, liveRouteKey, validTerminalRoute('legacy-fast-live', storeClock + 5 * 60_000));
      await seedAux(
        baseStore,
        expiredRouteKey,
        validTerminalRoute('legacy-fast-expired', storeClock - TERMINAL_ROUTE_RETENTION_GRACE_MS - 60_000),
      );
      await seedAux(baseStore, graceTokKey, validDashboardTok(storeClock - 5 * 60_000));

      const gc = createDurableAuxiliaryGc({
        store: legacyStore,
        ownerId: 'gc-fast-legacy',
        now: () => fastWorkerClock,
      });
      const res = await gc.sweepOnce();
      expect(res.deleted).toBe(1);
      expect(await baseStore.readAuxiliaryState(expiredRouteKey)).toBeUndefined();
      expect(await baseStore.readAuxiliaryState(liveRouteKey)).toBeDefined();
      expect(await baseStore.readAuxiliaryState(graceTokKey)).toBeDefined();
    }
  });

  it('fails closed and preserves all rows when readStoreTime throws or returns NaN/negative', async () => {
    const storeClock = 1_750_000_000_000;
    const baseStore = createStore(() => storeClock);
    const expiredKey = `${TERMINAL_ROUTE_GC_PREFIX}clock-err-old`;
    await seedAux(
      baseStore,
      expiredKey,
      validTerminalRoute('clock-err-old', storeClock - TERMINAL_ROUTE_RETENTION_GRACE_MS - 60_000),
    );
    const terminalOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'terminal-route');

    const warningsThrow: string[] = [];
    const throwingClockStore = wrapStore(baseStore, {
      readStoreTime: async () => { throw new Error('store_clock_rpc_down'); },
    });
    const gcThrow = createDurableAuxiliaryGc({
      store: throwingClockStore,
      ownerId: 'gc-clock-throw',
      now: () => storeClock,
      namespaces: terminalOnly,
      onWarn: msg => warningsThrow.push(msg),
    });
    const resThrow = await gcThrow.sweepOnce();
    expect(resThrow.deleted).toBe(0);
    expect(await baseStore.readAuxiliaryState(expiredKey)).toBeDefined();
    expect(warningsThrow.some(m => m.includes('store_clock_rpc_down'))).toBe(true);

    const warningsNan: string[] = [];
    const nanClockStore = wrapStore(baseStore, {
      readStoreTime: async () => Number.NaN,
    });
    const gcNan = createDurableAuxiliaryGc({
      store: nanClockStore,
      ownerId: 'gc-clock-nan',
      now: () => storeClock,
      namespaces: terminalOnly,
      onWarn: msg => warningsNan.push(msg),
    });
    const resNan = await gcNan.sweepOnce();
    expect(resNan.deleted).toBe(0);
    expect(await baseStore.readAuxiliaryState(expiredKey)).toBeDefined();
    expect(warningsNan.some(m => m.includes('invalid timestamp'))).toBe(true);
  });
});

describe('durable auxiliary GC hardening: fail-closed verifyDeletable & expiry guards', () => {
  it('retains inbox-admission-evidence fail-closed on NaN/missing timestamps and honors max(completedAt, updatedAt)', async () => {
    let nowMs = 1_750_000_000_000;
    const baseStore = createStore(() => nowMs);
    const oldTs = nowMs;

    const missingTsId = 'im.message.receive_v1:cli_test:om_missing_ts';
    const nanCompletedId = 'im.message.receive_v1:cli_test:om_nan_completed';
    const lateUpdatedId = 'im.message.receive_v1:cli_test:om_late_updated';
    const okId = 'im.message.receive_v1:cli_test:om_valid_completed';

    for (const eventId of [missingTsId, nanCompletedId, lateUpdatedId, okId]) {
      await recordDurableInboxWorkerAccepted({ store: baseStore, eventId, ownerId: 'w1', now: oldTs });
    }

    // Advance past 7-day retention + post-completion grace.
    nowMs = oldTs + INBOX_ADMISSION_EVIDENCE_RETENTION_MS + INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS + 60_000;

    const statuses = new Map<string, DurableInboxStatus>([
      [missingTsId, { eventId: missingTsId, state: 'completed', updatedAt: undefined as unknown as number }],
      [nanCompletedId, { eventId: nanCompletedId, state: 'completed', completedAt: Number.NaN, updatedAt: oldTs }],
      [lateUpdatedId, { eventId: lateUpdatedId, state: 'completed', completedAt: oldTs, updatedAt: nowMs - 1_000 }],
      [okId, { eventId: okId, state: 'completed', completedAt: oldTs, updatedAt: oldTs }],
    ]);

    const store = wrapStore(baseStore, {
      readInboxStatus: async eventId => statuses.get(eventId),
    });

    const inboxOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'inbox-admission-evidence');
    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-inbox-fail-closed',
      now: () => nowMs,
      namespaces: inboxOnly,
    });
    const res = await gc.sweepOnce();
    expect(res.byNamespace['inbox-admission-evidence']).toEqual({
      scanned: 4,
      deleted: 1,
      skippedLive: 1, // lateUpdatedId still inside post-completion grace from updatedAt
      skippedConflict: 2, // missingTsId + nanCompletedId -> retain_unknown
      skippedOccupied: 0,
    });
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(okId))).toBeUndefined();
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(missingTsId))).toBeDefined();
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(nanCompletedId))).toBeDefined();
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(lateUpdatedId))).toBeDefined();

    // Once grace elapses from the later updatedAt, lateUpdatedId becomes deletable while corrupt statuses stay retained.
    nowMs += INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS;
    const res2 = await gc.sweepOnce();
    expect(res2.byNamespace['inbox-admission-evidence']?.deleted).toBe(1);
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(lateUpdatedId))).toBeUndefined();
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(missingTsId))).toBeDefined();
    expect(await baseStore.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(nanCompletedId))).toBeDefined();
  });

  it('skips session-control-effect on stores without readControlOperation and fails closed on NaN/missing operation.updatedAt', async () => {
    let nowMs = 1_750_000_000_000;
    const baseStore = createStore(() => nowMs);
    const sessionKey = 'sess-close-hardening';
    const opBadTs = 'op-close-nan-ts';
    const opOk = 'op-close-valid';

    await armDurableCloseBeforeEffect({
      store: baseStore,
      operationId: opBadTs,
      sessionKey,
      attempt: 1,
      ownerId: 'owner-1',
      now: nowMs,
    });
    await armDurableCloseBeforeEffect({
      store: baseStore,
      operationId: opOk,
      sessionKey,
      attempt: 1,
      ownerId: 'owner-1',
      now: nowMs,
    });

    const oldTs = nowMs;
    nowMs = oldTs + SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS + SESSION_CONTROL_EFFECT_FENCE_POST_COMPLETION_GRACE_MS + 60_000;

    // 1. Legacy store without readControlOperation: namespace skipped cleanly (0 scanned, 0 key leases).
    let keyLeaseCalls = 0;
    const legacyStore = wrapStore(baseStore, {
      readControlOperation: undefined,
      acquireSessionLease: async input => {
        if (input.sessionKey.startsWith('auxiliary::session-control-effect::')) keyLeaseCalls += 1;
        return baseStore.acquireSessionLease(input);
      },
    });
    const fenceOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'session-control-effect');
    const legacyGc = createDurableAuxiliaryGc({
      store: legacyStore,
      ownerId: 'gc-fence-legacy',
      now: () => nowMs,
      namespaces: fenceOnly,
    });
    const legacyRes = await legacyGc.sweepOnce();
    expect(legacyRes.byNamespace['session-control-effect']).toEqual({
      scanned: 0,
      deleted: 0,
      skippedLive: 0,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(keyLeaseCalls).toBe(0);

    // 2. Store with readControlOperation returning NaN updatedAt for opBadTs -> fail-closed retain_unknown!
    const ops = new Map<string, DurableControlOperationRecord>([
      [opBadTs, {
        operationId: opBadTs,
        sessionKey,
        payload: { kind: 'close' },
        createdAt: oldTs,
        state: 'completed',
        originEpoch: 1,
        attempts: 1,
        updatedAt: Number.NaN,
      }],
      [opOk, {
        operationId: opOk,
        sessionKey,
        payload: { kind: 'close' },
        createdAt: oldTs,
        state: 'completed',
        originEpoch: 1,
        attempts: 1,
        updatedAt: oldTs,
      }],
    ]);
    const store = wrapStore(baseStore, {
      readControlOperation: async opId => ops.get(opId),
    });
    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-fence-fail-closed',
      now: () => nowMs,
      namespaces: fenceOnly,
    });
    const res = await gc.sweepOnce();
    expect(res.byNamespace['session-control-effect']).toEqual({
      scanned: 2,
      deleted: 1,
      skippedLive: 0,
      skippedConflict: 1,
      skippedOccupied: 0,
    });
    expect(await baseStore.readAuxiliaryState(durableSessionControlEffectFenceKey(opOk))).toBeUndefined();
    expect(await baseStore.readAuxiliaryState(durableSessionControlEffectFenceKey(opBadTs))).toBeDefined();
  });

  it('validates corruptRetentionMs and fails closed on invalid row timestamps or negative grace', () => {
    expect(() => createDefaultAuxiliaryGcNamespaces({ corruptRetentionMs: -1 })).toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ corruptRetentionMs: Number.NaN })).toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ corruptRetentionMs: Number.POSITIVE_INFINITY })).toThrow(/non-negative finite/);

    const namespaces = createDefaultAuxiliaryGcNamespaces();
    const terminalNs = namespaces.find(ns => ns.name === 'terminal-route')!;
    const outboxNs = namespaces.find(ns => ns.name === 'dashboard-session-outbox')!;
    const now = 1_750_000_000_000;

    // Corrupt row with NaN or negative updatedAt must never expire.
    expect(terminalNs.isExpired({
      stateKey: `${TERMINAL_ROUTE_GC_PREFIX}corrupt-nan`,
      revision: 1,
      value: { version: 99 },
      updatedAt: Number.NaN,
    }, now, terminalNs)).toBe(false);
    expect(terminalNs.isExpired({
      stateKey: `${TERMINAL_ROUTE_GC_PREFIX}corrupt-neg`,
      revision: 1,
      value: { version: 99 },
      updatedAt: -10,
    }, now, terminalNs)).toBe(false);

    // Negative grace/corrupt retention passed directly to policy predicate must fail closed.
    expect(terminalNs.isExpired({
      stateKey: `${TERMINAL_ROUTE_GC_PREFIX}live-neg-grace`,
      revision: 1,
      value: validTerminalRoute('live-neg-grace', now + 60_000),
      updatedAt: now,
    }, now, { retentionGraceMs: -120_000, corruptRetentionMs: -120_000 })).toBe(false);

    // Outbox done row with corrupted store updatedAt must fail closed.
    const oldTs = now - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;
    expect(outboxNs.isExpired({
      stateKey: durableDashboardSessionOutboxKey('sid-bad-row-ts'),
      revision: 1,
      value: {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-bad-row-ts',
        reason: 'logout',
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      },
      updatedAt: Number.NaN,
    }, now, outboxNs)).toBe(false);
  });
});

describe('durable auxiliary GC hardening: per-key lease renewal & stale-lock abort', () => {
  it('renews per-key lease across a slow verifyDeletable hook and passes the renewed lease to delete & release', async () => {
    let nowMs = 1_750_000_000_000;
    const baseStore = createStore(() => nowMs);
    const key = 'auxiliary::custom-slow::k1';
    await seedAux(baseStore, key, { expiresAt: nowMs - 60_000 });

    const keyRenewals: SessionLease[] = [];
    let deleteLease: SessionLease | undefined;
    let releasedKeyLease: SessionLease | undefined;

    const trackedStore = wrapStore(baseStore, {
      renewSessionLease: async input => {
        const res = await baseStore.renewSessionLease(input);
        if (input.lease.sessionKey === key && res.kind === 'applied') {
          keyRenewals.push(res.lease);
        }
        return res;
      },
      deleteAuxiliaryState: async input => {
        if (input.lease.sessionKey === key) deleteLease = input.lease;
        return baseStore.deleteAuxiliaryState(input);
      },
      releaseSessionLease: async lease => {
        if (lease.sessionKey === key) releasedKeyLease = lease;
        return baseStore.releaseSessionLease(lease);
      },
    });

    const ns: DurableAuxiliaryGcNamespacePolicy = {
      ...makeSimpleNamespace('custom-slow', 'auxiliary::custom-slow::'),
      verifyDeletable: async () => {
        // Exceed half of 10s keyLeaseDurationMs (6s), while still under the 10s TTL.
        nowMs += 6_000;
        return 'allow';
      },
    };

    const gc = createDurableAuxiliaryGc({
      store: trackedStore,
      ownerId: 'gc-key-renew',
      now: () => nowMs,
      namespaces: [ns],
      keyLeaseDurationMs: 10_000,
    });
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(1);
    expect(keyRenewals.length).toBeGreaterThanOrEqual(1);
    expect(deleteLease).toEqual(keyRenewals.at(-1));
    expect(releasedKeyLease).toEqual(keyRenewals.at(-1));
    expect(await baseStore.readAuxiliaryState(key)).toBeUndefined();
  });

  it('aborts beforeDelete side effects and deletion when per-key lease is stolen during verifyDeletable', async () => {
    let nowMs = 1_750_000_000_000;
    const baseStore = createStore(() => nowMs);
    const key = 'auxiliary::custom-stolen::k1';
    await seedAux(baseStore, key, { expiresAt: nowMs - 60_000 });

    let beforeDeleteCalls = 0;
    let deleteCalls = 0;
    const trackedStore = wrapStore(baseStore, {
      deleteAuxiliaryState: async input => {
        if (input.lease.sessionKey === key) deleteCalls += 1;
        return baseStore.deleteAuxiliaryState(input);
      },
    });

    const ns: DurableAuxiliaryGcNamespacePolicy = {
      ...makeSimpleNamespace('custom-stolen', 'auxiliary::custom-stolen::'),
      verifyDeletable: async () => {
        // Key lease (10s) expires and a concurrent writer takes ownership (cluster lease 30s still valid).
        nowMs += 11_000;
        const stolen = await baseStore.acquireSessionLease({
          sessionKey: key,
          ownerId: 'concurrent-writer',
          leaseDurationMs: 10_000,
        });
        expect(stolen.kind).toBe('acquired');
        return 'allow';
      },
      beforeDelete: async () => {
        beforeDeleteCalls += 1;
      },
    };

    const gc = createDurableAuxiliaryGc({
      store: trackedStore,
      ownerId: 'gc-key-stolen',
      now: () => nowMs,
      namespaces: [ns],
      gcLeaseDurationMs: 30_000,
      keyLeaseDurationMs: 10_000,
    });
    const res = await gc.sweepOnce();
    expect(res.skippedReason).toBeUndefined();
    expect(res.deleted).toBe(0);
    expect(res.skippedConflict).toBe(1);
    expect(beforeDeleteCalls).toBe(0);
    expect(deleteCalls).toBe(0);
    expect(await baseStore.readAuxiliaryState(key)).toBeDefined();
  });

  it('skips deleteAuxiliaryState when per-key lease is stolen during beforeDelete', async () => {
    let nowMs = 1_750_000_000_000;
    const baseStore = createStore(() => nowMs);
    const key = 'auxiliary::custom-stolen-hook::k1';
    await seedAux(baseStore, key, { expiresAt: nowMs - 60_000 });

    let deleteCalls = 0;
    const trackedStore = wrapStore(baseStore, {
      deleteAuxiliaryState: async input => {
        if (input.lease.sessionKey === key) deleteCalls += 1;
        return baseStore.deleteAuxiliaryState(input);
      },
    });

    const ns: DurableAuxiliaryGcNamespacePolicy = {
      ...makeSimpleNamespace('custom-stolen-hook', 'auxiliary::custom-stolen-hook::'),
      beforeDelete: async () => {
        nowMs += 11_000;
        const stolen = await baseStore.acquireSessionLease({
          sessionKey: key,
          ownerId: 'concurrent-writer-2',
          leaseDurationMs: 10_000,
        });
        expect(stolen.kind).toBe('acquired');
      },
    };

    const gc = createDurableAuxiliaryGc({
      store: trackedStore,
      ownerId: 'gc-hook-stolen',
      now: () => nowMs,
      namespaces: [ns],
      gcLeaseDurationMs: 30_000,
      keyLeaseDurationMs: 10_000,
    });
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(0);
    expect(res.skippedConflict).toBe(1);
    expect(deleteCalls).toBe(0);
    expect(await baseStore.readAuxiliaryState(key)).toBeDefined();
  });
});

describe('durable auxiliary GC hardening: cursor state machine, rotation fairness & config validation', () => {
  it('does not regress the persisted cursor when a later empty/filtered page advances pageAfter before maxPagesPerNamespace', async () => {
    const nowMs = 1_750_000_000_000;
    const baseStore = createStore(() => nowMs);
    const prefix = 'auxiliary::cursor-hole::';
    const k1 = `${prefix}k1`;
    const k9 = `${prefix}k9`;

    let pageCall = 0;
    const pagedStore = wrapStore(baseStore, {
      listAuxiliaryStates: async () => {
        pageCall += 1;
        if (pageCall === 1) {
          return {
            records: [{
              stateKey: k1,
              revision: 1,
              value: { expiresAt: nowMs + 60_000 }, // live -> sets lastHandledKey = k1
              updatedAt: nowMs,
            }],
            nextStateKey: k1,
          };
        }
        // Page 2 is an empty/filtered page whose provider cursor advanced to k9.
        return {
          records: [{
            stateKey: 'auxiliary::other-prefix::foreign',
            revision: 1,
            value: { expiresAt: 0 },
            updatedAt: nowMs,
          }],
          nextStateKey: k9,
        };
      },
    });

    const gc = createDurableAuxiliaryGc({
      store: pagedStore,
      ownerId: 'gc-cursor-hole',
      now: () => nowMs,
      namespaces: [makeSimpleNamespace('cursor-hole', prefix)],
    });
    const res = await gc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 2 });
    expect(res.scanned).toBe(1);

    const cursorRow = await baseStore.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY);
    const cursorVal = cursorRow?.value as {
      namespaces?: Record<string, { afterStateKey: string | null }>;
    } | undefined;
    expect(cursorVal?.namespaces?.['cursor-hole']?.afterStateKey).toBe(k9);
  });

  it('ignores a corrupted cross-prefix persisted cursor and scans the namespace from the beginning', async () => {
    const nowMs = 1_750_000_000_000;
    const store = createStore(() => nowMs);
    const expiredKey = `${TERMINAL_ROUTE_GC_PREFIX}after-bad-cursor`;
    await seedAux(
      store,
      expiredKey,
      validTerminalRoute('after-bad-cursor', nowMs - TERMINAL_ROUTE_RETENTION_GRACE_MS - 60_000),
    );

    // Inject a corrupted cursor pointing at a different prefix that sorts after TERMINAL_ROUTE_GC_PREFIX.
    await seedAux(store, DURABLE_AUXILIARY_GC_CURSOR_KEY, {
      version: 1,
      type: DURABLE_AUXILIARY_GC_CURSOR_TYPE,
      namespaces: {
        'terminal-route': {
          afterStateKey: 'auxiliary::zzzz-foreign-prefix::key',
          nonWrapPasses: 1,
        },
      },
    });

    const terminalOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'terminal-route');
    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-corrupt-cursor',
      now: () => nowMs,
      namespaces: terminalOnly,
    });
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(1);
    expect(await store.readAuxiliaryState(expiredKey)).toBeUndefined();
  });

  it('rotates namespaces under small budgets so tail namespaces are never starved, and resets rotation once a full cycle completes', async () => {
    const nowMs = 1_750_000_000_000;
    const store = createStore(() => nowMs);

    const namespaces = [
      makeSimpleNamespace('ns-0', 'auxiliary::rot-0::'),
      makeSimpleNamespace('ns-1', 'auxiliary::rot-1::'),
      makeSimpleNamespace('ns-2', 'auxiliary::rot-2::'),
      makeSimpleNamespace('ns-3', 'auxiliary::rot-3::'),
    ];
    // Seed 3 expired keys in each of the 4 namespaces.
    for (let i = 0; i < 4; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        await seedAux(store, `auxiliary::rot-${i}::k-${j}`, { expiresAt: nowMs - 60_000 });
      }
    }

    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-rotation',
      now: () => nowMs,
      namespaces,
    });

    // Budget = 2 < 4 namespaces:
    // Pass 1 handles ns-0 (1 delete) and ns-1 (1 delete), persists nextNamespaceIndex = 2.
    const pass1 = await gc.sweepOnce({ maxDeletesPerPass: 2 });
    expect(pass1.byNamespace['ns-0']?.deleted).toBe(1);
    expect(pass1.byNamespace['ns-1']?.deleted).toBe(1);
    expect(pass1.byNamespace['ns-2']).toBeUndefined();
    expect(pass1.byNamespace['ns-3']).toBeUndefined();
    const cursor1 = (await store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY))?.value as {
      nextNamespaceIndex?: number;
    } | undefined;
    expect(cursor1?.nextNamespaceIndex).toBe(2);

    // Pass 2 resumes at ns-2 and reaches tail ns-3 (zero starvation!).
    const pass2 = await gc.sweepOnce({ maxDeletesPerPass: 2 });
    expect(pass2.byNamespace['ns-2']?.deleted).toBe(1);
    expect(pass2.byNamespace['ns-3']?.deleted).toBe(1);

    // Pass 3 with large budget finishes all remaining records across all 4 namespaces and resets nextNamespaceIndex.
    const pass3 = await gc.sweepOnce({ maxDeletesPerPass: 32 });
    expect(pass3.deleted).toBe(8);
    const cursor3 = (await store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY))?.value as {
      nextNamespaceIndex?: number;
    } | undefined;
    expect(cursor3?.nextNamespaceIndex).toBeUndefined();
  });

  it('rejects NaN, Infinity, zero, and negative configuration options across factory, sweepOnce, and runtime', async () => {
    const nowMs = 1_750_000_000_000;
    const store = createStore(() => nowMs);

    // Factory validation.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
      expect(() => createDurableAuxiliaryGc({ store, ownerId: 'gc-bad', gcLeaseDurationMs: bad })).toThrow();
      expect(() => createDurableAuxiliaryGc({ store, ownerId: 'gc-bad', keyLeaseDurationMs: bad })).toThrow();
      expect(() => createDurableAuxiliaryGc({ store, ownerId: 'gc-bad', maxDeletesPerPass: bad })).toThrow();
      expect(() => createDurableAuxiliaryGc({ store, ownerId: 'gc-bad', pageLimit: bad })).toThrow();
      expect(() => createDurableAuxiliaryGc({ store, ownerId: 'gc-bad', maxPagesPerNamespace: bad })).toThrow();
    }
    expect(() => createDurableAuxiliaryGc({ store, ownerId: 'gc-bad', maxDeletesPerPass: 1.5 })).toThrow();

    // Per-sweep option validation (must reject before acquiring cluster lease).
    let leaseAcquires = 0;
    const countingStore = wrapStore(store, {
      acquireSessionLease: async input => {
        leaseAcquires += 1;
        return store.acquireSessionLease(input);
      },
    });
    const gc = createDurableAuxiliaryGc({ store: countingStore, ownerId: 'gc-sweep-opts', now: () => nowMs });
    await expect(gc.sweepOnce({ maxDeletesPerPass: Number.NaN })).rejects.toThrow();
    await expect(gc.sweepOnce({ pageLimit: 0 })).rejects.toThrow();
    await expect(gc.sweepOnce({ maxPagesPerNamespace: Number.POSITIVE_INFINITY })).rejects.toThrow();
    expect(leaseAcquires).toBe(0);

    // Runtime validation (prevents setInterval(cb, NaN) 1ms storm).
    for (const badInterval of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1_000]) {
      expect(() => startDurableAuxiliaryGcRuntime({
        store,
        ownerId: 'gc-rt-bad',
        intervalMs: badInterval,
      })).toThrow();
    }
    for (const badDelay of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => startDurableAuxiliaryGcRuntime({
        store,
        ownerId: 'gc-rt-bad',
        initialDelayMs: badDelay,
      })).toThrow();
      expect(() => startDurableAuxiliaryGcRuntime({
        store,
        ownerId: 'gc-rt-bad',
        stopDrainMs: badDelay,
      })).toThrow();
    }
  });
});
