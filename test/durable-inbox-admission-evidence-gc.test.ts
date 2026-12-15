import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableAuxiliaryStateRecord, DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  createDefaultAuxiliaryGcNamespaces,
  createDurableAuxiliaryGc,
  DURABLE_AUXILIARY_GC_CURSOR_KEY,
  INBOX_ADMISSION_EVIDENCE_GC_PREFIX,
  INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS,
  INBOX_ADMISSION_EVIDENCE_RETENTION_MS,
} from '../src/services/durable-auxiliary-gc.js';
import {
  durableInboxAdmissionEvidenceStateKey,
  parseDurableInboxAdmissionEvidence,
  readDurableInboxWorkerAccepted,
  recordDurableInboxDispatchStarted,
  recordDurableInboxWorkerAccepted,
} from '../src/services/durable-inbox-admission-evidence.js';
import {
  startDurableInboxPrimaryConsumer,
  type DurableInboxPrimaryExhaustedEvent,
} from '../src/services/durable-inbox-primary-consumer.js';
import { durableLarkAdmissionReceipt } from '../src/services/durable-lark-admission.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-inbox-evidence-gc-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now });
}

function inboxPayload(eventId: string): DurableJson {
  const messageId = eventId.split(':').pop()!;
  return {
    version: 1,
    type: 'lark.im.message.receive_v1',
    larkAppId: 'cli_test',
    event: { message: { message_id: messageId } },
  } as unknown as DurableJson;
}

async function seedInboxEvent(
  store: SqliteDurableCoordinationStore,
  eventId: string,
  state: 'queued' | 'claimed' | 'completed',
  now: number,
): Promise<void> {
  const enqueued = await store.enqueueInbox({
    eventId,
    partitionKey: `lark-message-routing:cli_test:${eventId}`,
    payload: inboxPayload(eventId),
    visibleAt: now,
    createdAt: now,
  });
  expect(enqueued.kind).toBe('inserted');
  if (state === 'queued') return;
  const claimed = await store.claimNextInbox({
    workerId: 'worker-seed',
    partitionKeys: [`lark-message-routing:cli_test:${eventId}`],
    leaseDurationMs: 60_000,
  });
  expect(claimed?.event.eventId).toBe(eventId);
  if (state === 'claimed') return;
  const completed = await store.completeInboxClaim(claimed!);
  expect(completed.kind).toBe('applied');
}

async function seedRawAux(
  store: SqliteDurableCoordinationStore,
  stateKey: string,
  value: Record<string, unknown>,
): Promise<void> {
  const lease = await store.acquireSessionLease({
    sessionKey: stateKey,
    ownerId: 'seed-raw',
    leaseDurationMs: 10_000,
  });
  if (lease.kind !== 'acquired') throw new Error(`failed to acquire seed lease for ${stateKey}`);
  const written = await store.writeAuxiliaryState({
    lease: lease.lease,
    expectedRevision: null,
    value: value as unknown as DurableJson,
  });
  expect(written.kind).toBe('written');
  await store.releaseSessionLease(lease.lease);
}

function onlyInboxEvidenceNamespaces(retentionMs?: number) {
  return createDefaultAuxiliaryGcNamespaces(
    retentionMs === undefined ? undefined : { inboxAdmissionEvidenceRetentionMs: retentionMs },
  ).filter(ns => ns.name === 'inbox-admission-evidence');
}

