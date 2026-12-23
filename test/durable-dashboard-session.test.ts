import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ControlAuditRecord, ControlAuditSink } from '../src/dashboard/control-audit.js';
import {
  createDashboardH5AuthController,
  DASHBOARD_SESSION_COOKIE,
  DashboardSessionStore,
  dashboardH5SessionPolicyAllows,
  hashDashboardSessionToken,
  type DashboardH5AuthConfig,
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
    config?: DashboardH5AuthConfig;
  }) {
    const h5Config = input.config ?? sampleH5Config();
    const sessions = new DashboardSessionStore({
      ttlMs: 30 * 60_000,
      now: input.now,
      acceptIdentity: identity => dashboardH5SessionPolicyAllows(h5Config, identity),
    });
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
      config: h5Config,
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

  async function expectRestartPolicyToRejectFullSession(overrides: Partial<DashboardH5AuthConfig>): Promise<void> {
    const store = createTestStore();
    const nowMs = 450_000;
    const before = await startH5Replica({ store, replicaId: 'policy-before', now: () => nowMs });
    const login = await fetch(`http://127.0.0.1:${before.port}/auth/feishu-h5/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'valid-code-alice' }),
    });
    const cookieToken = extractSessionCookie(login.headers.get('set-cookie'));
    const authSessionId = before.sessions.resolveToken(cookieToken)!.authSessionId;

    const after = await startH5Replica({
      store,
      replicaId: 'policy-after',
      now: () => nowMs,
      config: sampleH5Config(overrides),
    });
    await after.sync.hydrateToken(cookieToken);
    const req = { headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${cookieToken}` } } as IncomingMessage;
    expect(after.controller.resolve(req)).toBeNull();
    // The same policy protects capability liveness, not only cookie resolution.
    expect(after.sessions.resolveToken(cookieToken)).toBeNull();
    expect(after.sessions.liveAuthSession(authSessionId)).toBe(false);
    expect(await after.sync.syncAuthSession(authSessionId, { force: true })).not.toBe('active');

    // Keep the controller boundary independently pinned: a store using its
    // legacy default policy still hydrates the pair, but must not resolve a
    // full identity against the restarted controller's current policy.
    const controllerSessions = new DashboardSessionStore({ now: () => nowMs });
    const controllerSync = createDurableDashboardSessionSync({
      store,
      sessions: controllerSessions,
      ownerId: 'policy-controller-only',
      now: () => nowMs,
    });
    const controllerOnly = createDashboardH5AuthController({
      config: sampleH5Config(overrides),
      sessions: controllerSessions,
      audit: memoryAuditSink(),
    });
    await controllerSync.hydrateToken(cookieToken);
    expect(controllerSessions.resolveToken(cookieToken)).not.toBeNull();
    expect(controllerOnly.resolve(req)).toBeNull();
  }

  it('rejects a restored full session when the restarted process removes its user from the allowlist', async () => {
    await expectRestartPolicyToRejectFullSession({ allowedOpenIds: [] });
  });

  it('rejects a restored full session when the restarted process disables H5 auth', async () => {
    await expectRestartPolicyToRejectFullSession({ enabled: false });
  });

  it('keeps result/workflow path-scoped sessions available outside the Dashboard allowlist', async () => {
    const store = createTestStore();
    const nowMs = 460_000;
    const source = await startH5Replica({ store, replicaId: 'scope-source', now: () => nowMs });
    const target = await startH5Replica({ store, replicaId: 'scope-target', now: () => nowMs });

    for (const scope of ['result', 'workflowView'] as const) {
      const created = source.sessions.create('ou_scoped_viewer_outside_allowlist', 'on_scoped_viewer', scope);
      await source.sync.persistSession(hashDashboardSessionToken(created.token), created.identity);
      await target.sync.hydrateToken(created.token);
      const expectedScope = scope === 'result' ? { resultOnly: true as const } : { workflowViewOnly: true as const };
      expect(target.sessions.resolveToken(created.token)).toMatchObject(expectedScope);
      expect(target.sessions.liveAuthSession(created.identity.authSessionId)).toBe(true);
      const req = { headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${created.token}` } } as IncomingMessage;
      expect(target.controller.resolve(req)).toMatchObject(expectedScope);
    }
  });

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

  function persistentIdentity(authSessionId: string, nowMs: number) {
    return {
      kind: 'feishu-h5' as const,
      userId: 'ou_alice_123456',
      authSessionId,
      issuedAt: nowMs,
      expiresAt: nowMs + 1_800_000,
    };
  }

  it('denies a cold cookie when revocation leaves sid revoked but tok active', async () => {
    const store = createTestStore();
    const nowMs = 710_000;
    const raw = 'half-revoked-cookie-0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(raw);
    const identity = persistentIdentity('half_revoked_sid_0001', nowMs);
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    await durable.writeActiveSession({ tokenHash, identity });

    const fault = Object.create(store) as DurableCoordinationStore;
    fault.writeAuxiliaryState = async input => {
      if (input.lease.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX)
          && (input.value as { status?: string }).status === 'revoked') {
        throw new Error('injected token revocation failure');
      }
      return store.writeAuxiliaryState(input);
    };
    const failing = createDurableDashboardSessionStore({ store: fault, ownerId: 'failing-revoker', now: () => nowMs });
    await expect(failing.writeRevocation({ authSessionId: identity.authSessionId, tokenHash })).rejects.toThrow('injected');
    expect((await durable.readByAuthSessionId(identity.authSessionId))?.status).toBe('revoked');
    expect((await durable.readByTokenHash(tokenHash))?.status).toBe('active');

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const sync = createDurableDashboardSessionSync({ store, sessions, ownerId: 'cold-peer', now: () => nowMs });
    await sync.hydrateToken(raw);
    expect(sessions.resolveToken(raw)).toBeNull();
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(false);
    expect(sessions.isRevoked(identity.authSessionId)).toBe(true);
  });

  it('keeps recognizing pending revocation intents with numeric-string timestamps from older/external writers', async () => {
    const store = createTestStore();
    const nowMs = 1_750_000_000_000;
    const raw = 'string-ts-pending-cookie-0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(raw);
    const identity = persistentIdentity('string_ts_pending_sid_001', nowMs);
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    await durable.writeActiveSession({ tokenHash, identity });

    // A pending outbox row whose timestamps are decimal millisecond strings:
    // the shape an older producer or an external coordination provider may hold.
    const sid = identity.authSessionId;
    const key = durableDashboardSessionOutboxKey(sid);
    const ts = String(nowMs);
    const lease = await store.acquireSessionLease({ sessionKey: key, ownerId: 'legacy-writer', leaseDurationMs: 10_000 });
    expect(lease.kind).toBe('acquired');
    if (lease.kind === 'acquired') {
      const written = await store.writeAuxiliaryState({
        lease: lease.lease,
        expectedRevision: null,
        value: {
          version: DURABLE_DASHBOARD_SESSION_VERSION,
          type: 'botmux.dashboard-session.revocation-outbox',
          authSessionId: sid,
          reason: 'logout',
          status: 'pending',
          createdAt: ts,
          updatedAt: ts,
        } as DurableJson,
      });
      expect(written.kind).toBe('written');
      await store.releaseSessionLease(lease.lease).catch(() => undefined);
    }

    // The shared read/recovery contract normalizes numeric strings instead of
    // quarantining the row as corrupt.
    const intent = await durable.readRevocationIntent(sid);
    expect(intent?.status).toBe('pending');
    const recovered = await durable.listPendingRevocationIntents();
    expect(recovered.map(i => i.authSessionId)).toContain(sid);

    // With the active sid/tok pair still present (publisher crashed before the
    // tombstone write), a peer must still fail closed via the pending intent.
    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const peer = createDurableDashboardSessionSync({ store, sessions, ownerId: 'string-ts-peer', now: () => nowMs });
    expect(await peer.syncAuthSession(sid, { force: true })).toBe('revoked');
    expect(sessions.isRevoked(sid)).toBe(true);
    peer.stop();

    // A cold cookie hydration on an independent peer is also denied.
    const cookieSessions = new DashboardSessionStore({ now: () => nowMs });
    const cookiePeer = createDurableDashboardSessionSync({ store, sessions: cookieSessions, ownerId: 'string-ts-cookie-peer', now: () => nowMs });
    await cookiePeer.hydrateToken(raw);
    expect(cookieSessions.resolveToken(raw)).toBeNull();
    expect(cookieSessions.liveAuthSession(sid)).toBe(false);
    expect(cookieSessions.isRevoked(sid)).toBe(true);
    cookiePeer.stop();
  });

  it('force-polls the paired token even while the authSessionId is locally live', async () => {
    const store = createTestStore();
    const nowMs = 720_000;
    const raw = 'live-capability-cookie-0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(raw);
    const identity = persistentIdentity('live_capability_sid_0001', nowMs);
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    await durable.writeActiveSession({ tokenHash, identity });

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const revokedEvents: string[] = [];
    let tokenReads = 0;
    const readingStore = Object.create(store) as DurableCoordinationStore;
    readingStore.readAuxiliaryState = async key => {
      if (key.startsWith(DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX)) tokenReads += 1;
      return store.readAuxiliaryState(key);
    };
    const sync = createDurableDashboardSessionSync({
      store: readingStore,
      sessions,
      ownerId: 'live-peer',
      now: () => nowMs,
      onSessionRevoked: id => revokedEvents.push(id),
    });
    expect(await sync.syncAuthSession(identity.authSessionId)).toBe('active');
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(true);
    const tokenReadsAfterHydration = tokenReads;
    expect(tokenReadsAfterHydration).toBeGreaterThan(0);

    const occupied = Object.create(store) as DurableCoordinationStore;
    occupied.acquireSessionLease = async input => {
      if (input.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_ID_PREFIX)) {
        return { kind: 'occupied', ownerId: 'other-owner', epoch: 99, leaseUntil: nowMs + 60_000 };
      }
      return store.acquireSessionLease(input);
    };
    const revoker = createDurableDashboardSessionStore({ store: occupied, ownerId: 'contended-revoker', now: () => nowMs });
    expect((await revoker.writeRevocation({ authSessionId: identity.authSessionId, tokenHash })).kind).toBe('occupied');
    expect((await durable.readByAuthSessionId(identity.authSessionId))?.status).toBe('active');
    expect((await durable.readByTokenHash(tokenHash))?.status).toBe('revoked');

    expect(await sync.pollRevocationsNow({ force: true })).toBe(1);
    expect(tokenReads).toBeGreaterThan(tokenReadsAfterHydration);
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(false);
    expect(sessions.isRevoked(identity.authSessionId)).toBe(true);
    expect(revokedEvents).toEqual([identity.authSessionId]);
  });

  it('does not authenticate a delayed active token write that interleaves with revocation', async () => {
    const store = createTestStore();
    const nowMs = 730_000;
    const raw = 'delayed-active-cookie-0123456789abcdef';
    const tokenHash = hashDashboardSessionToken(raw);
    const identity = persistentIdentity('delayed_active_sid_0001', nowMs);
    let releaseTokWrite!: () => void;
    let markTokStarted!: () => void;
    const tokWriteGate = new Promise<void>(resolve => { releaseTokWrite = resolve; });
    const tokWriteStarted = new Promise<void>(resolve => { markTokStarted = resolve; });
    const gated = Object.create(store) as DurableCoordinationStore;
    gated.writeAuxiliaryState = async input => {
      if (input.lease.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX)) {
        markTokStarted();
        await tokWriteGate;
      }
      return store.writeAuxiliaryState(input);
    };

    const writer = createDurableDashboardSessionStore({ store: gated, ownerId: 'active-writer', now: () => nowMs });
    const revoker = createDurableDashboardSessionStore({ store, ownerId: 'concurrent-revoker', now: () => nowMs });
    const activeWrite = writer.writeActiveSession({ tokenHash, identity });
    await tokWriteStarted;
    try {
      await revoker.writeRevocation({ authSessionId: identity.authSessionId, tokenHash });
    } finally {
      releaseTokWrite();
    }
    await activeWrite;
    const sid = await store.readAuxiliaryState(durableDashboardSessionIdKey(identity.authSessionId));
    expect((sid?.value as { status: string }).status).toBe('revoked');

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const sync = createDurableDashboardSessionSync({ store, sessions, ownerId: 'cold-peer', now: () => nowMs });
    await sync.hydrateToken(raw);
    expect(sessions.resolveToken(raw)).toBeNull();
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(false);
  });

  it('rejects cross-linked sid/tok records in both cookie and capability lookup directions', async () => {
    const store = createTestStore();
    const nowMs = 740_000;
    const rawA = 'cross-linked-cookie-a-0123456789abcdef';
    const rawB = 'cross-linked-cookie-b-0123456789abcdef';
    const hashA = hashDashboardSessionToken(rawA);
    const hashB = hashDashboardSessionToken(rawB);
    const identityA = persistentIdentity('cross_link_sid_a0001', nowMs);
    const identityB = persistentIdentity('cross_link_sid_b0001', nowMs);
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'seed', now: () => nowMs });
    await durable.writeActiveSession({ tokenHash: hashA, identity: identityA });
    await durable.writeActiveSession({ tokenHash: hashB, identity: identityB });

    const sidKey = durableDashboardSessionIdKey(identityA.authSessionId);
    const current = await store.readAuxiliaryState(sidKey);
    if (!current) throw new Error('missing sid fixture');
    const acquired = await store.acquireSessionLease({ sessionKey: sidKey, ownerId: 'cross-link-fixture', leaseDurationMs: 10_000 });
    if (acquired.kind !== 'acquired') throw new Error('sid fixture lease occupied');
    try {
      const index = parseDurableDashboardSessionIndex(current.value, { authSessionId: identityA.authSessionId });
      const written = await store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision: current.revision,
        value: { ...index, tokenHash: hashB } as unknown as DurableJson,
      });
      expect(written.kind).toBe('written');
    } finally {
      await store.releaseSessionLease(acquired.lease);
    }

    const cookieSessions = new DashboardSessionStore({ now: () => nowMs });
    const cookieSync = createDurableDashboardSessionSync({ store, sessions: cookieSessions, ownerId: 'cookie-peer', now: () => nowMs });
    await cookieSync.hydrateToken(rawA);
    expect(cookieSessions.resolveToken(rawA)).toBeNull();
    expect(cookieSessions.isRevoked(identityA.authSessionId)).toBe(true);

    const capabilitySessions = new DashboardSessionStore({ now: () => nowMs });
    const capabilitySync = createDurableDashboardSessionSync({ store, sessions: capabilitySessions, ownerId: 'capability-peer', now: () => nowMs });
    expect(await capabilitySync.syncAuthSession(identityA.authSessionId)).toBe('revoked');
    expect(capabilitySessions.liveAuthSession(identityA.authSessionId)).toBe(false);
    expect(capabilitySessions.resolveToken(rawB)).toBeNull();
  });

  it('retries a sid-only non-H5 revocation after lease contention clears', async () => {
    const store = createTestStore();
    const nowMs = 735_000;
    const authSessionId = 'api-token:tok_retry_occupied';
    let contend = true;
    const contended = Object.create(store) as DurableCoordinationStore;
    contended.acquireSessionLease = async input => {
      if (contend && input.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_ID_PREFIX)) {
        return { kind: 'occupied', ownerId: 'other-owner', epoch: 99, leaseUntil: nowMs + 60_000 };
      }
      return store.acquireSessionLease(input);
    };
    const publisherSessions = new DashboardSessionStore({ now: () => nowMs });
    const publisher = createDurableDashboardSessionSync({
      store: contended,
      sessions: publisherSessions,
      ownerId: 'occupied-publisher',
      now: () => nowMs,
    });
    await publisher.publishAuthSessionRevocation(authSessionId, 'logout');
    expect(await store.readAuxiliaryState(durableDashboardSessionIdKey(authSessionId))).toBeUndefined();

    contend = false;
    await publisher.pollRevocationsNow({ force: true });
    const persisted = await store.readAuxiliaryState(durableDashboardSessionIdKey(authSessionId));
    expect((persisted?.value as { status: string }).status).toBe('revoked');

    const thrownAuthSessionId = 'api-token:tok_retry_exception';
    let throwSidWrite = true;
    contended.writeAuxiliaryState = async input => {
      if (throwSidWrite && input.lease.sessionKey === durableDashboardSessionIdKey(thrownAuthSessionId)) {
        throw new Error('injected sid publication failure');
      }
      return store.writeAuxiliaryState(input);
    };
    await publisher.publishAuthSessionRevocation(thrownAuthSessionId, 'logout');
    expect(await store.readAuxiliaryState(durableDashboardSessionIdKey(thrownAuthSessionId))).toBeUndefined();
    throwSidWrite = false;
    await publisher.pollRevocationsNow({ force: true });
    const afterRetry = await store.readAuxiliaryState(durableDashboardSessionIdKey(thrownAuthSessionId));
    expect((afterRetry?.value as { status: string }).status).toBe('revoked');

    const activeConnections = new Set([authSessionId, thrownAuthSessionId]);
    const peerSessions = new DashboardSessionStore({ now: () => nowMs });
    const peer = createDurableDashboardSessionSync({
      store,
      sessions: peerSessions,
      ownerId: 'retry-peer',
      now: () => nowMs,
      listActiveAuthSessionIds: () => activeConnections,
      onSessionRevoked: id => { activeConnections.delete(id); },
    });
    expect(await peer.pollRevocationsNow({ force: true })).toBe(2);
    expect(activeConnections.size).toBe(0);
    expect(peerSessions.isRevoked(authSessionId)).toBe(true);
    expect(peerSessions.isRevoked(thrownAuthSessionId)).toBe(true);
  });

  it('removes the previous cookie when a live authSessionId rekeys and cannot revive it after revocation', async () => {
    const store = createTestStore();
    const nowMs = 736_000;
    const rawA = 'rekey-old-cookie-0123456789abcdef';
    const rawB = 'rekey-new-cookie-0123456789abcdef';
    const hashA = hashDashboardSessionToken(rawA);
    const hashB = hashDashboardSessionToken(rawB);
    const identity = persistentIdentity('rekey_live_sid_0001', nowMs);
    const durable = createDurableDashboardSessionStore({ store, ownerId: 'rekey-writer', now: () => nowMs });
    await durable.writeActiveSession({ tokenHash: hashA, identity });

    const sessions = new DashboardSessionStore({ now: () => nowMs });
    const sync = createDurableDashboardSessionSync({ store, sessions, ownerId: 'rekey-peer', now: () => nowMs });
    expect(await sync.syncAuthSession(identity.authSessionId)).toBe('active');
    expect(sessions.resolveToken(rawA)).not.toBeNull();

    await durable.writeActiveSession({ tokenHash: hashB, identity });
    expect(await sync.syncAuthSession(identity.authSessionId, { force: true })).toBe('active');
    expect(sessions.resolveToken(rawA)).toBeNull();
    expect(sessions.resolveToken(rawB)).not.toBeNull();

    await durable.writeRevocation({ authSessionId: identity.authSessionId, reason: 'logout' });
    expect(await sync.pollRevocationsNow({ force: true })).toBe(1);
    expect(sessions.resolveToken(rawA)).toBeNull();
    expect(sessions.resolveToken(rawB)).toBeNull();
    expect(sessions.liveAuthSession(identity.authSessionId)).toBe(false);

    await sync.hydrateToken(rawA);
    expect(sessions.resolveToken(rawA)).toBeNull();
    const controller = createDashboardH5AuthController({ config: sampleH5Config(), sessions, audit: memoryAuditSink() });
    const req = { headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${rawA}` } } as IncomingMessage;
    expect(controller.resolve(req)).toBeNull();
  });

  it('recovers a durable non-H5 revocation when the publisher restarts before retry', async () => {
    const store = createTestStore();
    const nowMs = 737_000;
    const authSessionId = 'api-token:tok_restart_pending';
    let contend = true;
    const contended = Object.create(store) as DurableCoordinationStore;
    contended.acquireSessionLease = async input => {
      if (contend && input.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_ID_PREFIX)) {
        return { kind: 'occupied', ownerId: 'other-owner', epoch: 99, leaseUntil: nowMs + 60_000 };
      }
      return store.acquireSessionLease(input);
    };
    const publisher = createDurableDashboardSessionSync({
      store: contended,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'publisher-before-restart',
      now: () => nowMs,
    });
    await publisher.publishAuthSessionRevocation(authSessionId, 'logout');
    publisher.stop();
    expect(await store.readAuxiliaryState(durableDashboardSessionIdKey(authSessionId))).toBeUndefined();

    // A peer can fail closed from the pending intent even before the replacement
    // publisher performs recovery or the original sid lease becomes available.
    const activeConnections = new Set([authSessionId]);
    const peer = createDurableDashboardSessionSync({
      store: contended,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'pending-intent-peer',
      now: () => nowMs,
      listActiveAuthSessionIds: () => activeConnections,
      onSessionRevoked: id => { activeConnections.delete(id); },
    });
    expect(await peer.pollRevocationsNow({ force: true })).toBe(1);
    expect(activeConnections.size).toBe(0);

    contend = false;
    const replacement = createDurableDashboardSessionSync({
      store,
      sessions: new DashboardSessionStore({ now: () => nowMs }),
      ownerId: 'publisher-after-restart',
      now: () => nowMs,
    });
    await replacement.pollRevocationsNow({ force: true });
    const sid = await store.readAuxiliaryState(durableDashboardSessionIdKey(authSessionId));
    expect((sid?.value as { status: string }).status).toBe('revoked');
    const outbox = await store.readAuxiliaryState(durableDashboardSessionOutboxKey(authSessionId));
    expect((outbox?.value as { status: string }).status).toBe('done');
  });

  it('keeps the local H5 session retryable when durable logout intent cannot be enqueued', async () => {
    const store = createTestStore();
    const nowMs = 738_000;
    let failOutbox = true;
    const fault = Object.create(store) as DurableCoordinationStore;
    fault.writeAuxiliaryState = async input => {
      if (failOutbox && input.lease.sessionKey.startsWith(DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX)) {
        throw new Error('injected outbox enqueue failure');
      }
      return store.writeAuxiliaryState(input);
    };
    const replica = await startH5Replica({ store: fault, replicaId: 'outbox-failure', now: () => nowMs });
    const login = await fetch(`http://127.0.0.1:${replica.port}/auth/feishu-h5/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'valid-code-alice' }),
    });
    const cookie = extractSessionCookie(login.headers.get('set-cookie'));

    const failedLogout = await fetch(`http://127.0.0.1:${replica.port}/auth/feishu-h5/logout`, {
      method: 'POST',
      headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${cookie}` },
    });
    expect(failedLogout.status).toBe(503);
    expect(failedLogout.headers.get('set-cookie')).toBeNull();
    expect(replica.sessions.resolveToken(cookie)).not.toBeNull();

    failOutbox = false;
    const retriedLogout = await fetch(`http://127.0.0.1:${replica.port}/auth/feishu-h5/logout`, {
      method: 'POST',
      headers: { cookie: `${DASHBOARD_SESSION_COOKIE}=${cookie}` },
    });
    expect(retriedLogout.status).toBe(200);
    expect(replica.sessions.resolveToken(cookie)).toBeNull();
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
    // 10 concurrent cold misses for the same token -> exactly 3 store reads:
    // tok::, its revocation outbox intent, and the paired sid:: in one flight.
    await Promise.all(Array.from({ length: 10 }, () => sync.hydrateToken(rawCookie)));
    expect(readCalls).toBe(3);
    expect(sessions.resolveToken(rawCookie)?.authSessionId).toBe('auth_sf_0001');

    // Subsequent reads within freshness window -> 0 additional store reads!
    await sync.hydrateToken(rawCookie);
    expect(readCalls).toBe(3);

    // Garbage/unknown cookie hits tok:: once, then is negatively cached!
    const garbage = 'unknown_garbage_cookie_0123456789abcdef';
    await sync.hydrateToken(garbage);
    expect(readCalls).toBe(4);
    await sync.hydrateToken(garbage);
    await sync.hydrateToken(garbage);
    expect(readCalls).toBe(4);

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
