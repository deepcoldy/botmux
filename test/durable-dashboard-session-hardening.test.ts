import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DashboardSessionStore,
  hashDashboardSessionToken,
  type DashboardAuthIdentity,
} from '../src/dashboard/h5-auth.js';
import type { DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import {
  createDurableDashboardSessionStore,
  createDurableDashboardSessionSync,
  DURABLE_DASHBOARD_SESSION_ID_PREFIX,
  DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX,
  DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX,
  DURABLE_DASHBOARD_SESSION_VERSION,
  durableDashboardSessionIdKey,
  durableDashboardSessionOutboxKey,
  durableDashboardSessionTokenKey,
  parseDurableDashboardSessionIndex,
  parseDurableDashboardSessionRecord,
} from '../src/services/durable-dashboard-session.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];

function createTestStore(): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-session-harden-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'));
  activeStores.push(store);
  return store;
}

function makeIdentity(
  authSessionId: string,
  nowMs: number,
  overrides?: Partial<DashboardAuthIdentity>,
): DashboardAuthIdentity {
  return {
    kind: 'feishu-h5',
    userId: 'ou_user_alpha_0001',
    authSessionId,
    issuedAt: nowMs,
    expiresAt: nowMs + 1_800_000,
    ...overrides,
  };
}

async function seedRawAuxiliary(
  store: DurableCoordinationStore,
  key: string,
  value: DurableJson,
  ownerId = 'test-seeder',
): Promise<void> {
  const existing = await store.readAuxiliaryState(key);
  const lease = await store.acquireSessionLease({
    sessionKey: key,
    ownerId,
    leaseDurationMs: 10_000,
  });
  if (lease.kind !== 'acquired') throw new Error(`failed to acquire seed lease for ${key}`);
  try {
    const written = await store.writeAuxiliaryState({
      lease: lease.lease,
      expectedRevision: existing?.revision ?? null,
      value,
    });
    if (written.kind !== 'written') throw new Error(`failed to seed ${key}: ${written.kind}`);
  } finally {
    await store.releaseSessionLease(lease.lease);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  while (activeStores.length > 0) {
    activeStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('durable dashboard session dual-key concurrency and outbox barrier hardening', () => {
  it('prevents concurrent login/logout dual-key resurrection, cache poisoning, and orphan active tokens', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_000_000;
    const rawCookie = 'concurrent_resurrect_cookie_0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const identity = makeIdentity('sess_concurrent_dual_key_001', nowMs);

    // Pause login right after the first key write releases its lease and before
    // the second key acquires its lease, allowing a full revocation to run.
    const firstKeyWritten = deferred();
    const allowSecondKey = deferred();
    let seenFirstKeyWrite = false;
    let firstWrittenKey = '';

    const gatedStore = Object.create(store) as DurableCoordinationStore;
    gatedStore.writeAuxiliaryState = async input => {
      const res = await store.writeAuxiliaryState(input);
      if (!seenFirstKeyWrite && (
        input.lease.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX)
        || input.lease.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_ID_PREFIX)
      )) {
        seenFirstKeyWrite = true;
        firstWrittenKey = input.lease.sessionKey;
      }
      return res;
    };
    gatedStore.releaseSessionLease = async lease => {
      await store.releaseSessionLease(lease);
      if (seenFirstKeyWrite && lease.sessionKey === firstWrittenKey) {
        firstKeyWritten.resolve();
        await allowSecondKey.promise;
      }
    };

    const loginSessions = new DashboardSessionStore({ now: () => nowMs });
    loginSessions.hydrate({ tokenHash, identity });
    const loginSync = createDurableDashboardSessionSync({
      store: gatedStore,
      sessions: loginSessions,
      ownerId: 'replica-login',
      freshnessTtlMs: 60_000,
      now: () => nowMs,
    });
    const revokerSync = createDurableDashboardSessionSync({
      store,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'replica-revoker',
      now: () => nowMs,
    });

    const persistPromise = loginSync.persistSession(tokenHash, identity);
    await firstKeyWritten.promise;

    // Interleave a complete sid-only revocation (outbox -> sid -> tok -> done).
    await revokerSync.publishAuthSessionRevocation(identity.authSessionId, 'logout');
    allowSecondKey.resolve();

    await expect(persistPromise).rejects.toThrow(/revoked/);

    // Verify durable state has NO orphan active token or active sid.
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'verifier', now: () => nowMs });
    expect((await durable.readByAuthSessionId(identity.authSessionId))?.status).toBe('revoked');
    expect((await durable.readByTokenHash(tokenHash))?.status).toBe('revoked');

    // Verify login replica did NOT populate verifiedTokens freshness cache:
    // calling hydrateToken immediately within freshnessTtlMs must reject it.
    await loginSync.hydrateToken(rawCookie);
    expect(loginSessions.resolveToken(rawCookie)).toBeNull();
    expect(loginSessions.isRevoked(identity.authSessionId)).toBe(true);

    // Cold peer also denies the cookie.
    const coldSessions = new DashboardSessionStore({ now: () => nowMs });
    const coldSync = createDurableDashboardSessionSync({
      store,
      sessions: coldSessions,
      ownerId: 'replica-cold',
      now: () => nowMs,
    });
    await coldSync.hydrateToken(rawCookie);
    expect(coldSessions.resolveToken(rawCookie)).toBeNull();
    expect(coldSessions.isRevoked(identity.authSessionId)).toBe(true);
  });

  it('blocks persistSession cache population when the session is revoked locally mid-write', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_010_000;
    const rawCookie = 'mid_write_local_revoke_cookie_0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const identity = makeIdentity('sess_mid_write_local_revoke_001', nowMs);

    const sidWriteStarted = deferred();
    const allowSidWrite = deferred();
    const gatedStore = Object.create(store) as DurableCoordinationStore;
    gatedStore.writeAuxiliaryState = async input => {
      if (input.lease.sessionKey === durableDashboardSessionIdKey(identity.authSessionId)) {
        sidWriteStarted.resolve();
        await allowSidWrite.promise;
      }
      return store.writeAuxiliaryState(input);
    };

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    sessions.hydrate({ tokenHash, identity });
    const sync = createDurableDashboardSessionSync({
      store: gatedStore,
      sessions,
      ownerId: 'replica-local-race',
      freshnessTtlMs: 60_000,
      now: () => nowMs,
    });

    const persistPromise = sync.persistSession(tokenHash, identity);
    await sidWriteStarted.promise;
    sessions.markRevoked(identity.authSessionId, identity.expiresAt, 'logout');
    allowSidWrite.resolve();

    await expect(persistPromise).rejects.toThrow(/revoked/);

    const durable = createDurableDashboardSessionStore({ store, ownerId: 'verifier', now: () => nowMs });
    expect((await durable.readByAuthSessionId(identity.authSessionId))?.status).toBe('revoked');
    expect((await durable.readByTokenHash(tokenHash))?.status).toBe('revoked');
  });

  it('refuses writeActiveSession whenever an outbox row exists (pending, done, or corrupt)', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_020_000;
    const quarantined: string[] = [];
    const durable = createDurableDashboardSessionStore({
      store,
      ownerId: 'outbox-barrier-test',
      now: () => nowMs,
      onQuarantine: key => quarantined.push(key),
    });

    // 1. Pending outbox blocks login even before sid/tok exist.
    const sidPending = 'sess_outbox_pending_001';
    const hashPending = hashDashboardSessionToken('outbox_pending_cookie_0123456789abcdef');
    expect((await durable.writeRevocationIntent({ authSessionId: sidPending, reason: 'logout' })).kind).toBe('written');
    expect((await durable.writeActiveSession({ tokenHash: hashPending, identity: makeIdentity(sidPending, nowMs) })).kind).toBe('revoked');
    expect(await durable.readByTokenHash(hashPending)).toBeUndefined();
    expect(await durable.readByAuthSessionId(sidPending)).toBeUndefined();

    // 2. Done outbox blocks login even if sid/tok were absent.
    const sidDone = 'sess_outbox_done_001';
    const hashDone = hashDashboardSessionToken('outbox_done_cookie_0123456789abcdef');
    expect((await durable.writeRevocationIntent({ authSessionId: sidDone, reason: 'logout' })).kind).toBe('written');
    expect((await durable.markRevocationIntentDone(sidDone)).kind).toBe('written');
    expect((await durable.writeActiveSession({ tokenHash: hashDone, identity: makeIdentity(sidDone, nowMs) })).kind).toBe('revoked');

    // 3. Corrupt outbox blocks login fail-closed and triggers quarantine.
    const sidCorrupt = 'sess_outbox_corrupt_001';
    const hashCorrupt = hashDashboardSessionToken('outbox_corrupt_cookie_0123456789abcdef');
    const corruptOutboxKey = durableDashboardSessionOutboxKey(sidCorrupt);
    await seedRawAuxiliary(store, corruptOutboxKey, { version: 99, type: 'corrupt-outbox', broken: true });
    expect((await durable.writeActiveSession({ tokenHash: hashCorrupt, identity: makeIdentity(sidCorrupt, nowMs) })).kind).toBe('revoked');
    expect(quarantined).toContain(corruptOutboxKey);
  });
});

