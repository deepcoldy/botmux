import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DashboardSessionStore, hashDashboardSessionToken } from '../src/dashboard/h5-auth.js';
import type { DurableAuxiliaryStateRecord, DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  createDefaultAuxiliaryGcNamespaces,
  createDurableAuxiliaryGc,
  DASHBOARD_SESSION_OUTBOX_GC_PREFIX,
  DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS,
  DURABLE_AUXILIARY_GC_CURSOR_KEY,
} from '../src/services/durable-auxiliary-gc.js';
import {
  createDurableDashboardSessionStore,
  createDurableDashboardSessionSync,
  DURABLE_DASHBOARD_SESSION_VERSION,
  durableDashboardSessionOutboxKey,
  parseDurableDashboardSessionRevocationIntent,
} from '../src/services/durable-dashboard-session.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];

function createRealStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-aux-gc-outbox-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now });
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
    ownerId: 'test-seeder',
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

function validOutboxEnvelope(input: {
  authSessionId: string;
  status: 'pending' | 'done';
  createdAt: number;
  updatedAt: number;
  reason?: 'logout' | 'expired';
  tokenHash?: string;
  sourceReplicaId?: string;
}): DurableJson {
  return {
    version: DURABLE_DASHBOARD_SESSION_VERSION,
    type: 'botmux.dashboard-session.revocation-outbox',
    authSessionId: input.authSessionId,
    ...(input.tokenHash ? { tokenHash: input.tokenHash } : {}),
    reason: input.reason ?? 'logout',
    status: input.status,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    ...(input.sourceReplicaId ? { sourceReplicaId: input.sourceReplicaId } : {}),
  };
}

async function readOutboxCursor(
  store: SqliteDurableCoordinationStore,
): Promise<{ afterStateKey: string | null; nonWrapPasses: number } | undefined> {
  const record = await store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY);
  const value = record?.value as {
    namespaces?: Record<string, { afterStateKey: string | null; nonWrapPasses: number }>;
  } | undefined;
  return value?.namespaces?.['dashboard-session-outbox'];
}

