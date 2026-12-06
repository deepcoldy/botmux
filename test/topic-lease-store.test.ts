import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteGrantStateStore, grantStateDbPath } from '../src/services/grant-state-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import {
  SqliteTopicLeaseStore,
  TOPIC_LEASE_MAX_DURATION_MS,
  TOPIC_LEASE_MESSAGE_CLAIM_TTL_MS,
  TOPIC_LEASE_MIN_DURATION_MS,
  TopicLeaseValidationError,
  __resetTopicLeaseStoreForTest,
  applyTopicLeaseRequest,
  claimTopicLeaseMessage,
  closeTopicLeaseStore,
  initTopicLeaseStoreForDaemon,
  isTopicLeaseActive,
  readTopicLeaseActivity,
  readTopicLeaseMessageClaim,
  readTopicLeaseRootActivity,
  resolveMentionlessAnswerWithTopicLease,
  validateTopicLeaseDurationMs,
} from '../src/services/topic-lease-store.js';

const APP_A = 'cli_topic_lease_a';
const APP_B = 'cli_topic_lease_b';
const CHAT_1 = 'oc_chat_1';
const CHAT_2 = 'oc_chat_2';
const ROOT_1 = 'om_root_1';
const ROOT_2 = 'om_root_2';
const T0 = 1_760_000_000_000;

let dir: string;
let store: SqliteTopicLeaseStore;

beforeEach(() => {
  __resetTopicLeaseStoreForTest();
  dir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-'));
  store = SqliteTopicLeaseStore.open(dir);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  __resetTopicLeaseStoreForTest();
  try { store.close(); } catch { /* already closed */ }
  rmSync(dir, { recursive: true, force: true });
});

describe('validateTopicLeaseDurationMs', () => {
  it('accepts exact min/max boundaries and values within range', () => {
    expect(TOPIC_LEASE_MIN_DURATION_MS).toBeLessThan(TOPIC_LEASE_MAX_DURATION_MS);
    expect(validateTopicLeaseDurationMs(TOPIC_LEASE_MIN_DURATION_MS)).toEqual({
      ok: true,
      durationMs: TOPIC_LEASE_MIN_DURATION_MS,
    });
    expect(validateTopicLeaseDurationMs(24 * 60 * 60 * 1000)).toEqual({
      ok: true,
      durationMs: 24 * 60 * 60 * 1000,
    });
    expect(validateTopicLeaseDurationMs(TOPIC_LEASE_MAX_DURATION_MS)).toEqual({
      ok: true,
      durationMs: TOPIC_LEASE_MAX_DURATION_MS,
    });
  });

  it.each([
    ['undefined (no expiry)', undefined, 'invalid_duration'],
    ['null', null, 'invalid_duration'],
    ['permanent string', 'permanent', 'invalid_duration'],
    ['unlimited string', 'unlimited', 'invalid_duration'],
    ['empty string', '', 'invalid_duration'],
    ['numeric string', '3600000', 'invalid_duration'],
    ['NaN', Number.NaN, 'invalid_duration'],
    ['Infinity', Number.POSITIVE_INFINITY, 'invalid_duration'],
    ['-Infinity', Number.NEGATIVE_INFINITY, 'invalid_duration'],
    ['non-integer float', TOPIC_LEASE_MIN_DURATION_MS + 0.5, 'invalid_duration'],
    ['zero', 0, 'duration_too_short'],
    ['negative', -60_000, 'duration_too_short'],
    ['below min by 1ms', TOPIC_LEASE_MIN_DURATION_MS - 1, 'duration_too_short'],
    ['above max by 1ms', TOPIC_LEASE_MAX_DURATION_MS + 1, 'duration_too_long'],
    ['one year', 365 * 24 * 60 * 60 * 1000, 'duration_too_long'],
  ])('rejects %s', (_label, raw, expectedError) => {
    const result = validateTopicLeaseDurationMs(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toBe(expectedError);
      expect(result.minDurationMs).toBe(TOPIC_LEASE_MIN_DURATION_MS);
      expect(result.maxDurationMs).toBe(TOPIC_LEASE_MAX_DURATION_MS);
    }
  });
});