describe('corrupt outbox, tombstone protection, and strict timestamp parsing', () => {
  it('fails closed on corrupt or done outbox records in both hydrateToken and syncAuthSession', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_030_000;
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });

    // Case A: Corrupt outbox row alongside an otherwise active sid/tok pair.
    const rawCorrupt = 'corrupt_outbox_fail_closed_cookie_0123456789';
    const hashCorrupt = hashDashboardSessionToken(rawCorrupt);
    const idCorrupt = makeIdentity('sess_corrupt_outbox_live_001', nowMs);
    expect((await durable.writeActiveSession({ tokenHash: hashCorrupt, identity: idCorrupt })).kind).toBe('written');
    await seedRawAuxiliary(store, durableDashboardSessionOutboxKey(idCorrupt.authSessionId), {
      version: DURABLE_DASHBOARD_SESSION_VERSION,
      type: 'botmux.dashboard-session.revocation-outbox',
      authSessionId: idCorrupt.authSessionId,
      status: 'corrupted-status',
      reason: 'logout',
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    const warnings: string[] = [];
    const revokedA: string[] = [];
    const sessionsA = new DashboardSessionStore({ now: () => nowMs });
    sessionsA.hydrate({ tokenHash: hashCorrupt, identity: idCorrupt });
    const syncA = createDurableDashboardSessionSync({
      store,
      sessions: sessionsA,
      ownerId: 'peer-corrupt-cookie',
      freshnessTtlMs: 0,
      onSessionRevoked: id => revokedA.push(id),
      onWarn: msg => warnings.push(msg),
      now: () => nowMs,
    });
    await syncA.hydrateToken(rawCorrupt);
    expect(sessionsA.resolveToken(rawCorrupt)).toBeNull();
    expect(sessionsA.isRevoked(idCorrupt.authSessionId)).toBe(true);
    expect(revokedA).toEqual([idCorrupt.authSessionId]);
    expect(warnings.some(w => w.includes('quarantined corrupt dashboard session record'))).toBe(true);

    const sessionsA2 = new DashboardSessionStore({ now: () => nowMs });
    sessionsA2.hydrate({ tokenHash: hashCorrupt, identity: idCorrupt });
    const syncA2 = createDurableDashboardSessionSync({
      store,
      sessions: sessionsA2,
      ownerId: 'peer-corrupt-cap',
      now: () => nowMs,
    });
    expect(await syncA2.syncAuthSession(idCorrupt.authSessionId, { force: true })).toBe('revoked');
    expect(sessionsA2.isRevoked(idCorrupt.authSessionId)).toBe(true);

    // Case B: Done outbox row alongside stale active sid/tok (e.g. out-of-band lag).
    const rawDone = 'done_outbox_fail_closed_cookie_0123456789abcd';
    const hashDone = hashDashboardSessionToken(rawDone);
    const idDone = makeIdentity('sess_done_outbox_live_001', nowMs);
    expect((await durable.writeActiveSession({ tokenHash: hashDone, identity: idDone })).kind).toBe('written');
    expect((await durable.writeRevocationIntent({ authSessionId: idDone.authSessionId, reason: 'logout' })).kind).toBe('written');
    expect((await durable.markRevocationIntentDone(idDone.authSessionId)).kind).toBe('written');

    const sessionsB = new DashboardSessionStore({ now: () => nowMs });
    const syncB = createDurableDashboardSessionSync({
      store,
      sessions: sessionsB,
      ownerId: 'peer-done-cookie',
      now: () => nowMs,
    });
    await syncB.hydrateToken(rawDone);
    expect(sessionsB.resolveToken(rawDone)).toBeNull();
    expect(sessionsB.isRevoked(idDone.authSessionId)).toBe(true);

    const sessionsB2 = new DashboardSessionStore({ now: () => nowMs });
    const syncB2 = createDurableDashboardSessionSync({
      store,
      sessions: sessionsB2,
      ownerId: 'peer-done-cap',
      now: () => nowMs,
    });
    expect(await syncB2.syncAuthSession(idDone.authSessionId, { force: true })).toBe('revoked');
    expect(sessionsB2.isRevoked(idDone.authSessionId)).toBe(true);
  });

  it('refuses to overwrite corrupt or future-version tombstones on sid or tok keys', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_040_000;
    const quarantined: string[] = [];
    const durable = createDurableDashboardSessionStore({
      store,
      ownerId: 'tombstone-guard',
      now: () => nowMs,
      onQuarantine: key => quarantined.push(key),
    });

    // Corrupt/future-version tok row must not be overwritten to active.
    const hashTokCorrupt = hashDashboardSessionToken('corrupt_tok_tombstone_0123456789abcdef');
    const idTokCorrupt = makeIdentity('sess_corrupt_tok_tombstone_001', nowMs);
    const tokKey = durableDashboardSessionTokenKey(hashTokCorrupt);
    await seedRawAuxiliary(store, tokKey, {
      version: 2,
      type: 'botmux.dashboard-session',
      tokenHash: hashTokCorrupt,
      status: 'revoked',
    });
    expect((await durable.writeActiveSession({ tokenHash: hashTokCorrupt, identity: idTokCorrupt })).kind).toBe('conflict');
    expect(quarantined).toContain(tokKey);
    expect((await store.readAuxiliaryState(tokKey))?.value).toMatchObject({ version: 2, status: 'revoked' });

    // Corrupt/future-version sid row must not be overwritten to active, and the
    // newly written tok row must be cleaned up (revoked) so no orphan active tok remains.
    const hashSidCorrupt = hashDashboardSessionToken('corrupt_sid_tombstone_0123456789abcdef');
    const idSidCorrupt = makeIdentity('sess_corrupt_sid_tombstone_001', nowMs);
    const sidKey = durableDashboardSessionIdKey(idSidCorrupt.authSessionId);
    await seedRawAuxiliary(store, sidKey, {
      version: 2,
      type: 'botmux.dashboard-session.sid',
      authSessionId: idSidCorrupt.authSessionId,
      status: 'revoked',
    });
    expect((await durable.writeActiveSession({ tokenHash: hashSidCorrupt, identity: idSidCorrupt })).kind).toBe('conflict');
    expect(quarantined).toContain(sidKey);
    expect((await store.readAuxiliaryState(sidKey))?.value).toMatchObject({ version: 2, status: 'revoked' });
    expect((await durable.readByTokenHash(hashSidCorrupt))?.status).toBe('revoked');
  });

  it('rejects non-number coerced timestamps (null, boolean, empty string, array) in record and index parsers', () => {
    const tokenHash = hashDashboardSessionToken('strict_ts_cookie_0123456789abcdef');
    const baseRecord = {
      version: DURABLE_DASHBOARD_SESSION_VERSION,
      type: 'botmux.dashboard-session' as const,
      tokenHash,
      authSessionId: 'sess_strict_ts_001',
      userId: 'ou_user_alpha_0001',
      issuedAt: 10_000,
      expiresAt: 600_000,
      status: 'active' as const,
    };
    const baseIndex = {
      version: DURABLE_DASHBOARD_SESSION_VERSION,
      type: 'botmux.dashboard-session.sid' as const,
      authSessionId: 'sess_strict_ts_001',
      tokenHash,
      status: 'active' as const,
      expiresAt: 600_000,
    };

    for (const badValue of [null, false, true, '', '   ', '10000', [], [0]]) {
      expect(() => parseDurableDashboardSessionRecord({ ...baseRecord, issuedAt: badValue })).toThrow(/issuedAt/);
      expect(() => parseDurableDashboardSessionRecord({ ...baseRecord, expiresAt: badValue })).toThrow(/expiresAt/);
      expect(() => parseDurableDashboardSessionRecord({ ...baseRecord, revokedAt: badValue })).toThrow(/revokedAt/);
      expect(() => parseDurableDashboardSessionIndex({ ...baseIndex, expiresAt: badValue })).toThrow(/expiresAt/);
      expect(() => parseDurableDashboardSessionIndex({ ...baseIndex, revokedAt: badValue })).toThrow(/revokedAt/);
    }
  });
});

