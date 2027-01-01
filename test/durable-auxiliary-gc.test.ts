import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableAuxiliaryStateRecord, DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  createDurableAuxiliaryGc,
  createDefaultAuxiliaryGcNamespaces,
  DASHBOARD_SESSION_OUTBOX_GC_PREFIX,
  DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS,
  DASHBOARD_SESSION_SID_GC_PREFIX,
  DASHBOARD_SESSION_TOK_GC_PREFIX,
  DASHBOARD_SESSION_RETENTION_GRACE_MS,
  DURABLE_AUXILIARY_GC_CURSOR_KEY,
  DURABLE_AUXILIARY_GC_LEASE_KEY,
  PEER_ENDPOINT_GC_PREFIX,
  PEER_ENDPOINT_RETENTION_GRACE_MS,
  startDurableAuxiliaryGcRuntime,
  TERMINAL_ROUTE_GC_PREFIX,
  TERMINAL_ROUTE_RETENTION_GRACE_MS,
  TRIGGER_SESSION_GC_PREFIX,
  TRIGGER_SESSION_RETENTION_GRACE_MS,
  WEBHOOK_IDEMPOTENCY_GC_PREFIX,
  WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS,
  type DeleteAuxiliaryStateFn,
} from '../src/services/durable-auxiliary-gc.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import type { SessionLease, WriteAuxiliaryStateInput } from '../src/services/durable-coordination.js';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];

interface DeletableCoordinationStore extends DurableCoordinationStore {
  deleteAuxiliaryState: DeleteAuxiliaryStateFn;
}

/**
 * Wrap a real `SqliteDurableCoordinationStore` with an in-memory deletion
 * overlay (simulating a provider supporting `deleteAuxiliaryState` with CAS
 * revision checks, matching the durable-schedule-coordinator contract).
 */
function createDeletableTestStore(now: () => number): {
  baseStore: SqliteDurableCoordinationStore;
  store: DeletableCoordinationStore;
  deletedKeys: Set<string>;
} {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-aux-gc-'));
  tempDirs.push(dir);
  const baseStore = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now });
  activeStores.push(baseStore);
  const deletedKeys = new Set<string>();

  const store: DeletableCoordinationStore = {
    acquireSessionLease: input => baseStore.acquireSessionLease(input),
    renewSessionLease: input => baseStore.renewSessionLease(input),
    releaseSessionLease: lease => baseStore.releaseSessionLease(lease),
    readSession: key => baseStore.readSession(key),
    listSessions: input => baseStore.listSessions(input),
    writeSession: input => baseStore.writeSession(input),
    readAuxiliaryState: async key => {
      if (deletedKeys.has(key)) return undefined;
      return baseStore.readAuxiliaryState(key);
    },
    listAuxiliaryStates: async input => {
      // Emulate physical deletion before pagination, rather than filtering a
      // fixed SQL page afterwards (which would let deleted rows consume the
      // requested page size and corrupt the overlay's next cursor).
      const available: DurableAuxiliaryStateRecord[] = [];
      let afterStateKey = input.afterStateKey;
      for (let readPage = 0; readPage < 100; readPage += 1) {
        const res = await baseStore.listAuxiliaryStates({
          prefix: input.prefix,
          ...(afterStateKey !== undefined ? { afterStateKey } : {}),
          limit: 1_000,
        });
        available.push(...res.records.filter(record => !deletedKeys.has(record.stateKey)));
        if (available.length > input.limit || !res.nextStateKey
            || (afterStateKey !== undefined && res.nextStateKey <= afterStateKey)) break;
        afterStateKey = res.nextStateKey;
      }
      const records = available.slice(0, input.limit);
      return {
        records,
        ...(available.length > input.limit && records.length > 0
          ? { nextStateKey: records.at(-1)!.stateKey }
          : {}),
      };
    },
    writeAuxiliaryState: async input => {
      const result = await baseStore.writeAuxiliaryState(input);
      if (result.kind === 'written') deletedKeys.delete(input.lease.sessionKey);
      return result;
    },
    deleteAuxiliaryState: async ({ lease, expectedRevision }) => {
      const current = deletedKeys.has(lease.sessionKey)
        ? undefined
        : await baseStore.readAuxiliaryState(lease.sessionKey);
      if (!current) return { kind: 'not_found' };
      if (current.revision !== expectedRevision) return { kind: 'conflict' };
      deletedKeys.add(lease.sessionKey);
      return { kind: 'deleted' };
    },
    enqueueInbox: ev => baseStore.enqueueInbox(ev),
    claimNextInbox: input => baseStore.claimNextInbox(input),
    renewInboxClaim: input => baseStore.renewInboxClaim(input),
    completeInboxClaim: claim => baseStore.completeInboxClaim(claim),
    retryInboxClaim: input => baseStore.retryInboxClaim(input),
    enqueueOutbox: input => baseStore.enqueueOutbox(input),
    reserveOutbox: input => baseStore.reserveOutbox(input),
    beginOutboxAttempt: input => baseStore.beginOutboxAttempt(input),
    completeOutboxAttempt: input => baseStore.completeOutboxAttempt(input),
    retryOutboxAttempt: input => baseStore.retryOutboxAttempt(input),
    markOutboxAmbiguous: input => baseStore.markOutboxAmbiguous(input),
    reserveAmbiguousOutbox: input => baseStore.reserveAmbiguousOutbox(input),
    requeueAmbiguousOutbox: input => baseStore.requeueAmbiguousOutbox(input),
    abandonAmbiguousOutbox: input => baseStore.abandonAmbiguousOutbox(input),
    enqueueControlOperation: input => baseStore.enqueueControlOperation(input),
    beginControlOperationAttempt: input => baseStore.beginControlOperationAttempt(input),
    completeControlOperationAttempt: input => baseStore.completeControlOperationAttempt(input),
    retryControlOperationAttempt: input => baseStore.retryControlOperationAttempt(input),
    markControlOperationAmbiguous: input => baseStore.markControlOperationAmbiguous(input),
    reconcileControlOperation: input => baseStore.reconcileControlOperation(input),
    close: () => baseStore.close(),
  };

  return { baseStore, store, deletedKeys };
}

