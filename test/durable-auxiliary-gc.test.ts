import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableAuxiliaryStateRecord, DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  createDurableAuxiliaryGc,
  DASHBOARD_SESSION_SID_GC_PREFIX,
  DASHBOARD_SESSION_TOK_GC_PREFIX,
  DASHBOARD_SESSION_RETENTION_GRACE_MS,
  DURABLE_AUXILIARY_GC_CURSOR_PREFIX,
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
import type { SessionLease } from '../src/services/durable-coordination.js';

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
      const res = await baseStore.listAuxiliaryStates(input);
      return {
        records: res.records.filter(r => !deletedKeys.has(r.stateKey)),
        ...(res.nextStateKey ? { nextStateKey: res.nextStateKey } : {}),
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
// now runs the same full validation before applying a namespace expiry rule.
const VALID_TOKEN_HASH = 'a'.repeat(43);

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

function validTriggerSession(sessionId: string, expiresAt: number): DurableJson {
  return {
    version: 1, type: 'botmux.replica-pool.trigger-session',
    sessionId, ownerReplicaId: 'r-a', larkAppId: 'cli_a',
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

function validDashboardSid(expiresAt: number, status: 'active' | 'revoked' = 'revoked'): DurableJson {
  return {
    version: 1, type: 'botmux.dashboard-session.sid', authSessionId: 'sid-valid-0001',
    status, expiresAt,
  };
}

afterEach(() => {
  while (activeStores.length > 0) activeStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('unified durable auxiliary retention GC', () => {
  it('returns supported=false cleanly when store does not implement deleteAuxiliaryState', async () => {
    let nowMs = 1_000_000;
    const { baseStore } = createDeletableTestStore(() => nowMs);
    const gc = createDurableAuxiliaryGc({ store: baseStore, ownerId: 'gc-a', now: () => nowMs });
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
    await seedAux(store, `${DASHBOARD_SESSION_TOK_GC_PREFIX}tok_revoked_still_needed`, {
      version: 1, type: 'botmux.dashboard-session', tokenHash: 'a'.repeat(43),
      authSessionId: 'sid_revoked_still_needed', userId: 'ou_1', issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 600_000, status: 'revoked', revokedAt: nowMs - 10_000,
    });
    await seedAux(store, `${DASHBOARD_SESSION_TOK_GC_PREFIX}tok_expired_old`, {
      version: 1, type: 'botmux.dashboard-session', tokenHash: 'b'.repeat(43),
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
    expect(deletedKeys.has(`${DASHBOARD_SESSION_TOK_GC_PREFIX}tok_expired_old`)).toBe(true);
    expect(deletedKeys.has(`${DASHBOARD_SESSION_SID_GC_PREFIX}sid_expired_old`)).toBe(true);
    expect(deletedKeys.has(`${WEBHOOK_IDEMPOTENCY_GC_PREFIX}conn-1::key-old`)).toBe(true);

    // Live records, recent offline peers, active revocation tombstones, and recent future-version records stay intact!
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-live`)).toBe(false);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-online`)).toBe(false);
    expect(deletedKeys.has(`${PEER_ENDPOINT_GC_PREFIX}r-recent-offline`)).toBe(false);
    expect(deletedKeys.has(`${DASHBOARD_SESSION_TOK_GC_PREFIX}tok_revoked_still_needed`)).toBe(false);
    expect(deletedKeys.has(`${WEBHOOK_IDEMPOTENCY_GC_PREFIX}conn-1::key-live`)).toBe(false);
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-future-v2`)).toBe(false);

    // Advance past 24h corrupt retention -> now the unknown corrupt record IS pruned!
    nowMs += 25 * 60 * 60_000;
    const secondPass = await gc.sweepOnce();
    expect(deletedKeys.has(`${TERMINAL_ROUTE_GC_PREFIX}sess-future-v2`)).toBe(true);
    expect(secondPass.deleted).toBeGreaterThanOrEqual(1);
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

    // With maxDeletesPerPass=5 across 6 namespaces, terminal-route cannot starve webhook-idempotency!
    const fairRes = await gc.sweepOnce({ maxDeletesPerPass: 5 });
    expect(fairRes.deleted).toBe(3); // 1 from terminal-route (fair share ceil(5/6)=1) + 2 from webhook-idempotency!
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
    const nextRes = await gc.sweepOnce({ maxDeletesPerPass: 20 });
    expect(nextRes.skippedOccupied).toBe(1);
    expect(nextRes.byNamespace['terminal-route']?.deleted).toBe(3);
    expect(deletedKeys.has(remainingKey)).toBe(false);
    if (keyHeld.kind === 'acquired') await store.releaseSessionLease(keyHeld.lease);

    // Runtime wrapper drains the remaining 2 expired rows cleanly and stops without leaking timers.
    const runtime = startDurableAuxiliaryGcRuntime({
      store,
      ownerId: 'gc-runtime',
      intervalMs: 60_000,
      initialDelayMs: 60_000,
      now: () => nowMs,
    });
    const runRes = await runtime.runNow();
    expect(runRes.deleted).toBe(2);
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
    const cursorAfterPass1 = await baseStore.readAuxiliaryState(`${DURABLE_AUXILIARY_GC_CURSOR_PREFIX}terminal-route`);
    expect((cursorAfterPass1?.value as { afterStateKey?: string } | undefined)?.afterStateKey).toBe(liveKey);

    const pass2 = await gc.sweepOnce({ pageLimit: 1, maxPagesPerNamespace: 1 });
    expect(pass2.deleted).toBe(1);
    expect(deletedKeys.has(tailKey)).toBe(true);
    const cursorAfterPass2 = await baseStore.readAuxiliaryState(`${DURABLE_AUXILIARY_GC_CURSOR_PREFIX}terminal-route`);
    expect((cursorAfterPass2?.value as { afterStateKey?: string | null } | undefined)?.afterStateKey).toBeNull();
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
        if (listCalls === 1) {
          resolveEntered();
          await gate;
        }
        return store.listAuxiliaryStates(input);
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
  }, 30_000);

  it('applies every namespace retention grace as a strict boundary and covers trigger-session', async () => {
    const nowMs = 53_000_000;
    const { store, deletedKeys } = createDeletableTestStore(() => nowMs);
    const cases: Array<{
      prefix: string;
      grace: number;
      insideKey: string;
      outsideKey: string;
      value: (expiresAt: number) => DurableJson;
    }> = [
      { prefix: TERMINAL_ROUTE_GC_PREFIX, grace: TERMINAL_ROUTE_RETENTION_GRACE_MS, insideKey: 'grace-terminal-in', outsideKey: 'grace-terminal-out', value: exp => validTerminalRoute('grace-terminal', exp) },
      { prefix: PEER_ENDPOINT_GC_PREFIX, grace: PEER_ENDPOINT_RETENTION_GRACE_MS, insideKey: 'grace-peer-in', outsideKey: 'grace-peer-out', value: exp => validPeerEndpoint('grace-peer', exp) },
      { prefix: TRIGGER_SESSION_GC_PREFIX, grace: TRIGGER_SESSION_RETENTION_GRACE_MS, insideKey: 'grace-trigger-in', outsideKey: 'grace-trigger-out', value: exp => validTriggerSession('grace-trigger', exp) },
      { prefix: DASHBOARD_SESSION_TOK_GC_PREFIX, grace: DASHBOARD_SESSION_RETENTION_GRACE_MS, insideKey: 'grace-tok-in', outsideKey: 'grace-tok-out', value: exp => validDashboardTok(exp) },
      { prefix: DASHBOARD_SESSION_SID_GC_PREFIX, grace: DASHBOARD_SESSION_RETENTION_GRACE_MS, insideKey: 'grace-sid-in', outsideKey: 'grace-sid-out', value: exp => validDashboardSid(exp) },
      {
        prefix: WEBHOOK_IDEMPOTENCY_GC_PREFIX, grace: WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS,
        insideKey: 'grace-webhook-in', outsideKey: 'grace-webhook-out',
        value: exp => ({ version: 1, type: 'botmux.webhook-idempotency', expiresAt: exp }),
      },
    ];
    for (const c of cases) {
      await seedAux(store, `${c.prefix}${c.insideKey}`, c.value(nowMs - c.grace + 1));
      await seedAux(store, `${c.prefix}${c.outsideKey}`, c.value(nowMs - c.grace - 1));
    }

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-grace', now: () => nowMs });
    const res = await gc.sweepOnce();
    for (const c of cases) {
      expect(deletedKeys.has(`${c.prefix}${c.insideKey}`), `${c.prefix} inside grace must survive`).toBe(false);
      expect(deletedKeys.has(`${c.prefix}${c.outsideKey}`), `${c.prefix} past grace must be deleted`).toBe(true);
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
});