describe('cross-session overwrite protection and revocation isolation', () => {
  it('blocks cross-user or privilege-escalating active overwrites and half-revoked rekey resurrection', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_050_000;
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'isolation-guard', now: () => nowMs });

    const hashA = hashDashboardSessionToken('active_binding_cookie_a_0123456789abcdef');
    const hashB = hashDashboardSessionToken('active_binding_cookie_b_0123456789abcdef');
    const identityA = makeIdentity('sess_binding_guard_001', nowMs, {
      userId: 'ou_user_alpha_0001',
      resultOnly: true,
    });
    expect((await durable.writeActiveSession({ tokenHash: hashA, identity: identityA })).kind).toBe('written');

    // Exact idempotent retry succeeds.
    expect((await durable.writeActiveSession({ tokenHash: hashA, identity: identityA })).kind).toBe('written');

    // Attempt to hijack the same tokenHash with a different user or escalated scope -> conflict.
    const escalatedSameToken = makeIdentity('sess_binding_guard_001', nowMs, { userId: 'ou_user_alpha_0001' });
    expect((await durable.writeActiveSession({ tokenHash: hashA, identity: escalatedSameToken })).kind).toBe('conflict');
    const otherUserSameToken = makeIdentity('sess_binding_guard_other', nowMs, { userId: 'ou_user_beta_0002' });
    expect((await durable.writeActiveSession({ tokenHash: hashA, identity: otherUserSameToken })).kind).toBe('conflict');

    // Attempt to rekey the same authSessionId with a different user or escalated scope -> conflict,
    // and original session binding stays untouched.
    expect((await durable.writeActiveSession({ tokenHash: hashB, identity: escalatedSameToken })).kind).toBe('conflict');
    const storedTokA = await durable.readByTokenHash(hashA);
    expect(storedTokA?.resultOnly).toBe(true);
    expect(storedTokA?.status).toBe('active');
    expect((await durable.readByAuthSessionId(identityA.authSessionId))?.tokenHash).toBe(hashA);
    expect((await durable.readByTokenHash(hashB))?.status).toBe('revoked');

    // Half-revoked state (sid still active, tok already revoked) must NEVER be resurrected via rekey.
    const hashC = hashDashboardSessionToken('half_revoked_rekey_c_0123456789abcdef');
    const hashD = hashDashboardSessionToken('half_revoked_rekey_d_0123456789abcdef');
    const identityC = makeIdentity('sess_half_revoked_rekey_001', nowMs);
    expect((await durable.writeActiveSession({ tokenHash: hashC, identity: identityC })).kind).toBe('written');
    const sidOccupied = Object.create(store) as DurableCoordinationStore;
    sidOccupied.acquireSessionLease = async req => {
      if (req.sessionKey === durableDashboardSessionIdKey(identityC.authSessionId)) {
        return { kind: 'occupied', ownerId: 'busy', epoch: 7, leaseUntil: nowMs + 60_000 };
      }
      return store.acquireSessionLease(req);
    };
    const partialRevoker = createDurableDashboardSessionStore({ store: sidOccupied, ownerId: 'partial', now: () => nowMs });
    expect((await partialRevoker.writeRevocation({ authSessionId: identityC.authSessionId, tokenHash: hashC })).kind).toBe('occupied');
    expect((await durable.readByAuthSessionId(identityC.authSessionId))?.status).toBe('active');
    expect((await durable.readByTokenHash(hashC))?.status).toBe('revoked');

    expect((await durable.writeActiveSession({ tokenHash: hashD, identity: identityC })).kind).toBe('revoked');
    expect((await durable.readByTokenHash(hashD))?.status).toBe('revoked');
  });

  it('refuses cross-session token revocation while still revoking the sid-bound tokenHash', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_060_000;
    const quarantined: Array<{ key: string; message: string }> = [];
    const durable = createDurableDashboardSessionStore({
      store,
      ownerId: 'cross-session-revoker',
      now: () => nowMs,
      onQuarantine: (key, err) => quarantined.push({ key, message: err instanceof Error ? err.message : String(err) }),
    });

    const hashS1 = hashDashboardSessionToken('session_one_token_0123456789abcdef');
    const hashS2 = hashDashboardSessionToken('session_two_token_0123456789abcdef');
    const idS1 = makeIdentity('sess_isolation_s1_001', nowMs, { userId: 'ou_user_alpha_0001' });
    const idS2 = makeIdentity('sess_isolation_s2_002', nowMs, { userId: 'ou_user_beta_0002' });

    expect((await durable.writeActiveSession({ tokenHash: hashS1, identity: idS1 })).kind).toBe('written');
    expect((await durable.writeActiveSession({ tokenHash: hashS2, identity: idS2 })).kind).toBe('written');

    // Call writeRevocation for S1 with S2's tokenHash by mistake/attack.
    expect((await durable.writeRevocation({
      authSessionId: idS1.authSessionId,
      tokenHash: hashS2,
      reason: 'logout',
    })).kind).toBe('written');

    // S2 MUST remain completely active and intact.
    expect((await durable.readByTokenHash(hashS2))?.status).toBe('active');
    expect((await durable.readByAuthSessionId(idS2.authSessionId))?.status).toBe('active');

    // S1's sid AND its actual bound tokenHash (hashS1) MUST both be revoked.
    expect((await durable.readByAuthSessionId(idS1.authSessionId))?.status).toBe('revoked');
    expect((await durable.readByAuthSessionId(idS1.authSessionId))?.tokenHash).toBe(hashS1);
    expect((await durable.readByTokenHash(hashS1))?.status).toBe('revoked');

    // Cross-session attempt must be quarantined/logged.
    expect(quarantined.some(q => q.key === durableDashboardSessionTokenKey(hashS2) && q.message.includes('cross-session'))).toBe(true);
  });
});