async function seedAux(store: DurableCoordinationStore, stateKey: string, value: DurableJson): Promise<DurableAuxiliaryStateRecord> {
  const lease = await store.acquireSessionLease({ sessionKey: stateKey, ownerId: 'seeder', leaseDurationMs: 10_000 });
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

// Contract-valid envelopes matching the canonical producers' parsers. The GC
// now runs the same full validation (including stateKey identity) before
// applying a namespace expiry rule.
const VALID_TOKEN_HASH = 'a'.repeat(43);
const VALID_TOKEN_HASH_OLD = 'b'.repeat(43);

function validTerminalRoute(sessionId: string, expiresAt: number): DurableJson {
  return {
    version: 1, type: 'botmux.terminal-route', larkAppId: 'cli_a', sessionId,
    ownerInstanceId: 'r-a', host: '127.0.0.1', port: 18080, expiresAt,
  };
}

function validPeerEndpoint(replicaId: string, expiresAt: number, status: 'online' | 'offline' = 'offline'): DurableJson {
  return {
    version: 1, type: 'botmux.replica-pool.peer', replicaId,
    host: '127.0.0.1', port: 18081, status, heartbeatAt: expiresAt, expiresAt,
  };
}

function validTriggerSession(sessionId: string, expiresAt: number, ownerReplicaId = 'r-a'): DurableJson {
  return {
    version: 1, type: 'botmux.replica-pool.trigger-session',
    sessionId, ownerReplicaId, larkAppId: 'cli_a',
    updatedAt: expiresAt, expiresAt,
  };
}

function validDashboardTok(expiresAt: number, status: 'active' | 'revoked' = 'revoked'): DurableJson {
  return {
    version: 1, type: 'botmux.dashboard-session', tokenHash: VALID_TOKEN_HASH,
    authSessionId: 'sid-valid-0001', userId: 'ou_1', issuedAt: expiresAt - 60_000,
    expiresAt, status,
  };
}

function validDashboardSid(expiresAt: number, status: 'active' | 'revoked' = 'revoked', authSessionId = 'sid-valid-0001'): DurableJson {
  return {
    version: 1, type: 'botmux.dashboard-session.sid', authSessionId,
    status, expiresAt,
  };
}

async function readCursorNamespace(
  store: SqliteDurableCoordinationStore,
  name = 'terminal-route',
): Promise<{ afterStateKey: string | null; nonWrapPasses: number } | undefined> {
  const record = await store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY);
  const value = record?.value as {
    namespaces?: Record<string, { afterStateKey: string | null; nonWrapPasses: number }>;
  } | undefined;
  return value?.namespaces?.[name];
}

