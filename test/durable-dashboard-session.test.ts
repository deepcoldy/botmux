import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ControlAuditRecord, ControlAuditSink } from '../src/dashboard/control-audit.js';
import {
  createDashboardH5AuthController,
  DASHBOARD_SESSION_COOKIE,
  DashboardSessionStore,
  hashDashboardSessionToken,
  type DashboardH5AuthConfig,
} from '../src/dashboard/h5-auth.js';
import type { DurableCoordinationStore } from '../src/services/durable-coordination.js';
import {
  createDurableDashboardSessionStore,
  createDurableDashboardSessionSync,
  DURABLE_DASHBOARD_SESSION_ID_PREFIX,
  DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX,
  DURABLE_DASHBOARD_SESSION_VERSION,
  durableDashboardSessionIdKey,
  durableDashboardSessionTokenKey,
  parseDurableDashboardSessionIndex,
  parseDurableDashboardSessionRecord,
} from '../src/services/durable-dashboard-session.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];
const activeServers: Server[] = [];

function createTestStore(): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-session-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'));
  activeStores.push(store);
  return store;
}

function memoryAuditSink(): ControlAuditSink & { records: ControlAuditRecord[] } {
  const records: ControlAuditRecord[] = [];
  return {
    records,
    append(record) { records.push(record); },
  };
}

function sampleH5Config(overrides?: Partial<DashboardH5AuthConfig>): DashboardH5AuthConfig {
  return {
    enabled: true,
    brand: 'feishu',
    appId: 'cli_test_app',
    appSecret: 'test-app-secret',
    allowedOpenIds: ['ou_alice_123456'],
    entryPath: '/auth/feishu-h5',
    sessionTtlMs: 30 * 60_000,
    secureCookies: false,
    trustedProxyHops: 0,
    ...overrides,
  };
}