describe('cross-replica outbox recovery, concurrent revocation merging, and bounded pending queue', () => {
  it('continuously recovers peer crash-orphaned pending outbox intents even after an initial empty poll', async () => {
    const store = createTestStore();
    let nowMs = 1_760_000_070_000;

    // Replica B starts up and performs an initial empty poll.
    const replicaB = createDurableDashboardSessionSync({
      store,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'replica-b',
      outboxScanIntervalMs: 5_000,
      now: () => nowMs,
    });
    expect(await replicaB.pollRevocationsNow({ force: true })).toBe(0);

    // Later, a session is active, then Replica A enqueues a pending outbox row
    // and crashes before publishing sid/tok tombstones.
    const rawCookie = 'peer_crash_recovery_cookie_0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const identity = makeIdentity('sess_peer_crash_outbox_001', nowMs);
    const seedStore = createDurableDashboardSessionStore({ store, ownerId: 'replica-a', now: () => nowMs });
    expect((await seedStore.writeActiveSession({ tokenHash, identity })).kind).toBe('written');
    expect((await seedStore.writeRevocationIntent({
      authSessionId: identity.authSessionId,
      tokenHash,
      reason: 'logout',
      sourceReplicaId: 'replica-a',
    })).kind).toBe('written');

    // Non-forced poll inside throttle window skips scanning.
    nowMs += 1_000;
    await replicaB.pollRevocationsNow({ force: false });
    expect((await seedStore.readByAuthSessionId(identity.authSessionId))?.status).toBe('active');

    // Once the scan interval elapses (or on forced poll), Replica B discovers
    // the orphaned intent, publishes sid/tok tombstones, and marks outbox done.
    nowMs += 5_000;
    await replicaB.pollRevocationsNow({ force: false });
    expect((await seedStore.readByAuthSessionId(identity.authSessionId))?.status).toBe('revoked');
    expect((await seedStore.readByTokenHash(tokenHash))?.status).toBe('revoked');
    expect((await seedStore.readRevocationIntent(identity.authSessionId))?.status).toBe('done');
  });

  it('gracefully warns once when store does not support listAuxiliaryStates', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_075_000;
    const noListStore: DurableCoordinationStore = {
      acquireSessionLease: req => store.acquireSessionLease(req),
      renewSessionLease: req => store.renewSessionLease(req),
      releaseSessionLease: lease => store.releaseSessionLease(lease),
      readSessionState: key => store.readSessionState(key),
      listSessionStates: req => store.listSessionStates(req),
      writeSessionState: req => store.writeSessionState(req),
      readAuxiliaryState: key => store.readAuxiliaryState(key),
      writeAuxiliaryState: req => store.writeAuxiliaryState(req),
      enqueueInbox: ev => store.enqueueInbox(ev),
      claimNextInbox: req => store.claimNextInbox(req),
      renewInboxClaim: req => store.renewInboxClaim(req),
      completeInboxClaim: claim => store.completeInboxClaim(claim),
      retryInboxClaim: req => store.retryInboxClaim(req),
      recordSessionEffect: req => store.recordSessionEffect(req),
      readSessionEffect: (k, e) => store.readSessionEffect(k, e),
      close: () => store.close(),
    };

    const warnings: string[] = [];
    const sync = createDurableDashboardSessionSync({
      store: noListStore,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'no-list-replica',
      onWarn: msg => warnings.push(msg),
      now: () => nowMs,
    });
    await sync.pollRevocationsNow({ force: true });
    await sync.pollRevocationsNow({ force: true });
    expect(warnings.filter(w => w.includes('listAuxiliaryStates'))).toHaveLength(1);
  });

  it('preserves tokenHash and logout severity across repeated revocations and blocks premature done completion', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_080_000;
    const rawCookie = 'merge_revoke_intent_cookie_0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const identity = makeIdentity('sess_merge_intent_001', nowMs);

    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    expect((await durable.writeActiveSession({ tokenHash, identity })).kind).toBe('written');

    // Contend sid lease initially so the first revocation stays pending in outbox.
    let sidContended = true;
    const contendedStore = Object.create(store) as DurableCoordinationStore;
    contendedStore.acquireSessionLease = async req => {
      if (sidContended && req.sessionKey === durableDashboardSessionIdKey(identity.authSessionId)) {
        return { kind: 'occupied', ownerId: 'other', epoch: 5, leaseUntil: nowMs + 60_000 };
      }
      return store.acquireSessionLease(req);
    };

    const sync = createDurableDashboardSessionSync({
      store: contendedStore,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'merge-publisher',
      now: () => nowMs,
    });

    await sync.revokeSession(tokenHash, identity.authSessionId, 'logout');
    // Follow-up sid-only 'expired' revocation must NOT drop tokenHash or downgrade reason.
    await sync.publishAuthSessionRevocation(identity.authSessionId, 'expired');

    const intentBeforeFlush = await durable.readRevocationIntent(identity.authSessionId);
    expect(intentBeforeFlush?.status).toBe('pending');
    expect(intentBeforeFlush?.tokenHash).toBe(tokenHash);
    expect(intentBeforeFlush?.reason).toBe('logout');

    // markRevocationIntentDone with mismatched/missing expectedTokenHash must reject
    // so an older flush that lacked tokenHash cannot close out the richer intent.
    expect((await durable.markRevocationIntentDone(identity.authSessionId, { expectedTokenHash: undefined })).kind).toBe('conflict');
    expect((await durable.readRevocationIntent(identity.authSessionId))?.status).toBe('pending');

    // Once contention clears, polling publishes both sid & tok tombstones with 'logout'.
    sidContended = false;
    await sync.pollRevocationsNow({ force: true });
    expect((await durable.readByAuthSessionId(identity.authSessionId))?.status).toBe('revoked');
    expect((await durable.readByAuthSessionId(identity.authSessionId))?.revokedReason).toBe('logout');
    expect((await durable.readByTokenHash(tokenHash))?.status).toBe('revoked');
    expect((await durable.readByTokenHash(tokenHash))?.revokedReason).toBe('logout');
    expect((await durable.readRevocationIntent(identity.authSessionId))?.status).toBe('done');
  });

  it('bounds pendingRevocations in memory under sustained failure while still draining overflow via outbox scan', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_090_000;
    let failSidWrites = true;
    const flakyStore = Object.create(store) as DurableCoordinationStore;
    flakyStore.writeAuxiliaryState = async req => {
      if (failSidWrites && req.lease.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_ID_PREFIX)) {
        throw new Error('simulated sid write outage');
      }
      return store.writeAuxiliaryState(req);
    };

    const warnings: string[] = [];
    const sync = createDurableDashboardSessionSync({
      store: flakyStore,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'bounded-pending',
      maxPendingRevocations: 2,
      onWarn: msg => warnings.push(msg),
      now: () => nowMs,
    });

    const ids = ['sess_cap_001', 'sess_cap_002', 'sess_cap_003', 'sess_cap_004'];
    for (const id of ids) {
      await sync.publishAuthSessionRevocation(id, 'logout');
    }
    // Cap warning fired once (even though 2 entries overflowed the cap of 2).
    expect(warnings.filter(w => w.includes('reached cap (2)'))).toHaveLength(1);

    // Recover store and poll: all 4 revocations (including overflowed ones) converge to done.
    failSidWrites = false;
    await sync.pollRevocationsNow({ force: true });
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'verifier', now: () => nowMs });
    for (const id of ids) {
      expect((await durable.readByAuthSessionId(id))?.status).toBe('revoked');
      expect((await durable.readRevocationIntent(id))?.status).toBe('done');
    }
  });
});

