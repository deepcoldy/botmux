import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import { DURABLE_INBOX_LANE_SESSION_CONTROL } from '../src/services/durable-coordination.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import {
  durableDirectSessionControlEvent,
  parseDurableSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import {
  collectClusterOverview,
  formatClusterMetricsPrometheus,
} from '../src/services/durable-cluster-observability.js';
import { validateDurableCoordinationProviderResult } from '../src/services/durable-coordination-provider-protocol.js';
import {
  createDurableAuxiliaryGc,
  createDefaultAuxiliaryGcNamespaces,
} from '../src/services/durable-auxiliary-gc.js';
import {
  durableInboxAdmissionEvidenceStateKey,
  recordDurableInboxWorkerAccepted,
} from '../src/services/durable-inbox-admission-evidence.js';
import {
  createDurableQueueRetentionGc,
  createDurableQueueRetentionOwnerId,
  DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_MS,
  DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS,
  DURABLE_QUEUE_RETENTION_LEASE_KEY,
  readDurableQueueRetentionStatus,
  resolveDurableQueueRetentionConfig,
  startDurableQueueRetentionRuntime,
} from '../src/services/durable-queue-retention.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const tempDirs: string[] = [];
const DAY_MS = 24 * 60 * 60_000;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-queue-retention-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now });
}

function localFallback(now: number) {
  return {
    localReplicaId: 'rep-1',
    startedAt: now - 10_000,
    listLocalBots: () => [{ larkAppId: 'cli_a', activeSessions: 1, activeTurns: 0 }],
    listLocalSessions: () => [],
  };
}

async function seedCompletedInbox(store: SqliteDurableCoordinationStore, eventId: string, now: number): Promise<void> {
  await store.enqueueInbox({
    eventId,
    partitionKey: `p:${eventId}`,
    payload: { msg: eventId },
    visibleAt: now,
    createdAt: now,
  });
  const claim = await store.claimNextInbox({
    workerId: 'w-seed',
    partitionKeys: [`p:${eventId}`],
    leaseDurationMs: 60_000,
  });
  expect(claim?.event.eventId).toBe(eventId);
  expect((await store.completeInboxClaim(claim!)).kind).toBe('applied');
}

async function seedDeliveredOutbox(store: SqliteDurableCoordinationStore, messageId: string, now: number): Promise<void> {
  const sessionKey = `sess:${messageId}`;
  const acq = await store.acquireSessionLease({ sessionKey, ownerId: 'o-seed', leaseDurationMs: 60_000 });
  if (acq.kind !== 'acquired') throw new Error('expected lease');
  await store.enqueueOutbox({
    lease: acq.lease,
    message: { messageId, sessionKey, payload: { text: messageId }, visibleAt: now, createdAt: now },
  });
  const res = await store.reserveNextOutbox({ workerId: 'pump-seed', leaseDurationMs: 60_000 });
  expect(res?.record.messageId).toBe(messageId);
  const begun = await store.beginOutboxAttempt({ reservation: res! });
  if (begun.kind !== 'applied') throw new Error('expected begin');
  expect((await store.completeOutboxAttempt({ attempt: begun.attempt, receipt: { ok: true } })).kind).toBe('applied');
  await store.releaseSessionLease(acq.lease);
}

async function seedCompletedControl(store: SqliteDurableCoordinationStore, operationId: string, now: number): Promise<void> {
  const sessionKey = `ctrl:${operationId}`;
  const acq = await store.acquireSessionLease({ sessionKey, ownerId: 'o-seed', leaseDurationMs: 60_000 });
  if (acq.kind !== 'acquired') throw new Error('expected lease');
  await store.enqueueControlOperation({
    lease: acq.lease,
    operation: { operationId, sessionKey, payload: { action: 'close' }, createdAt: now },
  });
  const begun = await store.beginControlOperationAttempt({ lease: acq.lease, operationId });
  if (begun.kind !== 'applied') throw new Error('expected begin');
  expect((await store.completeControlOperationAttempt({ attempt: begun.attempt, result: { status: 'closed' } })).kind).toBe('applied');
  await store.releaseSessionLease(acq.lease);
}

