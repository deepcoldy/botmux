import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  DURABLE_API_TOKEN_CREATE_GATE_KEY,
  DURABLE_API_TOKEN_PREFIX,
  DurableApiTokenStoreError,
  createDurableApiTokenStore,
  durableApiTokenKey,
  parseDurableApiTokenRecord,
} from '../src/services/durable-api-token-store.js';
import {
  API_TOKEN_PREFIX,
  apiTokenAuthSessionId,
  handleDashboardApiTokensRoute,
  resolveApiTokenRequestGateAsync,
} from '../src/dashboard/api-tokens.js';
import { runApiTokenCommand } from '../src/cli/api-token-command.js';
import {
  API_TOKEN_GC_PREFIX,
  createDurableAuxiliaryGc,
} from '../src/services/durable-auxiliary-gc.js';
import type { DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';

const tempDirs: string[] = [];

function createTempStore(nowRef: { value: number }): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-api-tokens-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.sqlite'), {
    now: () => nowRef.value,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('durable-api-token-store', () => {
  it('supports cross-replica create, verify, list, and zero-lag revocation without storing plaintext', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);

    const replicaA = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-replica-a:101',
      sourceReplicaId: 'replica-a',
      now: () => clock.value,
      sleep: async () => undefined,
    });
    const replicaB = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-replica-b:202',
      sourceReplicaId: 'replica-b',
      now: () => clock.value,
      sleep: async () => undefined,
    });

    const created = await replicaA.create({
      name: 'ci-runner',
      scopes: ['status:read', 'trigger'],
      ttl: '24h',
    });
    expect(created.token.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(created.record.status).toBe('active');
    expect(created.record.scopes).toEqual(['status:read', 'trigger']);

    // Durable row must NEVER contain plaintext secret.
    const rawRow = await store.readAuxiliaryState(durableApiTokenKey(created.record.id));
    expect(rawRow).toBeDefined();
    expect(JSON.stringify(rawRow?.value)).not.toContain(created.token);

    // Replica B immediately verifies and lists token created on Replica A.
    const verifiedB = await replicaB.verify(created.token);
    expect(verifiedB).toEqual({
      ok: true,
      token: {
        id: created.record.id,
        name: 'ci-runner',
        scopes: ['status:read', 'trigger'],
        createdAt: clock.value,
        expiresAt: clock.value + 24 * 60 * 60_000,
      },
    });
    expect(replicaB.isCachedTokenLive(created.record.id)).toBe(true);

    const listedB = await replicaB.list();
    expect(listedB).toHaveLength(1);
    expect(listedB[0]?.id).toBe(created.record.id);

    // Tampered secret fails closed on Replica B.
    expect(await replicaB.verify(`${created.token}x`)).toEqual({ ok: false, reason: 'invalid' });

    // Revoking on Replica B immediately rejects on Replica A (zero lag).
    clock.value += 10_000;
    const rev1 = await replicaB.revoke(created.record.id);
    expect(rev1).toEqual({ found: true, revoked: true, alreadyRevoked: false, id: created.record.id });
    expect(replicaB.isCachedTokenLive(created.record.id)).toBe(false);

    // Second revoke is idempotent and preserves original revokedAt.
    const firstRevokedAt = clock.value;
    clock.value += 5_000;
    const rev2 = await replicaA.revoke(created.record.id);
    expect(rev2).toEqual({ found: true, revoked: true, alreadyRevoked: true, id: created.record.id });

    expect(await replicaA.verify(created.token)).toEqual({ ok: false, reason: 'revoked' });
    expect(replicaA.isCachedTokenLive(created.record.id)).toBe(false);

    const listedAfter = await replicaA.list();
    expect(listedAfter[0]?.status).toBe('revoked');
    expect(listedAfter[0]?.revokedAt).toBe(firstRevokedAt);

    // Unknown token returns found: false.
    expect(await replicaA.revoke('tok_0000000000000000')).toEqual({
      found: false,
      revoked: false,
      alreadyRevoked: false,
      id: 'tok_0000000000000000',
    });

    store.close();
  });

  it('enforces TTL expiry, non-expiring tokens, active limit, and truncated-pagination fail-closed', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);

    const tokens = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-a:1',
      now: () => clock.value,
      sleep: async () => undefined,
      maxActiveRecords: 2,
    });

    const t1 = await tokens.create({ name: 'short', scopes: ['status:read'], ttl: '1h' });
    const t2 = await tokens.create({ name: 'forever', scopes: ['sessions:read'], ttl: 'never' });
    expect(t2.record.expiresAt).toBeNull();

    // Active limit reached -> rejects with limit_reached.
    await expect(tokens.create({ name: 'third', scopes: ['status:read'] }))
      .rejects.toMatchObject({ code: 'limit_reached' });

    // Advance past t1's 1h expiry -> t1 expires, t2 stays active, and a new token can be created.
    clock.value += 60 * 60_000;
    expect(await tokens.verify(t1.token)).toEqual({ ok: false, reason: 'expired' });
    expect((await tokens.verify(t2.token)).ok).toBe(true);

    const t3 = await tokens.create({ name: 'replacement', scopes: ['trigger'] });
    expect(t3.record.status).toBe('active');

    // Truncated pagination on create() must fail-closed instead of bypassing maxActiveRecords.
    const truncated = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-b:2',
      now: () => clock.value,
      sleep: async () => undefined,
      pageLimit: 1,
      maxPages: 1,
      maxActiveRecords: 10,
    });
    await expect(truncated.create({ name: 'blocked-by-cap', scopes: ['status:read'] }))
      .rejects.toMatchObject({ code: 'store_unavailable' });

    store.close();
  });

  it('fails closed on corrupt records and store outages, and retries CAS conflicts on revoke', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const warnings: string[] = [];

    const validStore = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-a:1',
      now: () => clock.value,
      sleep: async () => undefined,
      onWarn: msg => warnings.push(msg),
    });

    const created = await validStore.create({ name: 'good', scopes: ['status:read'] });

    // Inject a corrupt record under the prefix (id mismatch / bad envelope).
    const corruptId = 'tok_deadbeef12345678';
    const corruptKey = durableApiTokenKey(corruptId);
    const lease = await store.acquireSessionLease({
      sessionKey: corruptKey,
      ownerId: 'corrupt-writer',
      leaseDurationMs: 10_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({
      lease: lease.lease,
      expectedRevision: null,
      value: { version: 1, type: 'botmux.api-token', id: 'tok_0000000000000000' } as unknown as DurableJson,
    });
    await store.releaseSessionLease(lease.lease);

    // list() skips corrupt record with warning and still returns valid record.
    const listed = await validStore.list();
    expect(listed.map(r => r.id)).toEqual([created.record.id]);
    expect(warnings.some(w => w.includes('skipping corrupt durable api token'))).toBe(true);

    // verify() on corrupt record fails closed as invalid.
    const corruptBearer = `${API_TOKEN_PREFIX}${corruptId}_abcdefghijklmnopqrstuvwxyz`;
    expect(await validStore.verify(corruptBearer)).toEqual({ ok: false, reason: 'invalid' });

    // revoke() on corrupt record fails closed with store_unavailable (not 404).
    await expect(validStore.revoke(corruptId)).rejects.toMatchObject({ code: 'store_unavailable' });

    // CAS conflict once during revoke() -> retries and succeeds.
    let conflictedOnce = false;
    const conflictOnceStore = Object.assign(Object.create(store), {
      writeAuxiliaryState: async (input: Parameters<DurableCoordinationStore['writeAuxiliaryState']>[0]) => {
        if (!conflictedOnce && input.lease.sessionKey === durableApiTokenKey(created.record.id)) {
          conflictedOnce = true;
          return { kind: 'conflict' as const };
        }
        return store.writeAuxiliaryState(input);
      },
    }) as DurableCoordinationStore;
    const retrying = createDurableApiTokenStore({
      store: conflictOnceStore,
      ownerId: 'dashboard-retry:1',
      now: () => clock.value,
      sleep: async () => undefined,
    });
    const rev = await retrying.revoke(created.record.id);
    expect(rev).toEqual({ found: true, revoked: true, alreadyRevoked: false, id: created.record.id });
    expect(conflictedOnce).toBe(true);

    // Outage on store.readAuxiliaryState -> verify() returns store_error -> gate returns 503.
    const failingStore = Object.assign(Object.create(store), {
      readAuxiliaryState: async () => {
        throw new Error('provider connection lost');
      },
    }) as DurableCoordinationStore;
    const outageBackend = createDurableApiTokenStore({
      store: failingStore,
      ownerId: 'dashboard-outage:1',
      now: () => clock.value,
      sleep: async () => undefined,
    });
    const gate = await resolveApiTokenRequestGateAsync({
      method: 'GET',
      pathname: '/api/sessions',
      authorizationHeader: `Bearer ${created.token}`,
      backend: outageBackend,
    });
    expect(gate).toEqual({ kind: 'deny503', error: 'api_token_store_unavailable' });

    // Create gate occupied -> fails closed with store_unavailable.
    const gateLease = await store.acquireSessionLease({
      sessionKey: DURABLE_API_TOKEN_CREATE_GATE_KEY,
      ownerId: 'other-replica',
      leaseDurationMs: 10_000,
    });
    expect(gateLease.kind).toBe('acquired');
    await expect(validStore.create({ name: 'blocked', scopes: ['status:read'] }))
      .rejects.toBeInstanceOf(DurableApiTokenStoreError);
    if (gateLease.kind === 'acquired') await store.releaseSessionLease(gateLease.lease);

    store.close();
  });

  it('polls active connections to tear down cross-replica revocations and natural expirations while tolerating transient store errors', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);

    const replicaA = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-a:1',
      now: () => clock.value,
      sleep: async () => undefined,
    });
    let failReads = false;
    const flakyStore = Object.assign(Object.create(store), {
      readAuxiliaryState: async (key: string) => {
        if (failReads) throw new Error('transient network blip');
        return store.readAuxiliaryState(key);
      },
    }) as DurableCoordinationStore;
    const replicaB = createDurableApiTokenStore({
      store: flakyStore,
      ownerId: 'dashboard-b:2',
      now: () => clock.value,
      sleep: async () => undefined,
    });

    const tokRevoke = await replicaA.create({ name: 'sse-1', scopes: ['sessions:read'], ttl: '24h' });
    const tokExpire = await replicaA.create({ name: 'sse-2', scopes: ['sessions:read'], ttl: '1h' });

    // Replica B verifies both -> both live in mirror.
    expect((await replicaB.verify(tokRevoke.token)).ok).toBe(true);
    expect((await replicaB.verify(tokExpire.token)).ok).toBe(true);

    // Transient store outage does NOT kill still-valid live connections.
    failReads = true;
    const droppedOnBlip: string[] = [];
    const blipResult = await replicaB.pollActiveTokens(
      [tokRevoke.record.id, tokExpire.record.id],
      id => droppedOnBlip.push(id),
    );
    expect(blipResult).toEqual({ checked: 2, revoked: 0, errors: 2 });
    expect(droppedOnBlip).toEqual([]);

    // Even during a store outage, a locally-expired token IS torn down immediately!
    clock.value += 60 * 60_000;
    const droppedOnExpiry: string[] = [];
    await replicaB.pollActiveTokens(
      [tokRevoke.record.id, tokExpire.record.id],
      id => droppedOnExpiry.push(id),
    );
    expect(droppedOnExpiry).toEqual([tokExpire.record.id]);
    expect(replicaB.isCachedTokenLive(tokExpire.record.id)).toBe(false);

    // Store recovers; Replica A revokes tokRevoke -> Replica B's poll tears it down.
    failReads = false;
    await replicaA.revoke(tokRevoke.record.id);
    const droppedOnRevoke: string[] = [];
    await replicaB.pollActiveTokens([tokRevoke.record.id], id => droppedOnRevoke.push(id));
    expect(droppedOnRevoke).toEqual([tokRevoke.record.id]);
    expect(replicaB.isCachedTokenLive(tokRevoke.record.id)).toBe(false);

    store.close();
  });

  it('wires HTTP /api/tokens routes and botmux token CLI cleanly against durable backend', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const backend = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-http:1',
      now: () => clock.value,
      sleep: async () => undefined,
    });

    const revokedBroadcasts: string[] = [];
    let failRevocationSync = false;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleDashboardApiTokensRoute(req, res, url, {
        legacyOwner: true,
        csrfValid: () => true,
        backend,
        onRevoked: async tokenId => {
          if (failRevocationSync) throw new Error('sync outage');
          revokedBroadcasts.push(tokenId);
        },
        now: () => clock.value,
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // POST /api/tokens creates in durable store.
      const createRes = await fetch(`${baseUrl}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'webhook-client', scopes: ['trigger'], ttl: '7d' }),
      });
      expect(createRes.status).toBe(201);
      const createBody = await createRes.json() as { ok: boolean; token: string; record: { id: string } };
      expect(createBody.ok).toBe(true);

      // Gate authorizes allowed route and denies forbidden scope/route.
      const allowGate = await resolveApiTokenRequestGateAsync({
        method: 'POST',
        pathname: '/api/trigger',
        authorizationHeader: `Bearer ${createBody.token}`,
        backend,
      });
      expect(allowGate.kind).toBe('allow');
      if (allowGate.kind === 'allow') {
        expect(allowGate.authSessionId).toBe(apiTokenAuthSessionId(createBody.record.id));
        expect(allowGate.allowOwnerActor).toBe(false);
      }

      const denyScopeGate = await resolveApiTokenRequestGateAsync({
        method: 'GET',
        pathname: '/api/sessions',
        authorizationHeader: `Bearer ${createBody.token}`,
        backend,
      });
      expect(denyScopeGate.kind).toBe('deny403');

      // DELETE fails with 503 if cluster revocation sync fails, and retry succeeds idempotently.
      failRevocationSync = true;
      const failDel = await fetch(`${baseUrl}/api/tokens/${createBody.record.id}`, { method: 'DELETE' });
      expect(failDel.status).toBe(503);

      failRevocationSync = false;
      const retryDel = await fetch(`${baseUrl}/api/tokens/${createBody.record.id}`, { method: 'DELETE' });
      expect(retryDel.status).toBe(200);
      const retryBody = await retryDel.json() as { alreadyRevoked: boolean };
      expect(retryBody.alreadyRevoked).toBe(true);
      expect(revokedBroadcasts).toEqual([createBody.record.id]);

      // CLI create / list / revoke against durable backend + revocation broadcast.
      const cliOut: string[] = [];
      const cliBroadcasts: string[] = [];
      const cCode = await runApiTokenCommand(
        ['create', '--name', 'cli-job', '--scopes', 'status:read', '--json'],
        {
          backend,
          stdout: line => cliOut.push(line),
          stderr: () => undefined,
          notifyRevoked: async () => undefined,
        },
      );
      expect(cCode).toBe(0);
      const cliCreated = JSON.parse(cliOut.join('\n')) as { ok: boolean; record: { id: string } };
      expect(cliCreated.ok).toBe(true);

      const rCode = await runApiTokenCommand(
        ['revoke', cliCreated.record.id, '--json'],
        {
          backend,
          publishRevocationIntent: async id => { cliBroadcasts.push(id); },
          stdout: () => undefined,
          stderr: () => undefined,
          notifyRevoked: async () => undefined,
        },
      );
      expect(rCode).toBe(0);
      expect(cliBroadcasts).toEqual([cliCreated.record.id]);

      // CLI fails loudly if revocation broadcast rejects so operator knows to retry.
      const errOut: string[] = [];
      const failCliCode = await runApiTokenCommand(
        ['revoke', cliCreated.record.id],
        {
          backend,
          publishRevocationIntent: async () => { throw new Error('cluster sync down'); },
          stdout: () => undefined,
          stderr: line => errOut.push(line),
          notifyRevoked: async () => undefined,
        },
      );
      expect(failCliCode).toBe(1);
      expect(errOut.join('\n')).toContain('跨副本撤销广播失败');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });

  it('integrates with durable-auxiliary-gc to retain active/recent tokens and prune inactive tokens past 30d', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);

    const tokens = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-a:1',
      now: () => clock.value,
      sleep: async () => undefined,
    });

    const activeForever = await tokens.create({ name: 'forever', scopes: ['status:read'], ttl: 'never' });
    const expiredSoon = await tokens.create({ name: 'short', scopes: ['status:read'], ttl: '1h' });
    const revokedSoon = await tokens.create({ name: 'revoked', scopes: ['status:read'], ttl: '365d' });

    await tokens.revoke(revokedSoon.record.id);

    const gc = createDurableAuxiliaryGc({
      store,
      ownerId: 'gc-replica-a',
      now: () => clock.value,
    });

    // At 29 days later: expired and revoked tokens are still inside 30d retention -> nothing pruned.
    clock.value += 29 * 24 * 60 * 60_000;
    const beforeCutoff = await gc.sweepOnce();
    expect(beforeCutoff.byNamespace['api-token']?.deleted ?? 0).toBe(0);

    // At 31 days later: both expired and revoked tokens pass 30d grace and are pruned; activeForever remains!
    clock.value += 2 * 24 * 60 * 60_000;
    const afterCutoff = await gc.sweepOnce();
    expect(afterCutoff.byNamespace['api-token']?.deleted).toBe(2);

    expect(await store.readAuxiliaryState(`${API_TOKEN_GC_PREFIX}${activeForever.record.id}`)).toBeDefined();
    expect(await store.readAuxiliaryState(`${API_TOKEN_GC_PREFIX}${expiredSoon.record.id}`)).toBeUndefined();
    expect(await store.readAuxiliaryState(`${API_TOKEN_GC_PREFIX}${revokedSoon.record.id}`)).toBeUndefined();

    // Verify parseDurableApiTokenRecord rejects invalid envelopes cleanly.
    expect(() => parseDurableApiTokenRecord({ version: 2, type: 'botmux.api-token' })).toThrow();
    expect(durableApiTokenKey(activeForever.record.id)).toBe(`${DURABLE_API_TOKEN_PREFIX}${activeForever.record.id}`);

    store.close();
  });

  it('R2-P2-1: a stale active verify cannot resurrect a revoked mirror entry', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const revoker = createDurableApiTokenStore({
      store, ownerId: 'replica-a:1', now: () => clock.value, sleep: async () => undefined,
    });
    const victim = createDurableApiTokenStore({
      store, ownerId: 'replica-b:2', now: () => clock.value, sleep: async () => undefined,
    });

    const created = await revoker.create({ name: 'sse-race', scopes: ['sessions:read'], ttl: '24h' });
    const id = created.record.id;
    const key = durableApiTokenKey(id);
    const activeRowBeforeRevoke = await store.readAuxiliaryState(key);
    expect(activeRowBeforeRevoke?.revision).toBe(1);

    // The real SSE lifecycle: the connection's initial authenticated verify
    // populates the mirror before any racing concurrent verify.
    expect((await victim.verify(created.token)).ok).toBe(true);
    expect(victim.isCachedTokenLive(id)).toBe(true);

    // Hold the next victim read (the racing stale verify) until after revoke.
    let resolveStaleRead: (row: unknown) => void = () => undefined;
    const staleRead = new Promise<unknown>(resolve => { resolveStaleRead = resolve; });
    const baseRead = store.readAuxiliaryState.bind(store);
    let armed = false;
    store.readAuxiliaryState = (async (k: string) => {
      if (k === key && armed) {
        armed = false;
        return staleRead;
      }
      return baseRead(k);
    }) as typeof store.readAuxiliaryState;

    armed = true;
    const staleVerify = victim.verify(created.token);
    await new Promise(resolve => setTimeout(resolve, 50));

    const rev = await revoker.revoke(id);
    expect(rev.alreadyRevoked).toBe(false);

    const newerVerify = await victim.verify(created.token);
    expect(newerVerify).toEqual({ ok: false, reason: 'revoked' });
    expect(victim.isCachedTokenLive(id)).toBe(false);

    resolveStaleRead(activeRowBeforeRevoke);
    const staleResult = await staleVerify;
    // The stale one-shot auth may still resolve ok (its read started before the
    // revoke), but its older row revision must not downgrade the mirror: the
    // synchronous SSE liveness gate must stay closed.
    expect(staleResult.ok).toBe(true);
    expect(victim.isCachedTokenLive(id)).toBe(false);

    const polled = await victim.pollActiveTokens([id], () => undefined);
    expect(polled.revoked).toBe(1);
    expect(victim.isCachedTokenLive(id)).toBe(false);

    store.close();
  });

  it('R2-P2-2: concurrent same-owner creates serialize and enforce the active cap', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const backend = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-same-owner:1',
      now: () => clock.value,
      sleep: async () => undefined,
      maxActiveRecords: 1,
    });

    const outcomes = await Promise.allSettled([
      backend.create({ name: 'c1', scopes: ['status:read'] }),
      backend.create({ name: 'c2', scopes: ['status:read'] }),
    ]);
    const fulfilled = outcomes.filter(o => o.status === 'fulfilled');
    const rejected = outcomes.filter(o => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === 'rejected') {
      expect((rejected[0].reason as DurableApiTokenStoreError).code).toBe('limit_reached');
    }
    const list = await backend.list();
    expect(list.filter(r => r.status === 'active')).toHaveLength(1);

    store.close();
  });

  it('R2-P3: list() fails closed when pagination reaches the scan ceiling', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const seeded = createDurableApiTokenStore({
      store, ownerId: 'seed:1', now: () => clock.value, sleep: async () => undefined,
    });
    await seeded.create({ name: 'one', scopes: ['status:read'] });
    await seeded.create({ name: 'two', scopes: ['status:read'] });

    const truncated = createDurableApiTokenStore({
      store,
      ownerId: 'lister:1',
      now: () => clock.value,
      sleep: async () => undefined,
      pageLimit: 1,
      maxPages: 1,
    });
    await expect(truncated.list()).rejects.toMatchObject({ code: 'store_unavailable' });

    store.close();
  });

  it('R3-P2-corrupt: a corrupt newer read keeps the mirror fenced against a stale active read', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const seeded = createDurableApiTokenStore({
      store, ownerId: 'seed:1', now: () => clock.value, sleep: async () => undefined,
    });
    const victim = createDurableApiTokenStore({
      store, ownerId: 'replica-b:2', now: () => clock.value, sleep: async () => undefined,
    });

    const created = await seeded.create({ name: 'sse-corrupt', scopes: ['sessions:read'], ttl: '24h' });
    const id = created.record.id;
    const key = durableApiTokenKey(id);
    const activeRowBeforeCorrupt = await store.readAuxiliaryState(key);
    expect(activeRowBeforeCorrupt?.revision).toBe(1);

    // Initial authenticated verify (the SSE connection setup) populates the mirror.
    expect((await victim.verify(created.token)).ok).toBe(true);
    expect(victim.isCachedTokenLive(id)).toBe(true);

    let resolveStaleRead: (row: unknown) => void = () => undefined;
    const staleRead = new Promise<unknown>(resolve => { resolveStaleRead = resolve; });
    const baseRead = store.readAuxiliaryState.bind(store);
    let armed = false;
    store.readAuxiliaryState = (async (k: string) => {
      if (k === key && armed) {
        armed = false;
        return staleRead;
      }
      return baseRead(k);
    }) as typeof store.readAuxiliaryState;

    armed = true;
    const staleVerify = victim.verify(created.token);
    await new Promise(resolve => setTimeout(resolve, 50));

    // Overwrite the row with a corrupt revision-2 envelope.
    const lease = await store.acquireSessionLease({
      sessionKey: key, ownerId: 'corrupt-writer', leaseDurationMs: 10_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected gate lease');
    await store.writeAuxiliaryState({
      lease: lease.lease,
      expectedRevision: 1,
      value: { version: 1, type: 'botmux.api-token', id: 'tok_0000000000000000' } as DurableJson,
    });
    await store.releaseSessionLease(lease.lease);

    const newerVerify = await victim.verify(created.token);
    expect(newerVerify).toEqual({ ok: false, reason: 'invalid' });

    resolveStaleRead(activeRowBeforeCorrupt);
    const staleResult = await staleVerify;
    expect(staleResult.ok).toBe(true);
    // The corrupt fail-closed observation fences the existing mirror entry; the
    // stale revision-1 active snapshot must not resurrect it.
    expect(victim.isCachedTokenLive(id)).toBe(false);

    store.close();
  });

  it('R3-P2-missing: a missing newer read keeps the mirror fenced against a stale active read', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const seeded = createDurableApiTokenStore({
      store, ownerId: 'seed:1', now: () => clock.value, sleep: async () => undefined,
    });
    const victim = createDurableApiTokenStore({
      store, ownerId: 'replica-b:2', now: () => clock.value, sleep: async () => undefined,
    });

    const created = await seeded.create({ name: 'sse-missing', scopes: ['sessions:read'], ttl: '24h' });
    const id = created.record.id;
    const key = durableApiTokenKey(id);
    const activeRowBeforeDelete = await store.readAuxiliaryState(key);
    expect(activeRowBeforeDelete?.revision).toBe(1);

    // Initial authenticated verify populates the mirror for the bound connection.
    expect((await victim.verify(created.token)).ok).toBe(true);
    expect(victim.isCachedTokenLive(id)).toBe(true);

    let resolveStaleRead: (row: unknown) => void = () => undefined;
    const staleRead = new Promise<unknown>(resolve => { resolveStaleRead = resolve; });
    const baseRead = store.readAuxiliaryState.bind(store);
    let armed = false;
    store.readAuxiliaryState = (async (k: string) => {
      if (k === key && armed) {
        armed = false;
        return staleRead;
      }
      return baseRead(k);
    }) as typeof store.readAuxiliaryState;

    armed = true;
    const staleVerify = victim.verify(created.token);
    await new Promise(resolve => setTimeout(resolve, 50));

    // Delete the row (e.g. post-retention removal) at revision 1.
    const lease = await store.acquireSessionLease({
      sessionKey: key, ownerId: 'gc-writer', leaseDurationMs: 10_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected gate lease');
    const deleted = await store.deleteAuxiliaryState!({
      lease: lease.lease, expectedRevision: 1,
    });
    expect(deleted.kind).toBe('deleted');
    await store.releaseSessionLease(lease.lease);

    const newerVerify = await victim.verify(created.token);
    expect(newerVerify).toEqual({ ok: false, reason: 'invalid' });

    resolveStaleRead(activeRowBeforeDelete);
    const staleResult = await staleVerify;
    expect(staleResult.ok).toBe(true);
    expect(victim.isCachedTokenLive(id)).toBe(false);

    store.close();
  });

  it('R4-P2-flood: unauthenticated missing-id traffic cannot evict bound live mirror entries', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const backend = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    const created = await backend.create({ name: 'bound-sse', scopes: ['sessions:read'], ttl: '24h' });
    const validId = created.record.id;
    expect((await backend.verify(created.token)).ok).toBe(true);
    expect(backend.isCachedTokenLive(validId)).toBe(true);

    // Flood 1,001 unique well-formed but nonexistent Bearer ids (no credential).
    for (let i = 0; i < 1001; i += 1) {
      const hex = i.toString(16).padStart(16, '0').slice(-16);
      const fakeId = `tok_${hex}`;
      const fakeBearer = `${API_TOKEN_PREFIX}${fakeId}_${'a'.repeat(32)}`;
      const result = await backend.verify(fakeBearer);
      expect(result.ok).toBe(false);
    }

    // The legitimate bound connection's fence must survive the flood.
    expect(backend.isCachedTokenLive(validId)).toBe(true);

    store.close();
  });

  it('R3-sticky: a local revoke mark at revision 0 survives a later active row revision 1', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const backend = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    const created = await backend.create({ name: 'sticky-only', scopes: ['status:read'] });
    const id = created.record.id;

    // Local revocation intent without a row revision (peer tombstone teardown).
    backend.markRevokedLocally(id);
    expect(backend.isCachedTokenLive(id)).toBe(false);

    // The durable row is still active at revision 1; a verify reads it and would
    // otherwise overwrite the mirror. The sticky terminal bit must win.
    const verified = await backend.verify(created.token);
    expect(verified.ok).toBe(true);
    expect(backend.isCachedTokenLive(id)).toBe(false);

    store.close();
  });

  it('R3-gate-renewal: the create-gate lease is renewed while a slow scan is in flight', async () => {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);

    let renewCalls = 0;
    const baseRenew = store.renewSessionLease.bind(store);
    store.renewSessionLease = (async (input: Parameters<DurableCoordinationStore['renewSessionLease']>[0]) => {
      if (input.lease.sessionKey === DURABLE_API_TOKEN_CREATE_GATE_KEY) renewCalls += 1;
      return baseRenew(input);
    }) as typeof store.renewSessionLease;

    const baseList = store.listAuxiliaryStates!.bind(store);
    store.listAuxiliaryStates = (async (input: Parameters<NonNullable<DurableCoordinationStore['listAuxiliaryStates']>>[0]) => {
      if (input.prefix.startsWith(DURABLE_API_TOKEN_PREFIX)) {
        await new Promise(resolve => setTimeout(resolve, 1300)); // slower than the 1s renewal tick
      }
      return baseList(input);
    }) as typeof store.listAuxiliaryStates;

    const backend = createDurableApiTokenStore({
      store,
      ownerId: 'dashboard-renew:1',
      now: () => clock.value,
      sleep: async () => undefined,
      leaseDurationMs: 3000,
    });

    const created = await backend.create({ name: 'slow-scan', scopes: ['status:read'] });
    expect(created.record.id).toMatch(/^tok_[a-f0-9]{16}$/);
    expect(renewCalls).toBeGreaterThanOrEqual(1);

    store.close();
  }, 30_000);

  // The first in-flight verify for an id may have no prior mirror entry. A newer
  // terminal verdict must fence the delayed stale active read, while unrelated
  // unknown-id traffic must neither evict that fence nor allocate live entries.
  async function runEmptyMirrorRace(
    kind: 'revoked' | 'missing' | 'corrupt' | 'local-mark',
    options: { floodUnknownIds?: number } = {},
  ): Promise<void> {
    const clock = { value: 1_750_000_000_000 };
    const store = createTempStore(clock);
    const seeded = createDurableApiTokenStore({
      store, ownerId: 'seed:1', now: () => clock.value, sleep: async () => undefined,
    });
    const victim = createDurableApiTokenStore({
      store, ownerId: 'victim:1', now: () => clock.value, sleep: async () => undefined,
    });

    const created = await seeded.create({ name: `race-${kind}`, scopes: ['sessions:read'], ttl: '24h' });
    const id = created.record.id;
    const key = durableApiTokenKey(id);
    const activeRow = await store.readAuxiliaryState(key);
    expect(activeRow?.revision).toBe(1);

    let resolveStaleRead: (row: unknown) => void = () => undefined;
    const staleRead = new Promise<unknown>(resolve => { resolveStaleRead = resolve; });
    const baseRead = store.readAuxiliaryState.bind(store);
    let armed = false;
    store.readAuxiliaryState = (async (k: string) => {
      if (k === key && armed) {
        armed = false;
        return staleRead;
      }
      return baseRead(k);
    }) as typeof store.readAuxiliaryState;

    // The victim has never run verify/create/poll: both its maps are empty.
    armed = true;
    const staleVerify = victim.verify(created.token);
    await new Promise(resolve => setTimeout(resolve, 50));

    if (kind === 'revoked') {
      const revoker = createDurableApiTokenStore({
        store, ownerId: 'revoker:1', now: () => clock.value, sleep: async () => undefined,
      });
      await revoker.revoke(id);
    } else if (kind === 'missing') {
      const lease = await store.acquireSessionLease({ sessionKey: key, ownerId: 'gc-writer', leaseDurationMs: 10_000 });
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      const deleted = await store.deleteAuxiliaryState!({ lease: lease.lease, expectedRevision: activeRow!.revision });
      expect(deleted.kind).toBe('deleted');
      await store.releaseSessionLease(lease.lease);
    } else if (kind === 'corrupt') {
      const lease = await store.acquireSessionLease({ sessionKey: key, ownerId: 'corrupt-writer', leaseDurationMs: 10_000 });
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      const written = await store.writeAuxiliaryState({
        lease: lease.lease,
        expectedRevision: activeRow!.revision,
        value: { version: 1, type: 'botmux.api-token', id: 'tok_0000000000000000' } as DurableJson,
      });
      expect(written.kind).toBe('written');
      await store.releaseSessionLease(lease.lease);
    }

    if (kind === 'local-mark') {
      // No newer verify supplies a fence: the local teardown itself must protect
      // this first pending authentication even though the live mirror is empty.
      victim.markRevokedLocally(id);
    } else {
      const newerVerify = await victim.verify(created.token);
      if (kind === 'revoked') {
        expect(newerVerify).toEqual({ ok: false, reason: 'revoked' });
      } else {
        expect(newerVerify).toEqual({ ok: false, reason: 'invalid' });
      }
    }

    // Keep every unknown id in flight together: sequential negative verifies are
    // cleaned on completion and intentionally never need to exercise the ceiling.
    await Promise.all(Array.from({ length: options.floodUnknownIds ?? 0 }, async (_, i) => {
      const fakeId = `tok_${i.toString(16).padStart(16, '0')}`;
      const result = await victim.verify(`${API_TOKEN_PREFIX}${fakeId}_${'a'.repeat(32)}`);
      expect(result).toEqual({ ok: false, reason: 'invalid' });
    }));
    expect(victim.isCachedTokenLive(id)).toBe(false);

    resolveStaleRead(activeRow);
    const staleResult = await staleVerify;
    expect(staleResult.ok).toBe(true);
    // The terminal fence must suppress the stale active snapshot even though no
    // live mirror entry existed before the race.
    expect(victim.isCachedTokenLive(id)).toBe(false);

    store.close();
  }

  it('R6-mirror-empty-revoked: first in-flight stale read cannot build live after revoke', async () => {
    await runEmptyMirrorRace('revoked');
  });

  it('R6-mirror-empty-missing: first in-flight stale read cannot build live after row deletion', async () => {
    await runEmptyMirrorRace('missing');
  });

  it('R6-mirror-empty-corrupt: first in-flight stale read cannot build live after corruption', async () => {
    await runEmptyMirrorRace('corrupt');
  });

  it('R6-mirror-empty-revoked-flood: unknown-id traffic cannot evict the pending terminal fence', async () => {
    await runEmptyMirrorRace('revoked', { floodUnknownIds: 4097 });
  });

  it('R6-mirror-empty-local-mark: local teardown fences the first pending verify without a newer verify', async () => {
    await runEmptyMirrorRace('local-mark');
  });
});