describe('durable inbox admission evidence 7-day TTL GC (#4070)', () => {
  it('deletes expired evidence for terminal completed Inbox rows (both worker-accepted and dispatch-started) and respects the exact 7-day boundary', async () => {
    let nowMs = 1_700_000_000_000;
    const store = createStore(() => nowMs);

    const acceptedId = 'im.message.receive_v1:cli_test:om_accepted';
    const startedId = 'im.message.receive_v1:cli_test:om_started';
    await seedInboxEvent(store, acceptedId, 'completed', nowMs);
    await seedInboxEvent(store, startedId, 'completed', nowMs);
    await recordDurableInboxDispatchStarted({ store, eventId: acceptedId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxWorkerAccepted({ store, eventId: acceptedId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxDispatchStarted({ store, eventId: startedId, ownerId: 'w1', now: nowMs });

    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-inbox-evidence',
      now: () => nowMs,
      namespaces: onlyInboxEvidenceNamespaces(),
    });

    // 1ms before the 7-day TTL boundary: both rows must remain retained.
    nowMs = 1_700_000_000_000 + INBOX_ADMISSION_EVIDENCE_RETENTION_MS - 1;
    const beforeBoundary = await gc.sweepOnce();
    expect(beforeBoundary.byNamespace['inbox-admission-evidence']).toEqual({
      scanned: 2,
      deleted: 0,
      skippedLive: 2,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await readDurableInboxWorkerAccepted(store, acceptedId)).toBe('present');
    expect(await readDurableInboxWorkerAccepted(store, startedId)).toBe('unknown');

    // Exactly at the 7-day TTL boundary: both terminal rows are pruned.
    nowMs = 1_700_000_000_000 + INBOX_ADMISSION_EVIDENCE_RETENTION_MS;
    const atBoundary = await gc.sweepOnce();
    expect(atBoundary.byNamespace['inbox-admission-evidence']).toEqual({
      scanned: 2,
      deleted: 2,
      skippedLive: 0,
      skippedConflict: 0,
      skippedOccupied: 0,
    });
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(acceptedId))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(startedId))).toBeUndefined();
    await store.close();
  });

  it('requires BOTH store updatedAt and payload acceptedAt/startedAt to be past the 7-day TTL', async () => {
    let nowMs = 1_700_000_000_000;
    const store = createStore(() => nowMs);

    // Case 1: updatedAt is old (written at T0), but acceptedAt is newer (T0 + 3d).
    const skewedPayloadId = 'im.message.receive_v1:cli_test:om_skew_payload';
    await seedInboxEvent(store, skewedPayloadId, 'completed', nowMs);
    await recordDurableInboxWorkerAccepted({
      store,
      eventId: skewedPayloadId,
      ownerId: 'w1',
      now: nowMs + 3 * 24 * 60 * 60_000,
    });

    // Case 2: startedAt is old (T0), upgraded to worker-accepted at T0 + 3d (refreshing updatedAt).
    const upgradedId = 'im.message.receive_v1:cli_test:om_upgraded';
    await seedInboxEvent(store, upgradedId, 'completed', nowMs);
    await recordDurableInboxDispatchStarted({ store, eventId: upgradedId, ownerId: 'w1', now: nowMs });
    nowMs = 1_700_000_000_000 + 3 * 24 * 60 * 60_000;
    await recordDurableInboxWorkerAccepted({
      store,
      eventId: upgradedId,
      ownerId: 'w1',
      now: 1_700_000_000_000, // even if caller passed an older acceptedAt, updatedAt is T0+3d
    });

    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-both-ts',
      now: () => nowMs,
      namespaces: onlyInboxEvidenceNamespaces(),
    });

    // At T0 + 7d + 1d (8 days): neither has BOTH updatedAt and acceptedAt >= 7d old (3d + 7d = 10d).
    nowMs = 1_700_000_000_000 + INBOX_ADMISSION_EVIDENCE_RETENTION_MS + 24 * 60 * 60_000;
    const earlySweep = await gc.sweepOnce();
    expect(earlySweep.byNamespace['inbox-admission-evidence']).toEqual({
      scanned: 2,
      deleted: 0,
      skippedLive: 2,
      skippedConflict: 0,
      skippedOccupied: 0,
    });

    // At T0 + 10d: both updatedAt and acceptedAt are >= 7d old -> both deleted.
    nowMs = 1_700_000_000_000 + INBOX_ADMISSION_EVIDENCE_RETENTION_MS + 3 * 24 * 60 * 60_000;
    const finalSweep = await gc.sweepOnce();
    expect(finalSweep.byNamespace['inbox-admission-evidence']?.deleted).toBe(2);
    await store.close();
  });

  it('retains non-terminal (queued/claimed), freshly-completed, missing-inbox, provider-error, and malformed evidence fail-closed', async () => {
    let nowMs = 1_700_000_000_000;
    const store = createStore(() => nowMs);
    const warnings: string[] = [];

    const queuedId = 'im.message.receive_v1:cli_test:om_queued';
    const claimedId = 'im.message.receive_v1:cli_test:om_claimed';
    const missingInboxId = 'im.message.receive_v1:cli_test:om_missing_inbox';
    const lookupErrorId = 'im.message.receive_v1:cli_test:om_lookup_error';
    const justCompletedId = 'im.message.receive_v1:cli_test:om_just_completed';
    const wrongHashId = 'im.message.receive_v1:cli_test:om_wrong_hash';

    await seedInboxEvent(store, queuedId, 'queued', nowMs);
    await seedInboxEvent(store, claimedId, 'claimed', nowMs);
    await seedInboxEvent(store, lookupErrorId, 'completed', nowMs);
    await seedInboxEvent(store, justCompletedId, 'claimed', nowMs);

    await recordDurableInboxDispatchStarted({ store, eventId: queuedId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxWorkerAccepted({ store, eventId: claimedId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxWorkerAccepted({ store, eventId: missingInboxId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxWorkerAccepted({ store, eventId: lookupErrorId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxWorkerAccepted({ store, eventId: justCompletedId, ownerId: 'w1', now: nowMs });

    // Malformed rows: wrong key hash & string timestamp must NEVER be pruned (even past 7d + 24h).
    const badHashKey = `${INBOX_ADMISSION_EVIDENCE_GC_PREFIX}${'a'.repeat(64)}`;
    await seedRawAux(store, badHashKey, {
      version: 1,
      type: 'botmux.inbox.worker-accepted',
      eventId: wrongHashId,
      acceptedAt: nowMs,
    });
    const stringTsId = 'im.message.receive_v1:cli_test:om_string_ts';
    const stringTsKey = durableInboxAdmissionEvidenceStateKey(stringTsId);
    await seedRawAux(store, stringTsKey, {
      version: 1,
      type: 'botmux.inbox.worker-accepted',
      eventId: stringTsId,
      acceptedAt: String(nowMs),
    });

    // Advance 9 days and complete `justCompletedId` RIGHT NOW (simulating exhaustClaim race window).
    nowMs = 1_700_000_000_000 + INBOX_ADMISSION_EVIDENCE_RETENTION_MS + 2 * 24 * 60 * 60_000;
    const lateClaim = await store.claimNextInbox({
      workerId: 'worker-late',
      partitionKeys: [`lark-message-routing:cli_test:${justCompletedId}`],
      leaseDurationMs: 60_000,
    });
    expect(lateClaim?.event.eventId).toBe(justCompletedId);
    expect((await store.completeInboxClaim(lateClaim!)).kind).toBe('applied');

    const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readInboxStatus: async (eventId: string) => {
        if (eventId === lookupErrorId) throw new Error('provider_status_timeout');
        return store.readInboxStatus(eventId);
      },
    }) as DurableCoordinationStore;

    const gc = createDurableAuxiliaryGc({
      store: wrappedStore,
      ownerId: 'gc-fail-closed',
      now: () => nowMs,
      namespaces: onlyInboxEvidenceNamespaces(),
      onWarn: msg => warnings.push(msg),
    });

    const pass1 = await gc.sweepOnce();
    expect(pass1.byNamespace['inbox-admission-evidence']).toEqual({
      scanned: 7,
      deleted: 0,
      skippedLive: 5, // 2 malformed (isExpired=false) + queued + claimed + justCompleted (< postCompletionGrace)
      skippedConflict: 2, // missingInbox + lookupError
      skippedOccupied: 0,
    });
    expect(warnings.some(msg => msg.includes('provider_status_timeout'))).toBe(true);

    // Every single row must still exist!
    for (const key of [
      durableInboxAdmissionEvidenceStateKey(queuedId),
      durableInboxAdmissionEvidenceStateKey(claimedId),
      durableInboxAdmissionEvidenceStateKey(missingInboxId),
      durableInboxAdmissionEvidenceStateKey(lookupErrorId),
      durableInboxAdmissionEvidenceStateKey(justCompletedId),
      badHashKey,
      stringTsKey,
    ]) {
      expect(await store.readAuxiliaryState(key)).toBeDefined();
    }

    // Once the post-completion grace window elapses, ONLY `justCompletedId` becomes deletable.
    nowMs += INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS;
    const pass2 = await gc.sweepOnce();
    expect(pass2.byNamespace['inbox-admission-evidence']?.deleted).toBe(1);
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(justCompletedId))).toBeUndefined();
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(queuedId))).toBeDefined();
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(claimedId))).toBeDefined();
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(missingInboxId))).toBeDefined();
    expect(await store.readAuxiliaryState(badHashKey)).toBeDefined();
    expect(await store.readAuxiliaryState(stringTsKey)).toBeDefined();

    // Legacy store without readInboxStatus must skip the namespace cleanly (0 deletes).
    const legacyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readInboxStatus: undefined,
    }) as DurableCoordinationStore;
    const legacyGc = createDurableAuxiliaryGc({
      store: legacyStore,
      ownerId: 'gc-legacy',
      now: () => nowMs,
      namespaces: onlyInboxEvidenceNamespaces(),
    });
    const legacyRes = await legacyGc.sweepOnce();
    expect(legacyRes.byNamespace['inbox-admission-evidence']?.deleted).toBe(0);
    expect(legacyRes.byNamespace['inbox-admission-evidence']?.scanned).toBe(0);

    await store.close();
  });

  it('continues across paginated sweeps via persisted cursor checkpoints until all expired terminal evidence is drained', async () => {
    let nowMs = 1_700_000_000_000;
    const store = createStore(() => nowMs);

    const eventIds = Array.from({ length: 6 }, (_, i) => `im.message.receive_v1:cli_test:om_page_${i}`);
    for (const eventId of eventIds) {
      await seedInboxEvent(store, eventId, 'completed', nowMs);
      await recordDurableInboxWorkerAccepted({ store, eventId, ownerId: 'w1', now: nowMs });
    }

    nowMs += INBOX_ADMISSION_EVIDENCE_RETENTION_MS;
    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-paginate',
      now: () => nowMs,
      namespaces: onlyInboxEvidenceNamespaces(),
    });

    const pass1 = await gc.sweepOnce({ pageLimit: 2, maxDeletesPerPass: 2, maxPagesPerNamespace: 10 });
    expect(pass1.byNamespace['inbox-admission-evidence']?.deleted).toBe(2);
    const cursor1 = (await store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY))?.value as
      { namespaces?: Record<string, { afterStateKey: string | null }> } | undefined;
    expect(cursor1?.namespaces?.['inbox-admission-evidence']?.afterStateKey).toBeTruthy();

    const pass2 = await gc.sweepOnce({ pageLimit: 2, maxDeletesPerPass: 2, maxPagesPerNamespace: 10 });
    expect(pass2.byNamespace['inbox-admission-evidence']?.deleted).toBe(2);

    const pass3 = await gc.sweepOnce({ pageLimit: 2, maxDeletesPerPass: 2, maxPagesPerNamespace: 10 });
    expect(pass3.byNamespace['inbox-admission-evidence']?.deleted).toBe(2);

    // Final sweep confirms all 6 rows are gone and cursor wraps cleanly to null.
    const pass4 = await gc.sweepOnce({ pageLimit: 2, maxDeletesPerPass: 2, maxPagesPerNamespace: 10 });
    expect(pass4.byNamespace['inbox-admission-evidence']?.deleted).toBe(0);
    expect(pass4.byNamespace['inbox-admission-evidence']?.scanned).toBe(0);
    const cursorEnd = (await store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY))?.value as
      { namespaces?: Record<string, { afterStateKey: string | null }> } | undefined;
    expect(cursorEnd?.namespaces?.['inbox-admission-evidence']?.afterStateKey).toBeNull();

    for (const eventId of eventIds) {
      expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(eventId))).toBeUndefined();
    }
    await store.close();
  });

  it('keeps subsequent inbox messages and exhaustion notification tri-state intact when provider deleteAuxiliaryState fails', async () => {
    let nowMs = 1_700_000_000_000;
    const store = createStore(() => nowMs);
    const warnings: string[] = [];

    const failDeleteId = 'im.message.receive_v1:cli_test:om_fail_del';
    const okDeleteId = 'im.message.receive_v1:cli_test:om_ok_del';
    await seedInboxEvent(store, failDeleteId, 'completed', nowMs);
    await seedInboxEvent(store, okDeleteId, 'completed', nowMs);
    await recordDurableInboxWorkerAccepted({ store, eventId: failDeleteId, ownerId: 'w1', now: nowMs });
    await recordDurableInboxWorkerAccepted({ store, eventId: okDeleteId, ownerId: 'w1', now: nowMs });

    nowMs += INBOX_ADMISSION_EVIDENCE_RETENTION_MS;
    const failKey = durableInboxAdmissionEvidenceStateKey(failDeleteId);
    const flakyDeleteStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      deleteAuxiliaryState: async (arg: Parameters<SqliteDurableCoordinationStore['deleteAuxiliaryState']>[0]) => {
        if (arg.lease.sessionKey === failKey) {
          throw new Error('provider_delete_unavailable');
        }
        return store.deleteAuxiliaryState(arg);
      },
    }) as DurableCoordinationStore;

    const gc = createDurableAuxiliaryGc({
      store: flakyDeleteStore,
      ownerId: 'gc-flaky-delete',
      now: () => nowMs,
      namespaces: onlyInboxEvidenceNamespaces(),
      onWarn: msg => warnings.push(msg),
    });

    // Provider delete throws on `failDeleteId` -> sweep does NOT crash, keeps `failDeleteId`
    // intact (`present`), and still deletes `okDeleteId`.
    const sweep = await gc.sweepOnce();
    expect(sweep.byNamespace['inbox-admission-evidence']).toEqual({
      scanned: 2,
      deleted: 1,
      skippedLive: 0,
      skippedConflict: 1,
      skippedOccupied: 0,
    });
    expect(warnings.some(msg => msg.includes('provider_delete_unavailable'))).toBe(true);
    expect(await readDurableInboxWorkerAccepted(store, failDeleteId)).toBe('present');
    expect(await store.readAuxiliaryState(durableInboxAdmissionEvidenceStateKey(okDeleteId))).toBeUndefined();

    // Subsequent messages + exhaustion tri-state (`present` / `unknown` / `absent`) continue unaffected.
    const nextOkId = 'im.message.receive_v1:cli_test:om_next_ok';
    const exhaustPresentId = 'im.message.receive_v1:cli_test:om_exhaust_present';
    const exhaustUnknownId = 'im.message.receive_v1:cli_test:om_exhaust_unknown';
    const exhaustAbsentId = 'im.message.receive_v1:cli_test:om_exhaust_absent';

    for (const [idx, eventId] of [nextOkId, exhaustPresentId, exhaustUnknownId, exhaustAbsentId].entries()) {
      await store.enqueueInbox({
        eventId,
        partitionKey: `lark-message-routing:cli_test:p_${idx}`,
        payload: inboxPayload(eventId),
        visibleAt: nowMs,
        createdAt: nowMs,
      });
    }
    // Pre-seed prior-attempt evidence for the tri-state exhaustion cases:
    // - exhaustPresentId: positive worker-accepted evidence -> inputReachedWorker=true, inputEvidenceUnknown=false
    // - exhaustUnknownId: dispatch-started intent only -> inputReachedWorker=false, inputEvidenceUnknown=true
    // - exhaustAbsentId: no evidence (and dispatch fails before reaching worker) -> inputReachedWorker=false, inputEvidenceUnknown=false
    await recordDurableInboxWorkerAccepted({ store, eventId: exhaustPresentId, ownerId: 'prior', now: nowMs });
    await recordDurableInboxDispatchStarted({ store, eventId: exhaustUnknownId, ownerId: 'prior', now: nowMs });

    const absentKey = durableInboxAdmissionEvidenceStateKey(exhaustAbsentId);
    const consumerStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      writeAuxiliaryState: async (arg: Parameters<SqliteDurableCoordinationStore['writeAuxiliaryState']>[0]) => {
        if (arg.lease.sessionKey === absentKey) {
          throw new Error('intent_write_blocked_before_dispatch');
        }
        return store.writeAuxiliaryState(arg);
      },
    }) as DurableCoordinationStore;

    const committedIds: string[] = [];
    const exhaustedEvents = new Map<string, DurableInboxPrimaryExhaustedEvent>();
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    const maybeDone = () => {
      if (committedIds.length === 1 && exhaustedEvents.size === 3) resolveDone();
    };

    const consumer = startDurableInboxPrimaryConsumer({
      store: consumerStore,
      workerId: 'worker-post-gc',
      concurrency: 4,
      maxAttempts: 1,
      intervalMs: 10,
      retryDelayMs: 100,
      now: () => nowMs,
      dispatch: async message => {
        if (message.eventId === nextOkId) {
          return {
            kind: 'committed',
            receipt: durableLarkAdmissionReceipt({
              message,
              lease: { sessionKey: `${message.messageId}::cli_test`, ownerId: 'w', epoch: 1, leaseUntil: nowMs + 60_000 },
              record: { sessionKey: `${message.messageId}::cli_test`, revision: 1, value: { status: 'active' }, updatedAt: nowMs },
            }),
          };
        }
        throw new Error('simulated_dispatch_failure');
      },
      onCommitted: ({ message, result }) => {
        if (result.kind === 'committed') {
          committedIds.push(message.eventId);
          maybeDone();
        }
      },
      onExhausted: event => {
        exhaustedEvents.set(event.message.eventId, event);
        maybeDone();
      },
    });

    await Promise.race([
      done,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('consumer timed out')), 3_000)),
    ]);
    await consumer.stop();

    expect(committedIds).toEqual([nextOkId]);
    expect(exhaustedEvents.get(exhaustPresentId)).toMatchObject({
      inputReachedWorker: true,
      inputEvidenceUnknown: false,
    });
    expect(exhaustedEvents.get(exhaustUnknownId)).toMatchObject({
      inputReachedWorker: false,
      inputEvidenceUnknown: true,
    });
    expect(exhaustedEvents.get(exhaustAbsentId)).toMatchObject({
      inputReachedWorker: false,
      inputEvidenceUnknown: false,
    });
    expect(await readDurableInboxWorkerAccepted(store, 'im.message.receive_v1:cli_test:om_never_dispatched')).toBe('absent');

    await store.close();
  });

  it('validates custom inboxAdmissionEvidenceRetentionMs option on createDefaultAuxiliaryGcNamespaces', () => {
    expect(() => createDefaultAuxiliaryGcNamespaces({ inboxAdmissionEvidenceRetentionMs: -1 }))
      .toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ inboxAdmissionEvidenceRetentionMs: Number.NaN }))
      .toThrow(/non-negative finite/);
    expect(() => createDefaultAuxiliaryGcNamespaces({ inboxAdmissionEvidenceRetentionMs: Number.POSITIVE_INFINITY }))
      .toThrow(/non-negative finite/);
  });
});