afterEach(() => {
  while (activeStores.length > 0) activeStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('unified durable auxiliary retention GC', () => {
  it('returns supported=false cleanly when store does not implement deleteAuxiliaryState', async () => {
    let nowMs = 1_000_000;
    const { baseStore } = createDeletableTestStore(() => nowMs);
    // #4316 lands the real SQLite `deleteAuxiliaryState` primitive on baseStore;
    // this case must still cover the capability-missing path (legacy store/provider),
    // so shadow the method explicitly instead of relying on the raw store lacking it.
    const legacyStore = Object.assign(Object.create(Object.getPrototypeOf(baseStore)), baseStore, {
      deleteAuxiliaryState: undefined,
    }) as SqliteDurableCoordinationStore;
    const gc = createDurableAuxiliaryGc({ store: legacyStore, ownerId: 'gc-a', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.supported).toBe(false);
    expect(res.deleted).toBe(0);
  });

  it('prunes expired rows across all auxiliary namespaces while strictly preserving live rows and revocation tombstones', async () => {
    let nowMs = 10_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);

    // 1. Terminal routes: one live, one expired past grace.
    await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}sess-live`, {
      version: 1, type: 'botmux.terminal-route', larkAppId: 'cli_a', sessionId: 'sess-live',
      ownerInstanceId: 'r-a', host: '127.0.0.1', port: 18080, expiresAt: nowMs + 30_000,
    });
    await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}sess-old`, {
      version: 1, type: 'botmux.terminal-route', larkAppId: 'cli_a', sessionId: 'sess-old',
      ownerInstanceId: 'r-a', host: '127.0.0.1', port: 18080, expiresAt: nowMs - 15 * 60_000,
    });

    // 2. Peer endpoints: one online, one offline within grace (preserved), one offline past grace (deleted).
    await seedAux(store, `${PEER_ENDPOINT_GC_PREFIX}r-online`, {
      version: 1, type: 'botmux.replica-pool.peer', replicaId: 'r-online',
      host: '127.0.0.1', port: 18081, status: 'online', heartbeatAt: nowMs, expiresAt: nowMs + 30_000,
    });
    await seedAux(store, `${PEER_ENDPOINT_GC_PREFIX}r-recent-offline`, {
      version: 1, type: 'botmux.replica-pool.peer', replicaId: 'r-recent-offline',
      host: '127.0.0.1', port: 18082, status: 'offline', heartbeatAt: nowMs - 60_000, expiresAt: nowMs - 60_000,
    });
    await seedAux(store, `${PEER_ENDPOINT_GC_PREFIX}r-stale-offline`, {
      version: 1, type: 'botmux.replica-pool.peer', replicaId: 'r-stale-offline',
      host: '127.0.0.1', port: 18083, status: 'offline', heartbeatAt: nowMs - 20 * 60_000, expiresAt: nowMs - 20 * 60_000,
    });

    // 3. Dashboard sessions (tok + sid): revoked tombstone with future expiresAt MUST be preserved!
    await seedAux(store, `${DASHBOARD_SESSION_TOK_GC_PREFIX}${VALID_TOKEN_HASH}`, {
      version: 1, type: 'botmux.dashboard-session', tokenHash: VALID_TOKEN_HASH,
      authSessionId: 'sid_revoked_still_needed', userId: 'ou_1', issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 600_000, status: 'revoked', revokedAt: nowMs - 10_000,
    });
    await seedAux(store, `${DASHBOARD_SESSION_TOK_GC_PREFIX}${VALID_TOKEN_HASH_OLD}`, {
      version: 1, type: 'botmux.dashboard-session', tokenHash: VALID_TOKEN_HASH_OLD,
      authSessionId: 'sid_expired_old', userId: 'ou_1', issuedAt: nowMs - 3_600_000,
      expiresAt: nowMs - 20 * 60_000, status: 'revoked', revokedAt: nowMs - 30 * 60_000,
    });
    await seedAux(store, `${DASHBOARD_SESSION_SID_GC_PREFIX}sid_expired_old`, {
      version: 1, type: 'botmux.dashboard-session.sid', authSessionId: 'sid_expired_old',
      status: 'revoked', expiresAt: nowMs - 20 * 60_000, revokedAt: nowMs - 30 * 60_000,
    });

    // 4. Webhook idempotency: one active, one expired past grace.
    await seedAux(store, `${WEBHOOK_IDEMPOTENCY_GC_PREFIX}conn-1::key-live`, {
      version: 1, type: 'botmux.webhook-idempotency', expiresAt: nowMs + 60_000,
    });
    await seedAux(store, `${WEBHOOK_IDEMPOTENCY_GC_PREFIX}conn-1::key-old`, {
      version: 1, type: 'botmux.webhook-idempotency', expiresAt: nowMs - 15 * 60_000,
    });

    // 5. Recent unknown/corrupt record (rolling upgrade protection): must NOT be deleted before 24h!
    await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}sess-future-v2`, {
      version: 2, type: 'botmux.terminal-route', futureField: true,
    });

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-worker-1', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.supported).toBe(true);
    expect(res.deleted).toBe(5);
    expect(res.skippedLive).toBe(6);

    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-old`)).toBe(true);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-stale-offline`)).toBe(true);
    expect(deletedKeys.has(`${DASHBOARD_SESSION_TOK_GC_PREFIX}${VALID_TOKEN_HASH_OLD}`)).toBe(true);
    expect(deletedKeys.has(`${DASHBOARD_SESSION_SID_GC_PREFIX}sid_expired_old`)).toBe(true);
    expect(deletedKeys.has(`${WEBHOOK_IDEMPOTENCY_GC_PREFIX}conn-1::key-old`)).toBe(true);

    // Live records, recent offline peers, active revocation tombstones, and recent future-version records stay intact!
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-live`)).toBe(false);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-online`)).toBe(false);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-recent-offline`)).toBe(false);
    expect(deletedKeys.has(`${DASHBOARD_SESSION_TOK_GC_PREFIX}${VALID_TOKEN_HASH}`)).toBe(false);
    expect(deletedKeys.has(`${WEBHOOK_IDEMPOTENCY_GC_PREFIX}conn-1::key-live`)).toBe(false);
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-future-v2`)).toBe(false);

    // Advance past 24h corrupt retention -> now the unknown corrupt record IS pruned!
    nowMs += 25 * 60 * 60_000;
    const secondPass = await gc.sweepOnce();
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-future-v2`)).toBe(true);
    expect(secondPass.deleted).toBeGreaterThanOrEqual(1);
  });

  it('applies normal legacy identity expiry instead of quarantining trailing-colon peer and owner rows', async () => {
    let nowMs = 10_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const expiredAt = nowMs - 20 * 60_000;
    await seedAux(store, `${PEER_ENDPOINT_GC_PREFIX}r-legacy:`, validPeerEndpoint('r-legacy:', expiredAt));
    await seedAux(store, `${TRIGGER_SESSION_GC_PREFIX}sess-legacy-expired`, validTriggerSession('sess-legacy-expired', expiredAt, 'r-legacy:'));
    await seedAux(store, `${PEER_ENDPOINT_GC_PREFIX}r-legacy-live:`, validPeerEndpoint('r-legacy-live:', nowMs + 30_000));
    await seedAux(store, `${TRIGGER_SESSION_GC_PREFIX}sess-legacy-live`, validTriggerSession('sess-legacy-live', nowMs + 30_000, 'r-legacy:'));

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-legacy-reader', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(2);
    expect(res.skippedLive).toBe(2);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-legacy:`)).toBe(true);
    expect(deletedKeys.has(`${TRIGGER_SESSION_GC_PREFIX}sess-legacy-expired`)).toBe(true);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-legacy-live:`)).toBe(false);
    expect(deletedKeys.has(`${TRIGGER_SESSION_GC_PREFIX}sess-legacy-live`)).toBe(false);
  });

  it('skips pass when GC lease is occupied, skips concurrently refreshed rows, and shares budget fairly across namespaces', async () => {
    let nowMs = 20_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);

    // Seed 6 expired terminal routes and 2 expired webhook idempotency records.
    for (let i = 0; i < 6; i += 1) {
      await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}old-${i}`, validTerminalRoute(`old-${i}`, nowMs - 20 * 60_000));
    }
    for (let i = 0; i < 2; i += 1) {
      await seedAux(store, `${WEBHOOK_IDEMPOTENCY_GC_PREFIX}old-${i}`, {
        version: 1, type: 'botmux.webhook-idempotency', expiresAt: nowMs - 20 * 60_000,
      });
    }

    // Hold cluster GC lease from another replica -> sweepOnce skips cleanly.
    const heldLease = await store.acquireSessionLease({
      sessionKey: DURABLE_AUXILIARY_GC_LEASE_KEY,
      ownerId: 'other-replica',
      leaseDurationMs: 30_000,
    });
    expect(heldLease.kind).toBe('acquired');

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-replica-b', now: () => nowMs });
    const occupiedRes = await gc.sweepOnce();
    expect(occupiedRes.skippedReason).toBe('occupied');
    expect(occupiedRes.deleted).toBe(0);

    if (heldLease.kind === 'acquired') await store.releaseSessionLease(heldLease.lease);

    // With maxDeletesPerPass=6 across 10 namespaces, terminal-route cannot starve webhook-idempotency!
    const fairRes = await gc.sweepOnce({ maxDeletesPerPass: 6 });
    expect(fairRes.deleted).toBe(3); // 1 from terminal-route (fair share ceil(6/10)=1) + 2 from webhook-idempotency (ceil(5/4)=2)!
    expect(fairRes.byNamespace['terminal-route']?.deleted).toBe(1);
    expect(fairRes.byNamespace['webhook-idempotency']?.deleted).toBe(2);

    // Hold key lease on one remaining terminal route -> GC skips it as occupied without failing.
    const remainingKey = Array.from({ length: 6 }, (_, i) => `${TERMINAL_ROUTE_GC_PREFIX}old-${i}`)
      .find(k => !deletedKeys.has(k))!;
    const keyHeld = await store.acquireSessionLease({
      sessionKey: remainingKey,
      ownerId: 'active-writer',
      leaseDurationMs: 10_000,
    });
    // Fair share with 10 namespaces is ceil(21/10) = 3 attempts: 1 occupied (old-1) + 2 deleted (old-2, old-3).
    const nextRes = await gc.sweepOnce({ maxDeletesPerPass: 21 });
    expect(nextRes.skippedOccupied).toBe(1);
    expect(nextRes.byNamespace['terminal-route']?.deleted).toBe(2);
    expect(deletedKeys.has(remainingKey)).toBe(false);
    if (keyHeld.kind === 'acquired') await store.releaseSessionLease(keyHeld.lease);

    // Runtime wrapper drains the remaining rows across cursor wraps and stops
    // without leaking timers. The first pass resumes at the high-water cursor
    // (old-3) and removes old-4 and old-5, then wraps the cursor to the prefix start;
    // the released key old-1 (behind the high-water mark) is retried on pass 2.
    const runtime = startDurableAuxiliaryGcRuntime({
      store,
      ownerId: 'gc-runtime',
      intervalMs: 60_000,
      initialDelayMs: 60_000,
      now: () => nowMs,
    });
    const runRes = await runtime.runNow();
    expect(runRes.deleted).toBe(2);
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}old-4`)).toBe(true);
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}old-5`)).toBe(true);
    expect(deletedKeys.has(remainingKey)).toBe(false);
    const runRes2 = await runtime.runNow();
    expect(runRes2.deleted).toBeGreaterThanOrEqual(1);
    expect(deletedKeys.has(remainingKey)).toBe(true);
    await runtime.stop();
  });

  it('re-verifies revision and expiry under the per-key lease before deleting a concurrently refreshed row', async () => {
    let nowMs = 40_000_000;
    const { baseStore, store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const targetKey = `${TERMINAL_ROUTE_GC_PREFIX}race-refresh`;
    await seedAux(store, targetKey, {
      version: 1, type: 'botmux.terminal-route', larkAppId: 'cli_a', sessionId: 'race-refresh',
      ownerInstanceId: 'r-a', host: '127.0.0.1', port: 18080, expiresAt: nowMs - 20 * 60_000,
    });

    // A writer refreshes the row (revision bump + fresh expiry) after the GC's
    // list snapshot but before the GC acquires the per-key lease.
    const raceStore = {
      ...store,
      acquireSessionLease: async (input: { sessionKey: string; ownerId: string; leaseDurationMs: number }) => {
        if (input.sessionKey === targetKey) {
          const writerLease = await baseStore.acquireSessionLease({
            sessionKey: targetKey,
            ownerId: 'concurrent-writer',
            leaseDurationMs: 10_000,
          });
          if (writerLease.kind !== 'acquired') throw new Error('race test: writer lease was not acquired');
          try {
            const current = await baseStore.readAuxiliaryState(targetKey);
            const refreshed = await baseStore.writeAuxiliaryState({
              lease: writerLease.lease,
              expectedRevision: current?.revision ?? null,
              value: {
                version: 1, type: 'botmux.terminal-route', larkAppId: 'cli_a', sessionId: 'race-refresh',
                ownerInstanceId: 'r-a', host: '127.0.0.1', port: 18080, expiresAt: nowMs + 60_000,
              },
            });
            if (refreshed.kind !== 'written') throw new Error(`race test: refresh write failed: ${refreshed.kind}`);
          } finally {
            await baseStore.releaseSessionLease(writerLease.lease).catch(() => undefined);
          }
        }
        return store.acquireSessionLease(input);
      },
    };

    const gc = createDurableAuxiliaryGc({ store: raceStore, ownerId: 'gc-race', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(0);
    expect(res.skippedConflict).toBe(1);
    expect(deletedKeys.has(targetKey)).toBe(false);

    // The refreshed row is live; a second pass must still preserve it.
    const secondPass = await gc.sweepOnce();
    expect(secondPass.deleted).toBe(0);
    expect(deletedKeys.has(targetKey)).toBe(false);
  });

  it('counts a provider CAS conflict result without aborting the remaining pass', async () => {
    let nowMs = 41_000_000;
    const { store } = createDeletableTestStore(() => nowMs);
    const k1 = `${TERMINAL_ROUTE_GC_PREFIX}cas-1`;
    const k2 = `${TERMINAL_ROUTE_GC_PREFIX}cas-2`;
    await seedAux(store, k1, validTerminalRoute('cas-1', nowMs - 20 * 60_000));
    await seedAux(store, k2, validTerminalRoute('cas-2', nowMs - 20 * 60_000));
    const conflictStore = {
      ...store,
      deleteAuxiliaryState: async () => ({ kind: 'conflict' }),
    };

    const gc = createDurableAuxiliaryGc({ store: conflictStore, ownerId: 'gc-cas', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(0);
    expect(res.skippedConflict).toBe(2);
  });

  it('routes records failing the full producer envelope validation to the 24h corrupt retention', async () => {
    let nowMs = 52_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const malformed: Array<[string, DurableJson]> = [
      [`${TERMINAL_ROUTE_GC_PREFIX}bad-terminal`, {
        version: 1, type: 'botmux.terminal-route', expiresAt: nowMs - 20 * 60_000,
      }],
      [`${PEER_ENDPOINT_GC_PREFIX}bad-peer`, {
        version: 1, type: 'botmux.replica-pool.peer', expiresAt: nowMs - 20 * 60_000,
      }],
      [`${DASHBOARD_SESSION_TOK_GC_PREFIX}bad-tok`, {
        version: 1, type: 'botmux.dashboard-session', tokenHash: 'short',
        authSessionId: 'sid_x', userId: 'ou_1', expiresAt: nowMs - 20 * 60_000, status: 'revoked',
      }],
      [`${DASHBOARD_SESSION_SID_GC_PREFIX}bad-sid`, {
        version: 1, type: 'botmux.dashboard-session.sid', authSessionId: 'x',
        status: 'revoked', expiresAt: nowMs - 20 * 60_000,
      }],
      [`${TRIGGER_SESSION_GC_PREFIX}bad-trigger`, {
        version: 1, type: 'botmux.replica-pool.trigger-session', sessionId: 's',
        ownerReplicaId: 'r', larkAppId: 'cli_a', updatedAt: nowMs, expiresAt: nowMs - 1,
      }],
    ];
    for (const [key, value] of malformed) {
      await seedAux(store, key, value);
    }
    // Positive control: a fully valid expired record is deleted on the first pass.
    const goodKey = `${TERMINAL_ROUTE_GC_PREFIX}good-old`;
    await seedAux(store, goodKey, validTerminalRoute('good-old', nowMs - 20 * 60_000));

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-corrupt', now: () => nowMs });
    const pass1 = await gc.sweepOnce();
    expect(deletedKeys.has(goodKey)).toBe(true);
    expect(pass1.deleted).toBe(1);
    for (const [key] of malformed) {
      expect(deletedKeys.has(key)).toBe(false);
    }

    // Past the 24h corrupt retention window the unparseable records are pruned.
    nowMs += 25 * 60 * 60_000;
    const pass2 = await gc.sweepOnce();
    for (const [key] of malformed) {
      expect(deletedKeys.has(key)).toBe(true);
    }
    expect(pass2.deleted).toBeGreaterThanOrEqual(malformed.length);
  });

  it('resumes a page-limited scan from a persisted cursor across passes and wraps at the end', async () => {
    const nowMs = 50_000_000;
    const { store, baseStore, deletedKeys } = createDeletableTestStore(() => nowMs);
    const liveKey = `${TERMINAL_ROUTE_GC_PREFIX}a-live`;
    const tailKey = `${TERMINAL_ROUTE_GC_PREFIX}z-expired`;
    await seedAux(store, liveKey, validTerminalRoute('a-live', nowMs + 3_600_000));
    await seedAux(store, tailKey, validTerminalRoute('z-expired', nowMs - 20 * 60_000));

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-cursor', now: () => nowMs });
    const pass1 = await gc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect(pass1.deleted).toBe(0);
    expect(deletedKeys.has(tailKey)).toBe(false);
    const cursorAfterPass1 = await readCursorNamespace(baseStore);
    expect(cursorAfterPass1?.afterStateKey).toBe(liveKey);

    const pass2 = await gc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect(pass2.deleted).toBe(1);
    expect(deletedKeys.has(tailKey)).toBe(true);
    const cursorAfterPass2 = await readCursorNamespace(baseStore);
    expect(cursorAfterPass2?.afterStateKey).toBeNull();
  });

  it('advances a multi-page scan across passes through page-boundary cursors', async () => {
    const nowMs = 51_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    for (let i = 0; i < 10; i += 1) {
      const id = `p-${String(i).padStart(2, '0')}`;
      await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}${id}`, validTerminalRoute(id, nowMs + 3_600_000));
    }
    const tailKey = `${TERMINAL_ROUTE_GC_PREFIX}z-old`;
    await seedAux(store, tailKey, validTerminalRoute('z-old', nowMs - 20 * 60_000));

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-cursor2', now: () => nowMs });
    const pass1 = await gc.sweepOnce({ pageLimit: 3, maxPagesPerNamespace: 2 });
    expect(pass1.deleted).toBe(0);
    expect(deletedKeys.has(tailKey)).toBe(false);

    const pass2 = await gc.sweepOnce({ pageLimit: 3, maxPagesPerNamespace: 2 });
    expect(pass2.deleted).toBe(1);
    expect(deletedKeys.has(tailKey)).toBe(true);
  });

  it('renews the cluster lease and aborts after losing it to another owner', async () => {
    let nowMs = 70_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const slowKey = `${TERMINAL_ROUTE_GC_PREFIX}slow-sess`;
    await seedAux(store, slowKey, validTerminalRoute('slow-sess', nowMs - 20 * 60_000));

    let resolveGate: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { resolveGate = resolve; });
    let resolveEntered: () => void = () => undefined;
    const enteredFirstList = new Promise<void>(resolve => { resolveEntered = resolve; });
    let listCalls = 0;
    let renewCalls = 0;
    const gatedStore = {
      ...store,
      renewSessionLease: async (input: { lease: SessionLease; leaseDurationMs: number }) => {
        renewCalls += 1;
        return store.renewSessionLease(input);
      },
      listAuxiliaryStates: async (input: { prefix: string; afterStateKey?: string; limit: number }) => {
        listCalls += 1;
        const snapshot = await store.listAuxiliaryStates(input);
        if (listCalls === 1) {
          resolveEntered();
          await gate;
        }
        return snapshot;
      },
    };

    const gcA = createDurableAuxiliaryGc({ store: gatedStore, ownerId: 'gc-a', now: () => nowMs });
    const passA = gcA.sweepOnce();
    await enteredFirstList;
    // A's 30s cluster lease expires while blocked inside the first list call.
    nowMs += 31_000;

    const gcB = createDurableAuxiliaryGc({ store: gatedStore, ownerId: 'gc-b', now: () => nowMs });
    const resB = await gcB.sweepOnce();
    expect(resB.skippedReason).toBeUndefined();
    expect(resB.deleted).toBeGreaterThanOrEqual(1);
    expect(deletedKeys.has(slowKey)).toBe(true);

    resolveGate();
    const resA = await passA;
    expect(renewCalls).toBeGreaterThanOrEqual(1);
    expect(resA.skippedReason).toBe('lease_lost');
    expect(resA.scanned).toBe(0);
    expect(resA.deleted).toBe(0);
  }, 30_000);

  it('applies every namespace retention grace as a strict boundary with canonical key identity', async () => {
    const nowMs = 200_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const tokHashIn = 'c'.repeat(43);
    const tokHashOut = 'd'.repeat(43);
    const sidIdIn = 'sid-grace-in-0001';
    const sidIdOut = 'sid-grace-out-0001';
    const cases: Array<{
      prefix: string;
      grace: number;
      insideId: string;
      outsideId: string;
      value: (id: string, expiresAt: number) => DurableJson;
    }> = [
      {
        prefix: TERMINAL_ROUTE_GC_PREFIX, grace: TERMINAL_ROUTE_RETENTION_GRACE_MS,
        insideId: 'grace-terminal-in', outsideId: 'grace-terminal-out',
        value: (id, exp) => validTerminalRoute(id, exp),
      },
      {
        prefix: PEER_ENDPOINT_GC_PREFIX, grace: PEER_ENDPOINT_RETENTION_GRACE_MS,
        insideId: 'grace-peer-in', outsideId: 'grace-peer-out',
        value: (id, exp) => validPeerEndpoint(id, exp),
      },
      {
        prefix: TRIGGER_SESSION_GC_PREFIX, grace: TRIGGER_SESSION_RETENTION_GRACE_MS,
        insideId: 'grace-trigger-in', outsideId: 'grace-trigger-out',
        value: (id, exp) => validTriggerSession(id, exp),
      },
      {
        prefix: DASHBOARD_SESSION_TOK_GC_PREFIX, grace: DASHBOARD_SESSION_RETENTION_GRACE_MS,
        insideId: tokHashIn, outsideId: tokHashOut,
        value: (id, exp) => ({
          version: 1, type: 'botmux.dashboard-session', tokenHash: id,
          authSessionId: 'sid-grace-tok-0001', userId: 'ou_1', issuedAt: exp - 60_000,
          expiresAt: exp, status: 'revoked',
        }),
      },
      {
        prefix: DASHBOARD_SESSION_SID_GC_PREFIX, grace: DASHBOARD_SESSION_RETENTION_GRACE_MS,
        insideId: sidIdIn, outsideId: sidIdOut,
        value: (id, exp) => validDashboardSid(exp, 'revoked', id),
      },
      {
        prefix: DASHBOARD_SESSION_OUTBOX_GC_PREFIX, grace: DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS,
        insideId: 'sid-outbox-grace-in', outsideId: 'sid-outbox-grace-out',
        value: (id, updatedAt) => ({
          version: 1,
          type: 'botmux.dashboard-session.revocation-outbox',
          authSessionId: id,
          reason: 'logout',
          status: 'done',
          createdAt: Math.max(0, updatedAt - 1_000),
          updatedAt,
        }),
      },
      {
        prefix: WEBHOOK_IDEMPOTENCY_GC_PREFIX, grace: WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS,
        insideId: 'grace-webhook-in', outsideId: 'grace-webhook-out',
        value: (_id, exp) => ({ version: 1, type: 'botmux.webhook-idempotency', expiresAt: exp }),
      },
    ];
    for (const c of cases) {
      await seedAux(store, `${c.prefix}${c.insideId}`, c.value(c.insideId, nowMs - c.grace + 1));
      await seedAux(store, `${c.prefix}${c.outsideId}`, c.value(c.outsideId, nowMs - c.grace - 1));
    }

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-grace', now: () => nowMs });
    const res = await gc.sweepOnce();
    for (const c of cases) {
      expect(deletedKeys.has(`${c.prefix}${c.insideId}`), `${c.prefix} inside grace must survive`).toBe(false);
      expect(deletedKeys.has(`${c.prefix}${c.outsideId}`), `${c.prefix} past grace must be deleted`).toBe(true);
    }
    expect(res.deleted).toBe(cases.length);
  });

  it('covers the #4612 trigger-session ownership records with their 30m TTL shape', async () => {
    const nowMs = 55_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const expiredKey = `${TRIGGER_SESSION_GC_PREFIX}trigger-old`;
    const liveKey = `${TRIGGER_SESSION_GC_PREFIX}trigger-live`;
    await seedAux(store, expiredKey, validTriggerSession('trigger-old', nowMs - 31 * 60_000));
    await seedAux(store, liveKey, validTriggerSession('trigger-live', nowMs + 29 * 60_000));

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-trigger', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.byNamespace['trigger-session']?.deleted).toBe(1);
    expect(deletedKeys.has(expiredKey)).toBe(true);
    expect(deletedKeys.has(liveKey)).toBe(false);
  });

  it('shares one in-flight sweep between concurrent runNow calls and drains on stop', async () => {
    const nowMs = 54_000_000;
    const { store } = createDeletableTestStore(() => nowMs);
    const runtime = startDurableAuxiliaryGcRuntime({
      store,
      ownerId: 'gc-dedup',
      intervalMs: 60_000,
      initialDelayMs: 60_000,
      now: () => nowMs,
    });
    const first = runtime.runNow();
    const second = runtime.runNow();
    expect(first).toBe(second);
    const res = await first;
    expect(res.supported).toBe(true);
    await runtime.stop();
  });

  it('treats key/payload identity mismatch and impossible time ordering as corrupt retention', async () => {
    let nowMs = 56_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    // Terminal key says key-a but the payload sessionId says payload-b: the
    // key-aware producer parser rejects this identity mismatch.
    const mismatchKey = `${TERMINAL_ROUTE_GC_PREFIX}key-a`;
    await seedAux(store, mismatchKey, validTerminalRoute('payload-b', nowMs - 20 * 60_000));
    // Dashboard tok with expiresAt <= issuedAt: the real parser rejects it.
    const badOrderHash = 'e'.repeat(43);
    const badOrderKey = `${DASHBOARD_SESSION_TOK_GC_PREFIX}${badOrderHash}`;
    await seedAux(store, badOrderKey, {
      version: 1, type: 'botmux.dashboard-session', tokenHash: badOrderHash,
      authSessionId: 'sid-order-0001', userId: 'ou_1', issuedAt: nowMs,
      expiresAt: nowMs - 20 * 60_000, status: 'revoked',
    });
    // Positive control: a coherent expired terminal record is deleted on pass 1.
    const goodKey = `${TERMINAL_ROUTE_GC_PREFIX}good-coherent`;
    await seedAux(store, goodKey, validTerminalRoute('good-coherent', nowMs - 20 * 60_000));

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-identity', now: () => nowMs });
    const pass1 = await gc.sweepOnce();
    expect(deletedKeys.has(goodKey)).toBe(true);
    expect(deletedKeys.has(mismatchKey)).toBe(false);
    expect(deletedKeys.has(badOrderKey)).toBe(false);
    expect(pass1.deleted).toBe(1);

    nowMs += 25 * 60 * 60_000;
    await gc.sweepOnce();
    expect(deletedKeys.has(mismatchKey)).toBe(true);
    expect(deletedKeys.has(badOrderKey)).toBe(true);
  });

  it('advances the high-water cursor past a persistently occupied page head so the tail is reached', async () => {
    const nowMs = 57_000_000;
    const { baseStore, store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const headKey = `${TERMINAL_ROUTE_GC_PREFIX}a-occupied`;
    const tailKey = `${TERMINAL_ROUTE_GC_PREFIX}z-tail`;
    await seedAux(store, headKey, validTerminalRoute('a-occupied', nowMs - 20 * 60_000));
    await seedAux(store, tailKey, validTerminalRoute('z-tail', nowMs - 20 * 60_000));
    // A live writer holds the head key lease for the whole scenario.
    const held = await baseStore.acquireSessionLease({
      sessionKey: headKey, ownerId: 'persistent-writer', leaseDurationMs: 60_000,
    });
    expect(held.kind).toBe('acquired');

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-occ', now: () => nowMs });
    const pass1 = await gc.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 256, maxPagesPerNamespace: 1 });
    expect(pass1.skippedOccupied).toBe(1);
    expect(deletedKeys.has(headKey)).toBe(false);
    // The budget is consumed by the head attempt; the unhandled tail stays.
    expect(deletedKeys.has(tailKey)).toBe(false);

    const pass2 = await gc.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 256, maxPagesPerNamespace: 1 });
    // The cursor advanced past the handled head; the tail is now reachable.
    expect(deletedKeys.has(tailKey)).toBe(true);
    expect(deletedKeys.has(headKey)).toBe(false);
    expect(pass2.deleted).toBe(1);

    if (held.kind === 'acquired') {
      await baseStore.releaseSessionLease(held.lease).catch(() => undefined);
    }
    const pass3 = await gc.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 256, maxPagesPerNamespace: 1 });
    expect(deletedKeys.has(headKey)).toBe(true);
    expect(pass3.deleted).toBeGreaterThanOrEqual(1);
  });

  it('advances past a persistently conflicting page head so the tail is reached', async () => {
    const nowMs = 58_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const headKey = `${TERMINAL_ROUTE_GC_PREFIX}a-conflict`;
    const tailKey = `${TERMINAL_ROUTE_GC_PREFIX}z-tail2`;
    await seedAux(store, headKey, validTerminalRoute('a-conflict', nowMs - 20 * 60_000));
    await seedAux(store, tailKey, validTerminalRoute('z-tail2', nowMs - 20 * 60_000));
    const conflictStore = {
      ...store,
      deleteAuxiliaryState: async (input: { lease: SessionLease; expectedRevision: number }) => {
        if (input.lease.sessionKey === headKey) return { kind: 'conflict' };
        return store.deleteAuxiliaryState(input);
      },
    };

    const gc = createDurableAuxiliaryGc({ store: conflictStore, ownerId: 'gc-conf', now: () => nowMs });
    const pass1 = await gc.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 256, maxPagesPerNamespace: 1 });
    expect(pass1.skippedConflict).toBe(1);
    expect(deletedKeys.has(tailKey)).toBe(false);

    const pass2 = await gc.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 256, maxPagesPerNamespace: 1 });
    expect(deletedKeys.has(tailKey)).toBe(true);
    expect(pass2.deleted).toBe(1);

    // The persistently conflicting head is retried after the wrap and keeps failing.
    const pass3 = await gc.sweepOnce({ maxDeletesPerPass: 1, pageLimit: 256, maxPagesPerNamespace: 1 });
    expect(deletedKeys.has(headKey)).toBe(false);
    expect(pass3.skippedConflict).toBeGreaterThanOrEqual(1);
  });

  it('fences a stale cursor write that arrives after the new owner checkpoint', async () => {
    let nowMs = 59_000_000;
    const { baseStore, store } = createDeletableTestStore(() => nowMs);
    const keyA = `${TERMINAL_ROUTE_GC_PREFIX}a-old`;
    const keyB = `${TERMINAL_ROUTE_GC_PREFIX}b-live`;
    const keyC = `${TERMINAL_ROUTE_GC_PREFIX}c-old`;
    await seedAux(store, keyA, validTerminalRoute('a-old', nowMs - 20 * 60_000));
    await seedAux(store, keyB, validTerminalRoute('b-live', nowMs + 3_600_000));
    await seedAux(store, keyC, validTerminalRoute('c-old', nowMs - 20 * 60_000));

    let releaseOldWrite: () => void = () => undefined;
    const oldWriteGate = new Promise<void>(resolve => { releaseOldWrite = resolve; });
    let markOldWriteEntered: () => void = () => undefined;
    const oldWriteEntered = new Promise<void>(resolve => { markOldWriteEntered = resolve; });
    let armed = true;
    const oldStore = {
      ...store,
      writeAuxiliaryState: async (input: WriteAuxiliaryStateInput) => {
        if (armed && input.lease.sessionKey === DURABLE_AUXILIARY_GC_CURSOR_KEY) {
          armed = false;
          markOldWriteEntered();
          await oldWriteGate;
        }
        return store.writeAuxiliaryState(input);
      },
    };
    const namespaces = [createDefaultAuxiliaryGcNamespaces()[0]!];
    const oldGc = createDurableAuxiliaryGc({ store: oldStore, ownerId: 'gc-old', now: () => nowMs, namespaces });
    const oldPass = oldGc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    await oldWriteEntered;
    nowMs += 31_000;

    const newGc = createDurableAuxiliaryGc({ store, ownerId: 'gc-new', now: () => nowMs, namespaces });
    await newGc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect((await readCursorNamespace(baseStore))?.afterStateKey).toBe(keyB);

    // The delayed write still carries old owner+epoch; the provider rejects it
    // before CAS, so the newer high-water mark remains untouched.
    releaseOldWrite();
    const oldResult = await oldPass;
    expect(oldResult.skippedReason).toBe('lease_lost');
    expect((await readCursorNamespace(baseStore))?.afterStateKey).toBe(keyB);
  });

  it('lets the current owner advance after an older owner checkpoint', async () => {
    let nowMs = 59_100_000;
    const { baseStore, store } = createDeletableTestStore(() => nowMs);
    const keyA = `${TERMINAL_ROUTE_GC_PREFIX}a-old`;
    const keyB = `${TERMINAL_ROUTE_GC_PREFIX}b-live`;
    const keyC = `${TERMINAL_ROUTE_GC_PREFIX}c-old`;
    await seedAux(store, keyA, validTerminalRoute('a-old', nowMs - 20 * 60_000));
    await seedAux(store, keyB, validTerminalRoute('b-live', nowMs + 3_600_000));
    await seedAux(store, keyC, validTerminalRoute('c-old', nowMs - 20 * 60_000));
    const namespaces = [createDefaultAuxiliaryGcNamespaces()[0]!];

    const oldGc = createDurableAuxiliaryGc({ store, ownerId: 'gc-old-first', now: () => nowMs, namespaces });
    await oldGc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect((await readCursorNamespace(baseStore))?.afterStateKey).toBe(keyA);

    nowMs += 31_000;
    const newGc = createDurableAuxiliaryGc({ store, ownerId: 'gc-new-second', now: () => nowMs, namespaces });
    await newGc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect((await readCursorNamespace(baseStore))?.afterStateKey).toBe(keyB);
  });

  it('revalidates the cluster lease and retries a cursor CAS conflict with the latest revision', async () => {
    const nowMs = 59_200_000;
    const { baseStore, store } = createDeletableTestStore(() => nowMs);
    const keyA = `${TERMINAL_ROUTE_GC_PREFIX}a-old`;
    const keyB = `${TERMINAL_ROUTE_GC_PREFIX}b-live`;
    const keyC = `${TERMINAL_ROUTE_GC_PREFIX}c-old`;
    await seedAux(store, keyA, validTerminalRoute('a-old', nowMs - 20 * 60_000));
    await seedAux(store, keyB, validTerminalRoute('b-live', nowMs + 3_600_000));
    await seedAux(store, keyC, validTerminalRoute('c-old', nowMs - 20 * 60_000));

    let cursorAttempts = 0;
    const conflictOnceStore = {
      ...store,
      writeAuxiliaryState: async (input: WriteAuxiliaryStateInput) => {
        if (input.lease.sessionKey === DURABLE_AUXILIARY_GC_CURSOR_KEY) {
          cursorAttempts += 1;
          if (cursorAttempts === 1) return { kind: 'conflict' as const };
        }
        return store.writeAuxiliaryState(input);
      },
    };
    const namespaces = [createDefaultAuxiliaryGcNamespaces()[0]!];
    const gc = createDurableAuxiliaryGc({ store: conflictOnceStore, ownerId: 'gc-cas-retry', now: () => nowMs, namespaces });
    const result = await gc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect(result.skippedReason).toBeUndefined();
    expect(cursorAttempts).toBe(2);
    expect((await readCursorNamespace(baseStore))?.afterStateKey).toBe(keyA);
  });

  it('guarantees a periodic wrap so a recovered head is retried under continual tail appends', async () => {
    const nowMs = 59_300_000;
    const { baseStore, store } = createDeletableTestStore(() => nowMs);
    const headKey = `${TERMINAL_ROUTE_GC_PREFIX}a-recovered`;
    await seedAux(store, headKey, validTerminalRoute('a-recovered', nowMs - 20 * 60_000));
    for (const id of ['b-old', 'c-old']) {
      await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}${id}`, validTerminalRoute(id, nowMs - 20 * 60_000));
    }
    const held = await baseStore.acquireSessionLease({
      sessionKey: headKey, ownerId: 'temporary-writer', leaseDurationMs: 60_000,
    });
    expect(held.kind).toBe('acquired');

    let headAttempts = 0;
    const countingStore = {
      ...store,
      acquireSessionLease: async (input: { sessionKey: string; ownerId: string; leaseDurationMs: number }) => {
        if (input.sessionKey === headKey) headAttempts += 1;
        return store.acquireSessionLease(input);
      },
    };
    const namespaces = [createDefaultAuxiliaryGcNamespaces()[0]!];
    const gc = createDurableAuxiliaryGc({ store: countingStore, ownerId: 'gc-periodic-wrap', now: () => nowMs, namespaces });
    const options = { maxDeletesPerPass: 1, pageLimit: 1, maxPagesPerNamespace: 1 };
    const first = await gc.sweepOnce(options);
    expect(first.skippedOccupied).toBe(1);
    expect(headAttempts).toBe(1);
    if (held.kind === 'acquired') await baseStore.releaseSessionLease(held.lease);

    for (let pass = 0; pass < 3; pass += 1) {
      const id = `z-old-${pass}`;
      await seedAux(store, `${TERMINAL_ROUTE_GC_PREFIX}${id}`, validTerminalRoute(id, nowMs - 20 * 60_000));
      const result = await gc.sweepOnce(options);
      expect(result.deleted).toBe(1);
      expect(headAttempts).toBe(1);
      expect(await store.readAuxiliaryState(headKey)).not.toBeUndefined();
      const cursor = await readCursorNamespace(baseStore);
      if (pass === 2) expect(cursor?.afterStateKey, `append pass ${pass}`).toBeNull();
      else expect(cursor?.afterStateKey, `append pass ${pass}`).not.toBeNull();
    }

    // The fourth advancing checkpoint forced a wrap; this fifth pass retries
    // and removes the recovered head while newly appended tails keep moving.
    const fifth = await gc.sweepOnce(options);
    expect(fifth.deleted).toBe(1);
    expect(headAttempts).toBe(2);
    expect(await store.readAuxiliaryState(headKey)).toBeUndefined();
  });

  it('stops before a later key when a slow read loses the cluster lease', async () => {
    let nowMs = 59_400_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const keyA = `${TERMINAL_ROUTE_GC_PREFIX}a-slow`;
    const keyB = `${TERMINAL_ROUTE_GC_PREFIX}b-later`;
    await seedAux(store, keyA, validTerminalRoute('a-slow', nowMs - 20 * 60_000));
    await seedAux(store, keyB, validTerminalRoute('b-later', nowMs - 20 * 60_000));

    let releaseRead: () => void = () => undefined;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let markReadEntered: () => void = () => undefined;
    const readEntered = new Promise<void>(resolve => { markReadEntered = resolve; });
    let readArmed = true;
    const slowStore = {
      ...store,
      readAuxiliaryState: async (stateKey: string) => {
        if (readArmed && stateKey === keyA) {
          readArmed = false;
          markReadEntered();
          await readGate;
        }
        return store.readAuxiliaryState(stateKey);
      },
    };
    const namespaces = [createDefaultAuxiliaryGcNamespaces()[0]!];
    const oldGc = createDurableAuxiliaryGc({ store: slowStore, ownerId: 'gc-slow-read', now: () => nowMs, namespaces });
    const oldPass = oldGc.sweepOnce();
    await readEntered;

    let releaseNewDelete: () => void = () => undefined;
    const newDeleteGate = new Promise<void>(resolve => { releaseNewDelete = resolve; });
    let markNewDeleted: () => void = () => undefined;
    const newDeleted = new Promise<void>(resolve => { markNewDeleted = resolve; });
    const newStore = {
      ...store,
      deleteAuxiliaryState: async (input: { lease: SessionLease; expectedRevision: number }) => {
        const result = await store.deleteAuxiliaryState(input);
        if (input.lease.sessionKey === keyA) {
          markNewDeleted();
          await newDeleteGate;
        }
        return result;
      },
    };
    const newGc = createDurableAuxiliaryGc({ store: newStore, ownerId: 'gc-new-owner', now: () => nowMs, namespaces });
    nowMs += 31_000;
    const newPass = newGc.sweepOnce();
    await newDeleted;

    releaseRead();
    const oldResult = await oldPass;
    expect(oldResult.skippedReason).toBe('lease_lost');
    expect(oldResult.deleted).toBe(0);
    // B is still inside its first delete response; A must not delete b after
    // discovering that a disappeared during its lease-losing read.
    expect(deletedKeys.has(keyB)).toBe(false);
    releaseNewDelete();
    await newPass;
  });

  it('does not issue a cursor write when the checkpoint fence finds a stale lease', async () => {
    let nowMs = 59_500_000;
    const { store } = createDeletableTestStore(() => nowMs);
    const key = `${TERMINAL_ROUTE_GC_PREFIX}checkpoint-lost`;
    await seedAux(store, key, validTerminalRoute('checkpoint-lost', nowMs - 20 * 60_000));
    let cursorWrites = 0;
    const gatedStore = {
      ...store,
      releaseSessionLease: async (lease: SessionLease) => {
        const result = await store.releaseSessionLease(lease);
        if (lease.sessionKey === key) nowMs += 31_000;
        return result;
      },
      writeAuxiliaryState: async (input: WriteAuxiliaryStateInput) => {
        if (input.lease.sessionKey === DURABLE_AUXILIARY_GC_CURSOR_KEY) cursorWrites += 1;
        return store.writeAuxiliaryState(input);
      },
    };
    const namespaces = [createDefaultAuxiliaryGcNamespaces()[0]!];
    const gc = createDurableAuxiliaryGc({ store: gatedStore, ownerId: 'gc-checkpoint-stale', now: () => nowMs, namespaces });
    const result = await gc.sweepOnce();
    expect(result.skippedReason).toBe('lease_lost');
    expect(cursorWrites).toBe(0);
  });

  it('stop() bounded-waits for an in-flight gated sweep', async () => {
    const nowMs = Date.now();
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const key = `${TERMINAL_ROUTE_GC_PREFIX}drain-sess`;
    await seedAux(store, key, validTerminalRoute('drain-sess', nowMs - 20 * 60_000));

    let resolveGate: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { resolveGate = resolve; });
    let resolveEntered: () => void = () => undefined;
    const enteredFirstList = new Promise<void>(resolve => { resolveEntered = resolve; });
    let listCalls = 0;
    const gatedStore = {
      ...store,
      listAuxiliaryStates: async (input: { prefix: string; afterStateKey?: string; limit: number }) => {
        listCalls += 1;
        if (listCalls === 1) {
          resolveEntered();
          await gate;
        }
        return store.listAuxiliaryStates(input);
      },
    };

    const runtime = startDurableAuxiliaryGcRuntime({
      store: gatedStore,
      ownerId: 'gc-drain',
      intervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    const sweep = runtime.runNow();
    await enteredFirstList;

    const stopPromise = runtime.stop();
    let settled = false;
    void stopPromise.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(settled).toBe(false); // stop drains the in-flight sweep instead of returning immediately

    resolveGate();
    await stopPromise;
    await sweep;
    expect(deletedKeys.has(key)).toBe(true);
  }, 30_000);
});
