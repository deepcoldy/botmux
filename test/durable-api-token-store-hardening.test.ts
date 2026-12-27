import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  API_TOKEN_PREFIX,
  createApiToken,
  hashApiTokenSecret,
} from '../src/dashboard/api-tokens.js';
import {
  DURABLE_API_TOKEN_CREATE_GATE_KEY,
  DURABLE_API_TOKEN_PREFIX,
  DURABLE_API_TOKEN_SEEN_PREFIX,
  DURABLE_API_TOKEN_TYPE,
  DURABLE_API_TOKEN_VERSION,
  DurableApiTokenStoreError,
  createDurableApiTokenStore,
  durableApiTokenKey,
  ensureApiTokenSeenEvidence,
  migrateLocalApiTokensIntoDurable,
  parseDurableApiTokenRecord,
} from '../src/services/durable-api-token-store.js';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
  SessionLease,
} from '../src/services/durable-coordination.js';

const tempDirs: string[] = [];

function createFixture(clockStart = 1_750_000_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-api-token-hardening-'));
  tempDirs.push(dir);
  const clock = { value: clockStart };
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), {
    now: () => clock.value,
  });
  const tokensPath = join(dir, '.api-tokens.json');
  return { dir, clock, store, tokensPath };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('durable-api-token-store hardening', () => {
  describe('terminal fence retention, eviction resilience, and fail-closed read paths', () => {
    it('retains a confirmed terminal fence after verify on an uncached revoked token and resists unknown-id floods', async () => {
      const { store, clock } = createFixture();
      try {
        const revoker = createDurableApiTokenStore({
          store,
          ownerId: 'revoker:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });
        const victim = createDurableApiTokenStore({
          store,
          ownerId: 'victim:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });

        const created = await revoker.create({ name: 'uncached-revoked', scopes: ['status:read'], ttl: '24h' });
        const id = created.record.id;
        const key = durableApiTokenKey(id);
        const staleActiveRow = await store.readAuxiliaryState(key);
        expect(staleActiveRow?.revision).toBe(1);

        // Revoke on revoker before victim ever caches the token in liveMirror.
        await revoker.revoke(id);

        // Victim verifies once and observes the confirmed revocation (liveMirror has no entry for id).
        expect(await victim.verify(created.token)).toEqual({ ok: false, reason: 'revoked' });

        // Flood 4,100 nonexistent Bearer ids; unknown missing ids must never evict confirmed terminal fences.
        for (let i = 0; i < 4_100; i += 1) {
          const fakeId = `tok_${i.toString(16).padStart(16, '0')}`;
          const res = await victim.verify(`${API_TOKEN_PREFIX}${fakeId}_${'a'.repeat(32)}`);
          expect(res).toEqual({ ok: false, reason: 'invalid' });
        }

        // Now serve a stale active snapshot (e.g. lagging read replica) to victim.isLive and victim.pollActiveTokens.
        const baseRead = store.readAuxiliaryState.bind(store);
        store.readAuxiliaryState = (async (k: string) => {
          if (k === key) return staleActiveRow;
          return baseRead(k);
        }) as typeof store.readAuxiliaryState;

        expect(await victim.isLive(id)).toBe(false);
        expect(victim.isCachedTokenLive(id)).toBe(false);

        const dropped: string[] = [];
        const polled = await victim.pollActiveTokens([id], tokenId => dropped.push(tokenId));
        expect(polled).toEqual({ checked: 1, revoked: 1, errors: 0 });
        expect(dropped).toEqual([id]);
        expect(victim.isCachedTokenLive(id)).toBe(false);
      } finally {
        store.close();
      }
    });

    it('preserves markRevokedLocally for uncached tokens and tokens evicted from liveMirror LRU', async () => {
      const { store, clock } = createFixture();
      try {
        const replicaA = createDurableApiTokenStore({
          store,
          ownerId: 'replica-a:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });
        const replicaB = createDurableApiTokenStore({
          store,
          ownerId: 'replica-b:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });

        const uncached = await replicaA.create({ name: 'peer-uncached', scopes: ['status:read'], ttl: '24h' });
        const evicted = await replicaA.create({ name: 'will-evict', scopes: ['status:read'], ttl: '24h' });

        // 1) Cross-replica revocation broadcast arrives on replicaB BEFORE replicaB ever saw `uncached`.
        replicaB.markRevokedLocally(uncached.record.id);
        // Even though the durable row is still active, local terminal fence must block isLive & poll.
        expect(await replicaB.isLive(uncached.record.id)).toBe(false);
        expect(replicaB.isCachedTokenLive(uncached.record.id)).toBe(false);

        // 2) `evicted` enters liveMirror, gets marked revoked locally, then 1,005 active tokens evict liveMirror (cap=1000).
        expect((await replicaB.verify(evicted.token)).ok).toBe(true);
        expect(replicaB.isCachedTokenLive(evicted.record.id)).toBe(true);
        replicaB.markRevokedLocally(evicted.record.id);
        expect(replicaB.isCachedTokenLive(evicted.record.id)).toBe(false);

        // Populate 1,005 distinct active tokens via synthetic store reads to force liveMirror LRU eviction of `evicted`.
        const syntheticRows = new Map<string, DurableAuxiliaryStateRecord>();
        const syntheticBearers: string[] = [];
        for (let i = 0; i < 1_005; i += 1) {
          const fakeId = `tok_${(0x100000 + i).toString(16).padStart(16, '0')}`;
          const bearer = `${API_TOKEN_PREFIX}${fakeId}_${'b'.repeat(32)}`;
          syntheticBearers.push(bearer);
          syntheticRows.set(durableApiTokenKey(fakeId), {
            stateKey: durableApiTokenKey(fakeId),
            revision: 1,
            updatedAt: clock.value,
            value: {
              version: DURABLE_API_TOKEN_VERSION,
              type: DURABLE_API_TOKEN_TYPE,
              id: fakeId,
              name: `churn-${i}`,
              tokenHash: hashApiTokenSecret(bearer),
              tokenHint: 'bbbbbb',
              scopes: ['status:read'],
              createdAt: clock.value,
              expiresAt: null,
              revokedAt: null,
            } as unknown as DurableJson,
          });
        }
        const baseRead = store.readAuxiliaryState.bind(store);
        store.readAuxiliaryState = (async (k: string) => {
          const hit = syntheticRows.get(k);
          if (hit) return hit;
          return baseRead(k);
        }) as typeof store.readAuxiliaryState;

        for (const bearer of syntheticBearers) {
          expect((await replicaB.verify(bearer)).ok).toBe(true);
        }

        // `evicted` was evicted from the 1,000-entry liveMirror, but its terminal fence must still block isLive & poll.
        expect(await replicaB.isLive(evicted.record.id)).toBe(false);
        expect(replicaB.isCachedTokenLive(evicted.record.id)).toBe(false);
        const dropped: string[] = [];
        const polled = await replicaB.pollActiveTokens([evicted.record.id], id => dropped.push(id));
        expect(polled).toEqual({ checked: 1, revoked: 1, errors: 0 });
        expect(dropped).toEqual([evicted.record.id]);
      } finally {
        store.close();
      }
    });

    it('fences in-flight isLive and pollActiveTokens reads against concurrent revocation and missing rows', async () => {
      const { store, clock } = createFixture();
      try {
        const seeded = createDurableApiTokenStore({
          store,
          ownerId: 'seed:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });
        const victim = createDurableApiTokenStore({
          store,
          ownerId: 'victim:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });

        const tokIsLive = await seeded.create({ name: 'islive-race', scopes: ['sessions:read'], ttl: '24h' });
        const tokPoll = await seeded.create({ name: 'poll-race', scopes: ['sessions:read'], ttl: '24h' });
        const isLiveKey = durableApiTokenKey(tokIsLive.record.id);
        const pollKey = durableApiTokenKey(tokPoll.record.id);
        const staleIsLiveRow = await store.readAuxiliaryState(isLiveKey);
        const stalePollRow = await store.readAuxiliaryState(pollKey);
        expect(staleIsLiveRow).toBeDefined();
        expect(stalePollRow).toBeDefined();

        const holdIsLive = deferred<DurableAuxiliaryStateRecord | undefined>();
        const holdPoll = deferred<DurableAuxiliaryStateRecord | undefined>();
        const isLiveReadEntered = deferred<void>();
        const pollReadEntered = deferred<void>();
        let interceptIsLive = true;
        let interceptPoll = true;

        const baseRead = store.readAuxiliaryState.bind(store);
        store.readAuxiliaryState = (async (k: string) => {
          if (k === isLiveKey && interceptIsLive) {
            interceptIsLive = false;
            isLiveReadEntered.resolve();
            return holdIsLive.promise;
          }
          if (k === pollKey && interceptPoll) {
            interceptPoll = false;
            pollReadEntered.resolve();
            return holdPoll.promise;
          }
          return baseRead(k);
        }) as typeof store.readAuxiliaryState;

        // 1) Start isLive on an empty mirror; delete the row and observe it missing via verify while isLive is in flight.
        const pendingIsLive = victim.isLive(tokIsLive.record.id);
        await isLiveReadEntered.promise;

        const delLease = await store.acquireSessionLease({
          sessionKey: isLiveKey,
          ownerId: 'gc-del',
          leaseDurationMs: 10_000,
        });
        if (delLease.kind !== 'acquired') throw new Error('expected lease');
        expect((await store.deleteAuxiliaryState({ lease: delLease.lease, expectedRevision: 1 })).kind).toBe('deleted');
        await store.releaseSessionLease(delLease.lease);

        expect(await victim.verify(tokIsLive.token)).toEqual({ ok: false, reason: 'invalid' });

        // Release stale active snapshot to in-flight isLive -> must return false and leave mirror closed.
        holdIsLive.resolve(staleIsLiveRow);
        expect(await pendingIsLive).toBe(false);
        expect(victim.isCachedTokenLive(tokIsLive.record.id)).toBe(false);

        // 2) Start pollActiveTokens on tokPoll; markRevokedLocally while poll read is in flight.
        const dropped: string[] = [];
        const pendingPoll = victim.pollActiveTokens([tokPoll.record.id], id => dropped.push(id));
        await pollReadEntered.promise;

        victim.markRevokedLocally(tokPoll.record.id);
        holdPoll.resolve(stalePollRow);

        const pollResult = await pendingPoll;
        expect(pollResult).toEqual({ checked: 1, revoked: 1, errors: 0 });
        expect(dropped).toEqual([tokPoll.record.id]);
        expect(victim.isCachedTokenLive(tokPoll.record.id)).toBe(false);
      } finally {
        store.close();
      }
    });

    it('isolates throwing onInactive callbacks in pollActiveTokens so remaining revoked tokens are still torn down', async () => {
      const { store, clock } = createFixture();
      try {
        const warnings: string[] = [];
        const backend = createDurableApiTokenStore({
          store,
          ownerId: 'poller:1',
          now: () => clock.value,
          sleep: async () => undefined,
          onWarn: msg => warnings.push(msg),
        });

        const t1 = await backend.create({ name: 'bad-cb', scopes: ['sessions:read'] });
        const t2 = await backend.create({ name: 'next-revoked', scopes: ['sessions:read'] });
        const t3 = await backend.create({ name: 'still-live', scopes: ['sessions:read'] });

        await backend.revoke(t1.record.id);
        await backend.revoke(t2.record.id);

        const received: string[] = [];
        const result = await backend.pollActiveTokens(
          [t1.record.id, t2.record.id, t3.record.id],
          tokenId => {
            received.push(tokenId);
            if (tokenId === t1.record.id) {
              throw new Error('simulated websocket destroy failure');
            }
          },
        );

        expect(received).toEqual([t1.record.id, t2.record.id]);
        expect(result).toEqual({ checked: 3, revoked: 2, errors: 1 });
        expect(warnings.some(w => w.includes('onInactive callback failed'))).toBe(true);
        expect(backend.isCachedTokenLive(t3.record.id)).toBe(true);
      } finally {
        store.close();
      }
    });

    it('fails closed locally when revoke encounters a corrupt durable record', async () => {
      const { store, clock } = createFixture();
      try {
        const backend = createDurableApiTokenStore({
          store,
          ownerId: 'dashboard:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });

        const created = await backend.create({ name: 'will-corrupt', scopes: ['status:read'], ttl: '24h' });
        const id = created.record.id;
        const key = durableApiTokenKey(id);
        expect(backend.isCachedTokenLive(id)).toBe(true);

        // Overwrite with a corrupt higher-revision record.
        const lease = await store.acquireSessionLease({
          sessionKey: key,
          ownerId: 'corruptor',
          leaseDurationMs: 10_000,
        });
        if (lease.kind !== 'acquired') throw new Error('expected lease');
        const written = await store.writeAuxiliaryState({
          lease: lease.lease,
          expectedRevision: 1,
          value: { version: 1, type: DURABLE_API_TOKEN_TYPE, id, scopes: ['status:read', null] } as unknown as DurableJson,
        });
        expect(written.kind).toBe('written');
        await store.releaseSessionLease(lease.lease);

        await expect(backend.revoke(id)).rejects.toMatchObject({ code: 'store_unavailable' });
        // Even though revoke threw store_unavailable, the local mirror and terminal fence must close immediately.
        expect(backend.isCachedTokenLive(id)).toBe(false);
        expect(await backend.isLive(id)).toBe(false);
      } finally {
        store.close();
      }
    });
  });

  describe('migration anti-resurrection under concurrent GC and input validation', () => {
    it('scans token prefix strictly before seen prefix so GC interleaving between scans never resurrects a deleted token', async () => {
      const { store, clock, tokensPath } = createFixture();
      try {
        const legacy = createApiToken({
          name: 'scan-order-race',
          scopes: ['status:read'],
          ttl: 'never',
          tokensPath,
          now: () => clock.value,
        });
        const id = legacy.record.id;
        const tokenKey = durableApiTokenKey(id);
        const seenKey = `${DURABLE_API_TOKEN_SEEN_PREFIX}${id}`;

        // Initial import + revoke so the durable token exists, then delete seen evidence
        // to simulate a token row awaiting GC backstop.
        const initial = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'seed:1', tokensPath });
        expect(initial.imported).toBe(1);
        const durable = createDurableApiTokenStore({
          store,
          ownerId: 'dashboard:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });
        await durable.revoke(id);

        // Remove seen row to set up the exact race: token row exists, seen does NOT yet exist.
        const seenLease = await store.acquireSessionLease({
          sessionKey: seenKey,
          ownerId: 'setup-del-seen',
          leaseDurationMs: 10_000,
        });
        if (seenLease.kind !== 'acquired') throw new Error('expected lease');
        await store.deleteAuxiliaryState({ lease: seenLease.lease, expectedRevision: 1 });
        await store.releaseSessionLease(seenLease.lease);

        // Simulate GC completing (write seen -> delete token) BEFORE token scan finishes,
        // and verify scan order is strictly TOKEN_PREFIX then SEEN_PREFIX.
        const scanOrder: string[] = [];
        let gcInjected = false;
        const baseList = store.listAuxiliaryStates.bind(store);
        store.listAuxiliaryStates = (async input => {
          scanOrder.push(input.prefix);
          if (input.prefix === DURABLE_API_TOKEN_PREFIX && !gcInjected) {
            gcInjected = true;
            // GC runs its write-seen-then-delete sequence right before token scan reads.
            await ensureApiTokenSeenEvidence(store, id, 'gc:race');
            const tokLease = await store.acquireSessionLease({
              sessionKey: tokenKey,
              ownerId: 'gc:race',
              leaseDurationMs: 10_000,
            });
            if (tokLease.kind !== 'acquired') throw new Error('expected token lease');
            const currentTok = await store.readAuxiliaryState(tokenKey);
            await store.deleteAuxiliaryState({
              lease: tokLease.lease,
              expectedRevision: currentTok!.revision,
            });
            await store.releaseSessionLease(tokLease.lease);
          }
          return baseList(input);
        }) as typeof store.listAuxiliaryStates;

        const rerun = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'migrator:2', tokensPath });
        expect(scanOrder).toEqual([DURABLE_API_TOKEN_PREFIX, DURABLE_API_TOKEN_SEEN_PREFIX]);
        expect(rerun).toEqual({ total: 1, imported: 0, existing: 1, failed: 0 });
        expect(await store.readAuxiliaryState(tokenKey)).toBeUndefined();
        expect(await store.readAuxiliaryState(seenKey)).toBeDefined();
      } finally {
        store.close();
      }
    });

    it('re-checks seen ledger inside the per-key lease to block resurrection when GC runs after initial scans', async () => {
      const { store, clock, tokensPath } = createFixture();
      try {
        const legacy = createApiToken({
          name: 'post-scan-gc-race',
          scopes: ['status:read'],
          ttl: 'never',
          tokensPath,
          now: () => clock.value,
        });
        const id = legacy.record.id;
        const tokenKey = durableApiTokenKey(id);
        const seenKey = `${DURABLE_API_TOKEN_SEEN_PREFIX}${id}`;

        // Both initial scans return empty (neither token nor seen exists at scan time).
        // Right before migration acquires the per-key lease to write tokenKey, a concurrent
        // import + revoke + GC finishes (leaving ONLY seenKey in the store).
        let injectedAfterScans = false;
        const baseAcquire = store.acquireSessionLease.bind(store);
        store.acquireSessionLease = (async input => {
          if (!injectedAfterScans && input.sessionKey === tokenKey && input.ownerId === 'migrator:late') {
            injectedAfterScans = true;
            await ensureApiTokenSeenEvidence(store, id, 'gc:post-scan');
          }
          return baseAcquire(input);
        }) as typeof store.acquireSessionLease;

        const result = await migrateLocalApiTokensIntoDurable({
          store,
          ownerId: 'migrator:late',
          tokensPath,
        });
        expect(injectedAfterScans).toBe(true);
        expect(result).toEqual({ total: 1, imported: 0, existing: 1, failed: 0 });
        expect(await store.readAuxiliaryState(tokenKey)).toBeUndefined();
        expect(await store.readAuxiliaryState(seenKey)).toBeDefined();

        const verifier = createDurableApiTokenStore({
          store,
          ownerId: 'verifier:1',
          now: () => clock.value,
          sleep: async () => undefined,
        });
        expect(await verifier.verify(legacy.token)).toEqual({ ok: false, reason: 'invalid' });
      } finally {
        store.close();
      }
    });

    it('validates ownerId, bounds derived seen ownerIds, and fails closed when listAuxiliaryStates is unsupported', async () => {
      const { store, clock, tokensPath } = createFixture();
      try {
        createApiToken({
          name: 'owner-check',
          scopes: ['status:read'],
          ttl: 'never',
          tokensPath,
          now: () => clock.value,
        });

        await expect(
          migrateLocalApiTokensIntoDurable({ store, ownerId: '   ', tokensPath }),
        ).rejects.toThrow(/ownerId/);
        await expect(
          migrateLocalApiTokensIntoDurable({ store, ownerId: 'bad\nowner', tokensPath }),
        ).rejects.toThrow(/ownerId/);
        await expect(
          migrateLocalApiTokensIntoDurable({ store, ownerId: 'x'.repeat(257), tokensPath }),
        ).rejects.toThrow(/ownerId/);

        // Unsupported listAuxiliaryStates fails closed with DurableApiTokenStoreError('store_unavailable').
        const unsupportedStore = Object.assign(Object.create(store), {
          listAuxiliaryStates: undefined,
        }) as DurableCoordinationStore;
        await expect(
          migrateLocalApiTokensIntoDurable({ store: unsupportedStore, ownerId: 'm:1', tokensPath }),
        ).rejects.toMatchObject({ code: 'store_unavailable' });

        // Max-length 256-char ownerId keeps derived `:seen` ownerId <= 256 chars.
        const observedOwnerIds: string[] = [];
        const baseAcquire = store.acquireSessionLease.bind(store);
        store.acquireSessionLease = (async input => {
          observedOwnerIds.push(input.ownerId);
          return baseAcquire(input);
        }) as typeof store.acquireSessionLease;

        const maxOwner = 'a'.repeat(256);
        const migrated = await migrateLocalApiTokensIntoDurable({
          store,
          ownerId: maxOwner,
          tokensPath,
        });
        expect(migrated).toEqual({ total: 1, imported: 1, existing: 0, failed: 0 });
        expect(observedOwnerIds.length).toBeGreaterThanOrEqual(2);
        for (const usedOwner of observedOwnerIds) {
          expect(usedOwner.length).toBeLessThanOrEqual(256);
        }
      } finally {
        store.close();
      }
    });
  });

  describe('create-gate lease verification and strict record/option validation', () => {
    it('aborts create before writing when another replica steals the create-gate lease during a slow scan', async () => {
      const { store, clock } = createFixture();
      try {
        const replicaA = createDurableApiTokenStore({
          store,
          ownerId: 'replica-a:1',
          now: () => clock.value,
          sleep: async () => undefined,
          leaseDurationMs: 1_000,
          maxActiveRecords: 1,
        });
        const replicaB = createDurableApiTokenStore({
          store,
          ownerId: 'replica-b:2',
          now: () => clock.value,
          sleep: async () => undefined,
          leaseDurationMs: 1_000,
          maxActiveRecords: 1,
        });

        const scanPaused = deferred<void>();
        const resumeScan = deferred<void>();
        let pauseOnce = true;
        const baseList = store.listAuxiliaryStates.bind(store);
        store.listAuxiliaryStates = (async input => {
          const page = await baseList(input);
          if (pauseOnce && input.prefix === DURABLE_API_TOKEN_PREFIX) {
            pauseOnce = false;
            scanPaused.resolve();
            await resumeScan.promise;
          }
          return page;
        }) as typeof store.listAuxiliaryStates;

        // Replica A acquires create-gate and starts scanning (sees 0 active tokens).
        const createA = replicaA.create({ name: 'from-a', scopes: ['status:read'] });
        await scanPaused.promise;

        // Clock advances past replica A's 1,000ms gate lease without any renewal tick succeeding.
        // Replica B takes over the create-gate and fills the maxActiveRecords=1 quota.
        clock.value += 1_500;
        const createdB = await replicaB.create({ name: 'from-b', scopes: ['status:read'] });
        expect(createdB.record.status).toBe('active');

        // Resume replica A's stale scan (which returned 0 rows before replica B wrote).
        // Active confirmLease() must detect the stale gate lease and abort before writing.
        resumeScan.resolve();
        await expect(createA).rejects.toBeInstanceOf(DurableApiTokenStoreError);
        await expect(createA).rejects.toMatchObject({ code: 'store_unavailable' });

        // Quota invariant maxActiveRecords === 1 must hold strictly.
        const listed = await replicaB.list();
        expect(listed.filter(r => r.status === 'active')).toHaveLength(1);
        expect(listed[0]?.id).toBe(createdB.record.id);
      } finally {
        store.close();
      }
    });

    it('renews short leases promptly and passes the renewed SessionLease to subsequent renew and release calls', async () => {
      const { store, clock } = createFixture();
      try {
        const renewLeases: SessionLease[] = [];
        let releasedLease: SessionLease | undefined;

        const baseRenew = store.renewSessionLease.bind(store);
        store.renewSessionLease = (async input => {
          if (input.lease.sessionKey === DURABLE_API_TOKEN_CREATE_GATE_KEY) {
            renewLeases.push(input.lease);
            clock.value += 40;
          }
          return baseRenew(input);
        }) as typeof store.renewSessionLease;

        const baseRelease = store.releaseSessionLease.bind(store);
        store.releaseSessionLease = (async lease => {
          if (lease.sessionKey === DURABLE_API_TOKEN_CREATE_GATE_KEY) {
            releasedLease = lease;
          }
          return baseRelease(lease);
        }) as typeof store.releaseSessionLease;

        const baseList = store.listAuxiliaryStates.bind(store);
        store.listAuxiliaryStates = (async input => {
          if (input.prefix === DURABLE_API_TOKEN_PREFIX) {
            await new Promise(resolve => setTimeout(resolve, 160));
          }
          return baseList(input);
        }) as typeof store.listAuxiliaryStates;

        const backend = createDurableApiTokenStore({
          store,
          ownerId: 'short-lease:1',
          now: () => clock.value,
          sleep: async () => undefined,
          leaseDurationMs: 180,
        });

        const created = await backend.create({ name: 'short-lease-ok', scopes: ['status:read'] });
        expect(created.record.status).toBe('active');
        // At least one background renewal tick (<160ms on a 180ms lease) plus confirmLease().
        expect(renewLeases.length).toBeGreaterThanOrEqual(2);
        // Each subsequent renewal must receive the updated leaseUntil from the previous renewal.
        expect(renewLeases[renewLeases.length - 1]!.leaseUntil).toBeGreaterThan(renewLeases[0]!.leaseUntil);
        // Release must receive the latest renewed lease.
        expect(releasedLease).toBeDefined();
        expect(releasedLease!.leaseUntil).toBeGreaterThan(renewLeases[renewLeases.length - 1]!.leaseUntil);
      } finally {
        store.close();
      }
    });

    it('rejects malformed persisted scopes and invalid createDurableApiTokenStore numeric options', () => {
      const { store } = createFixture();
      try {
        const baseRecord = {
          version: DURABLE_API_TOKEN_VERSION,
          type: DURABLE_API_TOKEN_TYPE,
          id: 'tok_0123456789abcdef',
          name: 'valid-name',
          tokenHash: 'a'.repeat(64),
          tokenHint: 'abcdef',
          scopes: ['status:read'],
          createdAt: 1_750_000_000_000,
          expiresAt: null,
          revokedAt: null,
        };

        expect(parseDurableApiTokenRecord(baseRecord, baseRecord.id).scopes).toEqual(['status:read']);
        expect(() => parseDurableApiTokenRecord({ ...baseRecord, scopes: ['status:read', ''] }, baseRecord.id)).toThrow();
        expect(() => parseDurableApiTokenRecord({ ...baseRecord, scopes: ['status:read', null] }, baseRecord.id)).toThrow();
        expect(() => parseDurableApiTokenRecord({ ...baseRecord, scopes: ['status:read', 42] }, baseRecord.id)).toThrow();
        expect(() => parseDurableApiTokenRecord({ ...baseRecord, scopes: [' status:read '] }, baseRecord.id)).toThrow();

        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', leaseDurationMs: 0 })).toThrow(/leaseDurationMs/);
        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', leaseDurationMs: -10 })).toThrow(/leaseDurationMs/);
        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', maxActiveRecords: 0 })).toThrow(/maxActiveRecords/);
        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', retentionMs: -1 })).toThrow(/retentionMs/);
        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', pageLimit: 0 })).toThrow(/pageLimit/);
        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', maxPages: 1.5 })).toThrow(/maxPages/);
        expect(() => createDurableApiTokenStore({ store, ownerId: 'o:1', retentionMs: 0 })).not.toThrow();
      } finally {
        store.close();
      }
    });
  });
});