describe('SqliteTopicLeaseStore', () => {
  it('supports grant, idempotent refresh upsert, list, isActive, and revoke', () => {
    const first = store.grant({
      appId: APP_A,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: 3_600_000,
      createdBy: 'ou_owner',
      now: T0,
    });
    expect(first).toEqual({
      created: true,
      refreshed: false,
      lease: {
        appId: APP_A,
        chatId: CHAT_1,
        rootId: ROOT_1,
        createdAt: T0,
        expiresAt: T0 + 3_600_000,
        createdBy: 'ou_owner',
      },
    });
    expect(store.isActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(true);
    expect(store.isActive(APP_A, CHAT_1, ROOT_1, T0 + 3_599_999)).toBe(true);
    expect(store.list(APP_A, { now: T0 })).toEqual([first.lease]);

    // Idempotent upsert extends expiry while lease is still active.
    const refreshed = store.grant({
      appId: APP_A,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: 7_200_000,
      createdBy: 'ou_owner_2',
      now: T0 + 10_000,
    });
    expect(refreshed.created).toBe(false);
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.lease.expiresAt).toBe(T0 + 10_000 + 7_200_000);
    expect(refreshed.lease.createdBy).toBe('ou_owner_2');
    expect(store.list(APP_A, { now: T0 + 10_000 })).toEqual([refreshed.lease]);

    // Revoke removes active lease; second revoke is idempotent and returns removed: false.
    expect(store.revoke(APP_A, CHAT_1, ROOT_1, T0 + 20_000)).toEqual({ removed: true });
    expect(store.isActive(APP_A, CHAT_1, ROOT_1, T0 + 20_000)).toBe(false);
    expect(store.list(APP_A, { now: T0 + 20_000 })).toEqual([]);
    expect(store.revoke(APP_A, CHAT_1, ROOT_1, T0 + 20_000)).toEqual({ removed: false });
  });

  it('strictly isolates leases across appId, chatId, and rootId', () => {
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: 3_600_000, createdBy: 'ou_a', now: T0 });
    store.grant({ appId: APP_A, chatId: CHAT_2, rootId: ROOT_2, durationMs: 7_200_000, createdBy: 'ou_a', now: T0 });
    store.grant({ appId: APP_B, chatId: CHAT_1, rootId: ROOT_1, durationMs: 3_600_000, createdBy: 'ou_b', now: T0 });

    expect(store.isActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(true);
    expect(store.isActive(APP_A, CHAT_1, ROOT_2, T0)).toBe(false);
    expect(store.isActive(APP_A, CHAT_2, ROOT_1, T0)).toBe(false);
    expect(store.isActive(APP_B, CHAT_2, ROOT_2, T0)).toBe(false);

    expect(store.list(APP_A, { now: T0 }).map(r => `${r.chatId}:${r.rootId}`)).toEqual([
      `${CHAT_1}:${ROOT_1}`,
      `${CHAT_2}:${ROOT_2}`,
    ]);
    expect(store.list(APP_A, { chatId: CHAT_1, now: T0 }).map(r => r.rootId)).toEqual([ROOT_1]);
    expect(store.list(APP_B, { now: T0 }).map(r => `${r.chatId}:${r.rootId}`)).toEqual([`${CHAT_1}:${ROOT_1}`]);
  });

  it('treats leases as lazily expired at exact expiresAt boundary before sweep runs', () => {
    const duration = TOPIC_LEASE_MIN_DURATION_MS;
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: duration, createdBy: 'ou_a', now: T0 });
    const expiry = T0 + duration;

    expect(store.isActive(APP_A, CHAT_1, ROOT_1, expiry - 1)).toBe(true);
    expect(store.isActive(APP_A, CHAT_1, ROOT_1, expiry)).toBe(false);
    expect(store.isActive(APP_A, CHAT_1, ROOT_1, expiry + 1)).toBe(false);
    expect(store.list(APP_A, { now: expiry })).toEqual([]);

    // Re-granting over an expired unswept row reports created: true (not refreshed).
    const regranted = store.grant({
      appId: APP_A,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: duration,
      createdBy: 'ou_a',
      now: expiry,
    });
    expect(regranted.created).toBe(true);
    expect(regranted.refreshed).toBe(false);

    // Revoking an expired unswept row removes the stale row and reports removed: false.
    const secondExpiry = expiry + duration;
    expect(store.revoke(APP_A, CHAT_1, ROOT_1, secondExpiry)).toEqual({ removed: false });
    expect(store.sweepExpired(secondExpiry + 10_000)).toBe(0);
  });

  it('sweeps only expired rows and supports periodic sweep timer teardown', () => {
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: 60_000, createdBy: 'ou_a', now: T0 });
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_2, durationMs: 300_000, createdBy: 'ou_a', now: T0 });

    expect(store.sweepExpired(T0 + 59_999)).toBe(0);
    expect(store.sweepExpired(T0 + 60_000)).toBe(1);
    expect(store.list(APP_A, { now: T0 + 60_000 }).map(r => r.rootId)).toEqual([ROOT_2]);

    // Periodic timer sweep with fake timers.
    vi.useFakeTimers();
    let clock = T0 + 60_000;
    const stop = store.startSweepTimer(1_000, () => clock);

    clock = T0 + 300_000;
    vi.advanceTimersByTime(1_000);
    expect(store.list(APP_A, { now: T0 })).toEqual([]); // row physically deleted even queried with old now

    // After stop(), timer no longer deletes newly inserted expired rows.
    stop();
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: 60_000, createdBy: 'ou_a', now: T0 + 400_000 });
    clock = T0 + 500_000;
    vi.advanceTimersByTime(5_000);
    expect(store.sweepExpired(T0 + 500_000)).toBe(1);
  });

  it('rejects invalid inputs directly at store level and enforces SQLite CHECK constraints', () => {
    expect(() => store.grant({
      appId: APP_A, chatId: CHAT_1, rootId: ROOT_1,
      durationMs: TOPIC_LEASE_MAX_DURATION_MS + 1, createdBy: 'ou_a', now: T0,
    })).toThrow(TopicLeaseValidationError);
    expect(() => store.grant({
      appId: APP_A, chatId: CHAT_1, rootId: ROOT_1,
      durationMs: TOPIC_LEASE_MIN_DURATION_MS - 1, createdBy: 'ou_a', now: T0,
    })).toThrow(TopicLeaseValidationError);
    expect(() => store.grant({
      appId: APP_A, chatId: 'bad_chat', rootId: ROOT_1,
      durationMs: 60_000, createdBy: 'ou_a', now: T0,
    })).toThrow(TopicLeaseValidationError);
    expect(() => store.grant({
      appId: APP_A, chatId: CHAT_1, rootId: 'bad_root',
      durationMs: 60_000, createdBy: 'ou_a', now: T0,
    })).toThrow(TopicLeaseValidationError);

    // Defense in depth: SQLite table CHECK prevents permanent / out-of-range rows even via raw SQL.
    const raw = openDatabaseSyncOrThrow(grantStateDbPath(dir));
    try {
      expect(() => raw.prepare(
        'INSERT INTO topic_leases (app_id, chat_id, root_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(APP_A, CHAT_1, ROOT_1, T0 + TOPIC_LEASE_MAX_DURATION_MS + 1, 'raw', T0)).toThrow();
      expect(() => raw.prepare(
        'INSERT INTO topic_leases (app_id, chat_id, root_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(APP_A, CHAT_1, ROOT_1, T0 + TOPIC_LEASE_MIN_DURATION_MS - 1, 'raw', T0)).toThrow();
      expect(() => raw.prepare(
        'INSERT INTO topic_leases (app_id, chat_id, root_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(APP_A, CHAT_1, ROOT_1, null, 'raw', T0)).toThrow();
    } finally {
      raw.close();
    }
  });

  it('coexists cleanly with SqliteGrantStateStore on grants.sqlite in both open orders without bumping user_version', () => {
    // Order 1: topic lease store already opened `dir`; grant state store opens second.
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: 3_600_000, createdBy: 'ou_a', now: T0 });
    const grantStore1 = SqliteGrantStateStore.open(dir);
    try {
      grantStore1.transact(APP_A, tx => ({ write: tx.chatAdd(CHAT_1, 'ou_guest'), result: null }));
      expect(grantStore1.loadState(APP_A)).toEqual({ chatGrants: { [CHAT_1]: ['ou_guest'] } });
      expect(store.isActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(true);
    } finally {
      grantStore1.close();
    }

    // Order 2: grant state store opens fresh dir first, then topic lease store opens second.
    const dir2 = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-order2-'));
    try {
      const grantStore2 = SqliteGrantStateStore.open(dir2);
      let versionBefore: number;
      const raw1 = openDatabaseSyncOrThrow(grantStateDbPath(dir2));
      try {
        versionBefore = Number((raw1.prepare('PRAGMA user_version').get() as { user_version: unknown }).user_version);
      } finally {
        raw1.close();
      }
      const leaseStore2 = SqliteTopicLeaseStore.open(dir2);
      try {
        leaseStore2.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: 3_600_000, createdBy: 'ou_a', now: T0 });
        grantStore2.transact(APP_A, tx => ({ write: tx.chatAdd(CHAT_1, 'ou_guest'), result: null }));
        expect(grantStore2.loadState(APP_A)).toEqual({ chatGrants: { [CHAT_1]: ['ou_guest'] } });
        expect(leaseStore2.isActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(true);

        const raw2 = openDatabaseSyncOrThrow(grantStateDbPath(dir2));
        try {
          const versionAfter = Number((raw2.prepare('PRAGMA user_version').get() as { user_version: unknown }).user_version);
          expect(versionAfter).toBe(versionBefore);
        } finally {
          raw2.close();
        }
      } finally {
        leaseStore2.close();
        grantStore2.close();
      }
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('daemon singleton fails closed before init and after close, and sweeps expired rows on init', () => {
    expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(false);
    expect(applyTopicLeaseRequest({
      operation: 'list',
      receiverLarkAppId: APP_A,
    })).toMatchObject({ ok: false, status: 503, error: 'topic_lease_store_unavailable' });

    // Seed one expired and one live lease before daemon init.
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_1, durationMs: 60_000, createdBy: 'ou_a', now: T0 });
    store.grant({ appId: APP_A, chatId: CHAT_1, rootId: ROOT_2, durationMs: 3_600_000, createdBy: 'ou_a', now: T0 });

    const nowAtInit = T0 + 120_000;
    initTopicLeaseStoreForDaemon({ dataDir: dir, nowFn: () => nowAtInit });
    expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, nowAtInit)).toBe(false);
    expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_2, nowAtInit)).toBe(true);
    // Expired row was swept at startup.
    expect(store.list(APP_A, { now: T0 }).map(r => r.rootId)).toEqual([ROOT_2]);

    closeTopicLeaseStore();
    expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_2, nowAtInit)).toBe(false);
  });

  it('explicitly disables topic_leases in BOTMUX_COORDINATION_MODE=primary across failover, peer revoke, and failback', () => {
    const prevMode = process.env.BOTMUX_COORDINATION_MODE;
    const replicaADir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-replica-a-'));
    const replicaBDir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-replica-b-'));
    try {
      // Seed replica A's local grants.sqlite while in standalone mode to simulate
      // a pre-existing local lease before switching to primary multi-replica mode.
      delete process.env.BOTMUX_COORDINATION_MODE;
      const standaloneA = initTopicLeaseStoreForDaemon({ dataDir: replicaADir, nowFn: () => T0 });
      expect(standaloneA).not.toBeNull();
      standaloneA!.grant({
        appId: APP_A,
        chatId: CHAT_1,
        rootId: ROOT_1,
        durationMs: 60_000,
        createdBy: 'ou_owner',
        now: T0,
      });
      expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0 + 1_000)).toBe(true);
      closeTopicLeaseStore();

      // Switch to primary mode: replica A refuses to open local grants.sqlite,
      // fails closed on lookup, and rejects all mutations/list with 501.
      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      expect(initTopicLeaseStoreForDaemon({ dataDir: replicaADir, nowFn: () => T0 + 2_000 })).toBeNull();
      expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0 + 2_000)).toBe(false);
      for (const op of ['grant', 'revoke', 'list'] as const) {
        const res = applyTopicLeaseRequest({
          operation: op,
          receiverLarkAppId: APP_A,
          chatId: CHAT_1,
          rootId: ROOT_1,
          durationMs: 60_000,
        });
        expect(res, `replica A ${op}`).toMatchObject({
          ok: false,
          status: 501,
          error: 'unsupported_in_primary_mode',
        });
      }
      // Even if a caller passes an explicit store handle, primary mode refuses to mutate it.
      expect(applyTopicLeaseRequest({
        operation: 'grant',
        receiverLarkAppId: APP_A,
        chatId: CHAT_1,
        rootId: ROOT_2,
        durationMs: 60_000,
      }, { store, now: () => T0 + 2_000 })).toMatchObject({
        ok: false,
        status: 501,
        error: 'unsupported_in_primary_mode',
      });
      expect(store.isActive(APP_A, CHAT_1, ROOT_2, T0 + 2_000)).toBe(false);

      // Failover to replica B: does not create replica-local grants.sqlite,
      // lookup fails closed, and peer revoke returns explicit 501.
      expect(initTopicLeaseStoreForDaemon({ dataDir: replicaBDir, nowFn: () => T0 + 5_000 })).toBeNull();
      expect(existsSync(grantStateDbPath(replicaBDir))).toBe(false);
      expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0 + 5_000)).toBe(false);
      expect(applyTopicLeaseRequest({
        operation: 'revoke',
        receiverLarkAppId: APP_A,
        chatId: CHAT_1,
        rootId: ROOT_1,
      })).toMatchObject({
        ok: false,
        status: 501,
        error: 'unsupported_in_primary_mode',
      });
      expect(existsSync(grantStateDbPath(replicaBDir))).toBe(false);

      // Fail back to replica A before T0 + 60_000: previously seeded local row
      // must NEVER resurrect under primary mode.
      expect(initTopicLeaseStoreForDaemon({ dataDir: replicaADir, nowFn: () => T0 + 10_000 })).toBeNull();
      expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0 + 10_000)).toBe(false);

      // Default standalone modes (unset / disabled / shadow) remain fully operational.
      for (const mode of [undefined, 'disabled', 'shadow'] as const) {
        if (mode === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
        else process.env.BOTMUX_COORDINATION_MODE = mode;
        const opened = initTopicLeaseStoreForDaemon({ dataDir: replicaBDir, nowFn: () => T0 + 15_000 });
        expect(opened, `mode=${String(mode)}`).not.toBeNull();
        const granted = applyTopicLeaseRequest({
          operation: 'grant',
          receiverLarkAppId: APP_A,
          chatId: CHAT_1,
          rootId: ROOT_2,
          durationMs: 60_000,
        }, { now: () => T0 + 15_000 });
        expect(granted, `mode=${String(mode)}`).toMatchObject({ ok: true, operation: 'grant' });
        expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_2, T0 + 15_000)).toBe(true);
        closeTopicLeaseStore();
      }
    } finally {
      closeTopicLeaseStore();
      if (prevMode === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
      else process.env.BOTMUX_COORDINATION_MODE = prevMode;
      rmSync(replicaADir, { recursive: true, force: true });
      rmSync(replicaBDir, { recursive: true, force: true });
    }
  });
});