function extractSessionCookie(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  const match = setCookieHeader!.match(new RegExp(`${DASHBOARD_SESSION_COOKIE}=([^;]+)`));
  expect(match?.[1]).toBeTruthy();
  return match![1]!;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (activeStores.length > 0) {
    activeStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('durable dashboard session schema and monotonic revocation', () => {
  it('validates strict envelopes, key identities, and rejects forged or corrupt payloads', () => {
    const tokenHash = hashDashboardSessionToken('raw-cookie-token-0123456789abcdef0123456789abcdef');
    const valid = {
      version: DURABLE_DASHBOARD_SESSION_VERSION,
      type: 'botmux.dashboard-session' as const,
      tokenHash,
      authSessionId: 'auth_sess_1234567890',
      userId: 'ou_alice_123456',
      unionId: 'on_union_123456',
      issuedAt: 10_000,
      expiresAt: 600_000,
      status: 'active' as const,
      sourceReplicaId: 'replica-a',
    };

    expect(parseDurableDashboardSessionRecord(valid, { tokenHash }).userId).toBe('ou_alice_123456');
    expect(() => parseDurableDashboardSessionRecord({ ...valid, tokenHash: 'short' })).toThrow(/tokenHash/);
    expect(() => parseDurableDashboardSessionRecord({ ...valid, authSessionId: 'bad::id' })).toThrow(/authSessionId/);
    expect(() => parseDurableDashboardSessionRecord({ ...valid, resultOnly: true, workflowViewOnly: true })).toThrow(/both/);
    expect(() => parseDurableDashboardSessionRecord({ ...valid, expiresAt: 5_000 })).toThrow(/expiresAt/);
    expect(() => parseDurableDashboardSessionRecord({ ...valid, expiresAt: 10_000 + 25 * 60 * 60_000 })).toThrow(/expiresAt/);
    expect(() => parseDurableDashboardSessionRecord(valid, { tokenHash: hashDashboardSessionToken('different-token-value-12345678901234567890') })).toThrow(/mismatch/);

    const idx = {
      version: DURABLE_DASHBOARD_SESSION_VERSION,
      type: 'botmux.dashboard-session.sid' as const,
      authSessionId: 'api-token:tok_abc123',
      status: 'revoked' as const,
      expiresAt: 900_000,
      revokedAt: 50_000,
      revokedReason: 'logout' as const,
    };
    expect(parseDurableDashboardSessionIndex(idx, { authSessionId: 'api-token:tok_abc123' }).status).toBe('revoked');
    expect(() => parseDurableDashboardSessionIndex({ ...idx, authSessionId: 'a::b' })).toThrow(/authSessionId/);
    expect(() => durableDashboardSessionIdKey('a::b')).toThrow(/authSessionId/);
  });

  it('enforces irreversible active -> revoked transitions and revokes both sid and tok keys', async () => {
    const store = createTestStore();
    let nowMs = 100_000;
    const durable = createDurableDashboardSessionStore({
      store,
      ownerId: 'test-owner',
      now: () => nowMs,
    });

    const rawCookie = 'opaque_browser_cookie_secret_0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const identity = {
      kind: 'feishu-h5' as const,
      userId: 'ou_alice_123456',
      authSessionId: 'h5_auth_session_0001',
      issuedAt: nowMs,
      expiresAt: nowMs + 1_800_000,
    };

    expect((await durable.writeActiveSession({ tokenHash, identity, sourceReplicaId: 'replica-a' })).kind).toBe('written');

    // Verify raw cookie value is NEVER persisted anywhere in the durable store.
    const tokPage = await store.listAuxiliaryStates({ prefix: DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX, limit: 10 });
    const sidPage = await store.listAuxiliaryStates({ prefix: DURABLE_DASHBOARD_SESSION_ID_PREFIX, limit: 10 });
    const serialized = JSON.stringify([...tokPage.records, ...sidPage.records]);
    expect(serialized).not.toContain(rawCookie);
    expect(serialized).toContain(tokenHash);

    // Revoke by authSessionId alone (without passing tokenHash): must discover and revoke tok:: too.
    nowMs += 5_000;
    expect((await durable.writeRevocation({ authSessionId: identity.authSessionId, reason: 'logout' })).kind).toBe('written');

    const sidAfter = await durable.readByAuthSessionId(identity.authSessionId);
    const tokAfter = await durable.readByTokenHash(tokenHash);
    expect(sidAfter?.status).toBe('revoked');
    expect(tokAfter?.status).toBe('revoked');

    // Delayed writeActiveSession must NEVER resurrect a revoked session.
    const resurrect = await durable.writeActiveSession({ tokenHash, identity, sourceReplicaId: 'replica-b' });
    expect(resurrect.kind).toBe('revoked');
    expect((await durable.readByTokenHash(tokenHash))?.status).toBe('revoked');
  });

  it('prevents local hydrate() from resurrecting an authSessionId already revoked locally', () => {
    let nowMs = 1_000;
    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const tokenHash = hashDashboardSessionToken('cookie_race_test_0123456789abcdef0123456789');
    const identity = {
      kind: 'feishu-h5' as const,
      userId: 'ou_alice_123456',
      authSessionId: 'auth_race_0001',
      issuedAt: nowMs,
      expiresAt: nowMs + 600_000,
    };

    sessions.markRevoked(identity.authSessionId, identity.expiresAt, 'logout');
    expect(sessions.isRevoked(identity.authSessionId)).toBe(true);
    expect(sessions.hydrate({ tokenHash, identity })).toBe(false);
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(false);
  });
});

describe('cross-replica H5 login, session hydration, and cluster-wide revocation', () => {
  async function startH5Replica(input: {
    store: DurableCoordinationStore;
    replicaId: string;
    now: () => number;
    freshnessTtlMs?: number;
    activeConnections?: Set<string>;
  }) {
    const sessions = new DashboardSessionStore({ ttlMs: 30 * 60_000, now: input.now });
    const revokedEvents: string[] = [];
    const activeConnections = input.activeConnections ?? new Set<string>();
    const sync = createDurableDashboardSessionSync({
      store: input.store,
      sessions,
      ownerId: `sync-${input.replicaId}`,
      localReplicaId: input.replicaId,
      freshnessTtlMs: input.freshnessTtlMs ?? 5_000,
      listActiveAuthSessionIds: () => activeConnections,
      onSessionRevoked: authSessionId => {
        revokedEvents.push(authSessionId);
        activeConnections.delete(authSessionId);
      },
      now: input.now,
    });
    const controller = createDashboardH5AuthController({
      config: sampleH5Config(),
      sessions,
      audit: memoryAuditSink(),
      exchanger: {
        async exchange(code: string) {
          if (code === 'valid-code-alice') return { openId: 'ou_alice_123456', unionId: 'on_alice_union_1' };
          throw new Error('bad code');
        },
      },
      sessionSync: sync,
    });

    const server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        await sync.hydrateRequest(req);
        if (await controller.handle(req, res, url)) return;
        res.writeHead(404).end();
      })();
    });
    activeServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    return { port, sessions, sync, controller, revokedEvents, activeConnections };
  }

  it('hydrates sessions across replicas immediately after login and propagates logout cluster-wide', async () => {
    const store = createTestStore();
    let nowMs = 500_000;
    const replicaA = await startH5Replica({ store, replicaId: 'replica-a', now: () => nowMs, freshnessTtlMs: 5_000 });
    const replicaB = await startH5Replica({ store, replicaId: 'replica-b', now: () => nowMs, freshnessTtlMs: 5_000 });

    // 1. Login on Replica A.
    const loginRes = await fetch(`http://127.0.0.1:${replicaA.port}/auth/feishu-h5/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'valid-code-alice' }),
    });
    expect(loginRes.status).toBe(200);
    const cookieToken = extractSessionCookie(loginRes.headers.get('set-cookie'));
    const authSessionId = replicaA.sessions.resolveToken(cookieToken)!.authSessionId;

    // 2. Immediately hit Replica B with the cookie minted on Replica A -> succeeds on first hop!
    const sessionOnB = await fetch(`http://127.0.0.1:${replicaB.port}/auth/feishu-h5/session`, {
      headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${cookieToken}` },
    });
    expect(sessionOnB.status).toBe(200);
    const bodyB = await sessionOnB.json() as { ok: boolean; user?: { openId: string } };
    expect(bodyB.ok).toBe(true);
    expect(bodyB.user?.openId).toBe('ou_alice_123456');

    // Simulate an open SSE/WS connection on Replica A bound to this authSessionId.
    replicaA.activeConnections.add(authSessionId);

    // 3. Logout on Replica B.
    const logoutOnB = await fetch(`http://127.0.0.1:${replicaB.port}/auth/feishu-h5/logout`, {
      method: 'POST',
      headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${cookieToken}` },
    });
    expect(logoutOnB.status).toBe(200);
    expect(replicaB.sessions.liveAuthSession(authSessionId)).toBe(false);

    // 4. Poll revocations on Replica A EVEN INSIDE the 5s freshness cache window
    //    (without advancing clock past freshnessTtlMs) -> force-reads durable sid::
    //    and tears down active connections immediately, then rejects cookie with 401.
    nowMs += 1_000;
    const revokedCount = await replicaA.sync.pollRevocationsNow();
    expect(revokedCount).toBe(1);
    expect(replicaA.revokedEvents).toEqual([authSessionId]);
    expect(replicaA.activeConnections.has(authSessionId)).toBe(false);
    expect(replicaA.sessions.liveAuthSession(authSessionId)).toBe(false);

    const sessionOnAAfterLogout = await fetch(`http://127.0.0.1:${replicaA.port}/auth/feishu-h5/session`, {
      headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${cookieToken}` },
    });
    expect(sessionOnAAfterLogout.status).toBe(401);
  });

  it('hydrates authSessionId for cross-replica viewToken checks and propagates non-H5 token revocations', async () => {
    const store = createTestStore();
    let nowMs = 600_000;
    const replicaA = await startH5Replica({ store, replicaId: 'replica-a', now: () => nowMs, freshnessTtlMs: 2_000 });
    const replicaB = await startH5Replica({ store, replicaId: 'replica-b', now: () => nowMs, freshnessTtlMs: 2_000 });

    // Login on Replica A.
    const loginRes = await fetch(`http://127.0.0.1:${replicaA.port}/auth/feishu-h5/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'valid-code-alice' }),
    });
    const cookieToken = extractSessionCookie(loginRes.headers.get('set-cookie'));
    const authSessionId = replicaA.sessions.resolveToken(cookieToken)!.authSessionId;

    // Replica B has NEVER seen the cookie, only the bound viewToken's authSessionId.
    expect(replicaB.sessions.liveAuthSession(authSessionId)).toBe(false);
    expect(await replicaB.sync.syncAuthSession(authSessionId)).toBe('active');
    expect(replicaB.sessions.liveAuthSession(authSessionId)).toBe(true);

    // Non-H5 revocation (e.g. API token or rotated legacy token) published on A tears down B's connection.
    const apiAuthSessionId = 'api-token:tok_cluster_99';
    replicaB.activeConnections.add(apiAuthSessionId);
    await replicaA.sync.publishAuthSessionRevocation(apiAuthSessionId, 'logout');
    nowMs += 3_000;
    expect(await replicaB.sync.pollRevocationsNow()).toBe(1);
    expect(replicaB.sessions.isRevoked(apiAuthSessionId)).toBe(true);
    expect(replicaB.activeConnections.has(apiAuthSessionId)).toBe(false);
    expect(replicaB.revokedEvents).toContain(apiAuthSessionId);
  });

  it('fails closed (503 login_unavailable) without burning the code if durable persistence fails', async () => {
    const baseStore = createTestStore();
    let failWrites = true;
    const flakyStore: DurableCoordinationStore = {
      ...baseStore,
      acquireSessionLease: input => baseStore.acquireSessionLease(input),
      renewSessionLease: input => baseStore.renewSessionLease(input),
      releaseSessionLease: lease => baseStore.releaseSessionLease(lease),
      readAuxiliaryState: key => baseStore.readAuxiliaryState(key),
      writeAuxiliaryState: async input => {
        if (failWrites) throw new Error('store temporarily unavailable');
        return baseStore.writeAuxiliaryState(input);
      },
      readSessionState: key => baseStore.readSessionState(key),
      listSessionStates: input => baseStore.listSessionStates(input),
      writeSessionState: input => baseStore.writeSessionState(input),
      enqueueInbox: ev => baseStore.enqueueInbox(ev),
      claimNextInbox: input => baseStore.claimNextInbox(input),
      renewInboxClaim: input => baseStore.renewInboxClaim(input),
      completeInboxClaim: claim => baseStore.completeInboxClaim(claim),
      retryInboxClaim: input => baseStore.retryInboxClaim(input),
      recordSessionEffect: input => baseStore.recordSessionEffect(input),
      readSessionEffect: (k, e) => baseStore.readSessionEffect(k, e),
      close: () => baseStore.close(),
    };

    const nowMs = 700_000;
    const replica = await startH5Replica({ store: flakyStore, replicaId: 'replica-flaky', now: () => nowMs });

    const failed = await fetch(`http://127.0.0.1:${replica.port}/auth/feishu-h5/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'valid-code-alice' }),
    });
    expect(failed.status).toBe(503);
    expect(failed.headers.get('set-cookie')).toBeNull();
    expect(replica.sessions.authSessionIds()).toEqual([]);

    // Once store recovers, the unburned code succeeds cleanly!
    failWrites = false;
    const succeeded = await fetch(`http://127.0.0.1:${replica.port}/auth/feishu-h5/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'valid-code-alice' }),
    });
    expect(succeeded.status).toBe(200);
    expect(extractSessionCookie(succeeded.headers.get('set-cookie'))).toBeTruthy();
  });

  it('coalesces concurrent cold misses via single-flight and negatively caches unknown cookies', async () => {
    const baseStore = createTestStore();
    let readCalls = 0;
    const countingStore: DurableCoordinationStore = {
      ...baseStore,
      acquireSessionLease: input => baseStore.acquireSessionLease(input),
      renewSessionLease: input => baseStore.renewSessionLease(input),
      releaseSessionLease: lease => baseStore.releaseSessionLease(lease),
      readAuxiliaryState: async key => {
        readCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 10));
        return baseStore.readAuxiliaryState(key);
      },
      writeAuxiliaryState: input => baseStore.writeAuxiliaryState(input),
      readSessionState: key => baseStore.readSessionState(key),
      listSessionStates: input => baseStore.listSessionStates(input),
      writeSessionState: input => baseStore.writeSessionState(input),
      enqueueInbox: ev => baseStore.enqueueInbox(ev),
      claimNextInbox: input => baseStore.claimNextInbox(input),
      renewInboxClaim: input => baseStore.renewInboxClaim(input),
      completeInboxClaim: claim => baseStore.completeInboxClaim(claim),
      retryInboxClaim: input => baseStore.retryInboxClaim(input),
      recordSessionEffect: input => baseStore.recordSessionEffect(input),
      readSessionEffect: (k, e) => baseStore.readSessionEffect(k, e),
      close: () => baseStore.close(),
    };

    const nowMs = 800_000;
    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const sync = createDurableDashboardSessionSync({
      store: countingStore,
      sessions,
      ownerId: 'singleflight-test',
      freshnessTtlMs: 5_000,
      negativeCacheTtlMs: 2_000,
      now: () => nowMs,
    });

    // Seed one active session directly in durable store.
    const rawCookie = 'singleflight_cookie_token_0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(rawCookie);
    const durable = createDurableDashboardSessionStore({ store: baseStore, ownerId: 'seed', now: () => nowMs });
    await durable.writeActiveSession({
      tokenHash,
      identity: {
        kind: 'feishu-h5',
        userId: 'ou_alice_123456',
        authSessionId: 'auth_sf_0001',
        issuedAt: nowMs,
        expiresAt: nowMs + 600_000,
      },
    });

    readCalls = 0;
    // 10 concurrent cold misses for the same token -> exactly 1 store read!
    await Promise.all(Array.from({ length: 10 }, () => sync.hydrateToken(rawCookie)));
    expect(readCalls).toBe(1);
    expect(sessions.resolveToken(rawCookie)?.authSessionId).toBe('auth_sf_0001');

    // Subsequent reads within freshness window -> 0 store reads!
    await sync.hydrateToken(rawCookie);
    expect(readCalls).toBe(1);

    // Garbage/unknown cookie hits store once, then is negatively cached!
    const garbage = 'unknown_garbage_cookie_0123456789abcdef';
    await sync.hydrateToken(garbage);
    expect(readCalls).toBe(2);
    await sync.hydrateToken(garbage);
    await sync.hydrateToken(garbage);
    expect(readCalls).toBe(2);

    // Corrupt record stored under valid key is quarantined and fails closed.
    const corruptCookie = 'corrupt_record_cookie_0123456789abcdef';
    const corruptHash = hashDashboardSessionToken(corruptCookie);
    const lease = await baseStore.acquireSessionLease({
      sessionKey: durableDashboardSessionTokenKey(corruptHash),
      ownerId: 'corrupt-seed',
      leaseDurationMs: 10_000,
    });
    if (lease.kind === 'acquired') {
      await baseStore.writeAuxiliaryState({
        lease: lease.lease,
        expectedRevision: null,
        value: { version: 1, type: 'botmux.dashboard-session', tokenHash: 'wrong-hash' },
      });
      await baseStore.releaseSessionLease(lease.lease);
    }
    await sync.hydrateToken(corruptCookie);
    expect(sessions.resolveToken(corruptCookie)).toBeNull();
  });
});
