import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
  DURABLE_SESSION_GC_LEASE_KEY,
  DURABLE_SESSION_GC_MAX_DELETES_DEFAULT,
  DURABLE_SESSION_GC_PAGE_LIMIT_DEFAULT,
  DURABLE_SESSION_GC_STATE_KEY,
  DURABLE_SESSION_GC_STATE_TYPE,
  DURABLE_SESSION_GC_STATE_VERSION,
  classifyDurableSessionForRetention,
  createDurableSessionRetentionGc,
  evaluateDurableSessionCapacity,
  readDurableSessionRetentionStatus,
  startDurableSessionRetentionRuntime,
} from '../src/services/durable-session-retention.js';
import { durablePrimarySessionProjection } from '../src/services/durable-session-primary.js';
import type {
  DurableCoordinationStore,
  DurableJson,
  DurableSessionRecord,
} from '../src/services/durable-coordination.js';
import type { Session } from '../src/types.js';

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const tempDirs: string[] = [];

function createTempStore(clock: { now: number }): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-session-retention-hardening-'));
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

async function seedCheckpoint(
  store: SqliteDurableCoordinationStore,
  value: DurableJson,
): Promise<void> {
  const lease = await store.acquireSessionLease({
    sessionKey: DURABLE_SESSION_GC_STATE_KEY,
    ownerId: 'checkpoint-seeder',
    leaseDurationMs: 10_000,
  });
  if (lease.kind !== 'acquired') throw new Error('failed to acquire checkpoint lease');
  try {
    const existing = await store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
    const written = await store.writeAuxiliaryState({
      lease: lease.lease,
      expectedRevision: existing?.revision ?? null,
      value,
    });
    if (written.kind !== 'written') throw new Error(`checkpoint write failed (${written.kind})`);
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

describe('durable-session-retention hardening', () => {
  it('isolates reserved cluster lease/state keys so an injected durable_sessions row cannot release the cluster lease mid-sweep', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    // Seed an expired corrupt row whose sessionKey collides with DURABLE_SESSION_GC_LEASE_KEY,
    // followed by a normal expired closed row that sorts lexicographically after it.
    await seedSessionRow(store, DURABLE_SESSION_GC_LEASE_KEY, 'corrupt-injected-row');
    const afterRow = makeCanonicalPrimarySession({
      sessionId: 'z-after',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, 'z-after', afterRow.value);

    clock.now = baseMs + 40 * DAY_MS;

    let clusterLeaseAcquires = 0;
    const readSessionKeys: string[] = [];
    const deletedKeys: string[] = [];
    let competitorResult: Awaited<ReturnType<DurableCoordinationStore['acquireSessionLease']>> | undefined;

    const wrapped = Object.assign(Object.create(store), {
      acquireSessionLease: async (arg: Parameters<DurableCoordinationStore['acquireSessionLease']>[0]) => {
        if (arg.sessionKey === DURABLE_SESSION_GC_LEASE_KEY && arg.ownerId === 'gc-primary') {
          clusterLeaseAcquires += 1;
        }
        // When GC moves on to z-after, simulate a competitor trying to steal the cluster lease.
        if (arg.sessionKey === 'z-after') {
          competitorResult = await store.acquireSessionLease({
            sessionKey: DURABLE_SESSION_GC_LEASE_KEY,
            ownerId: 'gc-competitor',
            leaseDurationMs: 30_000,
          });
        }
        return store.acquireSessionLease(arg);
      },
      readSession: async (key: string) => {
        readSessionKeys.push(key);
        return store.readSession(key);
      },
      deleteSession: async (arg: Parameters<NonNullable<DurableCoordinationStore['deleteSession']>>[0]) => {
        deletedKeys.push(arg.lease.sessionKey);
        return store.deleteSession(arg);
      },
    }) as DurableCoordinationStore;

    const warnings: string[] = [];
    const gc = createDurableSessionRetentionGc({
      store: wrapped,
      ownerId: 'gc-primary',
      now: () => clock.now,
      onWarn: msg => warnings.push(msg),
    });

    // Dry-run must also refuse the reserved key and not count it as eligible.
    const dryRes = await gc.sweepOnce({ dryRun: true });
    expect(dryRes.eligibleRows).toBe(1);
    expect(dryRes.errors).toBe(1);

    // Real sweep must never re-acquire/read/delete the reserved key or drop its cluster lease.
    clusterLeaseAcquires = 0;
    readSessionKeys.length = 0;
    deletedKeys.length = 0;
    warnings.length = 0;

    const res = await gc.sweepOnce();
    expect(clusterLeaseAcquires).toBe(1);
    expect(competitorResult?.kind).toBe('occupied');
    expect(readSessionKeys).not.toContain(DURABLE_SESSION_GC_LEASE_KEY);
    expect(deletedKeys).toEqual(['z-after']);
    expect(res.deleted).toBe(1);
    expect(res.errors).toBe(1);
    expect(res.wrapped).toBe(true);
    expect(warnings.some(w => w.includes(DURABLE_SESSION_GC_LEASE_KEY))).toBe(true);
    expect(await store.readSession('z-after')).toBeUndefined();
    expect(await store.readSession(DURABLE_SESSION_GC_LEASE_KEY)).toBeDefined();

    store.close();
  });

  it('fails closed on invalid updatedAt, now, and retentionMs while preserving updatedAt === 0 and oldestRowUpdatedAt hygiene', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const now = baseMs + 40 * DAY_MS;
    const policy = {
      closedRetentionMs: 30 * DAY_MS,
      shadowRetentionMs: 7 * DAY_MS,
      corruptRetentionMs: 7 * DAY_MS,
    };

    const closedRow = makeCanonicalPrimarySession({
      sessionId: 'closed-invalid-ts',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    const closedPayload = closedRow.value;
    const shadowPayload: DurableJson = {
      version: 1,
      type: 'botmux.session.shadow',
      session: { sessionId: 's-shadow' },
    };

    const badUpdatedAts: number[] = [
      1_790_000_000_000.5,
      Number.NaN,
      -1,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1024,
      undefined as unknown as number,
    ];

    for (const badTs of badUpdatedAts) {
      expect(classifyDurableSessionForRetention(
        { sessionKey: 'k-corrupt', revision: 1, value: null, updatedAt: badTs },
        now,
        policy,
      ).eligible).toBe(false);
      expect(classifyDurableSessionForRetention(
        { sessionKey: 'k-shadow', revision: 1, value: shadowPayload, updatedAt: badTs },
        now,
        policy,
      ).eligible).toBe(false);
      const closedCls = classifyDurableSessionForRetention(
        { sessionKey: closedRow.sessionKey, revision: 1, value: closedPayload, updatedAt: badTs },
        now,
        policy,
      );
      expect(closedCls.category).toBe('closed');
      expect(closedCls.eligible).toBe(false);
    }

    // Valid updatedAt === 0 contract remains intact.
    expect(classifyDurableSessionForRetention(
      { sessionKey: 'k-zero', revision: 1, value: null, updatedAt: 0 },
      100,
      { closedRetentionMs: 1_000, shadowRetentionMs: 1_000, corruptRetentionMs: 50 },
    )).toEqual({ category: 'quarantined', eligible: true, anchorTimestamp: 0 });

    // Non-finite / negative `now` or `retentionMs` fail closed.
    const validOldClosed: DurableSessionRecord = {
      sessionKey: closedRow.sessionKey,
      revision: 1,
      value: closedPayload,
      updatedAt: baseMs,
    };
    for (const badNow of [Number.POSITIVE_INFINITY, Number.NaN, -1]) {
      const cls = classifyDurableSessionForRetention(validOldClosed, badNow, policy);
      expect(cls.category).toBe('closed');
      expect(cls.eligible).toBe(false);
    }
    for (const badRetention of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const cls = classifyDurableSessionForRetention(
        validOldClosed,
        now,
        { ...policy, closedRetentionMs: badRetention },
      );
      expect(cls.category).toBe('closed');
      expect(cls.eligible).toBe(false);
      expect(classifyDurableSessionForRetention(
        { sessionKey: 'k-s', revision: 1, value: shadowPayload, updatedAt: baseMs },
        now,
        { ...policy, shadowRetentionMs: badRetention },
      ).eligible).toBe(false);
      expect(classifyDurableSessionForRetention(
        { sessionKey: 'k-c', revision: 1, value: null, updatedAt: baseMs },
        now,
        { ...policy, corruptRetentionMs: badRetention },
      ).eligible).toBe(false);
    }

    // Large safe-integer anchor must not overflow `anchor + retention`.
    expect(classifyDurableSessionForRetention(
      { sessionKey: 'k-max', revision: 1, value: null, updatedAt: Number.MAX_SAFE_INTEGER - 10 },
      Number.MAX_SAFE_INTEGER,
      { closedRetentionMs: 100, shadowRetentionMs: 100, corruptRetentionMs: 100 },
    ).eligible).toBe(false);

    // End-to-end sweepOnce: invalid row updatedAt values never delete rows and never pollute oldestRowUpdatedAt.
    const clock = { now };
    const store = createTempStore(clock);
    const validRecentUpdatedAt = now - DAY_MS;
    const syntheticRows: DurableSessionRecord[] = [
      { sessionKey: 'a-float', revision: 1, value: null, updatedAt: 1_790_000_000_000.5 },
      { sessionKey: 'b-nan', revision: 1, value: shadowPayload, updatedAt: Number.NaN },
      { sessionKey: 'c-neg', revision: 1, value: closedPayload, updatedAt: -500 },
      { sessionKey: 'd-valid', revision: 1, value: closedPayload, updatedAt: validRecentUpdatedAt },
    ];
    let deleteCalled = 0;
    const wrapped = Object.assign(Object.create(store), {
      listSessions: async () => ({ records: syntheticRows }),
      deleteSession: async () => {
        deleteCalled += 1;
        return { kind: 'deleted' as const };
      },
    }) as DurableCoordinationStore;

    const sweep = await createDurableSessionRetentionGc({
      store: wrapped,
      ownerId: 'gc-invalid-ts',
      now: () => clock.now,
    }).sweepOnce();
    expect(sweep.deleted).toBe(0);
    expect(sweep.eligibleRows).toBe(0);
    expect(deleteCalled).toBe(0);
    expect(sweep.oldestRowUpdatedAt).toBe(validRecentUpdatedAt);

    store.close();
  });

  it('keeps dryRun strictly read-only without consuming mid-backlog cursor, disarming high-water budget, or writing checkpoint state', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    for (let i = 1; i <= 10; i += 1) {
      const row = makeCanonicalPrimarySession({
        sessionId: `item-${String(i).padStart(2, '0')}`,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      await seedSessionRow(store, row.sessionKey, row.value);
    }

    clock.now = baseMs + 40 * DAY_MS;
    const opts = { maxDeletesPerPass: 2, highWaterMaxDeletesPerPass: 6 };

    // Real pass 1 hits budget_exhausted after 2 deletes and persists mid-scan cursor + budget_exhausted.
    const pass1 = await createDurableSessionRetentionGc({
      store,
      ownerId: 'gc-real-1',
      now: () => clock.now,
    }).sweepOnce(opts);
    expect(pass1.deleted).toBe(2);
    expect(pass1.abortedReason).toBe('budget_exhausted');

    const checkpointAfterPass1 = await store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
    expect(checkpointAfterPass1).toBeDefined();
    const savedState = checkpointAfterPass1!.value as Record<string, unknown>;
    expect(typeof savedState.afterSessionKey).toBe('string');

    // Insert a dryRun pass (with writeAuxiliaryState spied) and verify zero persistence mutation.
    let checkpointWritesDuringDryRun = 0;
    const spyStore = Object.assign(Object.create(store), {
      writeAuxiliaryState: async (arg: Parameters<DurableCoordinationStore['writeAuxiliaryState']>[0]) => {
        checkpointWritesDuringDryRun += 1;
        return store.writeAuxiliaryState(arg);
      },
    }) as DurableCoordinationStore;

    const dryRes = await createDurableSessionRetentionGc({
      store: spyStore,
      ownerId: 'gc-dry',
      now: () => clock.now + 5 * DAY_MS,
    }).sweepOnce({ dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.scannedRows).toBe(8);
    expect(dryRes.eligibleRows).toBe(8);
    expect(dryRes.deleted).toBe(0);
    expect(dryRes.wrapped).toBe(true);
    expect(checkpointWritesDuringDryRun).toBe(0);

    const checkpointAfterDryRun = await store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
    expect(checkpointAfterDryRun?.revision).toBe(checkpointAfterPass1?.revision);
    expect(checkpointAfterDryRun?.value).toEqual(checkpointAfterPass1?.value);

    // Real pass 2 must still resume after pass 1's cursor and arm highWaterMaxDeletesPerPass (6).
    const pass2 = await createDurableSessionRetentionGc({
      store,
      ownerId: 'gc-real-2',
      now: () => clock.now,
    }).sweepOnce(opts);
    expect(pass2.deleted).toBe(6);
    expect(pass2.abortedReason).toBe('budget_exhausted');

    store.close();
  });

  it('advances cursor across empty pages under maxPages=1, skips non-monotonic/duplicate keys, and truncates oversized pages without dropping tail rows', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    // (a) Empty page + maxPages=1 advances persisted cursor instead of livelocking.
    const rowPage2 = makeCanonicalPrimarySession({
      sessionId: 'page-2-row',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, 'page-2-row', rowPage2.value);
    clock.now = baseMs + 40 * DAY_MS;

    const seenCursors: Array<string | undefined> = [];
    const emptyPageStore = Object.assign(Object.create(store), {
      listSessions: async (arg: { afterSessionKey?: string; limit: number }) => {
        seenCursors.push(arg.afterSessionKey);
        if (arg.afterSessionKey === undefined) {
          return { records: [], nextSessionKey: 'page-1-end' };
        }
        const rec = await store.readSession('page-2-row');
        return { records: rec ? [rec] : [] };
      },
    }) as DurableCoordinationStore;

    const emptyPass1 = await createDurableSessionRetentionGc({
      store: emptyPageStore,
      ownerId: 'gc-empty-1',
      now: () => clock.now,
    }).sweepOnce({ maxPages: 1 });
    expect(emptyPass1.abortedReason).toBe('max_pages');
    expect(emptyPass1.wrapped).toBe(false);
    const cpAfterEmpty = await store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
    expect((cpAfterEmpty?.value as { afterSessionKey: string | null }).afterSessionKey).toBe('page-1-end');

    const emptyPass2 = await createDurableSessionRetentionGc({
      store: emptyPageStore,
      ownerId: 'gc-empty-2',
      now: () => clock.now,
    }).sweepOnce({ maxPages: 1 });
    expect(seenCursors).toEqual([undefined, 'page-1-end']);
    expect(emptyPass2.deleted).toBe(1);
    expect(emptyPass2.wrapped).toBe(true);
    expect(await store.readSession('page-2-row')).toBeUndefined();

    // (b) Out-of-order / duplicate / empty sessionKey rows are skipped and never regress cursor.
    clock.now = baseMs;
    for (const key of ['k1', 'k2', 'k3', 'k4']) {
      const r = makeCanonicalPrimarySession({
        sessionId: key,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      await seedSessionRow(store, key, r.value);
    }
    clock.now = baseMs + 40 * DAY_MS;

    const r1 = (await store.readSession('k1'))!;
    const r2 = (await store.readSession('k2'))!;
    const r3 = (await store.readSession('k3'))!;
    const r4 = (await store.readSession('k4'))!;
    const deletedOrder: string[] = [];
    const warnings: string[] = [];
    const nonMonotonicStore = Object.assign(Object.create(store), {
      listSessions: async () => ({
        records: [
          r1,
          r3,
          r2, // regressive: k2 < k3
          r3, // duplicate: k3 === k3
          { sessionKey: '', revision: 1, value: null, updatedAt: baseMs }, // invalid empty key
          r4,
        ],
      }),
      deleteSession: async (arg: Parameters<NonNullable<DurableCoordinationStore['deleteSession']>>[0]) => {
        deletedOrder.push(arg.lease.sessionKey);
        return store.deleteSession(arg);
      },
    }) as DurableCoordinationStore;

    const nonMonoRes = await createDurableSessionRetentionGc({
      store: nonMonotonicStore,
      ownerId: 'gc-non-mono',
      now: () => clock.now,
      onWarn: msg => warnings.push(msg),
    }).sweepOnce();
    expect(deletedOrder).toEqual(['k1', 'k3', 'k4']);
    expect(nonMonoRes.deleted).toBe(3);
    expect(nonMonoRes.errors).toBe(3);
    expect(await store.readSession('k2')).toBeDefined();

    // Clean up k2 before (c).
    await createDurableSessionRetentionGc({
      store,
      ownerId: 'gc-cleanup-k2',
      now: () => clock.now,
    }).sweepOnce();

    // (c) Oversized page (provider ignores limit) is truncated to pageLimit and resumed without tail loss.
    clock.now = baseMs;
    const keys = ['r1', 'r2', 'r3', 'r4', 'r5'];
    for (const key of keys) {
      const r = makeCanonicalPrimarySession({
        sessionId: key,
        status: 'closed',
        closedAt: new Date(baseMs).toISOString(),
      });
      await seedSessionRow(store, key, r.value);
    }
    clock.now = baseMs + 40 * DAY_MS;

    const oversizedStore = Object.assign(Object.create(store), {
      listSessions: async (arg: { afterSessionKey?: string; limit: number }) => {
        // Deliberately ignore arg.limit and return all remaining rows in one page with no nextSessionKey.
        const full = await store.listSessions({
          limit: 100,
          ...(arg.afterSessionKey ? { afterSessionKey: arg.afterSessionKey } : {}),
        });
        return { records: full.records };
      },
    }) as DurableCoordinationStore;

    const over1 = await createDurableSessionRetentionGc({
      store: oversizedStore,
      ownerId: 'gc-over-1',
      now: () => clock.now,
    }).sweepOnce({ pageLimit: 2, maxPages: 10 });
    expect(over1.deleted).toBe(2);
    expect(over1.errors).toBeGreaterThanOrEqual(1);
    expect(over1.abortedReason).toBe('max_pages');
    expect(over1.wrapped).toBe(false);

    const over2 = await createDurableSessionRetentionGc({
      store: oversizedStore,
      ownerId: 'gc-over-2',
      now: () => clock.now,
    }).sweepOnce({ pageLimit: 2, maxPages: 10 });
    expect(over2.deleted).toBe(2);
    expect(over2.abortedReason).toBe('max_pages');
    expect(over2.wrapped).toBe(false);

    const over3 = await createDurableSessionRetentionGc({
      store: oversizedStore,
      ownerId: 'gc-over-3',
      now: () => clock.now,
    }).sweepOnce({ pageLimit: 2, maxPages: 10 });
    expect(over3.deleted).toBe(1);
    expect(over3.wrapped).toBe(true);
    expect(over3.abortedReason).toBeUndefined();

    for (const key of keys) {
      expect(await store.readSession(key)).toBeUndefined();
    }

    // (d) Regressive nextSessionKey behind lastVisitedKey aborts with max_pages and keeps lastVisitedKey.
    clock.now = baseMs;
    const regA = makeCanonicalPrimarySession({
      sessionId: 'reg-a',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    const regC = makeCanonicalPrimarySession({
      sessionId: 'reg-c',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, 'reg-a', regA.value);
    await seedSessionRow(store, 'reg-c', regC.value);
    clock.now = baseMs + 40 * DAY_MS;

    const regARec = (await store.readSession('reg-a'))!;
    const regCRec = (await store.readSession('reg-c'))!;
    const regNextStore = Object.assign(Object.create(store), {
      listSessions: async () => ({
        records: [regARec, regCRec],
        nextSessionKey: 'reg-b', // regresses behind lastVisitedKey 'reg-c'
      }),
    }) as DurableCoordinationStore;

    const regNextRes = await createDurableSessionRetentionGc({
      store: regNextStore,
      ownerId: 'gc-reg-next',
      now: () => clock.now,
    }).sweepOnce();
    expect(regNextRes.abortedReason).toBe('max_pages');
    expect(regNextRes.errors).toBeGreaterThanOrEqual(1);
    const regCp = await store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
    expect((regCp?.value as { afterSessionKey: string | null }).afterSessionKey).toBe('reg-c');

    store.close();
  });

  it('validates numeric policy/sweep/capacity bounds and enforces runtime timer caps, stop() rejection, and dryRun concurrency isolation', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clock = { now: baseMs + 40 * DAY_MS };
    const store = createTempStore(clock);

    // (a) Constructor rejects invalid numeric parameters with RangeError.
    const invalidInputs: Array<Partial<Parameters<typeof createDurableSessionRetentionGc>[0]>> = [
      { leaseDurationMs: 0 },
      { leaseDurationMs: -1_000 },
      { leaseDurationMs: Number.NaN },
      { leaseDurationMs: Number.POSITIVE_INFINITY },
      { keyLeaseDurationMs: 0 },
      { keyLeaseDurationMs: -50 },
      { keyLeaseDurationMs: Number.NaN },
      { closedRetentionMs: -1 },
      { closedRetentionMs: Number.NaN },
      { shadowRetentionMs: Number.POSITIVE_INFINITY },
      { corruptRetentionMs: -10 },
      { capacityLimit: 0 },
      { capacityLimit: 0.5 },
      { capacityLimit: -10 },
      { capacityLimit: Number.NaN },
      { warningRatio: -0.1 },
      { warningRatio: 1.1 },
      { criticalRatio: Number.NaN },
      { warningRatio: 0.95, criticalRatio: 0.8 },
    ];
    for (const bad of invalidInputs) {
      expect(() => createDurableSessionRetentionGc({
        store,
        ownerId: 'gc-invalid-opts',
        ...bad,
      })).toThrow(RangeError);
    }

    // (b) evaluateDurableSessionCapacity fails closed on NaN / ±Infinity and sanitizes invalid policy values.
    const nanCap = evaluateDurableSessionCapacity(Number.NaN);
    expect(nanCap.alertLevel).toBe('critical');
    expect(Number.isFinite(nanCap.utilizationRatio)).toBe(true);

    const infCap = evaluateDurableSessionCapacity(Number.POSITIVE_INFINITY);
    expect(infCap.alertLevel).toBe('critical');
    expect(Number.isFinite(infCap.utilizationRatio)).toBe(true);

    const negInfCap = evaluateDurableSessionCapacity(Number.NEGATIVE_INFINITY);
    expect(negInfCap.alertLevel).toBe('critical');
    expect(Number.isFinite(negInfCap.utilizationRatio)).toBe(true);

    const sanitizedCap = evaluateDurableSessionCapacity(10, {
      capacityLimit: Number.NaN,
      warningRatio: 0.95,
      criticalRatio: 0.5,
    });
    expect(sanitizedCap.limit).toBe(DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT);
    expect(sanitizedCap.warningRatio).toBeLessThanOrEqual(sanitizedCap.criticalRatio);
    expect(evaluateDurableSessionCapacity(10, { capacityLimit: 0 }).limit).toBe(
      DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
    );

    // (c) sweepOnce clamps NaN / Infinity / oversized options so delete budget and page limits cannot be bypassed.
    const totalExpired = DURABLE_SESSION_GC_MAX_DELETES_DEFAULT + 8;
    const memRecords: DurableSessionRecord[] = Array.from({ length: totalExpired }, (_, idx) => ({
      sessionKey: `m-${String(idx).padStart(4, '0')}`,
      revision: 1,
      value: null,
      updatedAt: baseMs,
    }));
    const memMap = new Map(memRecords.map(r => [r.sessionKey, r]));
    const observedLimits: number[] = [];
    const boundedStore = Object.assign(Object.create(store), {
      listSessions: async (arg: { afterSessionKey?: string; limit: number }) => {
        observedLimits.push(arg.limit);
        const filtered = [...memMap.values()]
          .filter(r => !arg.afterSessionKey || r.sessionKey > arg.afterSessionKey)
          .sort((a, b) => Buffer.compare(Buffer.from(a.sessionKey), Buffer.from(b.sessionKey)));
        const slice = filtered.slice(0, arg.limit);
        return {
          records: slice,
          ...(filtered.length > arg.limit && slice.length > 0 ? { nextSessionKey: slice.at(-1)!.sessionKey } : {}),
        };
      },
      readSession: async (key: string) => memMap.get(key),
      deleteSession: async (arg: Parameters<NonNullable<DurableCoordinationStore['deleteSession']>>[0]) => {
        memMap.delete(arg.lease.sessionKey);
        return { kind: 'deleted' as const };
      },
    }) as DurableCoordinationStore;

    const nanSweep = await createDurableSessionRetentionGc({
      store: boundedStore,
      ownerId: 'gc-nan-sweep',
      now: () => clock.now,
    }).sweepOnce({
      maxDeletesPerPass: Number.NaN,
      highWaterMaxDeletesPerPass: Number.NaN,
      pageLimit: Number.POSITIVE_INFINITY,
      maxPages: Number.NaN,
    });
    expect(nanSweep.deleted).toBe(DURABLE_SESSION_GC_MAX_DELETES_DEFAULT);
    expect(nanSweep.abortedReason).toBe('budget_exhausted');
    expect(observedLimits[0]).toBe(DURABLE_SESSION_GC_PAGE_LIMIT_DEFAULT);

    // (d) Runtime clamps >32-bit / NaN timers (preventing 1ms hot-spin), rejects runNow() after stop(),
    // and serializes heterogeneous dryRun vs real runNow() calls instead of sharing mismatched results.
    let timerSweepStarts = 0;
    const timerProbeStore = Object.assign(Object.create(store), {
      listSessions: async () => {
        timerSweepStarts += 1;
        return { records: [] };
      },
    }) as DurableCoordinationStore;

    const hugeTimerRuntime = startDurableSessionRetentionRuntime({
      store: timerProbeStore,
      ownerId: 'gc-huge-timer',
      now: () => clock.now,
      initialDelayMs: 3_000_000_000,
      intervalMs: Number.NaN,
      stopDrainMs: Number.POSITIVE_INFINITY,
    });
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(timerSweepStarts).toBe(0);
    await hugeTimerRuntime.stop();
    await expect(hugeTimerRuntime.runNow()).rejects.toThrow(/stopped/i);
    expect(timerSweepStarts).toBe(0);

    // Heterogeneous concurrent runNow({ dryRun: true }) and runNow({ dryRun: false }).
    clock.now = baseMs;
    const target = makeCanonicalPrimarySession({
      sessionId: 'rt-target',
      status: 'closed',
      closedAt: new Date(baseMs).toISOString(),
    });
    await seedSessionRow(store, target.sessionKey, target.value);
    clock.now = baseMs + 40 * DAY_MS;

    let releaseFirstList!: () => void;
    let listCallCount = 0;
    const gatedStore = Object.assign(Object.create(store), {
      listSessions: async (arg: Parameters<NonNullable<DurableCoordinationStore['listSessions']>>[0]) => {
        listCallCount += 1;
        if (listCallCount === 1) {
          await new Promise<void>(resolve => { releaseFirstList = resolve; });
        }
        return store.listSessions(arg);
      },
    }) as DurableCoordinationStore;

    const runtime = startDurableSessionRetentionRuntime({
      store: gatedStore,
      ownerId: 'gc-rt-mode',
      now: () => clock.now,
      initialDelayMs: 60_000,
      intervalMs: 60_000,
    });

    const dryPromise = runtime.runNow({ dryRun: true });
    // Yield so dryPromise enters listSessions and parks on releaseFirstList.
    await new Promise(resolve => setTimeout(resolve, 15));
    const realPromise = runtime.runNow({ dryRun: false });
    releaseFirstList();

    const [dryOut, realOut] = await Promise.all([dryPromise, realPromise]);
    expect(dryOut.dryRun).toBe(true);
    expect(dryOut.deleted).toBe(0);
    expect(realOut.dryRun).toBe(false);
    expect(realOut.deleted).toBe(1);
    expect(await store.readSession(target.sessionKey)).toBeUndefined();

    // Same-mode concurrent runNow calls share a single in-flight sweep.
    const beforeSameMode = listCallCount;
    let releaseSameMode!: () => void;
    const sameModeStore = Object.assign(Object.create(store), {
      listSessions: async (arg: Parameters<NonNullable<DurableCoordinationStore['listSessions']>>[0]) => {
        listCallCount += 1;
        await new Promise<void>(resolve => { releaseSameMode = resolve; });
        return store.listSessions(arg);
      },
    }) as DurableCoordinationStore;
    const sameModeRuntime = startDurableSessionRetentionRuntime({
      store: sameModeStore,
      ownerId: 'gc-rt-same',
      now: () => clock.now,
      initialDelayMs: 60_000,
      intervalMs: 60_000,
    });
    const pA = sameModeRuntime.runNow({ dryRun: false });
    await new Promise(resolve => setTimeout(resolve, 15));
    const pB = sameModeRuntime.runNow({ dryRun: false });
    releaseSameMode();
    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA).toEqual(rB);
    expect(listCallCount - beforeSameMode).toBe(1);

    await sameModeRuntime.stop();
    await runtime.stop();
    store.close();
  });

  it('pins real-sweep completedAt to the store clock on tail clock failure and guards capacity samples against non-monotonic timestamps', async () => {
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const t0 = baseMs + 40 * DAY_MS;
    const clock = { now: baseMs };
    const store = createTempStore(clock);

    // Seed 5 active rows so full scan records totalRows = 5.
    for (let i = 0; i < 5; i += 1) {
      const r = makeCanonicalPrimarySession({ sessionId: `act-${i}`, status: 'active' });
      await seedSessionRow(store, r.sessionKey, r.value);
    }
    clock.now = t0;

    // Seed existing monotonic samples ending at t0 - 1h.
    await seedCheckpoint(store, {
      version: DURABLE_SESSION_GC_STATE_VERSION,
      type: DURABLE_SESSION_GC_STATE_TYPE,
      afterSessionKey: null,
      updatedAt: t0 - HOUR_MS,
      samples: [
        { at: t0 - 2 * HOUR_MS, totalRows: 1 },
        { at: t0 - HOUR_MS, totalRows: 3 },
      ],
    });

    // Simulate tail readStoreTime() failure while local fallback clock lags far behind (t0 - 10h).
    let clockCalls = 0;
    let listed = false;
    const tailFailStore = Object.assign(Object.create(store), {
      listSessions: async (arg: Parameters<NonNullable<DurableCoordinationStore['listSessions']>>[0]) => {
        listed = true;
        return store.listSessions(arg);
      },
      readStoreTime: async () => {
        clockCalls += 1;
        // Once the scan has finished (post-list tail completedAt check), fail transiently.
        if (listed && clockCalls >= 9) {
          throw new Error('tail store clock transient failure');
        }
        return store.readStoreTime();
      },
    }) as DurableCoordinationStore;

    const laggingSweep = await createDurableSessionRetentionGc({
      store: tailFailStore,
      ownerId: 'gc-tail-lag',
      now: () => t0 - 10 * HOUR_MS,
    }).sweepOnce();
    expect(laggingSweep.completedAt).toBe(t0);
    expect(laggingSweep.growthRowsPerHour).toBe(2);

    const statusAfterLag = await readDurableSessionRetentionStatus(store);
    expect(statusAfterLag.samples).toEqual([
      { at: t0 - 2 * HOUR_MS, totalRows: 1 },
      { at: t0 - HOUR_MS, totalRows: 3 },
      { at: t0, totalRows: 5 },
    ]);
    expect(statusAfterLag.growthRowsPerHour).toBe(2);

    // Also verify ahead local fallback clock cannot inject future timestamps into completedAt/samples.
    clockCalls = 0;
    listed = false;
    const aheadSweep = await createDurableSessionRetentionGc({
      store: tailFailStore,
      ownerId: 'gc-tail-ahead',
      now: () => t0 + 100 * HOUR_MS,
    }).sweepOnce();
    expect(aheadSweep.completedAt).toBe(t0);
    const statusAfterAhead = await readDurableSessionRetentionStatus(store);
    expect(statusAfterAhead.samples.at(-1)?.at).toBe(t0);

    // Corrupted persisted checkpoint containing regressive/out-of-order samples recovers monotonic growth calculation.
    await seedCheckpoint(store, {
      version: DURABLE_SESSION_GC_STATE_VERSION,
      type: DURABLE_SESSION_GC_STATE_TYPE,
      afterSessionKey: null,
      updatedAt: t0,
      samples: [
        { at: t0 - 2 * HOUR_MS, totalRows: 10 },
        { at: t0 - HOUR_MS, totalRows: 30 },
        { at: t0 - 5 * HOUR_MS, totalRows: 999 }, // regressive historical anomaly
      ],
    });

    const recovered = await readDurableSessionRetentionStatus(store);
    expect(recovered.samples).toEqual([
      { at: t0 - 2 * HOUR_MS, totalRows: 10 },
      { at: t0 - HOUR_MS, totalRows: 30 },
    ]);
    expect(recovered.growthRowsPerHour).toBe(20);

    // If persisted checkpoint already contains a newer sample than the current sweep's completedAt,
    // appendCapacitySample ignores the regressive sample instead of overwriting the newer tail.
    await seedCheckpoint(store, {
      version: DURABLE_SESSION_GC_STATE_VERSION,
      type: DURABLE_SESSION_GC_STATE_TYPE,
      afterSessionKey: null,
      updatedAt: t0 + 2 * HOUR_MS,
      samples: [
        { at: t0 + HOUR_MS, totalRows: 10 },
        { at: t0 + 2 * HOUR_MS, totalRows: 25 },
      ],
    });
    clock.now = t0;
    const regSweep = await createDurableSessionRetentionGc({
      store,
      ownerId: 'gc-reg-sample',
      now: () => t0,
    }).sweepOnce();
    expect(regSweep.growthRowsPerHour).toBe(15);
    const afterRegSweep = await readDurableSessionRetentionStatus(store);
    expect(afterRegSweep.samples).toEqual([
      { at: t0 + HOUR_MS, totalRows: 10 },
      { at: t0 + 2 * HOUR_MS, totalRows: 25 },
    ]);

    store.close();
  });
});