describe('topic lease arbitration and primary coordination boundaries', () => {
  it('combines mention policy with only the exact root lease and preserves unknown reads', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    expect(readTopicLeaseActivity(APP_A, CHAT_1, ROOT_1, T0)).toBe('unknown');
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_A, CHAT_1, ROOT_1)).toBe('unknown');

    const singleton = initTopicLeaseStoreForDaemon({ dataDir: dir, nowFn: () => T0 })!;
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_A, CHAT_1, ROOT_1)).toBe(false);
    expect(resolveMentionlessAnswerWithTopicLease(true, APP_A, CHAT_1, ROOT_1)).toBe(true);
    expect(resolveMentionlessAnswerWithTopicLease('unknown', APP_A, CHAT_1, ROOT_1)).toBe('unknown');

    singleton.grant({
      appId: APP_A, chatId: CHAT_1, rootId: ROOT_1,
      durationMs: 3_600_000, createdBy: 'ou_a', now: T0,
    });
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_A, CHAT_1, ROOT_1)).toBe(true);
    expect(readTopicLeaseRootActivity(CHAT_1, ROOT_1, T0)).toBe('active');
    expect(readTopicLeaseRootActivity(CHAT_1, ROOT_2, T0)).toBe('inactive');
    expect(readTopicLeaseRootActivity(CHAT_2, ROOT_1, T0)).toBe('inactive');
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_A, CHAT_1, ROOT_2)).toBe(false);
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_A, CHAT_2, ROOT_1)).toBe(false);
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_B, CHAT_1, ROOT_1)).toBe(false);
    expect(resolveMentionlessAnswerWithTopicLease('unknown', APP_A, CHAT_1, ROOT_2)).toBe('unknown');
  });

  it('fails closed in primary mode, returns 501, and never creates a replica-local database', () => {
    const singleton = initTopicLeaseStoreForDaemon({ dataDir: dir, nowFn: () => T0 })!;
    singleton.grant({
      appId: APP_A, chatId: CHAT_1, rootId: ROOT_1,
      durationMs: 60_000, createdBy: 'ou_a', now: T0,
    });
    expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(true);

    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    expect(readTopicLeaseActivity(APP_A, CHAT_1, ROOT_1, T0)).toBe('inactive');
    expect(isTopicLeaseActive(APP_A, CHAT_1, ROOT_1, T0)).toBe(false);
    expect(readTopicLeaseRootActivity(CHAT_1, ROOT_1, T0)).toBe('inactive');
    expect(resolveMentionlessAnswerWithTopicLease(false, APP_A, CHAT_1, ROOT_1)).toBe(false);
    expect(applyTopicLeaseRequest({
      operation: 'revoke', receiverLarkAppId: APP_A, chatId: CHAT_1, rootId: ROOT_1,
    })).toMatchObject({ ok: false, status: 501, error: 'unsupported_in_primary_mode' });

    const replicaDir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-primary-'));
    try {
      expect(initTopicLeaseStoreForDaemon({ dataDir: replicaDir, nowFn: () => T0 })).toBeNull();
      expect(existsSync(grantStateDbPath(replicaDir))).toBe(false);
    } finally {
      rmSync(replicaDir, { recursive: true, force: true });
    }
  });
});

