import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { ExternalDurableCoordinationStore } from '../src/services/external-durable-coordination-store.js';
import {
  DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
  DURABLE_SESSION_GC_LEASE_KEY,
  classifyDurableSessionForRetention,
  computeGrowthRowsPerHour,
  createDurableSessionRetentionGc,
  createDurableSessionRetentionOwnerId,
  evaluateDurableSessionCapacity,
  readDurableSessionRetentionStatus,
  resolveDurableSessionRetentionConfig,
  startDurableSessionRetentionRuntime,
} from '../src/services/durable-session-retention.js';
import {
  collectClusterOverview,
  formatClusterMetricsPrometheus,
  summarizeDurableSessions,
} from '../src/services/durable-cluster-observability.js';
import {
  durablePrimarySessionProjection,
} from '../src/services/durable-session-primary.js';
import type { DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import type { Session } from '../src/types.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const tempDirs: string[] = [];

function createTempStore(clock: { now: number }): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-session-retention-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.sqlite'), {
    now: () => clock.now,
  });
}

function makeCanonicalPrimarySession(opts: {
  sessionId: string;
  larkAppId?: string;
  status: 'active' | 'closed';
  closedAt?: string;
}): { sessionKey: string; value: DurableJson } {
  const larkAppId = opts.larkAppId ?? 'cli_app_a';
  const session = {
    sessionId: opts.sessionId,
    larkAppId,
    chatId: `oc_${opts.sessionId}`,
    rootMessageId: `om_root_${opts.sessionId}`,
    title: `Session ${opts.sessionId}`,
    status: opts.status,
    cliId: 'codex',
    workingDir: '/tmp/workspace',
    createdAt: '2026-10-01T00:00:00.000Z',
    lastActivityAt: '2026-10-01T00:00:00.000Z',
    ...(opts.closedAt ? { closedAt: opts.closedAt } : {}),
  } as Session;
  const messageId = `om_msg_${opts.sessionId}`;
  return durablePrimarySessionProjection(session, {
    eventId: `im.message.receive_v1:${larkAppId}:${messageId}`,
    partitionKey: `lark-message-routing:${larkAppId}:${session.chatId}`,
    larkAppId,
    messageId,
    data: {},
  });
}