describe('parseDurableInboxAdmissionEvidence fail-closed envelope validation', () => {
  const eventId = 'im.message.receive_v1:cli_test:om_parser';
  const key = durableInboxAdmissionEvidenceStateKey(eventId);

  function record(value: unknown, overrides: Partial<DurableAuxiliaryStateRecord> = {}): DurableAuxiliaryStateRecord {
    return {
      stateKey: key,
      revision: 1,
      value: value as DurableJson,
      updatedAt: 1_700_000_000_000,
      ...overrides,
    };
  }

  const acceptedValue = { version: 1, type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: 123 };
  const startedValue = { version: 1, type: 'botmux.inbox.dispatch-started', eventId, startedAt: 456 };

  it('accepts both canonical envelopes and reports the payload timestamp', () => {
    expect(parseDurableInboxAdmissionEvidence(record(acceptedValue))).toEqual({
      type: 'botmux.inbox.worker-accepted',
      eventId,
      timestamp: 123,
    });
    expect(parseDurableInboxAdmissionEvidence(record(startedValue))).toEqual({
      type: 'botmux.inbox.dispatch-started',
      eventId,
      timestamp: 456,
    });
  });

  it.each([
    ['missing version', { type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: 1 }],
    ['version 0', { version: 0, type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: 1 }],
    ['version 2', { version: 2, type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: 1 }],
    ['string version', { version: '1', type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: 1 }],
    ['unknown type', { version: 1, type: 'botmux.inbox.unknown', eventId, acceptedAt: 1 }],
    ['missing eventId', { version: 1, type: 'botmux.inbox.worker-accepted', acceptedAt: 1 }],
    ['numeric eventId', { version: 1, type: 'botmux.inbox.worker-accepted', eventId: 42, acceptedAt: 1 }],
    ['worker missing acceptedAt', { version: 1, type: 'botmux.inbox.worker-accepted', eventId }],
    ['worker negative acceptedAt', { version: 1, type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: -1 }],
    ['worker fractional acceptedAt', { version: 1, type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: 1.5 }],
    ['worker string acceptedAt', { version: 1, type: 'botmux.inbox.worker-accepted', eventId, acceptedAt: '123' }],
    ['dispatch missing startedAt', { version: 1, type: 'botmux.inbox.dispatch-started', eventId }],
    ['dispatch negative startedAt', { version: 1, type: 'botmux.inbox.dispatch-started', eventId, startedAt: -1 }],
    ['dispatch fractional startedAt', { version: 1, type: 'botmux.inbox.dispatch-started', eventId, startedAt: 1.5 }],
    ['dispatch string startedAt', { version: 1, type: 'botmux.inbox.dispatch-started', eventId, startedAt: '456' }],
  ])('rejects %s', (_label, value) => {
    expect(parseDurableInboxAdmissionEvidence(record(value))).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])('rejects %s eventId with a matching key hash', (_label, invalidEventId) => {
    expect(parseDurableInboxAdmissionEvidence(record(
      { ...acceptedValue, eventId: invalidEventId },
      { stateKey: durableInboxAdmissionEvidenceStateKey(invalidEventId) },
    ))).toBeUndefined();
  });

  it('rejects non-object envelopes and invalid row timestamps', () => {
    for (const value of [null, undefined, 'nope', 42, true, ['array']]) {
      expect(parseDurableInboxAdmissionEvidence(record(value))).toBeUndefined();
    }
    for (const updatedAt of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1700000000000']) {
      expect(parseDurableInboxAdmissionEvidence(record(acceptedValue, { updatedAt: updatedAt as number })))
        .toBeUndefined();
    }
  });

  it('rejects records outside the prefix or with a key/eventId mismatch', () => {
    expect(parseDurableInboxAdmissionEvidence(record(acceptedValue, {
      stateKey: `auxiliary::other-prefix::${'a'.repeat(64)}`,
    }))).toBeUndefined();
    expect(parseDurableInboxAdmissionEvidence(record(acceptedValue, {
      stateKey: `${INBOX_ADMISSION_EVIDENCE_GC_PREFIX}${'a'.repeat(64)}`,
    }))).toBeUndefined();
    expect(parseDurableInboxAdmissionEvidence(record({ ...acceptedValue, eventId: 'other-event' })))
      .toBeUndefined();
  });
});