describe('topic lease message claims', () => {
  it('atomically elects one cross-connection winner and permits a new claim only after expiry', () => {
    const second = SqliteTopicLeaseStore.open(dir);
    const messageId = 'om_claimed_message_1';
    const expiry = T0 + TOPIC_LEASE_MESSAGE_CLAIM_TTL_MS;
    try {
      expect(store.claimMessage(APP_A, CHAT_1, ROOT_1, messageId, T0)).toBe(true);
      expect(second.claimMessage(APP_B, CHAT_1, ROOT_1, messageId, T0)).toBe(false);
      expect(second.hasMessageClaim(messageId, expiry - 1)).toBe(true);
      expect(second.hasMessageClaim(messageId, expiry)).toBe(false);

      // An expired row can be replaced atomically by a new winner, even before sweep.
      expect(second.claimMessage(APP_B, CHAT_1, ROOT_1, messageId, expiry)).toBe(true);
      expect(store.claimMessage(APP_A, CHAT_1, ROOT_1, messageId, expiry)).toBe(false);
      expect(store.sweepExpired(expiry + TOPIC_LEASE_MESSAGE_CLAIM_TTL_MS)).toBe(0);
      expect(store.hasMessageClaim(messageId, expiry + TOPIC_LEASE_MESSAGE_CLAIM_TTL_MS)).toBe(false);
    } finally {
      second.close();
    }
  });

  it('keeps claim reads and writes distinguishable from an unavailable legacy store', () => {
    const singleton = initTopicLeaseStoreForDaemon({ dataDir: dir, nowFn: () => T0 })!;
    const messageId = 'om_claimed_message_2';
    expect(claimTopicLeaseMessage(APP_A, CHAT_1, ROOT_1, messageId, T0)).toBe('claimed');
    expect(readTopicLeaseMessageClaim(messageId, T0)).toBe('claimed');
    expect(claimTopicLeaseMessage(APP_B, CHAT_1, ROOT_1, messageId, T0)).toBe('already_claimed');

    // Simulate one daemon losing its SQLite connection while peers stay healthy.
    singleton.close();
    expect(readTopicLeaseMessageClaim(messageId, T0)).toBe('unknown');
    expect(claimTopicLeaseMessage(APP_A, CHAT_1, ROOT_1, 'om_other_message', T0)).toBe('unknown');
  });
});