describe('durable coordination queue retention GC', () => {
  it('prunes only expired completed inbox rows while preserving replay evidence and non-terminal or fresh rows', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);

    // Expired terminal rows at T0.
    await seedCompletedInbox(store, 'in_old_done', now);
    await seedDeliveredOutbox(store, 'out_old_done', now);
    await seedCompletedControl(store, 'ctrl_old_done', now);

    // Non-terminal rows at T0 (must NEVER be deleted regardless of age!).
    await store.enqueueInbox({
      eventId: 'in_old_queued',
      partitionKey: 'p:queued',
      payload: { msg: 'q' },
      visibleAt: now,
      createdAt: now,
    });
    await store.enqueueInbox({
      eventId: 'in_old_claimed',
      partitionKey: 'p:claimed',
      payload: { msg: 'c' },
      visibleAt: now,
      createdAt: now,
    });
    await store.claimNextInbox({ workerId: 'w-keep', partitionKeys: ['p:claimed'], leaseDurationMs: 60_000 });

    const keepLease = await store.acquireSessionLease({ sessionKey: 's:keep', ownerId: 'o-keep', leaseDurationMs: 60_000 });
    if (keepLease.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueOutbox({
      lease: keepLease.lease,
      message: { messageId: 'out_old_ambig', sessionKey: 's:keep', payload: { text: 'amb' }, visibleAt: now, createdAt: now },
    });
    const ambRes = await store.reserveNextOutbox({ workerId: 'pump-keep', leaseDurationMs: 60_000 });
    const ambBegun = await store.beginOutboxAttempt({ reservation: ambRes! });
    if (ambBegun.kind === 'applied') {
      await store.markOutboxAmbiguous({ attempt: ambBegun.attempt, error: 'timeout' });
    }
    await store.enqueueControlOperation({
      lease: keepLease.lease,
      operation: { operationId: 'ctrl_old_ambig', sessionKey: 's:keep', payload: { action: 'close' }, createdAt: now },
    });
    const ctrlAmb = await store.beginControlOperationAttempt({ lease: keepLease.lease, operationId: 'ctrl_old_ambig' });
    if (ctrlAmb.kind === 'applied') {
      await store.markControlOperationAmbiguous({ attempt: ctrlAmb.attempt, error: 'stuck' });
    }
    await store.releaseSessionLease(keepLease.lease);

    // Fresh terminal rows at T0 + 10 days (not yet expired at T0 + 30 days).
    now = 1_700_000_000_000 + 10 * DAY_MS;
    await seedCompletedInbox(store, 'in_fresh_done', now);
    await seedDeliveredOutbox(store, 'out_fresh_done', now);
    await seedCompletedControl(store, 'ctrl_fresh_done', now);

    const gc = createDurableQueueRetentionGc({
      store,
      ownerId: createDurableQueueRetentionOwnerId('rep-1'),
      inboxRetentionMs: DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_MS,
    });

    // 1ms before the 30-day inclusive boundary: ZERO rows deleted!
    now = 1_700_000_000_000 + 30 * DAY_MS - 1;
    const early = await gc.sweepOnce();
    expect(early).toEqual({
      supported: true,
      batchesRun: 1,
      inboxDeleted: 0,
      hasMore: false,
      errors: 0,
    });

    // At exactly T0 + 30d only the expired inbox row is pruned. Delivered
    // outbox and completed control rows remain replay/idempotency evidence.
    now = 1_700_000_000_000 + 30 * DAY_MS;
    const swept = await gc.sweepOnce();
    expect(swept).toEqual({
      supported: true,
      batchesRun: 1,
      inboxDeleted: 1,
      hasMore: false,
      errors: 0,
    });

    expect(await store.readInboxStatus('in_old_done')).toMatchObject({ state: 'completed' });
    expect((await store.readOutbox('out_old_done'))?.state).toBe('delivered');
    expect((await store.readControlOperation('ctrl_old_done'))?.state).toBe('completed');

    // Non-terminal and fresh terminal rows must remain intact!
    expect((await store.readInboxStatus('in_old_queued'))?.state).toBe('queued');
    expect((await store.readInboxStatus('in_old_claimed'))?.state).toBe('claimed');
    expect((await store.readInboxStatus('in_fresh_done'))?.state).toBe('completed');
    expect((await store.readOutbox('out_old_ambig'))?.state).toBe('ambiguous');
    expect((await store.readOutbox('out_fresh_done'))?.state).toBe('delivered');
    expect((await store.readControlOperation('ctrl_old_ambig'))?.state).toBe('ambiguous');
    expect((await store.readControlOperation('ctrl_fresh_done'))?.state).toBe('completed');

    // Verify new inbox/outbox inserts after compaction continue working cleanly in FIFO order.
    await store.enqueueInbox({
      eventId: 'in_post_gc_1',
      partitionKey: 'p:fifo',
      payload: { seq: 1 },
      visibleAt: now,
      createdAt: now,
    });
    await store.enqueueInbox({
      eventId: 'in_post_gc_2',
      partitionKey: 'p:fifo',
      payload: { seq: 2 },
      visibleAt: now,
      createdAt: now,
    });
    const nextClaim = await store.claimNextInbox({
      workerId: 'w-post',
      partitionKeys: ['p:fifo'],
      leaseDurationMs: 60_000,
    });
    expect(nextClaim?.event.eventId).toBe('in_post_gc_1');

    // Verify telemetry persisted and surfaced in cluster overview + Prometheus!
    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'rep-1',
      store,
      localFallback: localFallback(now),
      now: () => now,
    });
    expect(overview.queues?.retentionGc).toEqual({
      supported: true,
      lastSweepAt: now,
      lastInboxDeleted: 1,
      lastHasMore: false,
      lastErrors: 0,
    });
    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_durable_queue_gc_last_deleted{table="inbox"} 1');
    expect(prom).not.toContain('botmux_cluster_durable_queue_gc_last_deleted{table="outbox"}');
    expect(prom).not.toContain('botmux_cluster_durable_queue_gc_last_deleted{table="control_operations"}');
    expect(prom).toContain(`botmux_cluster_durable_queue_gc_last_sweep_timestamp_seconds ${Math.floor(now / 1000)}`);

    await store.close();
  });

  it('bounds multi-batch pruning, reports exact hasMore, and fences stale or occupied leases', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);

    for (let i = 0; i < 5; i += 1) {
      await seedCompletedInbox(store, `in_batch_${i}`, now);
    }

    now += 35 * DAY_MS;

    // Direct prune with expired lease must return stale_lease and delete nothing.
    const expiredLease = await store.acquireSessionLease({
      sessionKey: DURABLE_QUEUE_RETENTION_LEASE_KEY,
      ownerId: 'old-owner',
      leaseDurationMs: 1_000,
    });
    if (expiredLease.kind !== 'acquired') throw new Error('expected lease');
    now += 2_000;
    expect(await store.pruneTerminalCoordinationRecords({
      lease: expiredLease.lease,
      inboxCompletedBefore: now,
      limitPerTable: 10,
    })).toEqual({ kind: 'stale_lease' });

    // Hold cluster GC lease from another replica -> sweepOnce skips as occupied.
    const held = await store.acquireSessionLease({
      sessionKey: DURABLE_QUEUE_RETENTION_LEASE_KEY,
      ownerId: 'other-replica',
      leaseDurationMs: 30_000,
    });
    if (held.kind !== 'acquired') throw new Error('expected held lease');

    const gc = createDurableQueueRetentionGc({
      store,
      ownerId: createDurableQueueRetentionOwnerId('rep-2'),
    });
    expect(await gc.sweepOnce()).toMatchObject({
      supported: true,
      skippedReason: 'occupied',
      inboxDeleted: 0,
    });
    await store.releaseSessionLease(held.lease);

    // Pass 1: batchLimit=2, maxBatchesPerPass=2 -> deletes 4 inbox rows, hasMore=true!
    const pass1 = await gc.sweepOnce({ batchLimit: 2, maxBatchesPerPass: 2 });
    expect(pass1).toEqual({
      supported: true,
      batchesRun: 2,
      inboxDeleted: 4,
      hasMore: true,
      errors: 0,
    });

    // Pass 2 drains the final inbox row and reports hasMore=false.
    const pass2 = await gc.sweepOnce({ batchLimit: 2, maxBatchesPerPass: 2 });
    expect(pass2).toEqual({
      supported: true,
      batchesRun: 1,
      inboxDeleted: 1,
      hasMore: false,
      errors: 0,
    });

    // Exact multiple check: 2 eligible rows with limitPerTable=2 reports hasMore=false!
    const exactNow = now - 35 * DAY_MS;
    await seedCompletedInbox(store, 'in_exact_0', exactNow);
    await seedCompletedInbox(store, 'in_exact_1', exactNow);
    // Backdate completed_at/updated_at by seeding at T0 and advancing clock.
    let now2 = 1_000;
    const store2 = createStore(() => now2);
    await seedCompletedInbox(store2, 'ex_0', now2);
    await seedCompletedInbox(store2, 'ex_1', now2);
    now2 += 35 * DAY_MS;
    const lease2 = await store2.acquireSessionLease({
      sessionKey: DURABLE_QUEUE_RETENTION_LEASE_KEY,
      ownerId: 'exact-owner',
      leaseDurationMs: 30_000,
    });
    if (lease2.kind !== 'acquired') throw new Error('expected lease2');
    expect(await store2.pruneTerminalCoordinationRecords({
      lease: lease2.lease,
      inboxCompletedBefore: now2 - 30 * DAY_MS,
      limitPerTable: 2,
    })).toEqual({
      kind: 'pruned',
      inboxDeleted: 2,
      hasMore: false,
    });
    await store2.close();
    await store.close();
  });

  it('fences a lease that expires mid-batch and never releases a lease taken over by another owner', async () => {
    // S2: the authoritative clock advances past the lease TTL INSIDE a prune
    // transaction. The in-transaction lease check must return stale_lease and
    // the GC must stop with zero deletions rather than continuing on a dead lease.
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    for (let i = 0; i < 6; i += 1) {
      await seedCompletedInbox(store, `in_exp_${i}`, now);
    }
    now += 30 * DAY_MS;
    const gcExpiry = createDurableQueueRetentionGc({
      store,
      ownerId: 'owner-expiry',
      leaseDurationMs: 10_000,
      batchLimit: 2,
      maxBatchesPerPass: 8,
    });
    const originalPrune = store.pruneTerminalCoordinationRecords.bind(store);
    store.pruneTerminalCoordinationRecords = async input => {
      now += 11_000; // cross the 10s lease before the transaction samples its clock
      return originalPrune(input);
    };
    const expired = await gcExpiry.sweepOnce();
    expect(expired).toMatchObject({
      supported: true,
      skippedReason: 'lease_lost',
      batchesRun: 0,
      inboxDeleted: 0,
    });
    expect(await store.readInboxStatus('in_exp_0')).toBeDefined();
    expect(await store.readInboxStatus('in_exp_5')).toBeDefined();

    // S3: after the first committed batch the lease is lost and a challenger
    // takes epoch 2. The old owner's finally-release must not clear the new lease,
    // and the new owner can drain the remaining rows.
    now = 1_700_000_000_000;
    const takeStore = createStore(() => now);
    for (let i = 0; i < 6; i += 1) {
      await seedCompletedInbox(takeStore, `in_take_${i}`, now);
    }
    now += 40 * DAY_MS;
    const gcA = createDurableQueueRetentionGc({
      store: takeStore,
      ownerId: 'owner-A',
      leaseDurationMs: 10_000,
      batchLimit: 2,
      maxBatchesPerPass: 8,
    });
    const takeOriginal = takeStore.pruneTerminalCoordinationRecords.bind(takeStore);
    let calls = 0;
    takeStore.pruneTerminalCoordinationRecords = async input => {
      calls += 1;
      const result = await takeOriginal(input);
      if (calls === 1) {
        now += 11_000;
        const stolen = await takeStore.acquireSessionLease({
          sessionKey: DURABLE_QUEUE_RETENTION_LEASE_KEY,
          ownerId: 'owner-B',
          leaseDurationMs: 10_000,
        });
        expect(stolen.kind).toBe('acquired');
        if (stolen.kind === 'acquired') expect(stolen.lease.epoch).toBe(2);
      }
      return result;
    };
    const sweepA = await gcA.sweepOnce();
    expect(sweepA).toMatchObject({ inboxDeleted: 2, skippedReason: 'lease_lost' });
    const current = await takeStore.readSessionLease(DURABLE_QUEUE_RETENTION_LEASE_KEY);
    expect(current).toMatchObject({ ownerId: 'owner-B', epoch: 2 });

    takeStore.pruneTerminalCoordinationRecords = takeOriginal;
    const gcB = createDurableQueueRetentionGc({
      store: takeStore,
      ownerId: 'owner-B',
      leaseDurationMs: 10_000,
      batchLimit: 2,
    });
    const sweepB = await gcB.sweepOnce();
    expect(sweepB).toMatchObject({ supported: true, inboxDeleted: 4 });
    expect(sweepB.skippedReason).toBeUndefined();
    await store.close();
    await takeStore.close();
  });

  it('renews after the half-lease point before a later batch crosses the original deadline', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    for (let i = 0; i < 4; i += 1) await seedCompletedInbox(store, `in_renew_${i}`, now);
    now += 40 * DAY_MS;

    const originalRenew = store.renewSessionLease.bind(store);
    let renewals = 0;
    store.renewSessionLease = async input => {
      renewals += 1;
      return originalRenew(input);
    };
    const originalPrune = store.pruneTerminalCoordinationRecords.bind(store);
    let pruneCalls = 0;
    store.pruneTerminalCoordinationRecords = async input => {
      pruneCalls += 1;
      // The second batch starts after renewal, then advances beyond what the
      // ORIGINAL lease deadline would have allowed. Without the intervening
      // renewal the provider fences it and only the first two rows are deleted.
      if (pruneCalls === 2) now += 4_000;
      const result = await originalPrune(input);
      if (pruneCalls === 1) now += 6_000;
      return result;
    };
    const gc = createDurableQueueRetentionGc({
      store,
      ownerId: 'owner-renewal',
      leaseDurationMs: 10_000,
      batchLimit: 2,
      maxBatchesPerPass: 2,
    });
    const swept = await gc.sweepOnce({ batchLimit: 2, maxBatchesPerPass: 2 });
    expect(swept).toEqual({
      supported: true,
      batchesRun: 2,
      inboxDeleted: 4,
      hasMore: false,
      errors: 0,
    });
    expect(renewals).toBe(1);
    expect(await store.readInboxStatus('in_renew_0')).toMatchObject({ state: 'completed' });
    expect(await store.readInboxStatus('in_renew_3')).toMatchObject({ state: 'completed' });
    await store.close();
  });

  it('stops immediately on a provider stale_lease and does not persist partial telemetry', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    for (let i = 0; i < 5; i += 1) await seedCompletedInbox(store, `in_stale_${i}`, now);
    now += 40 * DAY_MS;

    const originalPrune = store.pruneTerminalCoordinationRecords.bind(store);
    let pruneCalls = 0;
    store.pruneTerminalCoordinationRecords = async input => {
      pruneCalls += 1;
      if (pruneCalls === 2) return { kind: 'stale_lease' as const };
      return originalPrune(input);
    };
    const gc = createDurableQueueRetentionGc({
      store,
      ownerId: 'owner-stale-result',
      leaseDurationMs: 10_000,
      batchLimit: 2,
      maxBatchesPerPass: 4,
    });
    const swept = await gc.sweepOnce({ batchLimit: 2, maxBatchesPerPass: 4 });
    expect(swept).toMatchObject({
      supported: true,
      skippedReason: 'lease_lost',
      batchesRun: 1,
      inboxDeleted: 2,
      hasMore: true,
      errors: 0,
    });
    expect(pruneCalls).toBe(2);
    expect((await store.readInboxStatus('in_stale_4'))?.state).toBe('completed');
    expect(await store.readAuxiliaryState(DURABLE_QUEUE_RETENTION_LEASE_KEY)).toBeUndefined();
    await store.close();
  });

  it('fails closed on missing capability or unreadable store clock and propagates aborts in status reads', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    await seedCompletedInbox(store, 'in_keep_clock', now);
    now += 40 * DAY_MS;

    // Missing prune capability -> unsupported.
    const noPruneStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      pruneTerminalCoordinationRecords: undefined,
    }) as DurableCoordinationStore;
    const gcNoPrune = createDurableQueueRetentionGc({ store: noPruneStore, ownerId: 'gc-no-prune' });
    expect(await gcNoPrune.sweepOnce()).toMatchObject({ supported: false, skippedReason: 'unsupported' });
    expect((await readDurableQueueRetentionStatus(noPruneStore)).supported).toBe(false);

    // Present but throwing readStoreTime -> clock_unavailable, 0 rows deleted!
    const warnings: string[] = [];
    const brokenClockStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readStoreTime: async () => { throw new Error('clock_rpc_failed'); },
    }) as DurableCoordinationStore;
    const gcBrokenClock = createDurableQueueRetentionGc({
      store: brokenClockStore,
      ownerId: 'gc-broken-clock',
      onWarn: msg => warnings.push(msg),
    });
    expect(await gcBrokenClock.sweepOnce()).toMatchObject({
      supported: true,
      skippedReason: 'clock_unavailable',
      inboxDeleted: 0,
    });
    expect(warnings.some(w => w.includes('clock_rpc_failed'))).toBe(true);
    expect((await store.readInboxStatus('in_keep_clock'))?.state).toBe('completed');

    // Abort propagation on readDurableQueueRetentionStatus.
    const controller = new AbortController();
    controller.abort(new Error('client_disconnected'));
    await expect(readDurableQueueRetentionStatus(store, { signal: controller.signal }))
      .rejects.toThrow('client_disconnected');

    // Runtime wrapper deduplicates concurrent runNow() calls and stops cleanly.
    const runtime = startDurableQueueRetentionRuntime({
      store,
      ownerId: createDurableQueueRetentionOwnerId('rep-rt'),
      intervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    const [r1, r2] = await Promise.all([runtime.runNow(), runtime.runNow()]);
    expect(r1).toEqual(r2);
    expect(r1.inboxDeleted).toBe(1);
    await runtime.stop();

    await store.close();
  });

  it('retains a completed control result so an expired source inbox replays only the commit', async () => {
    let now = 10;
    const store = createStore(() => now);
    const operationId = 'trusted-host.operation:queue-retention-replay';
    const event = durableDirectSessionControlEvent({
      source: 'trusted-host',
      larkAppId: 'cli_test',
      operationId,
      action: 'close',
      sessionId: 'session-1',
      rootId: 'om_root',
      cardMessageId: 'om_card',
      now,
    });
    await store.enqueueInbox(event);
    let executeCalls = 0;
    let commitCalls = 0;
    let failCommit = true;
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'owner',
      resolve: () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close' },
          execute: async () => {
            executeCalls += 1;
            return { kind: 'completed' as const, result: { status: 'closed' } };
          },
          reconcile: async () => ({ kind: 'unknown' as const, error: 'not used' }),
          commit: async () => {
            commitCalls += 1;
            if (failCommit) throw new Error('crash_after_effect_before_commit');
          },
        },
      }),
    });
    const claim = async () => {
      const claimed = await store.claimNextInbox({
        workerId: 'control',
        lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
        partitionKeys: [event.partitionKey],
        leaseDurationMs: 1_000,
      });
      expect(claimed).toBeDefined();
      return claimed!;
    };

    const first = await claim();
    await expect(dispatch(parseDurableSessionControlClaim(first), {
      claim: first,
      signal: new AbortController().signal,
    })).rejects.toThrow('crash_after_effect_before_commit');
    expect(executeCalls).toBe(1);
    expect((await store.readControlOperation(operationId))?.state).toBe('completed');
    expect((await store.readInboxStatus(event.eventId))?.state).toBe('claimed');

    failCommit = false;
    now += 40 * DAY_MS;
    const swept = await createDurableQueueRetentionGc({ store, ownerId: 'queue-gc' }).sweepOnce();
    expect(swept.inboxDeleted).toBe(0);
    expect((await store.readControlOperation(operationId))?.state).toBe('completed');

    const replay = await claim();
    expect(replay.attempts).toBe(2);
    await expect(dispatch(parseDurableSessionControlClaim(replay), {
      claim: replay,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'settled' });
    expect(executeCalls).toBe(1);
    expect(commitCalls).toBe(2);
    await store.close();
  });

  it('retains delivered outbox deduplication evidence while its source inbox can replay', async () => {
    let now = 10;
    const store = createStore(() => now);
    await store.enqueueInbox({
      eventId: 'producer-event',
      partitionKey: 'p:producer',
      payload: { msg: 'producer' },
      visibleAt: now,
      createdAt: now,
    });
    const source = await store.claimNextInbox({
      workerId: 'producer',
      partitionKeys: ['p:producer'],
      leaseDurationMs: 1_000,
    });
    expect(source).toBeDefined();
    const messageId = 'control_notice_stable';
    await seedDeliveredOutbox(store, messageId, now);

    now += 40 * DAY_MS;
    const swept = await createDurableQueueRetentionGc({ store, ownerId: 'queue-gc' }).sweepOnce();
    expect(swept.inboxDeleted).toBe(0);
    expect((await store.readInboxStatus('producer-event'))?.state).toBe('claimed');
    expect((await store.readOutbox(messageId))?.state).toBe('delivered');

    const replayLease = await store.acquireSessionLease({
      sessionKey: `sess:${messageId}`,
      ownerId: 'replay-owner',
      leaseDurationMs: 60_000,
    });
    expect(replayLease.kind).toBe('acquired');
    if (replayLease.kind !== 'acquired') throw new Error('expected replay lease');
    const replayed = await store.enqueueOutbox({
      lease: replayLease.lease,
      message: {
        messageId,
        sessionKey: `sess:${messageId}`,
        payload: { text: messageId },
        visibleAt: 10,
        createdAt: 10,
      },
    });
    expect(replayed).toEqual({ kind: 'duplicate' });
    expect((await store.readOutbox(messageId))?.state).toBe('delivered');
    await store.close();
  });

  it('keeps a compact completed tombstone so the same stable event can never execute again', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    const event = {
      eventId: 'stable-event-id',
      partitionKey: 'p:stable',
      payload: { msg: 'original payload' },
      visibleAt: now,
      createdAt: now,
    };
    expect(await store.enqueueInbox(event)).toEqual({ kind: 'inserted' });
    const claim = await store.claimNextInbox({
      workerId: 'worker',
      partitionKeys: [event.partitionKey],
      leaseDurationMs: 60_000,
    });
    expect(claim).toBeDefined();
    expect((await store.completeInboxClaim(claim!)).kind).toBe('applied');
    now += 40 * DAY_MS;

    const swept = await createDurableQueueRetentionGc({ store, ownerId: 'queue-gc' }).sweepOnce();
    expect(swept.inboxDeleted).toBe(1);
    expect(await store.readInboxStatus(event.eventId)).toEqual({
      eventId: event.eventId,
      state: 'completed',
      updatedAt: 1_700_000_000_000,
      completedAt: 1_700_000_000_000,
    });
    // The payload is gone, so same-identity late replay is deliberately
    // duplicate even when optional representation fields or content drift.
    expect(await store.enqueueInbox(event)).toEqual({ kind: 'duplicate' });
    expect(await store.enqueueInbox({ ...event, payload: { msg: 'changed late payload' } }))
      .toEqual({ kind: 'duplicate' });
    expect(await store.enqueueInbox({ ...event, partitionKey: 'p:different' }))
      .toEqual({ kind: 'conflict' });
    expect(await store.claimNextInbox({
      workerId: 'replay-worker',
      partitionKeys: [event.partitionKey],
      leaseDurationMs: 60_000,
    })).toBeUndefined();
    await store.close();
  });

  it('lets auxiliary admission evidence finish after queue-first payload compaction', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);
    const eventId = 'evidence-after-compaction';
    await seedCompletedInbox(store, eventId, now);
    await recordDurableInboxWorkerAccepted({ store, eventId, ownerId: 'consumer', now });
    now += 7 * DAY_MS + 1;

    const queue = createDurableQueueRetentionGc({
      store,
      ownerId: 'queue-first',
      inboxRetentionMs: 7 * DAY_MS,
    });
    expect((await queue.sweepOnce()).inboxDeleted).toBe(1);
    expect((await store.readInboxStatus(eventId))?.state).toBe('completed');
    const namespaces = createDefaultAuxiliaryGcNamespaces()
      .filter(ns => ns.name === 'inbox-admission-evidence');
    const aux = createDurableAuxiliaryGc({
      store,
      ownerId: 'aux-after-queue',
      now: () => now,
      namespaces,
    });
    const swept = await aux.sweepOnce();
    expect(swept.deleted).toBe(1);
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(eventId))).toBeUndefined();
    await store.close();
  });

  it('co-deletes inbox FIFO order rows, preserves outbox evidence, and keeps AUTOINCREMENT monotonic', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-queue-order-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'coordination.db');
    let now = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(dbPath, { now: () => now });

    await seedCompletedInbox(store, 'ord_in_old_1', now);
    await seedCompletedInbox(store, 'ord_in_old_2', now);
    await seedDeliveredOutbox(store, 'ord_out_old_1', now);
    await seedDeliveredOutbox(store, 'ord_out_old_2', now);
    // A non-terminal row must keep BOTH its main and its order row.
    await store.enqueueInbox({
      eventId: 'ord_in_queued',
      partitionKey: 'p:q',
      payload: { msg: 'queued' },
      visibleAt: now,
      createdAt: now,
    });

    let raw = openDatabaseSyncOrThrow(dbPath);
    const inboxSeqBefore = Number(
      (raw.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'durable_inbox_order'").get() as { seq?: number } | undefined)?.seq ?? 0,
    );
    const outboxSeqBefore = Number(
      (raw.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'durable_outbox_order'").get() as { seq?: number } | undefined)?.seq ?? 0,
    );
    expect(inboxSeqBefore).toBeGreaterThan(0);
    expect(outboxSeqBefore).toBeGreaterThan(0);
    raw.close();

    now += 30 * DAY_MS;
    const gc = createDurableQueueRetentionGc({
      store,
      ownerId: createDurableQueueRetentionOwnerId('rep-order'),
    });
    const swept = await gc.sweepOnce();
    expect(swept.inboxDeleted).toBe(2);
    expect(swept.hasMore).toBe(false);
    await store.close();

    raw = openDatabaseSyncOrThrow(dbPath);
    const inboxOrderIds = (raw.prepare('SELECT event_id AS id FROM durable_inbox_order').all() as { id: string }[]).map(r => r.id);
    const outboxOrderIds = (raw.prepare('SELECT message_id AS id FROM durable_outbox_order').all() as { id: string }[]).map(r => r.id);
    expect(inboxOrderIds).not.toContain('ord_in_old_1');
    expect(inboxOrderIds).not.toContain('ord_in_old_2');
    expect(outboxOrderIds).toContain('ord_out_old_1');
    expect(outboxOrderIds).toContain('ord_out_old_2');
    // Order rows of surviving (non-terminal) rows remain.
    expect(inboxOrderIds).toContain('ord_in_queued');
    raw.close();

    // AUTOINCREMENT must never reuse a sequence after the rows are gone.
    const store2 = new SqliteDurableCoordinationStore(dbPath, { now: () => now });
    await store2.enqueueInbox({
      eventId: 'ord_in_new',
      partitionKey: 'p:new',
      payload: { msg: 'new' },
      visibleAt: now,
      createdAt: now,
    });
    await store2.close();
    raw = openDatabaseSyncOrThrow(dbPath);
    const newInboxSeq = Number(
      (raw.prepare("SELECT sequence AS seq FROM durable_inbox_order WHERE event_id = 'ord_in_new'").get() as { seq: number }).seq,
    );
    expect(newInboxSeq).toBeGreaterThan(inboxSeqBefore);
    const newOutboxSeq = Number(
      (raw.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'durable_outbox_order'").get() as { seq: number }).seq,
    );
    expect(newOutboxSeq).toBeGreaterThanOrEqual(outboxSeqBefore);
    raw.close();
  });

  it('rolls back tombstone, main row, and order row when any compaction step fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-queue-tombstone-rollback-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'coordination.db');
    let now = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(dbPath, { now: () => now });
    await seedCompletedInbox(store, 'rollback-event', now);
    let raw = openDatabaseSyncOrThrow(dbPath);
    raw.exec(`CREATE TRIGGER reject_order_delete BEFORE DELETE ON durable_inbox_order
      WHEN OLD.event_id = 'rollback-event'
      BEGIN SELECT RAISE(ABORT, 'injected_order_delete_failure'); END;`);
    raw.close();
    now += 40 * DAY_MS;
    const warnings: string[] = [];
    const swept = await createDurableQueueRetentionGc({
      store,
      ownerId: 'queue-gc-rollback',
      onWarn: message => warnings.push(message),
    }).sweepOnce();
    expect(swept).toMatchObject({ inboxDeleted: 0, errors: 1 });
    expect(warnings.some(message => message.includes('injected_order_delete_failure'))).toBe(true);
    expect((await store.readInboxStatus('rollback-event'))?.state).toBe('completed');
    raw = openDatabaseSyncOrThrow(dbPath);
    expect(raw.prepare("SELECT count(*) AS n FROM durable_inbox WHERE event_id = 'rollback-event'").get())
      .toEqual({ n: 1 });
    expect(raw.prepare("SELECT count(*) AS n FROM durable_inbox_order WHERE event_id = 'rollback-event'").get())
      .toEqual({ n: 1 });
    expect(raw.prepare("SELECT count(*) AS n FROM durable_inbox_retention_tombstone WHERE event_id = 'rollback-event'").get())
      .toEqual({ n: 0 });
    raw.close();
    await store.close();
  });

  it('validates env configuration bounds, safety floors, rollback switch, unique boot ownerId, and protocol results', () => {
    const defaults = resolveDurableQueueRetentionConfig({});
    expect(defaults.enabled).toBe(true);
    expect(defaults.inboxRetentionMs).toBeGreaterThanOrEqual(DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS * DAY_MS);
    expect(defaults.intervalMs).toBeGreaterThan(0);
    expect(defaults.batchLimit).toBeGreaterThan(0);
    expect(defaults.warnings).toEqual([]);

    const disabled = resolveDurableQueueRetentionConfig({ BOTMUX_DURABLE_QUEUE_GC_ENABLED: 'false' });
    expect(disabled.enabled).toBe(false);
    expect(disabled.warnings).toEqual([]);

    // Invalid values warn and fall back; the accepted minimum remains inclusive.
    const invalid = resolveDurableQueueRetentionConfig({
      BOTMUX_DURABLE_QUEUE_GC_ENABLED: 'maybe',
      BOTMUX_DURABLE_INBOX_RETENTION_DAYS: '3',
      BOTMUX_DURABLE_QUEUE_GC_INTERVAL_MINUTES: '99999',
      BOTMUX_DURABLE_QUEUE_GC_BATCH_LIMIT: 'abc',
    });
    expect(invalid.enabled).toBe(true);
    expect(invalid.inboxRetentionMs).toBe(defaults.inboxRetentionMs);
    expect(invalid.intervalMs).toBe(defaults.intervalMs);
    expect(invalid.batchLimit).toBe(defaults.batchLimit);
    expect(invalid.warnings).toHaveLength(4);
    expect(resolveDurableQueueRetentionConfig({
      BOTMUX_DURABLE_INBOX_RETENTION_DAYS: String(DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS),
    }).inboxRetentionMs).toBe(DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS * DAY_MS);

    // Distinct per-boot owner IDs for overlapping container restarts.
    const id1 = createDurableQueueRetentionOwnerId('pod-1');
    const id2 = createDurableQueueRetentionOwnerId('pod-1');
    expect(id1).not.toBe(id2);

    // Protocol result validation matrix.
    const validPruned = {
      kind: 'pruned',
      inboxDeleted: 1,
      hasMore: false,
    };
    expect(validateDurableCoordinationProviderResult(
      'pruneTerminalCoordinationRecords',
      validPruned as unknown as DurableJson,
    )).toEqual(validPruned);
    expect(validateDurableCoordinationProviderResult(
      'pruneTerminalCoordinationRecords',
      { kind: 'stale_lease' } as unknown as DurableJson,
    )).toEqual({ kind: 'stale_lease' });

    const malformedCases: Array<[string, unknown]> = [
      ['null', null],
      ['unknown kind', { kind: 'deleted' }],
      ['negative inboxDeleted', { ...validPruned, inboxDeleted: -1 }],
      ['float inboxDeleted', { ...validPruned, inboxDeleted: 1.5 }],
      ['missing hasMore', { kind: 'pruned', inboxDeleted: 0 }],
      ['non-boolean hasMore', { ...validPruned, hasMore: 1 }],
    ];
    for (const [label, payload] of malformedCases) {
      expect(
        () => validateDurableCoordinationProviderResult('pruneTerminalCoordinationRecords', payload as DurableJson),
        `expected rejection for ${label}`,
      ).toThrow(/invalid pruneTerminalCoordinationRecords result/);
    }
  });
});
