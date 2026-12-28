import { describe, expect, it } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  DURABLE_REPLICA_POOL_CONTROL_PREFIX,
  DURABLE_REPLICA_POOL_GC_LEASE_KEY,
  DURABLE_REPLICA_POOL_NODE_PREFIX,
  aggregateReplicaCluster,
  createDurableReplicaPoolRegistry,
  durableReplicaBotNodeKey,
  durableReplicaControlKey,
  durableReplicaPoolEnvConfig,
  evaluateReplicaClaimGate,
  extractReplicaIdFromNodeKey,
  normalizeReplicaId,
  normalizeNewReplicaId,
  resolveReplicaIdFromEnv,
  selectTargetReplica,
} from '../src/services/durable-replica-pool.js';

describe('durable replica pool hardening', () => {
  describe('key namespace and delimiter isolation', () => {
    it('keeps legacy trailing-colon reads while rejecting new pool IDs and preserving internal colons', () => {
      expect(normalizeReplicaId('pod-a:')).toBe('pod-a:');
      expect(normalizeReplicaId('us-east:pod-a:')).toBe('us-east:pod-a:');
      expect(() => normalizeNewReplicaId('pod-a:')).toThrow(/safe replica identifier/);
      expect(() => normalizeNewReplicaId('us-east:pod-a:')).toThrow(/safe replica identifier/);
      expect(() => durableReplicaPoolEnvConfig({ BOTMUX_REPLICA_ID: 'pod-a:' })).toThrow(/safe replica identifier/);

      // Internal single colon stays backwards compatible for both policies.
      expect(normalizeReplicaId('us-east:pod-1')).toBe('us-east:pod-1');
      expect(normalizeNewReplicaId('us-east:pod-1')).toBe('us-east:pod-1');
      expect(resolveReplicaIdFromEnv({ MY_POD_NAME: 'us-east:pod-1' })).toBe('us-east:pod-1');
    });

    it('reads legacy node/control records but rejects trailing-colon IDs at every pool write boundary', async () => {
      const now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'legacy-reader', now: () => now, ttlMs: 10_000 });
      const seed = async (stateKey: string, value: Record<string, unknown>) => {
        const lease = await store.acquireSessionLease({ sessionKey: stateKey, ownerId: 'legacy-writer', leaseDurationMs: 5_000 });
        if (lease.kind !== 'acquired') throw new Error('expected legacy write lease');
        await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value });
        await store.releaseSessionLease(lease.lease);
      };
      await seed(`${DURABLE_REPLICA_POOL_NODE_PREFIX}pod-a:::host`, {
        version: 1,
        type: 'botmux.replica-pool.node',
        replicaId: 'pod-a:',
        component: 'host',
        status: 'draining',
        claimPausedReason: 'operator_drain',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        heartbeatAt: now,
        expiresAt: now + 30_000,
        appliedControlGeneration: 1,
      });
      await seed(durableReplicaControlKey('pod-a:'), {
        version: 1,
        type: 'botmux.replica-pool.control',
        replicaId: 'pod-a:',
        mode: 'draining',
        generation: 1,
        requestedAt: now,
      });

      expect(await reg.readControl('pod-a:')).toMatchObject({ replicaId: 'pod-a:', mode: 'draining', generation: 1 });
      expect((await reg.listClusterSnapshot()).replicas.find(r => r.replicaId === 'pod-a:')).toMatchObject({
        liveness: 'online',
        desiredMode: 'draining',
        drainConfirmed: true,
        drained: true,
      });

      await expect(reg.publishBotNode({
        replicaId: 'pod-a:',
        larkAppId: 'cli_a',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: now,
        appliedControlGeneration: 0,
      })).rejects.toThrow(/safe replica identifier/);
      await expect(reg.publishHostNode({
        replicaId: 'pod-a:',
        status: 'serving',
        startedAt: now,
        appliedControlGeneration: 0,
      })).rejects.toThrow(/safe replica identifier/);
      await expect(reg.setControlMode({ replicaId: 'pod-a:', mode: 'serving' })).rejects.toThrow(/safe replica identifier/);
      await store.close();
    });

    it('skips unsafe env candidates and sanitizes invalid fallbackPrefix in resolveReplicaIdFromEnv', () => {
      const envSkipped = resolveReplicaIdFromEnv({
        BOTMUX_REPLICA_ID: 'pod-bad:',
        MY_POD_NAME: 'pod-also::bad',
        HOSTNAME: 'pod-good-1',
      });
      expect(envSkipped).toBe('pod-good-1');

      // Force the terminal fallback by making every candidate, including
      // hostname(), invalid. An invalid fallbackPrefix must not leak into the
      // returned id; the safe replica-<pid> fallback is used instead.
      const invalidHostname = () => 'bad host';
      const withInvalidPrefix = resolveReplicaIdFromEnv(
        { BOTMUX_REPLICA_ID: 'bad:', MY_POD_NAME: 'bad::', HOSTNAME: 'bad host' },
        'bad::prefix',
        invalidHostname,
      );
      expect(withInvalidPrefix).toBe(`replica-${process.pid}`);
      expect(normalizeReplicaId(withInvalidPrefix)).toBe(withInvalidPrefix);

      const blankPrefix = resolveReplicaIdFromEnv(
        { BOTMUX_REPLICA_ID: 'x:', MY_POD_NAME: 'y::z', HOSTNAME: 'z:' },
        '   ',
        invalidHostname,
      );
      expect(blankPrefix).toBe(`replica-${process.pid}`);
      expect(normalizeReplicaId(blankPrefix)).toBe(blankPrefix);

      // A valid fallback prefix keeps the historical <prefix>-<pid> shape.
      const validPrefix = resolveReplicaIdFromEnv(
        { BOTMUX_REPLICA_ID: '', MY_POD_NAME: '', HOSTNAME: '' },
        'dashboard',
        invalidHostname,
      );
      expect(validPrefix).toBe(`dashboard-${process.pid}`);
    });

    it('parses replica ids from node keys by suffix, including app id "host" and legacy colons', () => {
      const nodeKey = (rest: string) => `${DURABLE_REPLICA_POOL_NODE_PREFIX}${rest}`;
      expect(extractReplicaIdFromNodeKey(nodeKey('us-east:pod-1::host'))).toBe('us-east:pod-1');
      expect(extractReplicaIdFromNodeKey(nodeKey('pod-a::bot::cli_a'))).toBe('pod-a');
      // A bot whose app id is literally "host" must not be mistaken for a host key.
      expect(extractReplicaIdFromNodeKey(nodeKey('pod-a::bot::host'))).toBe('pod-a');
      // Legacy rolling-upgrade keys with a trailing-colon replica id.
      expect(extractReplicaIdFromNodeKey(nodeKey('pod-a:::host'))).toBe('pod-a:');
      expect(extractReplicaIdFromNodeKey(nodeKey('pod-a:::bot::cli_a'))).toBe('pod-a:');
      // Malformed keys do not resolve to an owner.
      expect(extractReplicaIdFromNodeKey(nodeKey('pod-a::'))).toBeUndefined();
      expect(extractReplicaIdFromNodeKey('not-a-node-key')).toBeUndefined();
    });

    it('isolates legacy trailing-colon node keys from adjacent replica control GC', async () => {
      let now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-op', now: () => now, ttlMs: 10_000 });

      // Seed an orphaned control record for pod-a (no pod-a nodes exist).
      await reg.setControlMode({ replicaId: 'pod-a', mode: 'draining', reason: 'retired replica' });

      // Inject a legacy active node key for "pod-a:" whose raw key starts with pod-a's node prefix.
      const legacyHostKey = `${DURABLE_REPLICA_POOL_NODE_PREFIX}pod-a:::host`;
      const legacyControlKey = `${DURABLE_REPLICA_POOL_CONTROL_PREFIX}pod-a:`;
      const leaseNode = await store.acquireSessionLease({ sessionKey: legacyHostKey, ownerId: 'legacy', leaseDurationMs: 5_000 });
      if (leaseNode.kind !== 'acquired') throw new Error('expected lease');
      await store.writeAuxiliaryState({
        lease: leaseNode.lease,
        expectedRevision: null,
        value: { version: 2, type: 'botmux.replica-pool.node', replicaId: 'pod-a:', component: 'host' },
      });
      await store.releaseSessionLease(leaseNode.lease);

      const leaseCtl = await store.acquireSessionLease({ sessionKey: legacyControlKey, ownerId: 'legacy', leaseDurationMs: 5_000 });
      if (leaseCtl.kind !== 'acquired') throw new Error('expected lease');
      await store.writeAuxiliaryState({
        lease: leaseCtl.lease,
        expectedRevision: null,
        value: { version: 2, type: 'botmux.replica-pool.control', replicaId: 'pod-a:', mode: 'draining' },
      });
      await store.releaseSessionLease(leaseCtl.lease);

      // Advance past controlRetention (20_000) while keeping legacyHostKey within nodeRetention (100_000).
      now = 50_000;
      const res = await reg.pruneStaleRecords({
        nodeRetentionMs: 100_000,
        controlRetentionMs: 20_000,
      });

      // pod-a's orphaned control MUST be deleted despite pod-a:::host sharing its raw prefix;
      // legacy pod-a:'s control MUST be protected because pod-a:::host is still within node retention.
      expect(res).toMatchObject({
        supported: true,
        deletedNodes: 0,
        deletedControls: 1,
        skippedConflict: 0,
      });
      expect(await reg.readControl('pod-a')).toBeUndefined();
      expect(await store.readAuxiliaryState(legacyControlKey)).toBeDefined();
      expect(await store.readAuxiliaryState(legacyHostKey)).toBeDefined();
      await store.close();
    });

    it('fails closed when a same-prefix node key has an unparseable owner (future component)', async () => {
      let now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-op', now: () => now, ttlMs: 10_000 });
      await reg.setControlMode({ replicaId: 'pod-a', mode: 'draining', reason: 'keep me' });

      // Rolling-upgrade key from a future component ("worker") that this reader
      // cannot parse. Its owner segment is real but extractReplicaIdFromNodeKey
      // does not recognize the suffix, so it must be treated as an unknown
      // owner and block control deletion rather than being ignored.
      const futureKey = `${DURABLE_REPLICA_POOL_NODE_PREFIX}pod-a::worker::cli_a`;
      const lease = await store.acquireSessionLease({ sessionKey: futureKey, ownerId: 'future', leaseDurationMs: 5_000 });
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      await store.writeAuxiliaryState({
        lease: lease.lease,
        expectedRevision: null,
        value: { version: 2, type: 'botmux.replica-pool.node', replicaId: 'pod-a', component: 'worker' },
      });
      await store.releaseSessionLease(lease.lease);

      now = 200_000;
      const res = await reg.pruneStaleRecords({
        nodeRetentionMs: 1_000_000,
        controlRetentionMs: 10_000,
      });
      expect(res).toMatchObject({ deletedControls: 0, skippedConflict: 1 });
      expect(await reg.readControl('pod-a')).toBeDefined();
      expect(await store.readAuxiliaryState(futureKey)).toBeDefined();
      await store.close();
    });

    it('still protects a live pod-a control when a legacy pod-a:::host sorts ahead of pod-a::bot::cli_a', async () => {
      let now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-owner', now: () => now, ttlMs: 10_000 });

      await reg.publishBotNode({
        replicaId: 'pod-a',
        larkAppId: 'cli_a',
        status: 'draining',
        claimPausedReason: 'operator_drain',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        appliedControlGeneration: 1,
      });
      await reg.setControlMode({ replicaId: 'pod-a', mode: 'draining', reason: 'keep me' });

      // Legacy key sorts before pod-a::bot::cli_a because ':' (58) < 'b' (98).
      const legacyHostKey = `${DURABLE_REPLICA_POOL_NODE_PREFIX}pod-a:::host`;
      const leaseLegacy = await store.acquireSessionLease({ sessionKey: legacyHostKey, ownerId: 'legacy', leaseDurationMs: 5_000 });
      if (leaseLegacy.kind !== 'acquired') throw new Error('expected lease');
      await store.writeAuxiliaryState({
        lease: leaseLegacy.lease,
        expectedRevision: null,
        value: { version: 2, type: 'botmux.replica-pool.node', replicaId: 'pod-a:', component: 'host' },
      });
      await store.releaseSessionLease(leaseLegacy.lease);

      now = 200_000;
      const oldNodeKey = durableReplicaBotNodeKey('pod-a', 'cli_a');
      let revived = false;
      const racingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        releaseSessionLease: async (lease: Parameters<typeof store.releaseSessionLease>[0]) => {
          const out = await store.releaseSessionLease(lease);
          if (!revived && lease.sessionKey === oldNodeKey && lease.ownerId === 'gc-race') {
            revived = true;
            await reg.publishBotNode({
              replicaId: 'pod-a',
              larkAppId: 'cli_a',
              status: 'draining',
              claimPausedReason: 'operator_drain',
              activeSessions: 0,
              activeTurns: 0,
              startedAt: now,
              appliedControlGeneration: 1,
            });
          }
          return out;
        },
      });
      const gcReg = createDurableReplicaPoolRegistry({ store: racingStore, ownerId: 'gc-race', now: () => now, ttlMs: 10_000 });
      const res = await gcReg.pruneStaleRecords({
        nodeRetentionMs: 500_000,
        controlRetentionMs: 50_000,
        pageLimit: 1,
      });
      // Because nodeRetentionMs is 500_000, let's ensure the node IS expired while legacy stays protected:
      expect(res.supported).toBe(true);
      expect(await reg.readControl('pod-a')).toMatchObject({ mode: 'draining' });

      // Now run with nodeRetentionMs=50_000 so pod-a's old node gets deleted, revives immediately,
      // and legacyHostKey is refreshed so it stays in the store ahead of pod-a::bot::cli_a with pageLimit=1.
      const leaseRefresh = await store.acquireSessionLease({ sessionKey: legacyHostKey, ownerId: 'legacy', leaseDurationMs: 5_000 });
      if (leaseRefresh.kind !== 'acquired') throw new Error('expected lease');
      const curLegacy = await store.readAuxiliaryState(legacyHostKey);
      await store.writeAuxiliaryState({
        lease: leaseRefresh.lease,
        expectedRevision: curLegacy!.revision,
        value: { version: 2, type: 'botmux.replica-pool.node', replicaId: 'pod-a:', component: 'host' },
      });
      await store.releaseSessionLease(leaseRefresh.lease);

      const res2 = await gcReg.pruneStaleRecords({
        nodeRetentionMs: 50_000,
        controlRetentionMs: 50_000,
        pageLimit: 1,
      });
      expect(revived).toBe(true);
      expect(res2).toMatchObject({
        supported: true,
        deletedNodes: 1,
        deletedControls: 0,
        skippedConflict: 1,
      });
      expect(await reg.readControl('pod-a')).toMatchObject({ mode: 'draining' });
      await store.close();
    });
  });

  describe('GC lease validation and clock-skew-independent renewal', () => {
    it('rejects invalid leaseDurationMs values at registry construction', async () => {
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 10_000 });
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1_000, 999, 1_500.5]) {
        expect(() => createDurableReplicaPoolRegistry({
          store,
          ownerId: 'op',
          leaseDurationMs: bad,
        })).toThrow(/leaseDurationMs/);
      }
      expect(() => createDurableReplicaPoolRegistry({
        store,
        ownerId: 'op',
        leaseDurationMs: 1_000,
      })).not.toThrow();
      await store.close();
    });

    it('renews GC lease on local elapsed time even when worker clock lags behind store clock by 20s', async () => {
      let storeNow = 100_000;
      const workerClockSkewMs = -20_000; // worker clock is 20s slower than store clock
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => storeNow });
      const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => storeNow, ttlMs: 10_000 });

      for (let i = 0; i < 4; i += 1) {
        await seeder.publishBotNode({
          replicaId: `pod-lag-${i}`,
          larkAppId: 'cli_a',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          startedAt: 90_000,
          appliedControlGeneration: 0,
        });
      }

      storeNow = 200_000;
      let renewCalls = 0;
      let deleteCount = 0;
      const skewedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        renewSessionLease: async (input: Parameters<typeof store.renewSessionLease>[0]) => {
          if (input.lease.sessionKey === DURABLE_REPLICA_POOL_GC_LEASE_KEY) {
            renewCalls += 1;
          }
          return store.renewSessionLease(input);
        },
        deleteAuxiliaryState: async (input: Parameters<typeof store.deleteAuxiliaryState>[0]) => {
          deleteCount += 1;
          // Each deletion takes 8s of real time; after 2 deletions 16s have elapsed (>= 15s half-lease).
          // Under the buggy wall-clock comparison (workerNow vs store leaseUntil), workerNow would still
          // be 196_000 < 230_000 - 15_000 (215_000) and never renew until after the lease had expired!
          storeNow += 8_000;
          return store.deleteAuxiliaryState(input);
        },
      });

      const gcReg = createDurableReplicaPoolRegistry({
        store: skewedStore,
        ownerId: 'gc-lagging-worker',
        now: () => storeNow + workerClockSkewMs,
        ttlMs: 10_000,
      });

      const res = await gcReg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
      });

      expect(deleteCount).toBe(4);
      expect(res).toMatchObject({
        supported: true,
        deletedNodes: 4,
      });
      expect(res.abortedReason).toBeUndefined();
      // Must have renewed at least once before the 30s lease expired (total elapsed = 32s).
      expect(renewCalls).toBeGreaterThanOrEqual(1);
      await store.close();
    });

    it('avoids renewal write storm when worker clock is 20s ahead of store clock', async () => {
      let storeNow = 100_000;
      const workerClockSkewMs = 20_000; // worker clock is 20s faster than store clock
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => storeNow });
      const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => storeNow, ttlMs: 10_000 });

      for (let i = 0; i < 50; i += 1) {
        await seeder.publishBotNode({
          replicaId: `pod-fast-${String(i).padStart(2, '0')}`,
          larkAppId: 'cli_a',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          startedAt: 90_000,
          appliedControlGeneration: 0,
        });
      }

      storeNow = 200_000;
      let renewCalls = 0;
      const skewedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        renewSessionLease: async (input: Parameters<typeof store.renewSessionLease>[0]) => {
          if (input.lease.sessionKey === DURABLE_REPLICA_POOL_GC_LEASE_KEY) {
            renewCalls += 1;
          }
          return store.renewSessionLease(input);
        },
      });

      const gcReg = createDurableReplicaPoolRegistry({
        store: skewedStore,
        ownerId: 'gc-fast-worker',
        now: () => storeNow + workerClockSkewMs,
        ttlMs: 10_000,
      });

      const res = await gcReg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
      });

      expect(res).toMatchObject({
        supported: true,
        deletedNodes: 50,
      });
      // Under the old bug, workerNow (220_000) >= leaseUntil - 15_000 (215_000) fired on every record/delete (150+ calls).
      expect(renewCalls).toBe(0);
      await store.close();
    });

    it('triggers a single protective renewal on backward local clock jump and skips releasing lost GC lease', async () => {
      let storeNow = 100_000;
      let workerNow = 100_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => storeNow });
      const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => storeNow, ttlMs: 10_000 });

      for (let i = 0; i < 3; i += 1) {
        await seeder.publishBotNode({
          replicaId: `pod-jump-${i}`,
          larkAppId: 'cli_a',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          startedAt: 90_000,
          appliedControlGeneration: 0,
        });
      }

      storeNow = 200_000;
      workerNow = 200_000;
      let renewCalls = 0;
      let gcReleaseCalls = 0;
      let jumped = false;

      const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        deleteAuxiliaryState: async (input: Parameters<typeof store.deleteAuxiliaryState>[0]) => {
          if (!jumped) {
            jumped = true;
            // Simulate NTP backward clock step by 5s after first delete.
            workerNow -= 5_000;
          }
          return store.deleteAuxiliaryState(input);
        },
        renewSessionLease: async (input: Parameters<typeof store.renewSessionLease>[0]) => {
          if (input.lease.sessionKey === DURABLE_REPLICA_POOL_GC_LEASE_KEY) {
            renewCalls += 1;
          }
          return store.renewSessionLease(input);
        },
        releaseSessionLease: async (lease: Parameters<typeof store.releaseSessionLease>[0]) => {
          if (lease.sessionKey === DURABLE_REPLICA_POOL_GC_LEASE_KEY) {
            gcReleaseCalls += 1;
          }
          return store.releaseSessionLease(lease);
        },
      });

      const gcReg = createDurableReplicaPoolRegistry({
        store: wrappedStore,
        ownerId: 'gc-jump',
        now: () => workerNow,
        ttlMs: 10_000,
      });

      const res1 = await gcReg.pruneStaleRecords({ nodeRetentionMs: 10_000, controlRetentionMs: 10_000 });
      expect(res1).toMatchObject({ supported: true, deletedNodes: 3 });
      expect(renewCalls).toBe(1);
      expect(gcReleaseCalls).toBe(1);

      // Now verify that when gc_lease_lost occurs, finally skips releaseSessionLease for the lost GC lease.
      await seeder.publishBotNode({
        replicaId: 'pod-lost-lease',
        larkAppId: 'cli_a',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 190_000,
        appliedControlGeneration: 0,
      });
      storeNow = 300_000;
      workerNow = 300_000;
      let lostGcReleaseCalls = 0;
      const lostLeaseStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        listAuxiliaryStates: async (input: Parameters<typeof store.listAuxiliaryStates>[0]) => {
          // Advance past half-lease so the next ensureGcLeaseCurrent tries to renew.
          workerNow += 20_000;
          return store.listAuxiliaryStates(input);
        },
        renewSessionLease: async () => ({ kind: 'stale' as const }),
        releaseSessionLease: async (lease: Parameters<typeof store.releaseSessionLease>[0]) => {
          if (lease.sessionKey === DURABLE_REPLICA_POOL_GC_LEASE_KEY) {
            lostGcReleaseCalls += 1;
          }
          return store.releaseSessionLease(lease);
        },
      });

      const lostReg = createDurableReplicaPoolRegistry({
        store: lostLeaseStore,
        ownerId: 'gc-lost',
        now: () => workerNow,
        ttlMs: 10_000,
      });
      const res2 = await lostReg.pruneStaleRecords({ nodeRetentionMs: 10_000, controlRetentionMs: 10_000 });
      expect(res2).toMatchObject({
        supported: true,
        abortedReason: 'gc_lease_lost',
        deletedNodes: 0,
        truncated: true,
      });
      expect(lostGcReleaseCalls).toBe(0);
      await store.close();
    });
  });

  describe('host-only aggregation, drain state machine, dedup, and anti-livelock gate', () => {
    it('tracks host-only load for saturation protection and prevents premature drained=true', () => {
      const now = 20_000;
      const hostNode = {
        version: 1 as const,
        type: 'botmux.replica-pool.node' as const,
        replicaId: 'host-busy',
        component: 'host' as const,
        status: 'serving' as const,
        claimPausedReason: 'none' as const,
        activeSessions: 50,
        activeTurns: 3,
        maxSessions: 50,
        startedAt: 1_000,
        heartbeatAt: now,
        expiresAt: now + 30_000,
        appliedControlGeneration: 0,
      };
      const hostIdle = {
        ...hostNode,
        replicaId: 'host-idle',
        activeSessions: 5,
        activeTurns: 0,
        maxSessions: 50,
      };

      const servingCluster = aggregateReplicaCluster({
        now,
        nodes: [hostNode, hostIdle],
        controls: [],
      });

      const busySnap = servingCluster.replicas.find(r => r.replicaId === 'host-busy')!;
      expect(busySnap).toMatchObject({
        liveness: 'online',
        effectiveStatus: 'serving',
        activeSessions: 50,
        activeTurns: 3,
        maxSessions: 50,
        utilizationRatio: 1,
      });
      expect(servingCluster.summary).toMatchObject({
        totalActiveSessions: 55,
        totalActiveTurns: 3,
        totalMaxSessions: 100,
      });
      // Saturated host-busy must not be selected; host-idle wins.
      expect(selectTargetReplica(servingCluster.replicas)?.replicaId).toBe('host-idle');
      expect(selectTargetReplica([busySnap])).toBeUndefined();

      // Drain control with host-busy still carrying activeSessions/activeTurns:
      // drainConfirmed becomes true once host reports draining+gen, but drained MUST remain false.
      const drainingWithLoad = aggregateReplicaCluster({
        now,
        nodes: [{
          ...hostNode,
          status: 'draining',
          claimPausedReason: 'operator_drain',
          appliedControlGeneration: 1,
        }],
        controls: [{
          version: 1,
          type: 'botmux.replica-pool.control',
          replicaId: 'host-busy',
          mode: 'draining',
          generation: 1,
          requestedAt: now,
        }],
      });
      expect(drainingWithLoad.replicas[0]).toMatchObject({
        effectiveStatus: 'draining',
        drainConfirmed: true,
        drained: false,
        activeSessions: 50,
        activeTurns: 3,
      });

      // Once sessions and turns reach 0, drained becomes true.
      const drainedClean = aggregateReplicaCluster({
        now,
        nodes: [{
          ...hostNode,
          status: 'draining',
          claimPausedReason: 'operator_drain',
          activeSessions: 0,
          activeTurns: 0,
          appliedControlGeneration: 1,
        }],
        controls: [{
          version: 1,
          type: 'botmux.replica-pool.control',
          replicaId: 'host-busy',
          mode: 'draining',
          generation: 1,
          requestedAt: now,
        }],
      });
      expect(drainedClean.replicas[0]).toMatchObject({
        drainConfirmed: true,
        drained: true,
      });
    });

    it('requires status === draining on host-only replicas before setting drainConfirmed', () => {
      const now = 20_000;
      const cluster = aggregateReplicaCluster({
        now,
        nodes: [{
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'host-only-1',
          component: 'host',
          status: 'serving', // still serving despite matching generation!
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          startedAt: 1_000,
          heartbeatAt: now,
          expiresAt: now + 30_000,
          appliedControlGeneration: 2,
        }],
        controls: [{
          version: 1,
          type: 'botmux.replica-pool.control',
          replicaId: 'host-only-1',
          mode: 'draining',
          generation: 2,
          requestedAt: now,
        }],
      });

      expect(cluster.replicas[0]).toMatchObject({
        replicaId: 'host-only-1',
        desiredMode: 'draining',
        effectiveStatus: 'draining',
        drainConfirmed: false,
        drained: false,
      });
    });

    it('deduplicates duplicate bot nodes by newest heartbeatAt and duplicate controls by highest generation', () => {
      const now = 30_000;
      const baseBot = {
        version: 1 as const,
        type: 'botmux.replica-pool.node' as const,
        replicaId: 'pod-dup',
        component: 'bot' as const,
        larkAppId: 'cli_a',
        status: 'serving' as const,
        claimPausedReason: 'none' as const,
        startedAt: 1_000,
        expiresAt: now + 20_000,
        appliedControlGeneration: 1,
      };
      const cluster = aggregateReplicaCluster({
        now,
        nodes: [
          { ...baseBot, activeSessions: 2, activeTurns: 0, heartbeatAt: 25_000 },
          { ...baseBot, activeSessions: 7, activeTurns: 2, heartbeatAt: 29_000 },
          { ...baseBot, activeSessions: 1, activeTurns: 0, heartbeatAt: 20_000 },
        ],
        controls: [
          { version: 1, type: 'botmux.replica-pool.control', replicaId: 'pod-dup', mode: 'draining', generation: 5, requestedAt: 29_000 },
          { version: 1, type: 'botmux.replica-pool.control', replicaId: 'pod-dup', mode: 'serving', generation: 2, requestedAt: 20_000 },
        ],
      });

      expect(cluster.replicas).toHaveLength(1);
      expect(cluster.replicas[0]!.bots).toHaveLength(1);
      expect(cluster.replicas[0]).toMatchObject({
        activeSessions: 7,
        activeTurns: 2,
        desiredMode: 'draining',
        controlGeneration: 5,
      });
    });

    it('excludes shutdown/operator_drain/capacity_full peers from load_skew yielding and target selection', () => {
      const now = 10_000;
      const base = {
        version: 1 as const,
        type: 'botmux.replica-pool.node' as const,
        component: 'bot' as const,
        larkAppId: 'cli_app',
        status: 'serving' as const,
        startedAt: 1_000,
        heartbeatAt: now,
        expiresAt: now + 20_000,
        appliedControlGeneration: 0,
      };

      for (const pausedReason of ['shutdown', 'operator_drain', 'capacity_full'] as const) {
        const cluster = aggregateReplicaCluster({
          now,
          controls: [],
          nodes: [
            { ...base, replicaId: 'pod-hot', claimPausedReason: 'none', activeSessions: 6, activeTurns: 1, maxSessions: 10 },
            { ...base, replicaId: 'pod-paused', claimPausedReason: pausedReason, activeSessions: 0, activeTurns: 0, maxSessions: 10 },
          ],
        });

        expect(evaluateReplicaClaimGate({
          selfReplicaId: 'pod-hot',
          larkAppId: 'cli_app',
          localActiveSessions: 6,
          maxSessions: 10,
          loadSkewThreshold: 2,
          cluster,
        })).toMatchObject({ pauseClaims: false, reason: 'none' });
      }

      // selectTargetReplica excludes shutdown and operator_drain candidates (bot-scoped and host-scoped).
      const targetCluster = aggregateReplicaCluster({
        now,
        controls: [],
        nodes: [
          { ...base, replicaId: 'pod-shutdown', claimPausedReason: 'shutdown', activeSessions: 0, activeTurns: 0, maxSessions: 10 },
          { ...base, replicaId: 'pod-op-drain', claimPausedReason: 'operator_drain', activeSessions: 0, activeTurns: 0, maxSessions: 10 },
          { ...base, replicaId: 'pod-healthy', claimPausedReason: 'none', activeSessions: 5, activeTurns: 1, maxSessions: 10 },
        ],
      });
      expect(selectTargetReplica(targetCluster.replicas, { larkAppId: 'cli_app' })?.replicaId).toBe('pod-healthy');
      expect(selectTargetReplica(targetCluster.replicas)?.replicaId).toBe('pod-healthy');
    });
  });

  describe('GC budget boundaries and abort resume cursors', () => {
    it('marks truncated=true and preserves startAfterControlKey when Phase 1 exhausts delete budget exactly', async () => {
      let now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-budget', now: () => now, ttlMs: 5_000 });

      // Exactly 2 expired nodes (= maxDeletesPerPass) + 2 orphaned controls.
      await reg.publishBotNode({
        replicaId: 'pod-n1',
        larkAppId: 'cli_a',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        appliedControlGeneration: 0,
      });
      await reg.publishBotNode({
        replicaId: 'pod-n2',
        larkAppId: 'cli_a',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        appliedControlGeneration: 0,
      });
      await reg.setControlMode({ replicaId: 'pod-c1', mode: 'draining' });
      await reg.setControlMode({ replicaId: 'pod-c2', mode: 'draining' });

      now = 100_000;
      const savedControlCursor = durableReplicaControlKey('pod-c1');
      const pass1 = await reg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        maxDeletesPerPass: 2,
        startAfterControlKey: savedControlCursor,
      });

      expect(pass1).toMatchObject({
        supported: true,
        deletedNodes: 2,
        deletedControls: 0,
        truncated: true,
        nextControlStateKey: savedControlCursor,
      });
      expect(pass1.nextNodeStateKey).toBeUndefined();

      // Next pass resumes Phase 2 from the preserved cursor and deletes pod-c2 cleanly.
      const pass2 = await reg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        maxDeletesPerPass: 2,
        startAfterControlKey: pass1.nextControlStateKey,
      });
      expect(pass2).toMatchObject({
        supported: true,
        deletedNodes: 0,
        deletedControls: 1,
      });
      expect(pass2.truncated).toBeUndefined();
      expect(pass2.nextControlStateKey).toBeUndefined();
      expect(await reg.readControl('pod-c2')).toBeUndefined();
      // pod-c1 was skipped because pass2 started after pod-c1; verifying cursor was actually respected.
      expect(await reg.readControl('pod-c1')).toBeDefined();
      await store.close();
    });

    it('returns truncated=true and exact resume cursors when cancelled mid-Phase 1, mid-Phase 2, or pre-start', async () => {
      let now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-cancel', now: () => now, ttlMs: 5_000 });

      for (const id of ['pod-1', 'pod-2', 'pod-3']) {
        await reg.publishBotNode({
          replicaId: id,
          larkAppId: 'cli_a',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          startedAt: 1_000,
          appliedControlGeneration: 0,
        });
      }
      for (const id of ['ctl-1', 'ctl-2', 'ctl-3']) {
        await reg.setControlMode({ replicaId: id, mode: 'draining' });
      }
      now = 100_000;

      // Case 0: cancelled before starting preserves incoming cursors.
      const preCancelled = await reg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        startAfterNodeKey: durableReplicaBotNodeKey('pod-0', 'cli_a'),
        startAfterControlKey: durableReplicaControlKey('ctl-0'),
        isCancelled: () => true,
      });
      expect(preCancelled).toMatchObject({
        supported: true,
        abortedReason: 'cancelled',
        truncated: true,
        nextNodeStateKey: durableReplicaBotNodeKey('pod-0', 'cli_a'),
        nextControlStateKey: durableReplicaControlKey('ctl-0'),
      });

      // Case 1: cancel right after deleting pod-1 in Phase 1.
      let cancelPhase1 = false;
      const cancelOnFirstNodeStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        deleteAuxiliaryState: async (input: Parameters<typeof store.deleteAuxiliaryState>[0]) => {
          const out = await store.deleteAuxiliaryState(input);
          if (input.lease.sessionKey === durableReplicaBotNodeKey('pod-1', 'cli_a')) {
            cancelPhase1 = true;
          }
          return out;
        },
      });
      const reg1 = createDurableReplicaPoolRegistry({ store: cancelOnFirstNodeStore, ownerId: 'gc-c1', now: () => now, ttlMs: 5_000 });
      const p1Abort = await reg1.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        isCancelled: () => cancelPhase1,
      });
      expect(p1Abort).toMatchObject({
        supported: true,
        abortedReason: 'cancelled',
        deletedNodes: 1,
        truncated: true,
        nextNodeStateKey: durableReplicaBotNodeKey('pod-1', 'cli_a'),
      });

      // Resume Phase 1 from the returned cursor -> deletes remaining 2 nodes without re-scanning pod-1.
      const p1Resume = await reg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        startAfterNodeKey: p1Abort.nextNodeStateKey,
      });
      expect(p1Resume).toMatchObject({
        supported: true,
        scannedNodes: 2,
        deletedNodes: 2,
      });
      expect(p1Resume.nextNodeStateKey).toBeUndefined();

      // Case 2: cancel right after deleting ctl-1 in Phase 2.
      let cancelPhase2 = false;
      const cancelOnFirstCtlStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        deleteAuxiliaryState: async (input: Parameters<typeof store.deleteAuxiliaryState>[0]) => {
          const out = await store.deleteAuxiliaryState(input);
          if (input.lease.sessionKey === durableReplicaControlKey('ctl-1')) {
            cancelPhase2 = true;
          }
          return out;
        },
      });
      const reg2 = createDurableReplicaPoolRegistry({ store: cancelOnFirstCtlStore, ownerId: 'gc-c2', now: () => now, ttlMs: 5_000 });
      const p2Abort = await reg2.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        isCancelled: () => cancelPhase2,
      });
      expect(p2Abort).toMatchObject({
        supported: true,
        abortedReason: 'cancelled',
        deletedControls: 1,
        truncated: true,
        nextControlStateKey: durableReplicaControlKey('ctl-1'),
      });

      // Resume Phase 2 from returned cursor -> deletes remaining 2 controls cleanly.
      const p2Resume = await reg.pruneStaleRecords({
        nodeRetentionMs: 10_000,
        controlRetentionMs: 10_000,
        startAfterControlKey: p2Abort.nextControlStateKey,
      });
      expect(p2Resume).toMatchObject({
        supported: true,
        scannedControls: 2,
        deletedControls: 2,
      });
      expect(p2Resume.truncated).toBeUndefined();
      expect(p2Resume.nextControlStateKey).toBeUndefined();
      await store.close();
    });
  });
});
