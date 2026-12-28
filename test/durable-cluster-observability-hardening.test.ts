import { describe, expect, it } from 'vitest';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationQueueStats,
  DurableCoordinationStore,
  DurableSessionRecord,
} from '../src/services/durable-coordination.js';
import {
  classifyScheduleFireClaim,
  CLUSTER_OBSERVABILITY_MAX_PAGES_LIMIT,
  collectClusterOverview,
  createReplicaReadinessProbe,
  formatClusterMetricsPrometheus,
  listClusterScheduleClaims,
  redactObservabilityDiagnostic,
  summarizeDurableCoordinationQueues,
  summarizeDurableScheduleClaims,
  summarizeDurableSessions,
  validateObservabilitySegment,
  type ClusterObservabilityOverview,
} from '../src/services/durable-cluster-observability.js';
import { durableReplicaBotNodeKey, durableReplicaControlKey } from '../src/services/durable-replica-pool.js';
import { durableScheduleFireKey, type DurableScheduleFireRecord } from '../src/services/durable-schedule-coordinator.js';
import { durablePrimarySessionProjection } from '../src/services/durable-session-primary.js';
import { DURABLE_SESSION_GC_STATE_KEY } from '../src/services/durable-session-retention.js';
import { durableSessionShadowProjection } from '../src/services/durable-session-shadow.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import type { Session } from '../src/types.js';

const MAX_SAFE_TIMER_MS = 2_147_483_647;

function makeSession(overrides: Partial<Session> & { sessionId: string; larkAppId: string }): Session {
  return {
    chatId: `oc_${overrides.sessionId}`,
    rootMessageId: `om_root_${overrides.sessionId}`,
    title: 'session title',
    status: 'active',
    cliId: 'claude',
    workingDir: '/tmp/workspace',
    createdAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  } as Session;
}

function makeScheduleRecord(overrides: Partial<DurableScheduleFireRecord> & {
  larkAppId: string;
  taskId: string;
  occurrenceKey: string;
}): DurableScheduleFireRecord {
  return {
    version: 1,
    type: 'botmux.schedule-fire',
    ownerReplicaId: 'pod-a',
    runId: `run-${overrides.taskId}-${overrides.occurrenceKey}`,
    claimedAt: 10_000,
    expiresAt: 100_000,
    ...overrides,
  };
}

function makeControlRecord(replicaId: string, mode: 'serving' | 'draining', generation = 1): DurableAuxiliaryStateRecord {
  return {
    stateKey: durableReplicaControlKey(replicaId),
    revision: generation,
    updatedAt: 10_000,
    value: {
      version: 1,
      type: 'botmux.replica-pool.control',
      replicaId,
      mode,
      generation,
      requestedAt: 10_000,
      requestedBy: 'operator',
    },
  };
}

function makeMinimalOverview(overrides: Partial<ClusterObservabilityOverview> = {}): ClusterObservabilityOverview {
  return {
    observedAt: 100_000,
    coordinationMode: 'primary',
    localReplicaId: 'pod-local',
    scope: { kind: 'cluster' },
    replicas: {
      observedAt: 100_000,
      replicas: [],
      summary: {
        total: 0,
        online: 0,
        serving: 0,
        draining: 0,
        drained: 0,
        offline: 0,
        totalActiveSessions: 0,
        totalActiveTurns: 0,
      },
      quarantinedCount: 2,
    },
    resources: { onlineReplicas: 0, reportingCpuReplicas: 0, reportingMemoryReplicas: 0 },
    sessions: {
      supported: true,
      total: 3,
      active: 2,
      closed: 1,
      quarantined: 4,
      byApp: [],
      truncated: false,
    },
    schedules: {
      supported: true,
      liveFenceClaims: 1,
      settledRetainedClaims: 0,
      reclaimableClaims: 0,
      gcEligibleClaims: 0,
      quarantined: 5,
      byReplica: [],
      byApp: [],
      recentClaims: [],
      truncated: false,
    },
    degradedSections: [],
    ...overrides,
  };
}

function makeEmptyQueueStats(sampledAt = 100_000): DurableCoordinationQueueStats {
  return {
    sampledAt,
    inbox: { queued: 0, claimed: 0, expiredClaims: 0, completed: 0 },
    outbox: {
      pending: 0,
      reserved: 0,
      attempting: 0,
      ambiguous: 0,
      delivered: 0,
      expiredReserved: 0,
      expiredAttempting: 0,
    },
    controlOperations: { pending: 0, attempting: 0, ambiguous: 0, completed: 0 },
  };
}

