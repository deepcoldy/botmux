import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  collectClusterOverview,
  formatClusterMetricsPrometheus,
} from '../src/services/durable-cluster-observability.js';
import { validateDurableCoordinationProviderResult } from '../src/services/durable-coordination-provider-protocol.js';
import {
  createDurableQueueRetentionGc,
  createDurableQueueRetentionOwnerId,
  DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_MS,
  DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_MS,
  DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_MS,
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
  it('prunes ONLY expired terminal rows across inbox, outbox, and control operations while strictly preserving non-terminal and fresh rows', async () => {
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
      outboxRetentionMs: DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_MS,
      controlRetentionMs: DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_MS,
    });

    // 1ms before the 30-day inclusive boundary: ZERO rows deleted!
    now = 1_700_000_000_000 + 30 * DAY_MS - 1;
    const early = await gc.sweepOnce();
    expect(early).toEqual({
      supported: true,
      batchesRun: 1,
      inboxDeleted: 0,
      outboxDeleted: 0,
      controlOperationsDeleted: 0,
      hasMore: false,
      errors: 0,
    });

    // At exactly T0 + 30d: ONLY the 3 expired terminal rows are pruned!
    now = 1_700_000_000_000 + 30 * DAY_MS;
    const swept = await gc.sweepOnce();
    expect(swept).toEqual({
      supported: true,
      batchesRun: 1,
      inboxDeleted: 1,
      outboxDeleted: 1,
      controlOperationsDeleted: 1,
      hasMore: false,
      errors: 0,
    });

    expect(await store.readInboxStatus('in_old_done')).toBeUndefined();
    expect(await store.readOutbox('out_old_done')).toBeUndefined();
    expect(await store.readControlOperation('ctrl_old_done')).toBeUndefined();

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
      lastOutboxDeleted: 1,
      lastControlOperationsDeleted: 1,
      lastHasMore: false,
      lastErrors: 0,
    });
    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_durable_queue_gc_last_deleted{table="inbox"} 1');
    expect(prom).toContain('botmux_cluster_durable_queue_gc_last_deleted{table="outbox"} 1');
    expect(prom).toContain('botmux_cluster_durable_queue_gc_last_deleted{table="control_operations"} 1');
    expect(prom).toContain(`botmux_cluster_durable_queue_gc_last_sweep_timestamp_seconds ${Math.floor(now / 1000)}`);

    await store.close();
  });

  it('bounds multi-batch pruning, reports exact hasMore, and fences stale or occupied leases', async () => {
    let now = 1_700_000_000_000;
    const store = createStore(() => now);

    for (let i = 0; i < 5; i += 1) {
      await seedCompletedInbox(store, `in_batch_${i}`, now);
      await seedDeliveredOutbox(store, `out_batch_${i}`, now);
      await seedCompletedControl(store, `ctrl_batch_${i}`, now);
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
      outboxDeliveredBefore: now,
      controlCompletedBefore: now,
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

    // Pass 1: batchLimit=2, maxBatchesPerPass=2 -> deletes 4 per table, hasMore=true!
    const pass1 = await gc.sweepOnce({ batchLimit: 2, maxBatchesPerPass: 2 });
    expect(pass1).toEqual({
      supported: true,
      batchesRun: 2,
      inboxDeleted: 4,
      outboxDeleted: 4,
      controlOperationsDeleted: 4,
      hasMore: true,
      errors: 0,
    });

    // Pass 2: drains final 1 row per table and reports hasMore=false!
    const pass2 = await gc.sweepOnce({ batchLimit: 2, maxBatchesPerPass: 2 });
    expect(pass2).toEqual({
      supported: true,
      batchesRun: 1,
      inboxDeleted: 1,
      outboxDeleted: 1,
      controlOperationsDeleted: 1,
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
      outboxDeleted: 0,
      controlOperationsDeleted: 0,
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

  it('co-deletes FIFO order rows for pruned terminal rows and keeps AUTOINCREMENT monotonic', async () => {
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
    expect(swept.outboxDeleted).toBe(2);
    await store.close();

    raw = openDatabaseSyncOrThrow(dbPath);
    const inboxOrderIds = (raw.prepare('SELECT event_id AS id FROM durable_inbox_order').all() as { id: string }[]).map(r => r.id);
    const outboxOrderIds = (raw.prepare('SELECT message_id AS id FROM durable_outbox_order').all() as { id: string }[]).map(r => r.id);
    expect(inboxOrderIds).not.toContain('ord_in_old_1');
    expect(inboxOrderIds).not.toContain('ord_in_old_2');
    expect(outboxOrderIds).not.toContain('ord_out_old_1');
    expect(outboxOrderIds).not.toContain('ord_out_old_2');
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
    expect(newOutboxSeq).toBe(outboxSeqBefore);
    raw.close();
  });

  it('validates env configuration bounds, safety floors, rollback switch, unique boot ownerId, and protocol results', () => {
    const defaults = resolveDurableQueueRetentionConfig({});
    expect(defaults).toEqual({
      enabled: true,
      inboxRetentionMs: 30 * DAY_MS,
      outboxRetentionMs: 30 * DAY_MS,
      controlRetentionMs: 30 * DAY_MS,
      intervalMs: 15 * 60_000,
      batchLimit: 256,
      warnings: [],
    });

    const disabled = resolveDurableQueueRetentionConfig({ BOTMUX_DURABLE_QUEUE_GC_ENABLED: 'false' });
    expect(disabled.enabled).toBe(false);
    expect(disabled.warnings).toEqual([]);

    // Below 7-day floor for inbox & control, below 1-day floor for outbox -> warns and falls back!
    const invalid = resolveDurableQueueRetentionConfig({
      BOTMUX_DURABLE_QUEUE_GC_ENABLED: 'maybe',
      BOTMUX_DURABLE_INBOX_RETENTION_DAYS: '3',
      BOTMUX_DURABLE_OUTBOX_RETENTION_DAYS: '0',
      BOTMUX_DURABLE_CONTROL_RETENTION_DAYS: '6',
      BOTMUX_DURABLE_QUEUE_GC_INTERVAL_MINUTES: '99999',
      BOTMUX_DURABLE_QUEUE_GC_BATCH_LIMIT: 'abc',
    });
    expect(invalid.enabled).toBe(true);
    expect(invalid.inboxRetentionMs).toBe(30 * DAY_MS);
    expect(invalid.outboxRetentionMs).toBe(30 * DAY_MS);
    expect(invalid.controlRetentionMs).toBe(30 * DAY_MS);
    expect(invalid.warnings).toHaveLength(6);

    // Distinct per-boot owner IDs for overlapping container restarts.
    const id1 = createDurableQueueRetentionOwnerId('pod-1');
    const id2 = createDurableQueueRetentionOwnerId('pod-1');
    expect(id1).not.toBe(id2);

    // Protocol result validation matrix.
    const validPruned = {
      kind: 'pruned',
      inboxDeleted: 1,
      outboxDeleted: 2,
      controlOperationsDeleted: 3,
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
      ['float outboxDeleted', { ...validPruned, outboxDeleted: 1.5 }],
      ['string controlOperationsDeleted', { ...validPruned, controlOperationsDeleted: '3' }],
      ['missing hasMore', { kind: 'pruned', inboxDeleted: 0, outboxDeleted: 0, controlOperationsDeleted: 0 }],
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