describe('local authSessionId drift fail-closed and forced sync freshness', () => {
  it('revokes both local and durable authSessionIds when tokenRecord drifts to another authSessionId', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_100_000;
    const rawCookie = 'drift_token_cookie_0123456789abcdef012345';
    const tokenHash = hashDashboardSessionToken(rawCookie);

    const localIdentity = makeIdentity('sess_drift_local_001', nowMs, { userId: 'ou_user_alpha_0001' });
    const remoteIdentity = makeIdentity('sess_drift_remote_002', nowMs, { userId: 'ou_user_beta_0002' });

    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    expect((await durable.writeActiveSession({ tokenHash, identity: remoteIdentity })).kind).toBe('written');

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    sessions.hydrate({ tokenHash, identity: localIdentity });
    expect(sessions.liveAuthSession(localIdentity.authSessionId)).toBe(true);

    const revokedEvents: string[] = [];
    const sync = createDurableDashboardSessionSync({
      store,
      sessions,
      ownerId: 'drift-peer',
      freshnessTtlMs: 0,
      onSessionRevoked: id => revokedEvents.push(id),
      now: () => nowMs,
    });

    await sync.hydrateToken(rawCookie);
    expect(sessions.resolveToken(rawCookie)).toBeNull();
    expect(sessions.liveAuthSession(localIdentity.authSessionId)).toBe(false);
    expect(sessions.isRevoked(localIdentity.authSessionId)).toBe(true);
    expect(sessions.isRevoked(remoteIdentity.authSessionId)).toBe(true);
    expect(revokedEvents).toContain(localIdentity.authSessionId);
    expect(revokedEvents).toContain(remoteIdentity.authSessionId);
  });

  it('does not return a stale in-flight active read to syncAuthSession({ force: true }) after concurrent revocation', async () => {
    const store = createTestStore();
    const nowMs = 1_760_000_110_000;
    const rawCookie = 'force_sync_stale_flight_cookie_0123456789abcd';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const identity = makeIdentity('sess_force_sync_fresh_001', nowMs);

    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    expect((await durable.writeActiveSession({ tokenHash, identity })).kind).toBe('written');

    // Intercept the first tok read in syncAuthSession so it returns a pre-revocation
    // active snapshot even after revocation completes concurrently.
    const firstReadEntered = deferred();
    const releaseFirstRead = deferred();
    let interceptedFirstTokRead = false;

    const racyStore = Object.create(store) as DurableCoordinationStore;
    racyStore.readAuxiliaryState = async key => {
      if (!interceptedFirstTokRead && key === durableDashboardSessionTokenKey(tokenHash)) {
        interceptedFirstTokRead = true;
        const staleActiveSnapshot = await store.readAuxiliaryState(key);
        firstReadEntered.resolve();
        await releaseFirstRead.promise;
        return staleActiveSnapshot;
      }
      return store.readAuxiliaryState(key);
    };

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const sync = createDurableDashboardSessionSync({
      store: racyStore,
      sessions,
      ownerId: 'force-sync-peer',
      freshnessTtlMs: 60_000,
      now: () => nowMs,
    });

    // 1. Start a normal (non-forced) syncAuthSession; pause it after capturing active snapshots.
    const staleSyncPromise = sync.syncAuthSession(identity.authSessionId);
    await firstReadEntered.promise;

    // 2. Revoke the session durably while the non-forced read is still in flight.
    expect((await durable.writeRevocationIntent({
      authSessionId: identity.authSessionId,
      tokenHash,
      reason: 'logout',
    })).kind).toBe('written');
    expect((await durable.writeRevocation({
      authSessionId: identity.authSessionId,
      tokenHash,
      reason: 'logout',
    })).kind).toBe('written');
    expect((await durable.markRevocationIntentDone(identity.authSessionId, { expectedTokenHash: tokenHash })).kind).toBe('written');

    // 3. Issue syncAuthSession({ force: true }) concurrently with the stale flight.
    const forcedSyncPromise = sync.syncAuthSession(identity.authSessionId, { force: true });
    releaseFirstRead.resolve();

    const [staleResult, forcedResult] = await Promise.all([staleSyncPromise, forcedSyncPromise]);
    expect(staleResult).toBe('active');
    expect(forcedResult).toBe('revoked');
    expect(sessions.isRevoked(identity.authSessionId)).toBe(true);
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(false);
    expect(sessions.resolveToken(rawCookie)).toBeNull();
  });
});