afterEach(() => {
  while (activeStores.length > 0) activeStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('dashboard-session revocation outbox done-row retention GC (#4627)', () => {
  it('deletes expired done outbox rows at and past retention while preserving unexpired done rows on real SQLite store', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const sessionStore = createDurableDashboardSessionStore({
      store,
      ownerId: 'replica-a:1',
      now: () => nowMs,
    });

    const sidExactBoundary = 'sid-done-exact-0001';
    const sidPastBoundary = 'sid-done-past-0002';
    const sidInsideRetention = 'sid-done-fresh-0003';
    const tokenHash = hashDashboardSessionToken('raw-session-token-for-outbox-gc-test-0001');

    // Create real revocation outbox rows through the production durable session store.
    expect(await sessionStore.writeRevocationIntent({
      authSessionId: sidPastBoundary,
      tokenHash,
      reason: 'logout',
      sourceReplicaId: 'replica-a',
    })).toEqual({ kind: 'written' });
    expect(await sessionStore.writeRevocation({
      authSessionId: sidPastBoundary,
      tokenHash,
      reason: 'logout',
      sourceReplicaId: 'replica-a',
    })).toEqual({ kind: 'written' });
    expect(await sessionStore.markRevocationIntentDone(sidPastBoundary)).toEqual({ kind: 'written' });

    // Advance 10s so sidExactBoundary finishes 10s after sidPastBoundary.
    nowMs += 10_000;
    expect(await sessionStore.writeRevocationIntent({
      authSessionId: sidExactBoundary,
      reason: 'expired',
      sourceReplicaId: 'replica-a',
    })).toEqual({ kind: 'written' });
    expect(await sessionStore.writeRevocation({
      authSessionId: sidExactBoundary,
      reason: 'expired',
      sourceReplicaId: 'replica-a',
    })).toEqual({ kind: 'written' });
    expect(await sessionStore.markRevocationIntentDone(sidExactBoundary)).toEqual({ kind: 'written' });
    const exactDoneAt = nowMs;

    // Advance 1ms so sidInsideRetention is 1ms newer than sidExactBoundary.
    nowMs += 1;
    expect(await sessionStore.writeRevocationIntent({
      authSessionId: sidInsideRetention,
      reason: 'logout',
    })).toEqual({ kind: 'written' });
    expect(await sessionStore.markRevocationIntentDone(sidInsideRetention)).toEqual({ kind: 'written' });

    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-replica-a',
      now: () => nowMs,
    });

    // Immediately after completion: all 3 done rows are well within retention.
    const passEarly = await gc.sweepOnce();
    expect(passEarly.supported).toBe(true);
    expect(passEarly.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 3,
      deleted: 0,
      skippedLive: 3,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidPastBoundary))).toBeDefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidExactBoundary))).toBeDefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidInsideRetention))).toBeDefined();

    // Advance to exact retention boundary of sidExactBoundary:
    // - sidPastBoundary: now - updatedAt === retention + 10_000 (>= retention -> DELETED)
    // - sidExactBoundary: now - updatedAt === retention (>= retention -> DELETED)
    // - sidInsideRetention: now - updatedAt === retention - 1 (< retention -> PRESERVED)
    nowMs = exactDoneAt + DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS;
    const passBoundary = await gc.sweepOnce();
    expect(passBoundary.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 3,
      deleted: 2,
      skippedLive: 1,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidPastBoundary))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidExactBoundary))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidInsideRetention))).toBeDefined();

    // Advance 1ms further -> sidInsideRetention reaches exact retention boundary and is deleted.
    nowMs += 1;
    const passFinal = await gc.sweepOnce();
    expect(passFinal.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 1,
      deleted: 1,
      skippedLive: 0,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidInsideRetention))).toBeUndefined();

    // Re-revoking an authSessionId whose done outbox row was GC'd succeeds cleanly.
    expect(await sessionStore.writeRevocationIntent({
      authSessionId: sidPastBoundary,
      reason: 'logout',
    })).toEqual({ kind: 'written' });
    const reCreated = await sessionStore.readRevocationIntent(sidPastBoundary);
    expect(reCreated?.status).toBe('pending');
  });

  it('bases done-row retention on updatedAt (completion time), not the older createdAt of a long-pending intent', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);

    // An intent that stayed pending for 10 days before the sid/tok revocation
    // finally published and the row was marked done one hour ago. Retention must
    // run from the completion (updatedAt), so the post-done safety window is the
    // full grace even though createdAt is already far older than the grace.
    const sidLongPending = 'sid-long-pending-updated-basis';
    const createdAt = nowMs - 10 * 24 * 60 * 60_000;
    const doneAt = nowMs - 60 * 60_000;
    await seedAux(
      store,
      durableDashboardSessionOutboxKey(sidLongPending),
      validOutboxEnvelope({
        authSessionId: sidLongPending,
        status: 'done',
        createdAt,
        updatedAt: doneAt,
      }),
    );

    // Positive control: a done row whose updatedAt is already past grace is deleted.
    const sidControl = 'sid-updated-basis-control';
    const expiredAt = nowMs - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;
    await seedAux(
      store,
      durableDashboardSessionOutboxKey(sidControl),
      validOutboxEnvelope({
        authSessionId: sidControl,
        status: 'done',
        createdAt: expiredAt,
        updatedAt: expiredAt,
      }),
    );

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-updated-basis', now: () => nowMs });
    const passFresh = await gc.sweepOnce();
    expect(passFresh.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 2,
      deleted: 1,
      skippedLive: 1,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidLongPending))).toBeDefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidControl))).toBeUndefined();

    // Once updatedAt itself crosses the grace boundary, the row is removed.
    nowMs = doneAt + DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS + 1;
    const passOld = await gc.sweepOnce();
    expect(passOld.byNamespace['dashboard-session-outbox']?.deleted).toBe(1);
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidLongPending))).toBeUndefined();
  });

  it('never GCs done rows whose timestamps are numeric strings even though the shared reader normalizes them', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const sidStringDone = 'sid-string-ts-done-001';
    const oldTs = nowMs - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;
    // The shared parser keeps the historical Number() normalization for reads,
    // but GC must not treat string timestamps as trustworthy expiry evidence.
    await seedAux(
      store,
      durableDashboardSessionOutboxKey(sidStringDone),
      validOutboxEnvelope({
        authSessionId: sidStringDone,
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      }) as DurableJson,
    );
    // Rewrite the two timestamps as decimal strings through the raw store.
    const stringKey = durableDashboardSessionOutboxKey(sidStringDone);
    const rec = await store.readAuxiliaryState(stringKey);
    expect(rec).toBeDefined();
    const lease = await store.acquireSessionLease({ sessionKey: stringKey, ownerId: 'string-writer', leaseDurationMs: 10_000 });
    if (lease.kind === 'acquired' && rec) {
      const value = {
        ...(rec.value as Record<string, unknown>),
        createdAt: String(oldTs),
        updatedAt: String(oldTs),
      };
      const written = await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: rec.revision, value: value as DurableJson });
      expect(written.kind).toBe('written');
      await store.releaseSessionLease(lease.lease).catch(() => undefined);
    }

    // Positive control: a canonical numeric done row past grace is deleted.
    const sidNumericControl = 'sid-numeric-ts-control';
    await seedAux(
      store,
      durableDashboardSessionOutboxKey(sidNumericControl),
      validOutboxEnvelope({
        authSessionId: sidNumericControl,
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      }),
    );

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-string-ts', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.byNamespace['dashboard-session-outbox']?.deleted).toBe(1);
    expect(await store.readAuxiliaryState(stringKey)).toBeDefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidNumericControl))).toBeUndefined();

    // The read parser still accepts numeric strings (read compatibility).
    expect(() => parseDurableDashboardSessionRevocationIntent({
      version: DURABLE_DASHBOARD_SESSION_VERSION,
      type: 'botmux.dashboard-session.revocation-outbox',
      authSessionId: sidStringDone,
      reason: 'logout',
      status: 'done',
      createdAt: String(oldTs),
      updatedAt: String(oldTs),
    })).not.toThrow();
  });

  it('NEVER deletes pending outbox rows regardless of age and preserves peer fail-closed revocation signal', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const sessionStore = createDurableDashboardSessionStore({
      store,
      ownerId: 'replica-a:1',
      now: () => nowMs,
    });

    const sidAncientPending = 'sid-pending-epoch0-0001';
    const sidRealPending = 'sid-pending-real-0002';
    const sidExpiredDone = 'sid-done-expired-0003';

    // 1. Seed a pending outbox row with updatedAt = 0 (decades old).
    await seedAux(
      store,
      durableDashboardSessionOutboxKey(sidAncientPending),
      validOutboxEnvelope({
        authSessionId: sidAncientPending,
        status: 'pending',
        createdAt: 0,
        updatedAt: 0,
        reason: 'logout',
      }),
    );

    // 2. Write a real pending outbox row via createDurableDashboardSessionStore (never marked done).
    expect(await sessionStore.writeRevocationIntent({
      authSessionId: sidRealPending,
      reason: 'logout',
      sourceReplicaId: 'replica-a',
    })).toEqual({ kind: 'written' });

    // 3. Write a completed done row as a positive control.
    expect(await sessionStore.writeRevocationIntent({
      authSessionId: sidExpiredDone,
      reason: 'logout',
    })).toEqual({ kind: 'written' });
    expect(await sessionStore.markRevocationIntentDone(sidExpiredDone)).toEqual({ kind: 'written' });

    // Advance 5 years into the future!
    nowMs += 5 * 365 * 24 * 60 * 60_000;

    // Even with default retention OR retention = 0ms, pending rows MUST NEVER be GC'd.
    const gcDefault = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-default',
      now: () => nowMs,
    });
    const res1 = await gcDefault.sweepOnce();
    expect(res1.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 3,
      deleted: 1,
      skippedLive: 2,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidExpiredDone))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidAncientPending))).toBeDefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey(sidRealPending))).toBeDefined();

    const gcZeroRetention = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-zero',
      now: () => nowMs,
      namespaces: createDefaultAuxiliaryGcNamespaces({ dashboardSessionOutboxRetentionMs: 0 }),
    });
    const res2 = await gcZeroRetention.sweepOnce();
    expect(res2.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 2,
      deleted: 0,
      skippedLive: 2,
      skippedConflict: 0,
      skippedOccupied: 0,
    });

    // Both pending rows remain visible to startup recovery and peer fail-closed sync.
    const pendingList = await sessionStore.listPendingRevocationIntents();
    expect(pendingList.map(i => i.authSessionId).sort()).toEqual([
      sidAncientPending,
      sidRealPending,
    ]);

    const peerSessions = new DashboardSessionStore(() => nowMs);
    const peerSync = createDurableDashboardSessionSync({
      store,
      sessions: peerSessions,
      ownerId: 'replica-b:2',
      now: () => nowMs,
    });
    expect(await peerSync.syncAuthSession(sidRealPending, { force: true })).toBe('revoked');
    peerSync.stop();
  });

  it('fails closed and NEVER deletes malformed, missing-updatedAt, unknown-status, or key-mismatched outbox rows even past corrupt retention', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const oldTs = nowMs - 10 * 24 * 60 * 60_000;

    const malformedEntries: Array<[string, DurableJson]> = [
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-malformed-string`, '{not valid json'],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-malformed-null`, null],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-malformed-array`, ['done', 0]],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-malformed-number`, 42],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-wrong-version`, {
        version: 2,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-wrong-version',
        reason: 'logout',
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-wrong-type`, {
        version: 1,
        type: 'botmux.dashboard-session.other',
        authSessionId: 'sid-wrong-type',
        reason: 'logout',
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-status-unknown`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-status-unknown',
        reason: 'logout',
        status: 'retrying',
        createdAt: oldTs,
        updatedAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-status-upper`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-status-upper',
        reason: 'logout',
        status: 'DONE',
        createdAt: oldTs,
        updatedAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-status-missing`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-status-missing',
        reason: 'logout',
        createdAt: oldTs,
        updatedAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-missing`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-missing',
        reason: 'logout',
        status: 'done',
        createdAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-null`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-null',
        reason: 'logout',
        status: 'done',
        createdAt: 0,
        updatedAt: null,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-empty-str`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-empty-str',
        reason: 'logout',
        status: 'done',
        createdAt: 0,
        updatedAt: '',
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-str-num`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-str-num',
        reason: 'logout',
        status: 'done',
        createdAt: 0,
        updatedAt: '0',
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-negative`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-negative',
        reason: 'logout',
        status: 'done',
        createdAt: 0,
        updatedAt: -1,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-float`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-float',
        reason: 'logout',
        status: 'done',
        createdAt: 0,
        updatedAt: 12.5,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-updated-before-created`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-updated-before-created',
        reason: 'logout',
        status: 'done',
        createdAt: oldTs + 5_000,
        updatedAt: oldTs,
      }],
      [`${DASHBOARD_SESSION_OUTBOX_GC_PREFIX}sid-key-mismatch`, {
        version: 1,
        type: 'botmux.dashboard-session.revocation-outbox',
        authSessionId: 'sid-different-id',
        reason: 'logout',
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      }],
    ];

    for (const [key, value] of malformedEntries) {
      await seedAux(store, key, value);
    }

    // The shared READ/RECOVERY parser preserves the legacy Number() normalization
    // so numeric-string timestamps from older/external writers stay recognizable
    // on the authorization path. Strict real-number validation lives only in the
    // GC raw-payload gate (the rows above are all retained by the sweep).
    const stringParsed = parseDurableDashboardSessionRevocationIntent({
      version: 1,
      type: 'botmux.dashboard-session.revocation-outbox',
      authSessionId: 'sid-updated-str-num',
      reason: 'logout',
      status: 'done',
      createdAt: '0',
      updatedAt: String(oldTs),
    });
    expect(stringParsed.updatedAt).toBe(oldTs);
    const nullParsed = parseDurableDashboardSessionRevocationIntent({
      version: 1,
      type: 'botmux.dashboard-session.revocation-outbox',
      authSessionId: 'sid-updated-null',
      reason: 'logout',
      status: 'done',
      createdAt: 0,
      updatedAt: null,
    });
    expect(nullParsed.updatedAt).toBe(0);

    // Positive control: one valid expired done row.
    const validKey = durableDashboardSessionOutboxKey('sid-valid-done-control');
    await seedAux(
      store,
      validKey,
      validOutboxEnvelope({
        authSessionId: 'sid-valid-done-control',
        status: 'done',
        createdAt: oldTs,
        updatedAt: oldTs,
      }),
    );

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-fail-closed', now: () => nowMs });
    const pass1 = await gc.sweepOnce();
    expect(pass1.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: malformedEntries.length + 1,
      deleted: 1,
      skippedLive: malformedEntries.length,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(validKey)).toBeUndefined();
    for (const [key] of malformedEntries) {
      expect(await store.readAuxiliaryState(key), `${key} must survive pass 1`).toBeDefined();
    }

    // Advance 365 days (far past 24h corrupt retention): outbox rows STILL fail closed!
    nowMs += 365 * 24 * 60 * 60_000;
    const pass2 = await gc.sweepOnce();
    expect(pass2.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: malformedEntries.length,
      deleted: 0,
      skippedLive: malformedEntries.length,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    for (const [key] of malformedEntries) {
      expect(await store.readAuxiliaryState(key), `${key} must still fail closed after 365d`).toBeDefined();
    }
  });

  it('advances pagination cursor across multiple pages of mixed pending, unexpired done, malformed, and expired done rows without stalling', async () => {
    const nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const expiredTs = nowMs - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;
    const freshTs = nowMs - 60_000;

    // Seed 12 keys in lexicographic order across 6 pages (with pageLimit=2):
    // Page 1: pending, pending  (all skipped -> cursor MUST still advance!)
    // Page 2: expired-done, unexpired-done
    // Page 3: malformed, pending
    // Page 4: expired-done, expired-done
    // Page 5: pending, unexpired-done
    // Page 6: expired-done, pending
    const fixture: Array<{ id: string; expectDeleted: boolean; value: DurableJson }> = [
      { id: 'sid-pg-01-pending', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-01-pending', status: 'pending', createdAt: 0, updatedAt: 0 }) },
      { id: 'sid-pg-02-pending', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-02-pending', status: 'pending', createdAt: 0, updatedAt: 0 }) },
      { id: 'sid-pg-03-done-exp', expectDeleted: true, value: validOutboxEnvelope({ authSessionId: 'sid-pg-03-done-exp', status: 'done', createdAt: expiredTs, updatedAt: expiredTs }) },
      { id: 'sid-pg-04-done-fresh', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-04-done-fresh', status: 'done', createdAt: freshTs, updatedAt: freshTs }) },
      { id: 'sid-pg-05-malformed', expectDeleted: false, value: { version: 1, type: 'botmux.dashboard-session.revocation-outbox', authSessionId: 'sid-pg-05-malformed', status: 'mystery', createdAt: expiredTs, updatedAt: expiredTs } },
      { id: 'sid-pg-06-pending', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-06-pending', status: 'pending', createdAt: expiredTs, updatedAt: expiredTs }) },
      { id: 'sid-pg-07-done-exp', expectDeleted: true, value: validOutboxEnvelope({ authSessionId: 'sid-pg-07-done-exp', status: 'done', createdAt: expiredTs, updatedAt: expiredTs }) },
      { id: 'sid-pg-08-done-exp', expectDeleted: true, value: validOutboxEnvelope({ authSessionId: 'sid-pg-08-done-exp', status: 'done', createdAt: expiredTs, updatedAt: expiredTs }) },
      { id: 'sid-pg-09-pending', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-09-pending', status: 'pending', createdAt: 0, updatedAt: 0 }) },
      { id: 'sid-pg-10-done-fresh', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-10-done-fresh', status: 'done', createdAt: freshTs, updatedAt: freshTs }) },
      { id: 'sid-pg-11-done-exp', expectDeleted: true, value: validOutboxEnvelope({ authSessionId: 'sid-pg-11-done-exp', status: 'done', createdAt: expiredTs, updatedAt: expiredTs }) },
      { id: 'sid-pg-12-pending', expectDeleted: false, value: validOutboxEnvelope({ authSessionId: 'sid-pg-12-pending', status: 'pending', createdAt: 0, updatedAt: 0 }) },
    ];

    for (const item of fixture) {
      await seedAux(store, durableDashboardSessionOutboxKey(item.id), item.value);
    }

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc-paginate', now: () => nowMs });

    // Pass 1: pageLimit=2, maxPagesPerNamespace=1 -> scans only Page 1 (two pending rows) and MUST advance cursor past them.
    const pass1 = await gc.sweepOnce({ pageLimit: 2, maxPagesPerNamespace: 1 });
    expect(pass1.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 2,
      deleted: 0,
      skippedLive: 2,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect((await readOutboxCursor(store))?.afterStateKey).toBe(durableDashboardSessionOutboxKey('sid-pg-02-pending'));

    // Pass 2: pageLimit=2, maxPagesPerNamespace=2 -> covers Page 2 & Page 3, deletes sid-pg-03-done-exp, advances cursor past sid-pg-06-pending.
    const pass2 = await gc.sweepOnce({ pageLimit: 2, maxPagesPerNamespace: 2 });
    expect(pass2.byNamespace['dashboard-session-outbox']?.deleted).toBe(1);
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey('sid-pg-03-done-exp'))).toBeUndefined();
    expect((await readOutboxCursor(store))?.afterStateKey).toBe(durableDashboardSessionOutboxKey('sid-pg-06-pending'));

    // Pass 3: pageLimit=2, maxPagesPerNamespace=2 -> covers Page 4 & Page 5, deletes sid-pg-07 and sid-pg-08.
    const pass3 = await gc.sweepOnce({ pageLimit: 2, maxPagesPerNamespace: 2 });
    expect(pass3.byNamespace['dashboard-session-outbox']?.deleted).toBe(2);
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey('sid-pg-07-done-exp'))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableDashboardSessionOutboxKey('sid-pg-08-done-exp'))).toBeUndefined();
    expect((await readOutboxCursor(store))?.afterStateKey).toBe(durableDashboardSessionOutboxKey('sid-pg-10-done-fresh'));

    // Pass 4: pageLimit=2, maxPagesPerNamespace=2 -> covers Page 6, deletes sid-pg-11, reaches end and wraps cursor to null.
    const pass4 = await gc.sweepOnce({ pageLimit: 2, maxPagesPerNamespace: 2 });
    expect(pass4.byNamespace['dashboard-session-outbox']?.deleted).toBe(1);
    expect((await readOutboxCursor(store))?.afterStateKey).toBeNull();

    // Verify final database state: every expired done row gone, every pending/fresh/malformed row intact.
    for (const item of fixture) {
      const row = await store.readAuxiliaryState(durableDashboardSessionOutboxKey(item.id));
      if (item.expectDeleted) {
        expect(row, `${item.id} should be deleted`).toBeUndefined();
      } else {
        expect(row, `${item.id} should be preserved`).toBeDefined();
      }
    }
  });

  it('refuses deletion on concurrent done->pending flip or fresher updatedAt before per-key lease acquisition', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const sessionStore = createDurableDashboardSessionStore({
      store,
      ownerId: 'concurrent-writer',
      now: () => nowMs,
    });

    const sidFlipPending = 'sid-race-flip-pending';
    const sidFresherDone = 'sid-race-fresher-done';
    const keyFlipPending = durableDashboardSessionOutboxKey(sidFlipPending);
    const keyFresherDone = durableDashboardSessionOutboxKey(sidFresherDone);
    const oldTs = nowMs - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;

    await seedAux(
      store,
      keyFlipPending,
      validOutboxEnvelope({ authSessionId: sidFlipPending, status: 'done', createdAt: oldTs, updatedAt: oldTs }),
    );
    await seedAux(
      store,
      keyFresherDone,
      validOutboxEnvelope({ authSessionId: sidFresherDone, status: 'done', createdAt: oldTs, updatedAt: oldTs }),
    );

    // Intercept acquireSessionLease for both keys so a real concurrent writer mutates each row
    // after the GC's list snapshot but before GC acquires the per-key lease.
    let flippedPending = false;
    let refreshedDone = false;
    const racingStore: DurableCoordinationStore = {
      ...store,
      acquireSessionLease: async input => {
        if (input.sessionKey === keyFlipPending && !flippedPending) {
          flippedPending = true;
          const res = await sessionStore.writeRevocationIntent({
            authSessionId: sidFlipPending,
            reason: 'logout',
          });
          expect(res).toEqual({ kind: 'written' });
        } else if (input.sessionKey === keyFresherDone && !refreshedDone) {
          refreshedDone = true;
          await seedAux(
            store,
            keyFresherDone,
            validOutboxEnvelope({ authSessionId: sidFresherDone, status: 'done', createdAt: oldTs, updatedAt: nowMs }),
          );
        }
        return store.acquireSessionLease(input);
      },
      renewSessionLease: input => store.renewSessionLease(input),
      releaseSessionLease: lease => store.releaseSessionLease(lease),
      readAuxiliaryState: key => store.readAuxiliaryState(key),
      listAuxiliaryStates: input => store.listAuxiliaryStates(input),
      writeAuxiliaryState: input => store.writeAuxiliaryState(input),
      deleteAuxiliaryState: input => store.deleteAuxiliaryState(input),
    };

    const gc = createDurableAuxiliaryGc({ store: racingStore, ownerId: 'gc-race', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(res.byNamespace['dashboard-session-outbox']).toEqual({
      scanned: 2,
      deleted: 0,
      skippedLive: 0,
      skippedConflict: 2,
      skippedOccupied: 0,
    });

    const pendingRow = await sessionStore.readRevocationIntent(sidFlipPending);
    expect(pendingRow?.status).toBe('pending');
    const fresherRow = await sessionStore.readRevocationIntent(sidFresherDone);
    expect(fresherRow?.status).toBe('done');
    expect(fresherRow?.updatedAt).toBe(nowMs);
  });

  it('fences deletion via real SQLite CAS + lease check when per-key lease expires and row flips done->pending before deleteAuxiliaryState', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const sessionStore = createDurableDashboardSessionStore({
      store,
      ownerId: 'writer-after-key-lease-expiry',
      now: () => nowMs,
    });

    const sid = 'sid-cas-stale-lease-01';
    const key = durableDashboardSessionOutboxKey(sid);
    const oldTs = nowMs - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;
    await seedAux(
      store,
      key,
      validOutboxEnvelope({ authSessionId: sid, status: 'done', createdAt: oldTs, updatedAt: oldTs }),
    );

    // Intercept deleteAuxiliaryState right before SQLite executes it:
    // advance clock past keyLeaseDurationMs (10s) so another writer acquires the key lease
    // and flips done -> pending (bumping revision), then let GC's stale deleteAuxiliaryState run.
    let intercepted = false;
    const staleDeleteStore: DurableCoordinationStore = {
      ...store,
      acquireSessionLease: input => store.acquireSessionLease(input),
      renewSessionLease: input => store.renewSessionLease(input),
      releaseSessionLease: lease => store.releaseSessionLease(lease),
      readAuxiliaryState: k => store.readAuxiliaryState(k),
      listAuxiliaryStates: input => store.listAuxiliaryStates(input),
      writeAuxiliaryState: input => store.writeAuxiliaryState(input),
      deleteAuxiliaryState: async input => {
        if (input.lease.sessionKey === key && !intercepted) {
          intercepted = true;
          nowMs += 11_000; // Past default 10s keyLeaseDurationMs, still inside 30s cluster lease.
          const flip = await sessionStore.writeRevocationIntent({ authSessionId: sid, reason: 'logout' });
          expect(flip).toEqual({ kind: 'written' });
        }
        return store.deleteAuxiliaryState(input);
      },
    };

    const gc = createDurableAuxiliaryGc({ store: staleDeleteStore, ownerId: 'gc-stale-delete', now: () => nowMs });
    const res = await gc.sweepOnce();
    expect(intercepted).toBe(true);
    expect(res.byNamespace['dashboard-session-outbox']?.deleted).toBe(0);
    expect(res.byNamespace['dashboard-session-outbox']?.skippedConflict).toBe(1);

    const surviving = await sessionStore.readRevocationIntent(sid);
    expect(surviving?.status).toBe('pending');
  });

  it('aborts outbox sweep cleanly with lease_lost when cluster GC lease is taken over mid-sweep', async () => {
    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const oldTs = nowMs - DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS - 60_000;
    const sidA = 'sid-lease-lost-a';
    const sidB = 'sid-lease-lost-b';
    await seedAux(store, durableDashboardSessionOutboxKey(sidA), validOutboxEnvelope({ authSessionId: sidA, status: 'done', createdAt: oldTs, updatedAt: oldTs }));
    await seedAux(store, durableDashboardSessionOutboxKey(sidB), validOutboxEnvelope({ authSessionId: sidB, status: 'done', createdAt: oldTs, updatedAt: oldTs }));

    const outboxOnly = createDefaultAuxiliaryGcNamespaces().filter(ns => ns.name === 'dashboard-session-outbox');
    expect(outboxOnly).toHaveLength(1);

    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    let markEntered: () => void = () => undefined;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    let blockedOnce = false;

    const gatedStore: DurableCoordinationStore = {
      ...store,
      acquireSessionLease: input => store.acquireSessionLease(input),
      renewSessionLease: input => store.renewSessionLease(input),
      releaseSessionLease: lease => store.releaseSessionLease(lease),
      readAuxiliaryState: k => store.readAuxiliaryState(k),
      writeAuxiliaryState: input => store.writeAuxiliaryState(input),
      deleteAuxiliaryState: input => store.deleteAuxiliaryState(input),
      listAuxiliaryStates: async input => {
        const snapshot = await store.listAuxiliaryStates(input);
        if (!blockedOnce && input.prefix === DASHBOARD_SESSION_OUTBOX_GC_PREFIX) {
          blockedOnce = true;
          markEntered();
          await gate;
        }
        return snapshot;
      },
    };

    const gcOld = createDurableAuxiliaryGc({ store: gatedStore, ownerId: 'gc-old', now: () => nowMs, namespaces: outboxOnly });
    const oldPass = gcOld.sweepOnce();
    await entered;

    // Expire gc-old's 30s cluster lease and let gc-new take over and finish the sweep.
    nowMs += 31_000;
    const gcNew = createDurableAuxiliaryGc({ store, ownerId: 'gc-new', now: () => nowMs, namespaces: outboxOnly });
    const newRes = await gcNew.sweepOnce();
    expect(newRes.skippedReason).toBeUndefined();
    expect(newRes.byNamespace['dashboard-session-outbox']?.deleted).toBe(2);

    releaseGate();
    const oldRes = await oldPass;
    expect(oldRes.skippedReason).toBe('lease_lost');
    expect(oldRes.deleted).toBe(0);
  }, 30_000);

  it('validates custom dashboardSessionOutboxRetentionMs option on createDefaultAuxiliaryGcNamespaces', async () => {
    expect(() => createDefaultAuxiliaryGcNamespaces({ dashboardSessionOutboxRetentionMs: -1 })).toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ dashboardSessionOutboxRetentionMs: Number.NaN })).toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ dashboardSessionOutboxRetentionMs: Number.POSITIVE_INFINITY })).toThrow(/non-negative finite/);

    let nowMs = 1_750_000_000_000;
    const store = createRealStore(() => nowMs);
    const sid = 'sid-custom-retention-01';
    const key = durableDashboardSessionOutboxKey(sid);
    await seedAux(
      store,
      key,
      validOutboxEnvelope({ authSessionId: sid, status: 'done', createdAt: nowMs - 5_000, updatedAt: nowMs - 5_000 }),
    );

    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-custom-retention',
      now: () => nowMs,
      namespaces: createDefaultAuxiliaryGcNamespaces({ dashboardSessionOutboxRetentionMs: 10_000 }),
    });
    expect((await gc.sweepOnce()).byNamespace['dashboard-session-outbox']?.deleted).toBe(0);
    expect(await store.readAuxiliaryState(key)).toBeDefined();

    nowMs += 5_000;
    expect((await gc.sweepOnce()).byNamespace['dashboard-session-outbox']?.deleted).toBe(1);
    expect(await store.readAuxiliaryState(key)).toBeUndefined();
  });
});