async function seedSessionRow(
  store: SqliteDurableCoordinationStore,
  sessionKey: string,
  value: DurableJson,
): Promise<number> {
  const lease = await store.acquireSessionLease({
    sessionKey,
    ownerId: 'seeder',
    leaseDurationMs: 10_000,
  });
  if (lease.kind !== 'acquired') throw new Error(`failed to acquire seed lease for ${sessionKey}`);
  try {
    const existing = await store.readSession(sessionKey);
    const written = await store.writeSession({
      lease: lease.lease,
      expectedRevision: existing?.revision ?? null,
      value,
    });
    if (written.kind !== 'written') throw new Error(`seed write failed (${written.kind}) for ${sessionKey}`);
    return written.record.revision;
  } finally {
    await store.releaseSessionLease(lease.lease);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('durable-session-retention (#2024)', () => {
  it('enforces active/closed/shadow/quarantined retention boundaries and deleteSession ABA revision floor', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-11-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    // 1) Active session (never eligible even after 100 days).
    const activeRow = makeCanonicalPrimarySession({ sessionId: '01-active', status: 'active' });
    await seedSessionRow(store, activeRow.sessionKey, activeRow.value);
    // 2) Old closed session (closed at baseMs, eligible after 30d).
    const oldClosedRow = makeCanonicalPrimarySession({
      sessionId: '02-closed-old',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    const oldClosedRev = await seedSessionRow(store, oldClosedRow.sessionKey, oldClosedRow.value);
    // 3) Closed session whose closedAt is old, but updatedAt is refreshed later (conservative max(closedAt, updatedAt)).
    clock.now = baseMs + 25 * DAY;
    const touchedClosedRow = makeCanonicalPrimarySession({
      sessionId: '03-closed-touched',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, touchedClosedRow.sessionKey, touchedClosedRow.value);
    // 4) Residual shadow row from baseMs (eligible after 7d).
    clock.now = baseMs;
    await seedSessionRow(store, 'sess:04-shadow-old', {
      version: 1,
      type: 'botmux.session.shadow',
      session: { sessionId: 's-shadow' },
    });
    // 5) Quarantined/corrupt row with forged ancient closedAt (must ignore payload and use row updatedAt + 7d).
    clock.now = baseMs + 28 * DAY;
    await seedSessionRow(store, 'sess:05-corrupt-recent', {
      version: 1,
      type: 'botmux.session.primary',
      session: { status: 'closed', closedAt: '2020-01-01T00:00:00.000Z' }, // missing required admission/larkAppId
    });
    // 6) Old corrupt row from baseMs (eligible after 7d).
    clock.now = baseMs;
    await seedSessionRow(store, 'sess:06-corrupt-old', 'not-an-object' as unknown as DurableJson);

    // Advance to baseMs + 31 days.
    clock.now = baseMs + 31 * DAY;

    const gc = createDurableSessionRetentionGc({
      store,
      ownerId: 'gc-replica-a',
      now: () => clock.now,
    });

    // Dry-run identifies 3 eligible rows without deleting any.
    const dryRes = await gc.sweepOnce({ dryRun: true });
    expect(dryRes.supported).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.scannedRows).toBe(6);
    expect(dryRes.eligibleRows).toBe(3);
    expect(dryRes.deleted).toBe(0);
    expect(await store.readSession(oldClosedRow.sessionKey)).toBeDefined();

    // Real sweep deletes old closed, old shadow, and old corrupt; preserves active, recently-touched closed, and recent corrupt.
    const res = await gc.sweepOnce();
    expect(res.deleted).toBe(3);
    expect(res.deletedByCategory).toEqual({ closed: 1, residualShadow: 1, quarantined: 1 });
    expect(res.wrapped).toBe(true);
    expect(await store.readSession(activeRow.sessionKey)).toBeDefined();
    expect(await store.readSession(oldClosedRow.sessionKey)).toBeUndefined();
    expect(await store.readSession(touchedClosedRow.sessionKey)).toBeDefined();
    expect(await store.readSession('sess:04-shadow-old')).toBeUndefined();
    expect(await store.readSession('sess:05-corrupt-recent')).toBeDefined();
    expect(await store.readSession('sess:06-corrupt-old')).toBeUndefined();

    // ABA protection: recreating oldClosedRow.sessionKey must receive revision strictly > deleted revision!
    const recreated = makeCanonicalPrimarySession({ sessionId: '02-closed-old', status: 'active' });
    const recreatedRev = await seedSessionRow(store, recreated.sessionKey, recreated.value);
    expect(recreatedRev).toBeGreaterThan(oldClosedRev);

    const staleLease = await store.acquireSessionLease({
      sessionKey: recreated.sessionKey,
      ownerId: 'stale-gc',
      leaseDurationMs: 10_000,
    });
    if (staleLease.kind !== 'acquired') throw new Error('expected lease');
    const abaAttempt = await store.deleteSession({
      lease: staleLease.lease,
      expectedRevision: oldClosedRev,
    });
    expect(abaAttempt.kind).toBe('conflict');
    await store.releaseSessionLease(staleLease.lease);
    expect(await store.readSession(recreated.sessionKey)).toBeDefined();

    store.close();
  });

  it('protects concurrently leased or revived sessions, resumes cursors cleanly across budget limits, and aborts on cluster lease loss', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    const rows = Array.from({ length: 5 }, (_, idx) =>
      makeCanonicalPrimarySession({
        sessionId: `k${idx + 1}`,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      }),
    );
    for (const r of rows) {
      await seedSessionRow(store, r.sessionKey, r.value);
    }

    clock.now = baseMs + 40 * DAY;

    // Hold per-session lease on k1 (active daemon working on it) -> GC skips k1 as occupied.
    const heldK1 = await store.acquireSessionLease({
      sessionKey: rows[0]!.sessionKey,
      ownerId: 'daemon-1',
      leaseDurationMs: 60_000,
    });
    if (heldK1.kind !== 'acquired') throw new Error('expected lease on k1');

    // Simulate k2 being resumed to active right between listSessions and readSession under key lease!
    const revivedK2Payload = makeCanonicalPrimarySession({ sessionId: 'k2', status: 'active' }).value;
    let revivedK2 = false;
    const revivalWrappedStore = Object.assign(Object.create(store), {
      readSession: async (key: string) => {
        if (key === rows[1]!.sessionKey && !revivedK2) {
          revivedK2 = true;
          const current = await store.readSession(key);
          if (current) {
            return {
              ...current,
              revision: current.revision + 1,
              value: revivedK2Payload,
            };
          }
        }
        return store.readSession(key);
      },
    }) as DurableCoordinationStore;

    const gc = createDurableSessionRetentionGc({
      store: revivalWrappedStore,
      ownerId: 'gc-replica-a',
      now: () => clock.now,
    });

    // Budget=3 attempts: k1 occupied (1), k2 revived/refreshed (2), k3 deleted (3), k4 hits budget_exhausted!
    const pass1 = await gc.sweepOnce({ maxDeletesPerPass: 3 });
    expect(pass1.abortedReason).toBe('budget_exhausted');
    expect(pass1.skippedOccupied).toBe(1);
    expect(pass1.skippedRefreshed).toBe(1);
    expect(pass1.deleted).toBe(1);
    expect(await store.readSession(rows[0]!.sessionKey)).toBeDefined();
    expect(await store.readSession(rows[1]!.sessionKey)).toBeDefined();
    expect(await store.readSession(rows[2]!.sessionKey)).toBeUndefined();
    expect(await store.readSession(rows[3]!.sessionKey)).toBeDefined();
    expect(await store.readSession(rows[4]!.sessionKey)).toBeDefined();

    // Pass 2 resumes RIGHT AT k4 (must NOT skip k4!) and deletes k4 and k5, then wraps.
    const pass2 = await gc.sweepOnce({ maxDeletesPerPass: 10 });
    expect(pass2.wrapped).toBe(true);
    expect(pass2.deleted).toBe(2);
    expect(await store.readSession(rows[3]!.sessionKey)).toBeUndefined();
    expect(await store.readSession(rows[4]!.sessionKey)).toBeUndefined();

    // Release k1; next pass wraps from beginning and cleans up k1 (and k2 now that revivedK2 already fired).
    await store.releaseSessionLease(heldK1.lease);
    const pass3 = await gc.sweepOnce({ maxDeletesPerPass: 10 });
    expect(pass3.deleted).toBeGreaterThanOrEqual(1);
    expect(await store.readSession(rows[0]!.sessionKey)).toBeUndefined();

    // Cluster lease loss mid-pass aborts cleanly without deleting remaining rows.
    const z1 = makeCanonicalPrimarySession({
      sessionId: 'z1',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, z1.sessionKey, z1.value);
    const leaseLossStore = Object.assign(Object.create(store), {
      renewSessionLease: async () => ({ kind: 'stale' as const }),
    }) as DurableCoordinationStore;
    const nearExpiryStore = Object.assign(Object.create(leaseLossStore), {
      acquireSessionLease: async (arg: Parameters<DurableCoordinationStore['acquireSessionLease']>[0]) => {
        const res = await store.acquireSessionLease(arg);
        if (res.kind === 'acquired' && arg.sessionKey === DURABLE_SESSION_GC_LEASE_KEY) {
          return { kind: 'acquired' as const, lease: { ...res.lease, leaseUntil: clock.now + 1 } };
        }
        return res;
      },
    }) as DurableCoordinationStore;
    const abortedGc = createDurableSessionRetentionGc({
      store: nearExpiryStore,
      ownerId: 'gc-loser',
      now: () => clock.now,
      leaseDurationMs: 10_000,
    });
    const abortRes = await abortedGc.sweepOnce();
    expect(abortRes.abortedReason).toBe('lease_lost');
    expect(abortRes.deleted).toBe(0);
    expect(await store.readSession(z1.sessionKey)).toBeDefined();

    // Runtime wrapper shares single-flight runNow and drains cleanly on stop().
    const runtime = startDurableSessionRetentionRuntime({
      store,
      ownerId: 'gc-runtime',
      now: () => clock.now + 40 * DAY,
      initialDelayMs: 60_000,
      intervalMs: 60_000,
    });
    const rtRes = await runtime.runNow();
    expect(rtRes.supported).toBe(true);
    await runtime.stop();

    store.close();
  });

  it('tracks capacity near limit, expands delete budget on high-water, computes growth rate, and exports Prometheus metrics', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    // Seed 9 rows against a capacityLimit of 10 (90% -> critical!).
    // 5 active + 4 old closed rows.
    for (let i = 0; i < 5; i += 1) {
      const r = makeCanonicalPrimarySession({ sessionId: `act-${i}`, status: 'active' });
      await seedSessionRow(store, r.sessionKey, r.value);
    }
    for (let i = 0; i < 4; i += 1) {
      const r = makeCanonicalPrimarySession({
        sessionId: `old-${i}`,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      await seedSessionRow(store, r.sessionKey, r.value);
    }

    // At T+0 (before 30d retention): 9/10 rows -> critical alert!
    const warnings: string[] = [];
    const gc = createDurableSessionRetentionGc({
      store,
      ownerId: 'gc-cap',
      now: () => clock.now,
      capacityLimit: 10,
      onWarn: msg => warnings.push(msg),
    });
    const res1 = await gc.sweepOnce({ maxDeletesPerPass: 2, highWaterMaxDeletesPerPass: 10 });
    expect(res1.capacity).toMatchObject({
      totalRows: 9,
      limit: 10,
      utilizationRatio: 0.9,
      alertLevel: 'critical',
    });
    expect(warnings.some(w => w.includes('durable_sessions capacity critical'))).toBe(true);

    // 1 hour later, add 1 more active row (10/10 -> +1 row/hour growth) and sweep.
    clock.now += 60 * 60_000;
    const act5 = makeCanonicalPrimarySession({ sessionId: 'act-5', status: 'active' });
    await seedSessionRow(store, act5.sessionKey, act5.value);
    const res2 = await gc.sweepOnce({ maxDeletesPerPass: 2, highWaterMaxDeletesPerPass: 10 });
    expect(res2.growthRowsPerHour).toBe(1);

    // Advance past 30d retention: high-water dynamically expands maxDeletesPerPass from 2 -> 10 and drains ALL 4 old closed rows in 1 pass!
    clock.now = baseMs + 31 * DAY;
    const res3 = await gc.sweepOnce({ maxDeletesPerPass: 2, highWaterMaxDeletesPerPass: 10 });
    expect(res3.deleted).toBe(4);
    expect(res3.capacity).toMatchObject({
      totalRows: 6,
      limit: 10,
      utilizationRatio: 0.6,
      alertLevel: 'ok',
    });

    // Check cluster observability & Prometheus exposition.
    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-a',
      store,
      localFallback: {
        listLocalBots: () => [],
        listLocalSessions: () => [],
        sampleHostMetrics: () => ({}),
      },
      sessionCapacityLimit: 10,
      now: () => clock.now,
    });
    expect(overview.sessions.totalRows).toBe(6);
    expect(overview.sessions.capacity).toMatchObject({
      totalRows: 6,
      limit: 10,
      alertLevel: 'ok',
    });
    expect(overview.sessions.retentionGc).toMatchObject({
      supported: true,
      lastDeleted: 4,
      lastErrors: 0,
    });

    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_durable_sessions_rows 6');
    expect(prom).toContain('botmux_cluster_durable_sessions_capacity_limit 10');
    expect(prom).toContain('botmux_cluster_durable_sessions_capacity_alert 0');
    expect(prom).toContain('botmux_cluster_durable_session_gc_last_deleted 4');
    expect(prom).toContain('botmux_cluster_durable_sessions_oldest_age_seconds ');

    // Status helper reads persisted checkpoint cleanly across restarts.
    const status = await readDurableSessionRetentionStatus(store);
    expect(status.supported).toBe(true);
    expect(status.lastSweep?.deleted).toBe(4);

    store.close();
  });

  it('negotiates deleteSession capability cleanly with external durable coordination providers', async () => {
    const fixtureScript = resolve('test/fixtures/durable-coordination-provider.ts');
    const { command, prefixArgs } = tsRunnerPrefix();
    const runnerArgs = [...prefixArgs, fixtureScript];

    // 1) Older provider without --delete-session-capability leaves deleteSession undefined.
    const legacyStore = await ExternalDurableCoordinationStore.connect({
      command,
      args: runnerArgs,
    });
    try {
      expect(legacyStore.deleteSession).toBeUndefined();
      const gc = createDurableSessionRetentionGc({
        store: legacyStore,
        ownerId: 'gc-legacy',
      });
      const res = await gc.sweepOnce();
      expect(res.supported).toBe(false);
      expect(res.skippedReason).toBe('unsupported');
    } finally {
      await legacyStore.close();
    }

    // 2) Capable provider advertising --delete-session-capability supports deleted / not_found / conflict.
    const capableStore = await ExternalDurableCoordinationStore.connect({
      command,
      args: [...runnerArgs, '--delete-session-capability'],
    });
    try {
      expect(typeof capableStore.deleteSession).toBe('function');
      const lease = { sessionKey: 'sess-ext', ownerId: 'gc-ext', epoch: 1, leaseUntil: 99_999 };
      expect(await capableStore.deleteSession!({ lease, expectedRevision: 1 })).toEqual({ kind: 'deleted' });
      expect(await capableStore.deleteSession!({ lease, expectedRevision: 2 })).toEqual({ kind: 'not_found' });
      const conflict = await capableStore.deleteSession!({ lease, expectedRevision: 3 });
      expect(conflict.kind).toBe('conflict');
    } finally {
      await capableStore.close();
    }
  });

  it('parses env retention/capacity config with safe bounds and rollback disable switch', () => {
    const defaults = resolveDurableSessionRetentionConfig({});
    expect(defaults.enabled).toBe(true);
    expect(defaults.capacityLimit).toBe(DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT);
    expect(defaults.warnings).toEqual([]);

    const disabled = resolveDurableSessionRetentionConfig({
      BOTMUX_DURABLE_SESSION_GC_ENABLED: 'false',
      BOTMUX_DURABLE_SESSION_CLOSED_RETENTION_DAYS: '90',
      BOTMUX_DURABLE_SESSION_CAPACITY_LIMIT: '20480',
      BOTMUX_DURABLE_SESSION_SHADOW_RETENTION_DAYS: 'bad-number',
    });
    expect(disabled.enabled).toBe(false);
    expect(disabled.closedRetentionMs).toBe(90 * 24 * 60 * 60_000);
    expect(disabled.capacityLimit).toBe(20_480);
    expect(disabled.warnings.length).toBe(1);

    expect(evaluateDurableSessionCapacity(8_192).alertLevel).toBe('warning');
    expect(evaluateDurableSessionCapacity(9_216).alertLevel).toBe('critical');
    expect(computeGrowthRowsPerHour([
      { at: 0, totalRows: 100 },
      { at: 1_800_000, totalRows: 150 },
    ])).toBe(100);
    expect(classifyDurableSessionForRetention(
      { sessionKey: 'k', revision: 1, value: null, updatedAt: 0 },
      100,
      { closedRetentionMs: 1000, shadowRetentionMs: 1000, corruptRetentionMs: 50 },
    )).toEqual({ category: 'quarantined', eligible: true, anchorTimestamp: 0 });
  });

  it('pins the inclusive retention boundary and rejects deleteSession with an expired or wrong-owner lease', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-11-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);
    const policy = {
      closedRetentionMs: 30 * DAY,
      shadowRetentionMs: 7 * DAY,
      corruptRetentionMs: 7 * DAY,
    };

    const closed = makeCanonicalPrimarySession({
      sessionId: 'boundary',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    const revision = await seedSessionRow(store, closed.sessionKey, closed.value);
    const record = await store.readSession(closed.sessionKey);
    if (!record) throw new Error('seeded row missing');

    // Eligibility is inclusive at anchor + retention; one millisecond before is not eligible.
    expect(classifyDurableSessionForRetention(record, baseMs + 30 * DAY, policy).eligible).toBe(true);
    expect(classifyDurableSessionForRetention(record, baseMs + 30 * DAY - 1, policy).eligible).toBe(false);

    // An expired lease must not authorize the CAS delete even with the right revision.
    const expiredLease = await store.acquireSessionLease({
      sessionKey: closed.sessionKey,
      ownerId: 'gc-boundary',
      leaseDurationMs: 10_000,
    });
    if (expiredLease.kind !== 'acquired') throw new Error('expected lease');
    clock.now = baseMs + 30 * DAY + 120_000;
    const expiredResult = await store.deleteSession({
      lease: expiredLease.lease,
      expectedRevision: revision,
    });
    expect(expiredResult.kind).toBe('stale_lease');
    expect(await store.readSession(closed.sessionKey)).toBeDefined();

    // A current lease held by another owner is likewise rejected.
    clock.now = baseMs + 30 * DAY;
    const ownLease = await store.acquireSessionLease({
      sessionKey: closed.sessionKey,
      ownerId: 'gc-owner',
      leaseDurationMs: 60_000,
    });
    if (ownLease.kind !== 'acquired') throw new Error('expected own lease');
    const wrongOwnerResult = await store.deleteSession({
      lease: { ...ownLease.lease, ownerId: 'intruder' },
      expectedRevision: revision,
    });
    expect(wrongOwnerResult.kind).toBe('stale_lease');
    expect(await store.readSession(closed.sessionKey)).toBeDefined();

    store.close();
  });

  it('fails closed when the authoritative store clock is missing or unreadable instead of deleting on a ahead local clock', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    // Store clock has advanced only one day (row not eligible by store authority);
    // the injected local clock is 40 days ahead and would make it eligible.
    const storeClock = { now: baseMs + DAY };
    const store = createTempStore(storeClock);
    const row = makeCanonicalPrimarySession({
      sessionId: 'clock-authority',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, row.sessionKey, row.value);
    const aheadNow = () => baseMs + 40 * DAY;

    // Legacy provider without readStoreTime: permanent capability gap -> unsupported, no delete.
    const noStoreTime: DurableCoordinationStore = Object.create(store) as DurableCoordinationStore;
    (noStoreTime as { readStoreTime?: unknown }).readStoreTime = undefined;
    const missing = await createDurableSessionRetentionGc({
      store: noStoreTime,
      ownerId: 'gc-clock-missing',
      now: aheadNow,
    }).sweepOnce();
    expect(missing.supported).toBe(false);
    expect(missing.skippedReason).toBe('unsupported');
    expect(missing.deleted).toBe(0);
    expect(await store.readSession(row.sessionKey)).toBeDefined();
    // The capability reader reports the same permanent gap.
    const statusMissing = await readDurableSessionRetentionStatus({
      readAuxiliaryState: store.readAuxiliaryState.bind(store),
      listSessions: store.listSessions.bind(store),
      deleteSession: store.deleteSession.bind(store),
    });
    expect(statusMissing.supported).toBe(false);

    // Provider whose readStoreTime exists but rejects transiently: supported capability,
    // this pass skips with clock_unavailable rather than deleting on local time.
    const throwingStore = Object.assign(Object.create(store), {
      readStoreTime: async () => { throw new Error('store time rpc unavailable'); },
    }) as DurableCoordinationStore;
    const throwing = await createDurableSessionRetentionGc({
      store: throwingStore,
      ownerId: 'gc-clock-throw',
      now: aheadNow,
    }).sweepOnce();
    expect(throwing.supported).toBe(true);
    expect(throwing.skippedReason).toBe('clock_unavailable');
    expect(throwing.deleted).toBe(0);
    expect(await store.readSession(row.sessionKey)).toBeDefined();

    // Dry-run is non-destructive and may preview using the local clock.
    const dry = await createDurableSessionRetentionGc({
      store: noStoreTime,
      ownerId: 'gc-clock-dry',
      now: aheadNow,
    }).sweepOnce({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.deleted).toBe(0);
    expect(await store.readSession(row.sessionKey)).toBeDefined();

    store.close();
  });

  it('samples the lease clock inside the delete transaction so a lock-wait expiry is honored', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);
    const row = makeCanonicalPrimarySession({
      sessionId: 'lock-wait-clock',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    const revision = await seedSessionRow(store, row.sessionKey, row.value);
    const lease = await store.acquireSessionLease({
      sessionKey: row.sessionKey,
      ownerId: 'gc-lockwait',
      leaseDurationMs: 10_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');

    // Simulate wall-clock passing the 10s lease TTL while BEGIN IMMEDIATE waits
    // for the write lock (the timestamp must be read after acquiring the lock).
    const db = (store as unknown as { db: { exec: (sql: string, ...args: unknown[]) => unknown } }).db;
    const originalExec = db.exec.bind(db);
    db.exec = (sql: string, ...args: unknown[]) => {
      if (String(sql).includes('BEGIN IMMEDIATE')) clock.now = baseMs + 11_000;
      return originalExec(sql, ...args);
    };

    const result = await store.deleteSession({ lease: lease.lease, expectedRevision: revision });
    expect(result.kind).toBe('stale_lease');
    expect(await store.readSession(row.sessionKey)).toBeDefined();

    store.close();
  });

  it('arms the high-water delete budget on the pass after a dense backlog exhausts the base budget', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);
    for (let i = 0; i < 100; i += 1) {
      const row = makeCanonicalPrimarySession({
        sessionId: `backlog-${i}`,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      await seedSessionRow(store, row.sessionKey, row.value);
    }
    clock.now = baseMs + 40 * DAY;

    const opts = { maxDeletesPerPass: 2, highWaterMaxDeletesPerPass: 10 };
    const pass1 = await createDurableSessionRetentionGc({
      store, ownerId: 'gc-backlog-1', now: () => clock.now,
    }).sweepOnce(opts);
    expect(pass1.deleted).toBe(2);
    expect(pass1.abortedReason).toBe('budget_exhausted');

    // A fresh GC instance (simulating a later interval) must read the persisted
    // budget_exhausted signal and arm the high-water budget instead of repeating 2.
    const pass2 = await createDurableSessionRetentionGc({
      store, ownerId: 'gc-backlog-2', now: () => clock.now,
    }).sweepOnce(opts);
    expect(pass2.deleted).toBe(10);
    expect(pass2.abortedReason).toBe('budget_exhausted');

    store.close();
  });

  it('does not report healthy capacity when the session scan is truncated', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs + 40 * 24 * 60 * 60_000 };
    const store = createTempStore(clock);
    for (let i = 0; i < 300; i += 1) {
      const row = makeCanonicalPrimarySession({ sessionId: `trunc-${i}`, status: 'closed' });
      await seedSessionRow(store, row.sessionKey, row.value);
    }

    const summary = await summarizeDurableSessions(store, {
      pageLimit: 50,
      maxPages: 2,
      capacityLimit: 10_240,
    });
    expect(summary.truncated).toBe(true);
    expect(summary.capacity?.truncated).toBe(true);
    expect(summary.capacity?.alertLevel).not.toBe('ok');

    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-a',
      store,
      localFallback: {
        listLocalBots: () => [],
        listLocalSessions: () => [],
        sampleHostMetrics: () => ({}),
      },
      sessionPageLimit: 50,
      sessionMaxPages: 2,
      sessionCapacityLimit: 10_240,
      now: () => clock.now,
    });
    expect(overview.sessions.truncated).toBe(true);
    expect(overview.sessions.capacity?.alertLevel).toBe('warning');
    // Prometheus suppresses the partial session/capacity series and instead emits
    // the generic section-truncated signal, which is the honest alerting path.
    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_section_truncated{section="sessions"} 1');
    expect(prom).not.toContain('botmux_cluster_durable_sessions_capacity_alert 0');

    store.close();
  });

  it('keeps cluster-lease fencing when the store clock fails mid-scan and a competitor takes over', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const t0 = baseMs + 40 * DAY;
    const clock = { now: baseMs };
    const store = createTempStore(clock);
    const keys: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const row = makeCanonicalPrimarySession({
        sessionId: `fence-${i}`,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      keys.push(row.sessionKey);
      await seedSessionRow(store, row.sessionKey, row.value);
    }
    clock.now = t0;

    // Calls 1/2 (observedAt + gate) read the clock; call 3 is the first lease
    // check after this GC acquired the cluster lease. On call 3 expire the lease,
    // let a competitor steal it, then make the clock read fail.
    let calls = 0;
    let tookOver = false;
    const realAcquire = store.acquireSessionLease.bind(store);
    const wrapped = Object.create(store) as DurableCoordinationStore;
    wrapped.readStoreTime = async () => {
      calls += 1;
      if (calls === 3 && !tookOver) {
        clock.now = t0 + 120_000;
        const takeover = await realAcquire({
          sessionKey: DURABLE_SESSION_GC_LEASE_KEY,
          ownerId: 'competitor',
          leaseDurationMs: 30_000,
        });
        if (takeover.kind !== 'acquired') throw new Error('competitor takeover failed');
        tookOver = true;
        throw new Error('store clock down');
      }
      if (calls > 2) throw new Error('store clock down');
      return store.readStoreTime();
    };

    const res = await createDurableSessionRetentionGc({
      store: wrapped,
      ownerId: 'old-gc',
      now: () => t0 + 1_000, // behind the advanced store clock
      leaseDurationMs: 30_000,
    }).sweepOnce();

    expect(res.abortedReason).toBe('lease_lost');
    expect(res.deleted).toBe(0);
    for (const key of keys) expect(await store.readSession(key)).toBeDefined();
    store.close();
  });

  it('contains a throwing per-row lease acquisition so rows behind the bad one are still processed', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);
    const keys: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const row = makeCanonicalPrimarySession({
        sessionId: `tail-${i}`,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      keys.push(row.sessionKey);
      await seedSessionRow(store, row.sessionKey, row.value);
    }
    clock.now = baseMs + 40 * DAY;
    const badKey = keys[2]!;
    const wrapped = Object.assign(Object.create(store), {
      acquireSessionLease: async (arg: { sessionKey: string }) => {
        if (arg.sessionKey === badKey) throw new Error('lease store boom');
        return store.acquireSessionLease(arg);
      },
    }) as DurableCoordinationStore;

    const pass1 = await createDurableSessionRetentionGc({
      store: wrapped, ownerId: 'g1', now: () => clock.now,
    }).sweepOnce();
    expect(pass1.deleted).toBe(4);
    expect(pass1.errors).toBeGreaterThanOrEqual(1);
    // Tail rows (after the permanently-failing row) are not starved.
    expect(await store.readSession(keys[3]!)).toBeUndefined();
    expect(await store.readSession(keys[4]!)).toBeUndefined();
    expect(await store.readSession(badKey)).toBeDefined();

    // A second pass must resolve (not reject) and keep the cursor healthy.
    const pass2 = await createDurableSessionRetentionGc({
      store: wrapped, ownerId: 'g2', now: () => clock.now,
    }).sweepOnce();
    expect(pass2.deleted).toBe(0);
    expect(pass2.errors).toBeGreaterThanOrEqual(1);
    store.close();
  });

  it('propagates abort while reading GC telemetry instead of returning healthy capacity', async () => {
    const store = createTempStore({ now: 0 });
    const controller = new AbortController();
    const pendingStore = Object.assign(Object.create(store), {
      readAuxiliaryState: () => new Promise(() => { /* never settles until aborted */ }),
    }) as DurableCoordinationStore;

    const summary = summarizeDurableSessions(pendingStore, { signal: controller.signal });
    setTimeout(() => controller.abort(), 0);
    await expect(summary).rejects.toBeTruthy();
    store.close();
  });

  it('reaches a far expired tail across many small advancing passes instead of force-wrapping into a head window', async () => {
    const DAY = 24 * 60 * 60_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);
    // Several active head rows (never deleted) then one expired tail with the greatest key.
    for (let i = 0; i < 4; i += 1) {
      const active = makeCanonicalPrimarySession({ sessionId: `head-active-${i}`, status: 'active' });
      await seedSessionRow(store, active.sessionKey, active.value);
    }
    const tail = makeCanonicalPrimarySession({
      sessionId: 'zz-expired-tail',
      status: 'closed',
      closedAt: new Date(baseMs - 40 * DAY).toISOString(),
    });
    await seedSessionRow(store, tail.sessionKey, tail.value);
    clock.now = baseMs + 40 * DAY;

    let deleted = false;
    for (let pass = 0; pass < 12; pass += 1) {
      const gc = createDurableSessionRetentionGc({
        store, ownerId: `tail-gc-${pass}`, now: () => clock.now,
      });
      await gc.sweepOnce({ pageLimit: 1, maxPages: 1, maxDeletesPerPass: 100 });
      if (!(await store.readSession(tail.sessionKey))) { deleted = true; break; }
    }
    expect(deleted).toBe(true);
    store.close();
  });

  it('mints a distinct cluster-lease owner per boot so overlapping restarts do not share an epoch', async () => {
    const id1 = createDurableSessionRetentionOwnerId('replica-7', 1);
    const id2 = createDurableSessionRetentionOwnerId('replica-7', 1);
    expect(id1).not.toBe(id2);
    expect(id1.startsWith('session-retention-dashboard:replica-7:1:')).toBe(true);
    // The bounded-text owner validation accepts the generated identity.
    expect(() => createDurableSessionRetentionGc({ store: {} as DurableCoordinationStore, ownerId: id1 })).not.toThrow();

    // Two distinct boots against one store: the second is occupied while the first lease is live.
    const store = createTempStore({ now: 0 });
    const a = await store.acquireSessionLease({
      sessionKey: DURABLE_SESSION_GC_LEASE_KEY, ownerId: id1, leaseDurationMs: 60_000,
    });
    const b = await store.acquireSessionLease({
      sessionKey: DURABLE_SESSION_GC_LEASE_KEY, ownerId: id2, leaseDurationMs: 60_000,
    });
    expect(a.kind).toBe('acquired');
    expect(b.kind).toBe('occupied');
    store.close();
  });
});