describe('durable-cluster-observability hardening', () => {
  describe('1. readiness probe concurrency, generation fencing, shutdown, and clock safety', () => {
    it('fences stale in-flight probe results after invalidate() so old serving probes never poison fresh draining cache', async () => {
      let now = 10_000;
      let calls = 0;
      let resolveFirst!: (rec: DurableAuxiliaryStateRecord | undefined) => void;
      let resolveSecond!: (rec: DurableAuxiliaryStateRecord | undefined) => void;

      const probe = createReplicaReadinessProbe({
        coordinationMode: 'primary',
        replicaId: 'pod-race',
        cacheTtlMs: 5_000,
        probeTimeoutMs: 2_000,
        now: () => now,
        isShuttingDown: () => false,
        store: {
          readAuxiliaryState: () => {
            calls += 1;
            if (calls === 1) {
              return new Promise(resolve => { resolveFirst = resolve; });
            }
            if (calls === 2) {
              return new Promise(resolve => { resolveSecond = resolve; });
            }
            return Promise.resolve(makeControlRecord('pod-race', 'draining', 2));
          },
        },
      });

      // Launch check #1 (in-flight, will eventually return serving).
      const p1 = probe.check();
      expect(calls).toBe(1);

      // Operator triggers draining and invalidates while #1 is still in-flight.
      probe.invalidate();

      // Check #2 MUST NOT attach to stale in-flight #1; it starts a fresh read.
      const p2 = probe.check();
      expect(calls).toBe(2);

      // Check #2 finishes first with draining and caches it.
      resolveSecond(makeControlRecord('pod-race', 'draining', 1));
      expect(await p2).toEqual({ ready: false, mode: 'primary', status: 'draining' });

      // Stale check #1 finishes later with serving (no control record).
      resolveFirst(undefined);
      await p1;

      // Subsequent check within TTL must still serve the fresh draining cache, never overwritten by stale #1.
      now = 11_000;
      expect(await probe.check()).toEqual({ ready: false, mode: 'primary', status: 'draining' });
      expect(calls).toBe(2);
    });

    it('drops stale in-flight probe result when invalidate() happens before stale probe completes with no overlapping second probe', async () => {
      let now = 20_000;
      let calls = 0;
      let resolveFirst!: (rec: DurableAuxiliaryStateRecord | undefined) => void;

      const probe = createReplicaReadinessProbe({
        coordinationMode: 'primary',
        replicaId: 'pod-inv-seq',
        cacheTtlMs: 5_000,
        probeTimeoutMs: 2_000,
        now: () => now,
        isShuttingDown: () => false,
        store: {
          readAuxiliaryState: () => {
            calls += 1;
            if (calls === 1) {
              return new Promise(resolve => { resolveFirst = resolve; });
            }
            return Promise.resolve(makeControlRecord('pod-inv-seq', 'draining', 1));
          },
        },
      });

      const p1 = probe.check();
      probe.invalidate();
      resolveFirst(undefined);
      await p1;

      // Because #1 was invalidated before completion, cache must remain empty and next check re-probes.
      const res2 = await probe.check();
      expect(calls).toBe(2);
      expect(res2).toEqual({ ready: false, mode: 'primary', status: 'draining' });
    });

    it('never caches an in-flight serving result if shutdown starts before the probe settles', async () => {
      let now = 30_000;
      let shuttingDown = false;
      let calls = 0;
      let resolveFirst!: (rec: DurableAuxiliaryStateRecord | undefined) => void;

      const probe = createReplicaReadinessProbe({
        coordinationMode: 'primary',
        replicaId: 'pod-sd',
        cacheTtlMs: 5_000,
        probeTimeoutMs: 2_000,
        now: () => now,
        isShuttingDown: () => shuttingDown,
        store: {
          readAuxiliaryState: () => {
            calls += 1;
            if (calls === 1) {
              return new Promise(resolve => { resolveFirst = resolve; });
            }
            return Promise.resolve(makeControlRecord('pod-sd', 'draining', 1));
          },
        },
      });

      const p1 = probe.check();
      shuttingDown = true;
      resolveFirst(undefined);
      expect(await p1).toEqual({ ready: false, mode: 'primary', status: 'shutting_down' });

      // Even if shutdown flag is cleared immediately within TTL, cache was never poisoned with serving.
      shuttingDown = false;
      const res2 = await probe.check();
      expect(calls).toBe(2);
      expect(res2).toEqual({ ready: false, mode: 'primary', status: 'draining' });
    });

    it('invalidates warm cache on NTP backward clock rollback instead of pinning stale status', async () => {
      let now = 100_000;
      let calls = 0;
      let draining = false;

      const probe = createReplicaReadinessProbe({
        coordinationMode: 'primary',
        replicaId: 'pod-ntp',
        cacheTtlMs: 2_000,
        probeTimeoutMs: 1_000,
        now: () => now,
        isShuttingDown: () => false,
        store: {
          readAuxiliaryState: async () => {
            calls += 1;
            return draining ? makeControlRecord('pod-ntp', 'draining', 1) : undefined;
          },
        },
      });

      expect(await probe.check()).toEqual({ ready: true, mode: 'primary', status: 'serving' });
      expect(calls).toBe(1);

      // Normal forward progression within [cachedAt, expiresAt) hits cache.
      now = 101_000;
      draining = true;
      expect(await probe.check()).toEqual({ ready: true, mode: 'primary', status: 'serving' });
      expect(calls).toBe(1);

      // Clock jumps backward below cachedAt (NTP step back): must miss cache and re-probe!
      now = 90_000;
      expect(await probe.check()).toEqual({ ready: false, mode: 'primary', status: 'draining' });
      expect(calls).toBe(2);
    });

    it('rejects probeTimeoutMs exceeding 32-bit safe timer ceiling or non-integer values', () => {
      const base = {
        coordinationMode: 'primary' as const,
        replicaId: 'pod-timer',
        isShuttingDown: () => false,
      };
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_SAFE_TIMER_MS + 1, Number.MAX_SAFE_INTEGER]) {
        expect(() => createReplicaReadinessProbe({ ...base, probeTimeoutMs: bad })).toThrow(/probeTimeoutMs/);
      }
      expect(() => createReplicaReadinessProbe({ ...base, probeTimeoutMs: MAX_SAFE_TIMER_MS })).not.toThrow();
    });
  });

  describe('2. credential redaction, log injection neutralization, and strict sanitizeSectionError', () => {
    it('redacts URL credentials, auth headers, secret key-values, token prefixes, control chars, and truncates diagnostics', () => {
      const input = [
        'connect failed postgres://admin:s3cr3t_pw@db.internal:5432/prod',
        'redis://:redis_secret@10.0.0.8:6379/0',
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload1234.sig567890',
        'Basic dXNlcjpwYXNzd29yZA==',
        'password=hunter2&api_key=k_secret_999',
        '{"client_secret": "top secret val", "token": "tok_abc"}',
        'keys sk-proj-abc123456 ghp_1234567890abcdef glpat-secret12345 xoxb-12345-67890-xyz AKIAIOSFODNN7EXAMPLE',
        '\x1b[31mRED\x1b[0m\r\nFAKE_LOG_LINE\x00\x07',
      ].join(' ');

      const out = redactObservabilityDiagnostic(input, 600);
      expect(out).not.toMatch(/[\r\n\x00-\x1f\x7f-\x9f]/);
      expect(out).not.toContain('s3cr3t_pw');
      expect(out).not.toContain('redis_secret');
      expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(out).not.toContain('dXNlcjpwYXNzd29yZA==');
      expect(out).not.toContain('hunter2');
      expect(out).not.toContain('k_secret_999');
      expect(out).not.toContain('top secret val');
      expect(out).not.toContain('tok_abc');
      expect(out).not.toContain('sk-proj-abc123456');
      expect(out).not.toContain('ghp_1234567890abcdef');
      expect(out).not.toContain('glpat-secret12345');
      expect(out).not.toContain('xoxb-12345-67890-xyz');
      expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(out).toContain('postgres://[REDACTED]@db.internal:5432/prod');
      expect(out).toContain('[REDACTED]');

      // Default maxLen (240) truncates oversized diagnostic cleanly.
      const longOut = redactObservabilityDiagnostic(`prefix ${'a'.repeat(500)}`);
      expect(longOut.length).toBeLessThanOrEqual(240);
      expect(longOut.endsWith('...')).toBe(true);
    });

    it('redacts underscore token prefixes, malformed quotes, Digest parameters, and long userinfo', () => {
      const skLive = 'sk_live_51ABCDEFGHIJKLMN0123456789';
      const skTest = 'sk_test_51ABCDEFGHIJKLMN0123456789';
      const bmxToken = 'bmx_tok_abcdef0123456789_secretvalue123';
      const jsonSecret = 'escaped_json_secret_123456';
      const digestResponse = 'digest-response-secret-123456';
      const digestNonce = 'digest-nonce-secret-123456';
      const digestCnonce = 'digest-cnonce-secret-123456';
      const digestRealm = 'digest-realm-value-123456';
      const digestOpaque = 'digest-opaque-value-123456';
      const unclosedSuffix = 'almost_the_whole_secret';

      const cases = [
        `provider rejected ${skLive}`,
        `provider rejected ${skTest}`,
        `provider rejected ${bmxToken}`,
        `{"token":"a\\"${jsonSecret}"}`,
        `password="a ${unclosedSuffix}`,
        `password="a\\"${unclosedSuffix}`,
        `Authorization: Bearer "a ${unclosedSuffix}`,
        `Authorization: Digest username="alice", response="${digestResponse}", nonce="${digestNonce}", cnonce="${digestCnonce}"`,
        `Authorization: Digest response="${digestResponse}"; nonce="${digestNonce}"; cnonce="${digestCnonce}"`,
        `Authorization: Digest realm="${digestRealm}", username*=UTF-8''alice, opaque="${digestOpaque}", response="${digestResponse}"`,
      ];
      for (const input of cases) {
        const out = redactObservabilityDiagnostic(input, 2_000);
        expect(out).not.toContain(skLive);
        expect(out).not.toContain(skTest);
        expect(out).not.toContain(bmxToken);
        expect(out).not.toContain(jsonSecret);
        expect(out).not.toContain(digestResponse);
        expect(out).not.toContain(digestNonce);
        expect(out).not.toContain(digestCnonce);
        expect(out).not.toContain(digestRealm);
        expect(out).not.toContain(digestOpaque);
        expect(out).not.toContain(unclosedSuffix);
        expect(out).not.toMatch(/[\r\n\x00-\x1f\x7f-\x9f]/);
        expect(out).toContain('[REDACTED]');
      }

      for (const quote of ['"', "'"]) {
        for (const delimiter of ['&', ';', '}', ']']) {
          const delimiterSecret = `delimiter_secret_${quote === '"' ? 'double' : 'single'}_${delimiter}`;
          const input = `password=${quote}a${delimiter}${delimiterSecret}`;
          const out = redactObservabilityDiagnostic(input, 2_000);
          expect(out, `quote=${quote} delimiter=${delimiter}`).not.toContain(delimiterSecret);
          expect(out).toContain('[REDACTED]');
        }
      }

      const longPassword = 'p'.repeat(600);
      const longUserinfo = `postgres://user:${longPassword}@db.internal:5432/db`;
      const longOut = redactObservabilityDiagnostic(longUserinfo, 800);
      expect(longOut).not.toContain('p'.repeat(100));
      expect(longOut).toContain('postgres://[REDACTED]@db.internal:5432/db');
      expect(longOut.length).toBeLessThanOrEqual(800);

      // Default raw-input truncation can cut before the userinfo '@'; fail closed.
      const truncatedOut = redactObservabilityDiagnostic(
        `postgres://user:${'p'.repeat(5_000)}@db.internal:5432/db`,
      );
      expect(truncatedOut).not.toContain('p'.repeat(200));
      expect(truncatedOut).toContain('[REDACTED]');
      expect(truncatedOut.length).toBeLessThanOrEqual(240);
    });

    it('redacts readiness probe and replica quarantine warnings before invoking onWarn', async () => {
      const probeWarns: string[] = [];
      const probe = createReplicaReadinessProbe({
        coordinationMode: 'primary',
        replicaId: 'pod-warn',
        isShuttingDown: () => false,
        cacheTtlMs: 0,
        onWarn: msg => probeWarns.push(msg),
        store: {
          readAuxiliaryState: async () => {
            throw new Error(
              'dial postgres://root:my_db_pass@10.0.0.1:5432/bm\r\nAuthorization: Bearer super_secret_tok ghp_abcdef1234567890',
            );
          },
        },
      });
      expect(await probe.check()).toEqual({ ready: false, mode: 'primary', status: 'unavailable' });
      expect(probeWarns).toHaveLength(1);
      expect(probeWarns[0]).not.toMatch(/[\r\n]/);
      expect(probeWarns[0]).not.toContain('my_db_pass');
      expect(probeWarns[0]).not.toContain('super_secret_tok');
      expect(probeWarns[0]).not.toContain('ghp_abcdef1234567890');
      expect(probeWarns[0]).toContain('[REDACTED]');

      // Quarantine warning inside collectClusterOverview also passes through redaction & control-char stripping.
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 50_000 });
      const badKey = `${durableReplicaBotNodeKey('pod-q', 'cli_app_a')}`;
      const lease = await store.acquireSessionLease({ sessionKey: badKey, ownerId: 'seed', leaseDurationMs: 10_000 });
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      await store.writeAuxiliaryState({
        lease: lease.lease,
        expectedRevision: null,
        value: {
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'pod-q\r\nFAKE_WARN sk-live-secret999',
        },
      });
      await store.releaseSessionLease(lease.lease);

      const overviewWarns: string[] = [];
      await collectClusterOverview({
        coordinationMode: 'primary',
        localReplicaId: 'pod-local',
        store,
        localFallback: { localReplicaId: 'pod-local', startedAt: 1_000, listLocalBots: () => [] },
        now: () => 50_000,
        onWarn: msg => overviewWarns.push(msg),
      });
      expect(overviewWarns.length).toBeGreaterThan(0);
      for (const warn of overviewWarns) {
        expect(warn).not.toMatch(/[\r\n\x00-\x1f]/);
        expect(warn).not.toContain('sk-live-secret999');
        expect(warn.length).toBeLessThanOrEqual(240);
      }
      await store.close();
    });

    it('redacts underscore keys, escaped JSON strings, Digest parameters, and long userinfo at the readiness sink', async () => {
      const skLive = 'sk_live_51ABCDEFGHIJKLMN0123456789';
      const jsonSecret = 'readiness_json_secret_123456';
      const digestResponse = 'readiness_digest_response_123456';
      const digestNonce = 'readiness_digest_nonce_123456';
      const digestCnonce = 'readiness_digest_cnonce_123456';
      const longPassword = 'p'.repeat(600);
      const warnings: string[] = [];
      const probe = createReplicaReadinessProbe({
        coordinationMode: 'primary',
        replicaId: 'pod-redact',
        isShuttingDown: () => false,
        cacheTtlMs: 0,
        onWarn: message => warnings.push(message),
        store: {
          readAuxiliaryState: async () => {
            throw new Error(
              `provider rejected ${skLive} {"token":"a\\"${jsonSecret}"} `
              + `Authorization: Digest username="alice", response="${digestResponse}", `
              + `nonce="${digestNonce}", cnonce="${digestCnonce}" `
              + `postgres://user:${longPassword}@db.internal:5432/db`,
            );
          },
        },
      });

      await expect(probe.check()).resolves.toMatchObject({ status: 'unavailable' });
      expect(warnings).toHaveLength(1);
      const warning = warnings[0]!;
      expect(warning).not.toContain(skLive);
      expect(warning).not.toContain(jsonSecret);
      expect(warning).not.toContain(digestResponse);
      expect(warning).not.toContain(digestNonce);
      expect(warning).not.toContain(digestCnonce);
      expect(warning).not.toContain('p'.repeat(100));
      expect(warning).not.toMatch(/[\r\n\x00-\x1f\x7f-\x9f]/);
      expect(warning).toContain('[REDACTED]');
      expect(warning.length).toBeLessThanOrEqual(240);
    });

    it('tightens sanitizeSectionError to strict error codes and blocks sensitive or punctuated strings', async () => {
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 50_000 });
      const runWithSessionError = async (message: string) => {
        const broken = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
          listSessions: async () => { throw new Error(message); },
        }) as DurableCoordinationStore;
        const ov = await collectClusterOverview({
          coordinationMode: 'primary',
          localReplicaId: 'pod-err',
          store: broken,
          localFallback: { localReplicaId: 'pod-err', startedAt: 1_000, listLocalBots: () => [] },
          now: () => 50_000,
        });
        return ov.degradedSections.find(s => s.section === 'sessions')?.error;
      };

      // Legitimate strict lowercase and uppercase error codes pass through.
      expect(await runWithSessionError('sessions_timeout')).toBe('sessions_timeout');
      expect(await runWithSessionError('SQLITE_BUSY')).toBe('SQLITE_BUSY');
      expect(await runWithSessionError('ECONNREFUSED')).toBe('ECONNREFUSED');

      // Punctuated (: / -), mixed-case, oversized, and sensitive/token-prefix identifiers fall back.
      const blockedCases = [
        'user:password',
        'sk-live-secret1234',
        'glpat-secret9999',
        'xoxb-12345-abcde',
        'error-with-hyphen',
        'MixedCaseToken123',
        'ghp_1234567890abcdef',
        'AKIAIOSFODNN7EXAMPLE',
        'ASIAIOSFODNN7EXAMPLE',
        'my_secret_value',
        'db_password_leak',
        'auth_token_abc',
        'bearer_token',
        'sk_live_abc123',
        'rk_live_abcdefghijkl',
        'rk_test_abcdefghijkl',
        'bmx_tok_abcdef0123456789_secretvalue123',
        'a'.repeat(65),
        'A'.repeat(33),
        'invalid error with spaces',
      ];
      for (const msg of blockedCases) {
        expect(await runWithSessionError(msg), `expected fallback for "${msg}"`).toBe('durable_sessions_unavailable');
      }

      await store.close();
    });
  });

  describe('3. pagination bounds, timeoutMs bounds, bounded Top-K, UTF-8 cursor, Prometheus alignment, and input guards', () => {
    it('enforces shared pagination bounds across summarizeDurableSessions, summarizeDurableScheduleClaims, and listClusterScheduleClaims', async () => {
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 50_000 });

      for (const badPageLimit of [0, -1, 1_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(summarizeDurableSessions(store, { pageLimit: badPageLimit })).rejects.toThrow(/pageLimit/);
        await expect(summarizeDurableScheduleClaims(store, { pageLimit: badPageLimit })).rejects.toThrow(/pageLimit/);
        await expect(listClusterScheduleClaims(store, { pageLimit: badPageLimit })).rejects.toThrow(/pageLimit/);
      }

      for (const badMaxPages of [0, -1, CLUSTER_OBSERVABILITY_MAX_PAGES_LIMIT + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(summarizeDurableSessions(store, { maxPages: badMaxPages })).rejects.toThrow(/maxPages/);
        await expect(summarizeDurableScheduleClaims(store, { maxPages: badMaxPages })).rejects.toThrow(/maxPages/);
        await expect(listClusterScheduleClaims(store, { maxPages: badMaxPages })).rejects.toThrow(/maxPages/);
      }

      // Upper boundary itself is accepted.
      await expect(listClusterScheduleClaims(store, {
        pageLimit: 1_000,
        maxPages: CLUSTER_OBSERVABILITY_MAX_PAGES_LIMIT,
      })).resolves.toMatchObject({ supported: true, totalMatched: 0 });

      await store.close();
    });

    it('rejects invalid timeoutMs in createBoundedAbortScope with invalid_timeoutMs', async () => {
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 50_000 });
      const badTimeouts = [-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_SAFE_TIMER_MS + 1];

      for (const bad of badTimeouts) {
        await expect(listClusterScheduleClaims(store, { timeoutMs: bad })).rejects.toThrow('invalid_timeoutMs');
        await expect(collectClusterOverview({
          coordinationMode: 'primary',
          localReplicaId: 'pod-t',
          store,
          localFallback: { localReplicaId: 'pod-t', startedAt: 1_000, listLocalBots: () => [] },
          timeoutMs: bad,
        })).rejects.toThrow('invalid_timeoutMs');
      }

      // timeoutMs === 0 is valid and immediately aborts with observability_timeout.
      await expect(listClusterScheduleClaims(store, { timeoutMs: 0 })).rejects.toThrow('observability_timeout');

      await store.close();
    });

    it('computes exact bounded Top-K and exact totalMatched/liveFenceClaims across hundreds of unsorted claims', async () => {
      const now = 500_000;
      const totalRecords = 450;
      const records: DurableAuxiliaryStateRecord[] = [];
      for (let i = 0; i < totalRecords; i += 1) {
        // Pseudo-shuffled timestamps with deliberate ties on claimedAt.
        const claimedAt = 10_000 + ((i * 73) % 200) * 10;
        const larkAppId = i % 2 === 0 ? 'cli_app_b' : 'cli_app_a';
        const taskId = `task_${String(i).padStart(4, '0')}`;
        const occurrenceKey = `occ_${String(i).padStart(4, '0')}`;
        const rec = makeScheduleRecord({
          larkAppId,
          taskId,
          occurrenceKey,
          ownerReplicaId: i % 3 === 0 ? 'pod-1' : 'pod-2',
          claimedAt,
          expiresAt: now + 60_000,
        });
        records.push({
          stateKey: durableScheduleFireKey(larkAppId, taskId, occurrenceKey),
          revision: 1,
          updatedAt: claimedAt,
          value: rec,
        });
      }

      const pagedStore: Pick<DurableCoordinationStore, 'listAuxiliaryStates'> = {
        listAuxiliaryStates: async ({ afterStateKey, limit }) => {
          const startIdx = afterStateKey ? Number(afterStateKey.split('::page::')[1] ?? 0) : 0;
          const slice = records.slice(startIdx, startIdx + limit);
          const nextIdx = startIdx + slice.length;
          return {
            records: slice,
            ...(nextIdx < records.length ? { nextStateKey: `cursor::page::${String(nextIdx).padStart(6, '0')}` } : {}),
          };
        },
      };

      const expectedSortedIds = [...records]
        .map(r => r.value as DurableScheduleFireRecord)
        .sort((a, b) => {
          if (a.claimedAt !== b.claimedAt) return b.claimedAt - a.claimedAt;
          const appCmp = a.larkAppId.localeCompare(b.larkAppId);
          if (appCmp !== 0) return appCmp;
          const taskCmp = a.taskId.localeCompare(b.taskId);
          if (taskCmp !== 0) return taskCmp;
          return a.occurrenceKey.localeCompare(b.occurrenceKey);
        })
        .map(r => `${r.larkAppId}:${r.taskId}:${r.occurrenceKey}`);

      const summary = await summarizeDurableScheduleClaims(pagedStore, {
        now,
        recentLimit: 12,
        pageLimit: 50,
        maxPages: 20,
      });
      expect(summary.liveFenceClaims).toBe(totalRecords);
      expect(summary.recentClaims).toHaveLength(12);
      expect(summary.recentClaims.map(c => `${c.larkAppId}:${c.taskId}:${c.occurrenceKey}`))
        .toEqual(expectedSortedIds.slice(0, 12));

      const listed = await listClusterScheduleClaims(pagedStore, {
        now,
        limit: 17,
        pageLimit: 50,
        maxPages: 20,
      });
      expect(listed.totalMatched).toBe(totalRecords);
      expect(listed.claims).toHaveLength(17);
      expect(listed.claims.map(c => `${c.larkAppId}:${c.taskId}:${c.occurrenceKey}`))
        .toEqual(expectedSortedIds.slice(0, 17));
    });

    it('compares schedule fire pagination cursors in UTF-8 byte order rather than UTF-16 code-unit order', async () => {
      // '\uFFFD' is UTF-8 0xEF 0xBF 0xBD (UTF-16 0xFFFD).
      // '😀' (U+1F600) is UTF-8 0xF0 0x9F 0x98 0x80 (UTF-16 0xD83D 0xDE00).
      // UTF-8 order: '\uFFFD' < '😀'; UTF-16 order: '😀' < '\uFFFD'.
      const keyBmpHigh = 'auxiliary::schedule-fire::\uFFFD';
      const keyAstral = 'auxiliary::schedule-fire::😀';

      // Advancing in UTF-8 order (keyBmpHigh -> keyAstral) MUST succeed.
      let forwardPage = 0;
      const forwardStore: Pick<DurableCoordinationStore, 'listAuxiliaryStates'> = {
        listAuxiliaryStates: async () => {
          forwardPage += 1;
          if (forwardPage === 1) return { records: [], nextStateKey: keyBmpHigh };
          if (forwardPage === 2) return { records: [], nextStateKey: keyAstral };
          return { records: [] };
        },
      };
      const forwardRes = await listClusterScheduleClaims(forwardStore, { now: 10_000, maxPages: 5 });
      expect(forwardRes.supported).toBe(true);
      expect(forwardPage).toBe(3);

      // Going backward in UTF-8 order (keyAstral -> keyBmpHigh) MUST throw cursor_not_advancing.
      let backwardPage = 0;
      const backwardStore: Pick<DurableCoordinationStore, 'listAuxiliaryStates'> = {
        listAuxiliaryStates: async () => {
          backwardPage += 1;
          if (backwardPage === 1) return { records: [], nextStateKey: keyAstral };
          return { records: [], nextStateKey: keyBmpHigh };
        },
      };
      await expect(listClusterScheduleClaims(backwardStore, { now: 10_000, maxPages: 5 }))
        .rejects.toThrow('durable_cluster_schedule_cursor_not_advancing');
    });

    it('validates maxSeriesPerFamily and aligns botmux_cluster_degraded_sections and quarantined samples with section degradation', () => {
      const healthy = makeMinimalOverview();
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => formatClusterMetricsPrometheus(healthy, { maxSeriesPerFamily: bad }))
          .toThrow(/maxSeriesPerFamily/);
      }

      // Truncated sessions + schedules without explicit degradedSections entries must still align:
      // botmux_cluster_degraded_sections === 2, and quarantined samples for truncated sections omitted.
      const truncatedUnlisted = makeMinimalOverview({
        sessions: { ...healthy.sessions, truncated: true },
        schedules: { ...healthy.schedules, truncated: true },
        degradedSections: [],
      });
      const promTrunc = formatClusterMetricsPrometheus(truncatedUnlisted);
      expect(promTrunc).toContain('botmux_cluster_degraded_sections 2');
      expect(promTrunc).toContain('botmux_cluster_section_degraded{section="sessions"} 1');
      expect(promTrunc).toContain('botmux_cluster_section_degraded{section="schedules"} 1');
      expect(promTrunc).toContain('botmux_cluster_quarantined_records{source="replicas"} 2');
      expect(promTrunc).not.toContain('botmux_cluster_quarantined_records{source="sessions"}');
      expect(promTrunc).not.toContain('botmux_cluster_quarantined_records{source="schedules"}');

      // Duplicate degradedSections entries must not inflate botmux_cluster_degraded_sections.
      const duplicated = makeMinimalOverview({
        degradedSections: [
          { section: 'sessions', error: 'sessions_timeout', reason: 'failed' },
          { section: 'sessions', error: 'pagination_truncated', reason: 'truncated' },
        ],
      });
      const promDup = formatClusterMetricsPrometheus(duplicated);
      expect(promDup).toContain('botmux_cluster_degraded_sections 1');
    });

    it('guards validateObservabilitySegment against non-strings and classifyScheduleFireClaim against non-finite numbers', () => {
      for (const bad of [null, undefined, 123, {}, []]) {
        expect(() => validateObservabilitySegment(bad as unknown as string, 'larkAppId'))
          .toThrow('invalid_larkAppId');
      }

      const validRecord = makeScheduleRecord({
        larkAppId: 'cli_a',
        taskId: 't1',
        occurrenceKey: 'occ1',
        claimedAt: 10_000,
        expiresAt: 20_000,
      });

      for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, '10000' as unknown as number]) {
        expect(() => classifyScheduleFireClaim(validRecord, badNow)).toThrow(/now/);
      }
      for (const badTimeout of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => classifyScheduleFireClaim(validRecord, 15_000, badTimeout)).toThrow(/unadmittedTimeoutMs/);
      }
      expect(() => classifyScheduleFireClaim({ ...validRecord, claimedAt: Number.NaN }, 15_000))
        .toThrow(/timestamps/);
      expect(() => classifyScheduleFireClaim({ ...validRecord, expiresAt: Number.POSITIVE_INFINITY }, 15_000))
        .toThrow(/timestamps/);
    });
  });

  describe('4. abort propagation and tenant scope isolation', () => {
    it('propagates AbortSignal immediately when either readCoordinationQueueStats or retention status hangs', async () => {
      const boundWithin = <T>(p: Promise<T>) => Promise.race([
        p,
        new Promise<never>((_, reject) => {
          const t = setTimeout(() => reject(new Error('test_hung_without_abort')), 500);
          t.unref?.();
        }),
      ]);

      // Case A: readCoordinationQueueStats hangs forever; abort unblocks promptly.
      const ac1 = new AbortController();
      const hangingStatsStore = {
        readCoordinationQueueStats: () => new Promise<DurableCoordinationQueueStats>(() => {}),
        readAuxiliaryState: async () => undefined,
        pruneTerminalCoordinationRecords: async () => ({ kind: 'applied' as const, inboxDeleted: 0, hasMore: false }),
        readStoreTime: async () => 10_000,
      };
      const p1 = summarizeDurableCoordinationQueues(hangingStatsStore, { signal: ac1.signal });
      setTimeout(() => ac1.abort(new Error('observability_aborted')), 15);
      await expect(boundWithin(p1)).rejects.toThrow('observability_aborted');

      // Case B: readAuxiliaryState (inside readDurableQueueRetentionStatus) hangs forever; abort unblocks promptly.
      const ac2 = new AbortController();
      const hangingRetentionStore = {
        readCoordinationQueueStats: async () => makeEmptyQueueStats(10_000),
        readAuxiliaryState: () => new Promise<DurableAuxiliaryStateRecord | undefined>(() => {}),
        pruneTerminalCoordinationRecords: async () => ({ kind: 'applied' as const, inboxDeleted: 0, hasMore: false }),
        readStoreTime: async () => 10_000,
      };
      const p2 = summarizeDurableCoordinationQueues(hangingRetentionStore, { signal: ac2.signal });
      setTimeout(() => ac2.abort(new Error('observability_aborted')), 15);
      await expect(boundWithin(p2)).rejects.toThrow('observability_aborted');
    });

    it('wraps readStoreTime with abort and converts synchronous store throws into isolated degraded sections', async () => {
      const base = new SqliteDurableCoordinationStore(':memory:', { now: () => 50_000 });

      // Synchronous throws in listSessions and readCoordinationQueueStats degrade only those sections.
      const syncThrowStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        listSessions: () => { throw new Error('sync_sessions_boom'); },
        readCoordinationQueueStats: () => { throw new Error('sync_queues_boom'); },
      }) as DurableCoordinationStore;

      const overview = await collectClusterOverview({
        coordinationMode: 'primary',
        localReplicaId: 'pod-sync',
        store: syncThrowStore,
        localFallback: { localReplicaId: 'pod-sync', startedAt: 1_000, listLocalBots: () => [] },
        now: () => 50_000,
      });
      expect(overview.replicas).not.toBeNull();
      expect(overview.schedules.supported).toBe(true);
      expect(overview.degradedSections).toEqual([
        { section: 'sessions', error: 'sync_sessions_boom', reason: 'failed' },
        { section: 'queues', error: 'sync_queues_boom', reason: 'failed' },
      ]);

      // Synchronous throws in listAuxiliaryStates degrade only replicas + schedules while sessions + queues succeed.
      const syncAuxThrowStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        listAuxiliaryStates: () => { throw new Error('sync_aux_boom'); },
      }) as DurableCoordinationStore;
      const auxOverview = await collectClusterOverview({
        coordinationMode: 'primary',
        localReplicaId: 'pod-sync-aux',
        store: syncAuxThrowStore,
        localFallback: { localReplicaId: 'pod-sync-aux', startedAt: 1_000, listLocalBots: () => [] },
        now: () => 50_000,
      });
      expect(auxOverview.replicas).toBeNull();
      expect(auxOverview.sessions.supported).toBe(true);
      expect(auxOverview.queues?.supported).toBe(true);
      expect(auxOverview.degradedSections).toEqual([
        { section: 'replicas', error: 'sync_aux_boom', reason: 'failed' },
        { section: 'schedules', error: 'sync_aux_boom', reason: 'failed' },
      ]);

      // readStoreTime sync throw or hang also degrades cleanly when exercised on a wrapped store.
      const syncClockStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        readStoreTime: () => { throw new Error('sync_clock_boom'); },
      }) as DurableCoordinationStore;
      const clockOverview = await collectClusterOverview({
        coordinationMode: 'primary',
        localReplicaId: 'pod-clock',
        store: syncClockStore,
        localFallback: { localReplicaId: 'pod-clock', startedAt: 1_000, listLocalBots: () => [] },
        now: () => 50_000,
      });
      expect(clockOverview.degradedSections).toEqual([]);

      await base.close();
    });

    it('isolates residualShadow to unfiltered cluster scans and preserves this-binding for retention reads', async () => {
      const primaryA = durablePrimarySessionProjection(
        makeSession({ sessionId: 'p-a', larkAppId: 'cli_app_a', status: 'active' }),
        {
          eventId: 'im.message.receive_v1:cli_app_a:om_pa',
          partitionKey: 'lark-message-routing:cli_app_a:oc_p-a',
          larkAppId: 'cli_app_a',
          messageId: 'om_pa',
          data: {},
        },
      );
      const shadowB = durableSessionShadowProjection(
        makeSession({ sessionId: 's-b', larkAppId: 'cli_app_b', status: 'active' }),
      );

      const rawRecords: DurableSessionRecord[] = [
        { sessionKey: primaryA.sessionKey, revision: 1, updatedAt: 10_000, value: primaryA.value },
        { sessionKey: shadowB.sessionKey, revision: 1, updatedAt: 10_000, value: shadowB.value },
      ];

      // Class-based store whose methods rely on private field `this.#tag` (fails with TypeError if detached).
      class StrictThisStore {
        readonly #tag = 'bound-ok';
        async listSessions() {
          if (this.#tag !== 'bound-ok') throw new Error('unbound_this');
          // Deliberately ignores larkAppId hint to test client-side tenant isolation.
          return { records: rawRecords };
        }
        async readAuxiliaryState(stateKey: string) {
          if (this.#tag !== 'bound-ok') throw new Error('unbound_this');
          if (stateKey !== DURABLE_SESSION_GC_STATE_KEY) return undefined;
          return {
            stateKey,
            revision: 1,
            updatedAt: 20_000,
            value: {
              version: 1,
              type: 'botmux.session-retention-gc-state',
              lastSweep: {
                observedAt: 19_000,
                completedAt: 20_000,
                scannedRows: 3,
                eligibleRows: 1,
                deleted: 2,
                skippedOccupied: 0,
                skippedRefreshed: 0,
                skippedConflict: 0,
                errors: 0,
                capacityLimit: 10_240,
              },
            },
          };
        }
        async deleteSession() {
          if (this.#tag !== 'bound-ok') throw new Error('unbound_this');
          return { kind: 'not_found' as const };
        }
        async readStoreTime() {
          if (this.#tag !== 'bound-ok') throw new Error('unbound_this');
          return 20_000;
        }
      }

      const strictStore = new StrictThisStore();

      // Unfiltered scan: includes residualShadow and retentionGc.supported === true.
      const clusterSummary = await summarizeDurableSessions(strictStore);
      expect(clusterSummary.total).toBe(1);
      expect(clusterSummary.residualShadow).toBe(1);
      expect(clusterSummary.totalRows).toBe(2);
      expect(clusterSummary.retentionGc).toMatchObject({
        supported: true,
        lastSweepAt: 20_000,
        lastDeleted: 2,
        lastErrors: 0,
      });

      // App-filtered scan: MUST NOT leak cross-tenant residualShadow from cli_app_b!
      const appSummary = await summarizeDurableSessions(strictStore, { larkAppId: 'cli_app_a' });
      expect(appSummary.total).toBe(1);
      expect(appSummary.residualShadow).toBeUndefined();
      expect(appSummary.totalRows).toBeUndefined();
    });
  });
});
