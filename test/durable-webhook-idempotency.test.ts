import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDurableWebhookIdempotency,
  DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX,
  durableWebhookIdempotencyStateKey,
  hashWebhookIdempotencyKey,
  parseDurableWebhookIdempotencyRecord,
} from '../src/services/durable-webhook-idempotency.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];

function createTestStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-wh-idem-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now });
  activeStores.push(store);
  return store;
}

afterEach(() => {
  while (activeStores.length > 0) activeStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('cross-replica durable webhook idempotency', () => {
  it('suppresses cross-replica duplicates, isolates connectors, hashes key/email PII, and scopes triggerId by userEmail', async () => {
    let nowMs = 1_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({ store, ownerId: 'replica-a', now: () => nowMs });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', now: () => nowMs });

    const rawKey = 'secret-order-id-alice@example.com::42';
    const rawEmail = 'alice@example.com';
    const body = Buffer.from(JSON.stringify({ alert: 'cpu-high' }));

    // Replica A claims first delivery.
    const first = await replicaA.inspect('conn-1', rawKey, body, rawEmail);
    expect(first.kind).toBe('first');
    if (first.kind !== 'first') return;

    await replicaA.settle('conn-1', rawKey, first.reservationToken, 'trg_first_1');

    // Verify neither raw idempotency key nor raw user email is stored in cleartext.
    const page = await store.listAuxiliaryStates({ prefix: DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX, limit: 10 });
    const serialized = JSON.stringify(page.records);
    expect(serialized).not.toContain(rawKey);
    expect(serialized).not.toContain(rawEmail);
    expect(page.records).toHaveLength(1);
    expect(parseDurableWebhookIdempotencyRecord(page.records[0]!.value).status).toBe('settled');

    // Retry on Replica B with same user -> duplicate with firstTriggerId.
    const dupSameUser = await replicaB.inspect('conn-1', rawKey, body, 'ALICE@example.com');
    expect(dupSameUser).toEqual({ kind: 'duplicate', key: rawKey, firstTriggerId: 'trg_first_1' });

    // Retry on Replica B with different user -> duplicate WITHOUT leaking firstTriggerId.
    const dupOtherUser = await replicaB.inspect('conn-1', rawKey, body, 'bob@example.com');
    expect(dupOtherUser).toEqual({ kind: 'duplicate', key: rawKey });

    // Same key on a DIFFERENT connector -> independent first delivery.
    const otherConnector = await replicaB.inspect('conn-2', rawKey, body);
    expect(otherConnector.kind).toBe('first');

    // Same key + different body on same connector -> fail-open conflict (never drop distinct alert).
    const conflict = await replicaB.inspect('conn-1', rawKey, Buffer.from(JSON.stringify({ alert: 'disk-full' })), rawEmail);
    expect(conflict).toEqual({ kind: 'conflict', key: rawKey });

    // After TTL expiry, key can be accepted fresh again.
    nowMs += 11 * 60_000;
    const afterExpiry = await replicaB.inspect('conn-1', rawKey, body, rawEmail);
    expect(afterExpiry.kind).toBe('first');
  });

  it('coordinates cross-replica in-flight singleflight: folds on success, hands over on release, and honors AbortSignal', async () => {
    const nowMs = 2_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({ store, ownerId: 'replica-a', pollIntervalMs: 15, now: () => nowMs });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', pollIntervalMs: 15, now: () => nowMs });

    const body = Buffer.from('{"event":"deploy"}');

    // Case 1: Replica A succeeds while Replica B is parked on join().
    const first1 = await replicaA.inspect('conn-1', 'evt-1', body);
    expect(first1.kind).toBe('first');
    if (first1.kind !== 'first') return;

    const dup1 = await replicaB.inspect('conn-1', 'evt-1', body);
    expect(dup1.kind).toBe('in_flight');
    if (dup1.kind !== 'in_flight') return;

    const joinPromise1 = dup1.join();
    setTimeout(() => {
      void replicaA.settle('conn-1', 'evt-1', first1.reservationToken, 'trg_ran_1');
    }, 30);
    expect(await joinPromise1).toEqual({ kind: 'ran', triggerId: 'trg_ran_1' });

    // Case 2: Replica A fails/releases -> Replica B wakes with released and takes over as first.
    const first2 = await replicaA.inspect('conn-1', 'evt-2', body);
    expect(first2.kind).toBe('first');
    if (first2.kind !== 'first') return;

    const dup2 = await replicaB.inspect('conn-1', 'evt-2', body);
    expect(dup2.kind).toBe('in_flight');
    if (dup2.kind !== 'in_flight') return;

    const joinPromise2 = dup2.join();
    setTimeout(() => {
      void replicaA.settle('conn-1', 'evt-2', first2.reservationToken, undefined);
    }, 30);
    expect(await joinPromise2).toEqual({ kind: 'released' });

    const takeover = await replicaB.inspect('conn-1', 'evt-2', body);
    expect(takeover.kind).toBe('first');

    // Case 3: Client disconnect aborts waiter promptly without touching owner reservation.
    const dup3 = await replicaA.inspect('conn-1', 'evt-2', body);
    expect(dup3.kind).toBe('in_flight');
    if (dup3.kind !== 'in_flight') return;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 25);
    expect(await dup3.join(ac.signal)).toEqual({ kind: 'aborted' });
  });

  it('prevents ABA clobbering by stale owners and enforces waiter overload bound', async () => {
    let nowMs = 3_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      inFlightTtlMs: 5_000,
      pollIntervalMs: 15,
      maxWaitersPerKey: 1,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-b',
      inFlightTtlMs: 5_000,
      pollIntervalMs: 15,
      maxWaitersPerKey: 1,
      now: () => nowMs,
    });

    const body = Buffer.from('{"event":"aba"}');
    const firstA = await replicaA.inspect('conn-1', 'evt-aba', body);
    expect(firstA.kind).toBe('first');
    if (firstA.kind !== 'first') return;

    // Waiter cap enforced (maxWaitersPerKey = 1).
    const waiter1 = await replicaB.inspect('conn-1', 'evt-aba', body);
    expect(waiter1.kind).toBe('in_flight');
    if (waiter1.kind !== 'in_flight') return;
    const ac = new AbortController();
    const parked = waiter1.join(ac.signal);
    const overloaded = await replicaB.inspect('conn-1', 'evt-aba', body);
    expect(overloaded).toEqual({ kind: 'overloaded', key: 'evt-aba' });
    ac.abort();
    await parked;

    // Replica A hangs past inFlightTtlMs -> Replica B reclaims slot with a fresh reservationToken.
    nowMs += 6_000;
    const reclaimedB = await replicaB.inspect('conn-1', 'evt-aba', body);
    expect(reclaimedB.kind).toBe('first');
    if (reclaimedB.kind !== 'first') return;
    expect(reclaimedB.reservationToken).not.toBe(firstA.reservationToken);

    // Late/stale settle from Replica A (both release and success) MUST NOT clobber Replica B!
    await replicaA.settle('conn-1', 'evt-aba', firstA.reservationToken, undefined);
    await replicaA.settle('conn-1', 'evt-aba', firstA.reservationToken, 'trg_stale_a');

    // Assert the clobbering window directly, BEFORE Replica B settles: the token
    // guard must have rejected both stale writes, so B's reservation is still the
    // live in-flight slot. The final duplicate assertion alone cannot see this —
    // B's own later settle would overwrite any stale label and mask a missing guard.
    const abaKeyHash = hashWebhookIdempotencyKey('conn-1', 'evt-aba');
    const staleWindowRaw = await store.readAuxiliaryState(
      `${DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX}${abaKeyHash}`,
    );
    expect(staleWindowRaw).toBeDefined();
    const staleWindow = parseDurableWebhookIdempotencyRecord(staleWindowRaw!.value, abaKeyHash);
    expect(staleWindow.status).toBe('in_flight');
    expect(staleWindow.reservationToken).toBe(reclaimedB.reservationToken);
    expect(staleWindow.triggerId).toBeUndefined();

    // Replica B settles its real triggerId -> wins cleanly!
    await replicaB.settle('conn-1', 'evt-aba', reclaimedB.reservationToken, 'trg_real_b');
    const verify = await replicaA.inspect('conn-1', 'evt-aba', body);
    expect(verify).toEqual({ kind: 'duplicate', key: 'evt-aba', firstTriggerId: 'trg_real_b' });
  });

  it('scopes the joined ran outcome triggerId by user email across replicas', async () => {
    const nowMs = 4_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      pollIntervalMs: 15,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-b',
      pollIntervalMs: 15,
      now: () => nowMs,
    });

    const body = Buffer.from('{"event":"join-user"}');

    // Alice owns the first delivery under her identity.
    const firstA = await replicaA.inspect('conn-1', 'evt-join-user', body, 'alice@example.com');
    expect(firstA.kind).toBe('first');
    if (firstA.kind !== 'first') return;

    // Bob's retry of the same event lands on Replica B and parks on the cross-replica join.
    const waiterB = await replicaB.inspect('conn-1', 'evt-join-user', body, 'bob@example.com');
    expect(waiterB.kind).toBe('in_flight');
    if (waiterB.kind !== 'in_flight') return;

    const joined = waiterB.join();
    setTimeout(() => {
      void replicaA.settle('conn-1', 'evt-join-user', firstA.reservationToken, 'trg_alice_only');
    }, 30);
    // Different identity hash: the folded ran outcome must not carry Alice's triggerId.
    expect(await joined).toEqual({ kind: 'ran' });

    // A retry under the same identity (case-insensitive normalization) reads the echo directly.
    const sameUser = await replicaB.inspect('conn-1', 'evt-join-user', body, 'ALICE@example.com');
    expect(sameUser).toEqual({
      kind: 'duplicate',
      key: 'evt-join-user',
      firstTriggerId: 'trg_alice_only',
    });
  });

  it('completes settlement after another replica releases a contended key lease', async () => {
    const nowMs = 5_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      pollIntervalMs: 10,
      settleMaxAttempts: 10,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', now: () => nowMs });
    const body = Buffer.from('{"event":"settle-contention"}');
    const first = await replicaA.inspect('conn-1', 'evt-settle-contention', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');

    const occupied = await store.acquireSessionLease({
      sessionKey: durableWebhookIdempotencyStateKey('conn-1', 'evt-settle-contention'),
      ownerId: 'replica-b-inspect',
      leaseDurationMs: 60_000,
    });
    if (occupied.kind !== 'acquired') throw new Error('failed to hold contender lease');
    const settling = replicaA.settle('conn-1', 'evt-settle-contention', first.reservationToken, 'trg_after_contention');
    // Keep the contender present for several retries. A settle that returns after
    // the first occupied result leaves the reservation in_flight below.
    await new Promise(resolve => setTimeout(resolve, 30));
    await store.releaseSessionLease(occupied.lease);
    await settling;

    const retry = await replicaB.inspect('conn-1', 'evt-settle-contention', body);
    expect(retry).toEqual({
      kind: 'duplicate',
      key: 'evt-settle-contention',
      firstTriggerId: 'trg_after_contention',
    });
  });

  it('covers a full competing lease with the default settlement retry budget', async () => {
    let nowMs = 12_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      leaseDurationMs: 80,
      pollIntervalMs: 10,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', now: () => nowMs });
    const body = Buffer.from('{"event":"settle-lease-budget"}');
    const first = await replicaA.inspect('conn-1', 'evt-settle-lease-budget', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');
    const occupied = await store.acquireSessionLease({
      sessionKey: durableWebhookIdempotencyStateKey('conn-1', 'evt-settle-lease-budget'),
      ownerId: 'replica-b-inspect',
      leaseDurationMs: 80,
    });
    if (occupied.kind !== 'acquired') throw new Error('failed to hold contender lease');

    const observed = replicaA.settle(
      'conn-1',
      'evt-settle-lease-budget',
      first.reservationToken,
      'trg_after_full_lease',
    ).then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
    await new Promise(resolve => setTimeout(resolve, 85));
    // The contender crashed rather than releasing. Its lease is reclaimed only
    // when the authoritative store clock passes the full lease duration.
    nowMs += 81;
    expect((await observed).ok).toBe(true);

    const retry = await replicaB.inspect('conn-1', 'evt-settle-lease-budget', body);
    expect(retry).toEqual({
      kind: 'duplicate',
      key: 'evt-settle-lease-budget',
      firstTriggerId: 'trg_after_full_lease',
    });
  });

  it('retries a stale-lease settlement write and persists the successful outcome', async () => {
    const nowMs = 6_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      pollIntervalMs: 10,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', now: () => nowMs });
    const body = Buffer.from('{"event":"stale-write"}');
    const first = await replicaA.inspect('conn-1', 'evt-stale-write', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');

    const originalWrite = store.writeAuxiliaryState.bind(store);
    let injectedStaleLease = false;
    store.writeAuxiliaryState = async input => {
      if (!injectedStaleLease && (input.value as { status?: string }).status === 'settled') {
        injectedStaleLease = true;
        return { kind: 'stale_lease' };
      }
      return originalWrite(input);
    };
    await replicaA.settle('conn-1', 'evt-stale-write', first.reservationToken, 'trg_after_stale_lease');

    expect(injectedStaleLease).toBe(true);
    const retry = await replicaB.inspect('conn-1', 'evt-stale-write', body);
    expect(retry).toEqual({
      kind: 'duplicate',
      key: 'evt-stale-write',
      firstTriggerId: 'trg_after_stale_lease',
    });
  });

  it('throws when bounded settlement retries are exhausted', async () => {
    const nowMs = 7_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      pollIntervalMs: 10,
      settleMaxAttempts: 2,
      now: () => nowMs,
    });
    const body = Buffer.from('{"event":"settle-exhausted"}');
    const first = await replicaA.inspect('conn-1', 'evt-settle-exhausted', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');
    const occupied = await store.acquireSessionLease({
      sessionKey: durableWebhookIdempotencyStateKey('conn-1', 'evt-settle-exhausted'),
      ownerId: 'replica-b-inspect',
      leaseDurationMs: 60_000,
    });
    if (occupied.kind !== 'acquired') throw new Error('failed to hold contender lease');

    let error: unknown;
    try {
      await replicaA.settle('conn-1', 'evt-settle-exhausted', first.reservationToken, 'trg_not_written');
    } catch (caught) {
      error = caught;
    } finally {
      await store.releaseSessionLease(occupied.lease);
    }
    expect(error).toBeInstanceOf(Error);
  });

  it('throws after bounded inspection retries for stale-lease writes', async () => {
    const nowMs = 13_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      inspectMaxAttempts: 2,
      pollIntervalMs: 10,
      now: () => nowMs,
    });
    let writes = 0;
    store.writeAuxiliaryState = async () => {
      writes += 1;
      return { kind: 'stale_lease' };
    };

    let error: unknown;
    try {
      await replicaA.inspect('conn-1', 'evt-inspect-stale-write', Buffer.from('{"event":"inspect-stale"}'));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(writes).toBe(2);
  });

  it('keeps the default in-flight reservation throughout a 300-second slow webhook window', async () => {
    let nowMs = 8_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({ store, ownerId: 'replica-a', now: () => nowMs });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', now: () => nowMs });
    const body = Buffer.from('{"event":"slow-webhook"}');
    const first = await replicaA.inspect('conn-1', 'evt-slow-webhook', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');

    nowMs += 300_000;
    const retry = await replicaB.inspect('conn-1', 'evt-slow-webhook', body);
    expect(retry.kind).toBe('in_flight');
  });

  it('honors an abort that arrives while the join poll read is blocked', async () => {
    const nowMs = 14_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      pollIntervalMs: 5,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-b',
      pollIntervalMs: 5,
      now: () => nowMs,
    });
    const body = Buffer.from('{"event":"abort-poll-read"}');
    const first = await replicaA.inspect('conn-1', 'evt-abort-poll-read', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');
    const waiter = await replicaB.inspect('conn-1', 'evt-abort-poll-read', body);
    if (waiter.kind !== 'in_flight') throw new Error('failed to create waiter');

    const originalRead = store.readAuxiliaryState.bind(store);
    let deferPoll = false;
    let notifyPollStarted!: () => void;
    const pollStarted = new Promise<void>(resolve => { notifyPollStarted = resolve; });
    let releasePoll!: () => void;
    const pollGate = new Promise<void>(resolve => { releasePoll = resolve; });
    store.readAuxiliaryState = async stateKey => {
      if (deferPoll) {
        deferPoll = false;
        notifyPollStarted();
        await pollGate;
      }
      return originalRead(stateKey);
    };

    deferPoll = true;
    const ac = new AbortController();
    const joined = waiter.join(ac.signal);
    await pollStarted;
    await replicaA.settle('conn-1', 'evt-abort-poll-read', first.reservationToken, undefined);
    ac.abort();
    releasePoll();

    expect(await joined).toEqual({ kind: 'aborted' });
    const afterRelease = await replicaB.inspect('conn-1', 'evt-abort-poll-read', body);
    expect(afterRelease.kind).toBe('first');
  });

  it('admits exactly one join and overloads the other when the waiter cap is one', async () => {
    const nowMs = 9_000_000;
    const store = createTestStore(() => nowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      inFlightTtlMs: 200,
      pollIntervalMs: 5,
      now: () => nowMs,
    });
    const replicaB = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-b',
      inFlightTtlMs: 200,
      pollIntervalMs: 5,
      maxWaitersPerKey: 1,
      now: () => nowMs,
    });
    const body = Buffer.from('{"event":"join-cap"}');
    const first = await replicaA.inspect('conn-1', 'evt-join-cap', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');

    const [one, two] = await Promise.all([
      replicaB.inspect('conn-1', 'evt-join-cap', body),
      replicaB.inspect('conn-1', 'evt-join-cap', body),
    ]);
    if (one.kind !== 'in_flight' || two.kind !== 'in_flight') {
      throw new Error(`expected two join candidates, got ${one.kind} and ${two.kind}`);
    }
    const joinedOne = one.join();
    const joinedTwo = two.join();
    expect(await joinedTwo).toEqual({ kind: 'overloaded' });

    await replicaA.settle('conn-1', 'evt-join-cap', first.reservationToken, 'trg_single_waiter');
    expect(await joinedOne).toEqual({ kind: 'ran', triggerId: 'trg_single_waiter' });
  });

  it('uses the store clock rather than a clock-ahead worker for reclaim and joining', async () => {
    const storeNowMs = 10_000_000;
    const workerAheadMs = storeNowMs + 600_001;
    const store = createTestStore(() => storeNowMs);
    const replicaA = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-a',
      inFlightTtlMs: 5_000,
      pollIntervalMs: 5,
      now: () => storeNowMs,
    });
    const replicaB = createDurableWebhookIdempotency({
      store,
      ownerId: 'replica-b',
      inFlightTtlMs: 5_000,
      pollIntervalMs: 5,
      now: () => workerAheadMs,
    });
    const body = Buffer.from('{"event":"authoritative-clock"}');
    const first = await replicaA.inspect('conn-1', 'evt-authoritative-clock', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');

    const retry = await replicaB.inspect('conn-1', 'evt-authoritative-clock', body);
    if (retry.kind !== 'in_flight') throw new Error(`clock-ahead worker reclaimed the live slot: ${retry.kind}`);
    const joined = retry.join();
    setTimeout(() => {
      void replicaA.settle('conn-1', 'evt-authoritative-clock', first.reservationToken, 'trg_store_clock');
    }, 20);
    expect(await joined).toEqual({ kind: 'ran', triggerId: 'trg_store_clock' });
  });

  it('rejects providers without readStoreTime instead of inferring time from an extended lease', async () => {
    let storeNowMs = 11_000_000;
    const store = createTestStore(() => storeNowMs);
    const replicaA = createDurableWebhookIdempotency({ store, ownerId: 'replica-a', now: () => storeNowMs });
    const replicaB = createDurableWebhookIdempotency({ store, ownerId: 'replica-b', now: () => storeNowMs });
    const body = Buffer.from('{"event":"mixed-provider-clock"}');
    const first = await replicaA.inspect('conn-1', 'evt-mixed-provider-clock', body);
    if (first.kind !== 'first') throw new Error('failed to reserve');

    storeNowMs += 545_001;
    const originalReadStoreTime = store.readStoreTime.bind(store);
    const originalAcquire = store.acquireSessionLease.bind(store);
    store.readStoreTime = undefined;
    store.acquireSessionLease = async leaseInput => {
      const acquired = await originalAcquire(leaseInput);
      // Simulate a legacy provider enforcing a 60-second minimum lease while the
      // coordinator requested 5 seconds. Lease subtraction would run 55s ahead.
      if (acquired.kind === 'acquired') {
        return {
          ...acquired,
          lease: { ...acquired.lease, leaseUntil: acquired.lease.leaseUntil + 55_000 },
        };
      }
      return acquired;
    };

    let error: unknown;
    try {
      await replicaB.inspect('conn-1', 'evt-mixed-provider-clock', body);
    } catch (caught) {
      error = caught;
    } finally {
      store.readStoreTime = originalReadStoreTime;
      store.acquireSessionLease = originalAcquire;
    }
    expect(error).toBeInstanceOf(Error);
    const retry = await replicaB.inspect('conn-1', 'evt-mixed-provider-clock', body);
    expect(retry.kind).toBe('in_flight');
  });
});
