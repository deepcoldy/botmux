import { describe, expect, it } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  aggregateReplicaCluster,
  createDurableReplicaPoolRegistry,
  durableReplicaBotNodeKey,
  durableReplicaControlKey,
  durableReplicaHostNodeKey,
  durableReplicaPoolEnvConfig,
  evaluateReplicaClaimGate,
  normalizeReplicaId,
  parseDurableReplicaControlState,
  parseDurableReplicaNodeState,
  selectTargetReplica,
} from '../src/services/durable-replica-pool.js';

describe('durable replica pool', () => {
  it('parses provider-neutral env configuration with validation', () => {
    const defaults = durableReplicaPoolEnvConfig({ MY_POD_NAME: 'pod-alpha' });
    expect(defaults).toMatchObject({
      enabled: true,
      replicaId: 'pod-alpha',
      heartbeatMs: 10_000,
      ttlMs: 35_000,
    });
    expect(defaults.maxSessions).toBeUndefined();
    expect(defaults.loadSkewThreshold).toBeUndefined();

    const custom = durableReplicaPoolEnvConfig({
      BOTMUX_REPLICA_ID: 'worker-01',
      BOTMUX_REPLICA_POOL_ENABLED: '0',
      BOTMUX_REPLICA_HEARTBEAT_MS: '5000',
      BOTMUX_REPLICA_TTL_MS: '20000',
      BOTMUX_REPLICA_MAX_SESSIONS: '12',
      BOTMUX_REPLICA_LOAD_SKEW_THRESHOLD: '2',
    });
    expect(custom).toEqual({
      enabled: false,
      replicaId: 'worker-01',
      heartbeatMs: 5_000,
      ttlMs: 20_000,
      maxSessions: 12,
      loadSkewThreshold: 2,
    });

    expect(() => durableReplicaPoolEnvConfig({
      BOTMUX_REPLICA_HEARTBEAT_MS: '10000',
      BOTMUX_REPLICA_TTL_MS: '10000',
    })).toThrow(/greater than/);
    expect(() => normalizeReplicaId('bad::id')).toThrow();
    expect(() => normalizeReplicaId('bad\nid')).toThrow();
  });

  it('separates reported node state from operator control state without write races', async () => {
    let now = 1_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const daemonA = createDurableReplicaPoolRegistry({
      store,
      ownerId: 'daemon-a',
      now: () => now,
      ttlMs: 20_000,
    });
    const dashboard = createDurableReplicaPoolRegistry({
      store,
      ownerId: 'dashboard-op',
      now: () => now,
      ttlMs: 20_000,
    });

    await expect(daemonA.publishBotNode({
      replicaId: 'pod-a',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 3,
      activeTurns: 1,
      maxSessions: 10,
      versionTag: '3.60.0',
      startedAt: 500,
      appliedControlGeneration: 0,
    })).resolves.toMatchObject({ kind: 'published' });

    // Operator issues drain while pod-a keeps publishing heartbeats.
    const drained = await dashboard.setControlMode({
      replicaId: 'pod-a',
      mode: 'draining',
      reason: 'rolling upgrade',
      requestedBy: 'ou_admin',
    });
    expect(drained).toMatchObject({
      kind: 'applied',
      control: { replicaId: 'pod-a', mode: 'draining', generation: 1, reason: 'rolling upgrade' },
    });

    // Stale heartbeat (generation 0) never overwrites the operator control record.
    now = 2_000;
    await daemonA.publishBotNode({
      replicaId: 'pod-a',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 3,
      activeTurns: 1,
      maxSessions: 10,
      startedAt: 500,
      appliedControlGeneration: 0,
    });
    const beforeConfirm = await dashboard.listClusterSnapshot();
    expect(beforeConfirm.replicas).toHaveLength(1);
    expect(beforeConfirm.replicas[0]).toMatchObject({
      replicaId: 'pod-a',
      desiredMode: 'draining',
      controlGeneration: 1,
      effectiveStatus: 'draining',
      drainConfirmed: false,
      drained: false,
    });

    // Once pod-a reconciles generation 1 and drains in-flight work, drained becomes true.
    now = 3_000;
    await daemonA.publishBotNode({
      replicaId: 'pod-a',
      larkAppId: 'cli_a',
      status: 'draining',
      claimPausedReason: 'operator_drain',
      activeSessions: 0,
      activeTurns: 0,
      maxSessions: 10,
      startedAt: 500,
      appliedControlGeneration: 1,
    });
    const afterDrain = await dashboard.listClusterSnapshot();
    expect(afterDrain.replicas[0]).toMatchObject({
      replicaId: 'pod-a',
      effectiveStatus: 'draining',
      drainConfirmed: true,
      drained: true,
      claimPausedReasons: ['operator_drain'],
    });
    expect(afterDrain.summary).toMatchObject({
      total: 1,
      online: 1,
      serving: 0,
      draining: 1,
      drained: 1,
      offline: 0,
    });

    // Resume advances generation monotonically.
    const resumed = await dashboard.setControlMode({
      replicaId: 'pod-a',
      mode: 'serving',
      requestedBy: 'ou_admin',
    });
    expect(resumed).toMatchObject({
      kind: 'applied',
      control: { mode: 'serving', generation: 2 },
    });
    await store.close();
  });

  it('aggregates multiple bots plus host metrics per replica and expires dead nodes', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({
      store,
      ownerId: 'owner-1',
      now: () => now,
      ttlMs: 15_000,
    });

    await reg.publishBotNode({
      replicaId: 'pod-1',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 4,
      activeTurns: 2,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await reg.publishBotNode({
      replicaId: 'pod-1',
      larkAppId: 'cli_b',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await reg.publishHostNode({
      replicaId: 'pod-1',
      status: 'serving',
      cpuPercent: 42.5,
      memoryUsedBytes: 2_000_000_000,
      memoryLimitBytes: 8_000_000_000,
      versionTag: '3.60.0',
      startedAt: 900,
      appliedControlGeneration: 0,
    });

    await reg.publishBotNode({
      replicaId: 'pod-2',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    const cluster = await reg.listClusterSnapshot();
    expect(cluster.summary).toMatchObject({
      total: 2,
      online: 2,
      serving: 2,
      offline: 0,
      totalActiveSessions: 6,
      totalActiveTurns: 2,
      totalMaxSessions: 30,
    });
    // pod-2 has 1/10 utilization vs pod-1's 5/20 -> pod-2 is recommended.
    // Per-bot capacities add up; they are not a minimum across bot daemons.
    expect(cluster.recommendedTarget).toBe('pod-2');

    const pod1 = cluster.replicas.find(r => r.replicaId === 'pod-1')!;
    expect(pod1.bots).toHaveLength(2);
    expect(pod1.cpuPercent).toBe(42.5);
    expect(pod1.versionTag).toBe('3.60.0');

    // Expire pod-2 only by advancing time and refreshing pod-1.
    now = 30_000;
    await reg.publishBotNode({
      replicaId: 'pod-1',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 4,
      activeTurns: 2,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    const afterExpiry = await reg.listClusterSnapshot();
    expect(afterExpiry.summary).toMatchObject({ total: 2, online: 1, offline: 1 });
    expect(afterExpiry.recommendedTarget).toBe('pod-1');
    await store.close();
  });

  it('quarantines corrupt or mismatched-key auxiliary records without breaking cluster listing', async () => {
    const now = 5_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'op', now: () => now });

    await reg.publishBotNode({
      replicaId: 'pod-good',
      larkAppId: 'cli_good',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    // Inject a corrupt record and a key-mismatched record directly under the prefix.
    const badKey = durableReplicaBotNodeKey('pod-bad', 'cli_bad');
    const lease1 = await store.acquireSessionLease({ sessionKey: badKey, ownerId: 'test', leaseDurationMs: 5_000 });
    if (lease1.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({
      lease: lease1.lease,
      expectedRevision: null,
      value: { version: 99, bogus: true },
    });
    await store.releaseSessionLease(lease1.lease);

    const spoofKey = durableReplicaControlKey('pod-spoof');
    const lease2 = await store.acquireSessionLease({ sessionKey: spoofKey, ownerId: 'test', leaseDurationMs: 5_000 });
    if (lease2.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({
      lease: lease2.lease,
      expectedRevision: null,
      value: {
        version: 1,
        type: 'botmux.replica-pool.control',
        replicaId: 'pod-other', // does not match key
        mode: 'draining',
        generation: 1,
        requestedAt: now,
      },
    });
    await store.releaseSessionLease(lease2.lease);

    const quarantined: string[] = [];
    const snapshot = await reg.listClusterSnapshot({
      onQuarantine: key => quarantined.push(key),
    });
    expect(snapshot.quarantinedCount).toBe(2);
    expect(quarantined.sort()).toEqual([badKey, spoofKey].sort());
    expect(snapshot.replicas.map(r => r.replicaId)).toEqual(['pod-good']);
    await store.close();
  });

  it('selects least-loaded serving replica and never livelocks under load_skew', () => {
    const now = 10_000;
    const base = {
      version: 1 as const,
      type: 'botmux.replica-pool.node' as const,
      component: 'bot' as const,
      larkAppId: 'cli_app',
      status: 'serving' as const,
      claimPausedReason: 'none' as const,
      startedAt: 1_000,
      heartbeatAt: now,
      expiresAt: now + 20_000,
      appliedControlGeneration: 0,
    };

    const cluster = aggregateReplicaCluster({
      now,
      controls: [],
      nodes: [
        { ...base, replicaId: 'pod-a', activeSessions: 6, activeTurns: 2, maxSessions: 10 },
        { ...base, replicaId: 'pod-b', activeSessions: 2, activeTurns: 1, maxSessions: 10 },
        { ...base, replicaId: 'pod-c', activeSessions: 10, activeTurns: 3, maxSessions: 10 },
      ],
    });

    expect(selectTargetReplica(cluster.replicas, { larkAppId: 'cli_app' })?.replicaId).toBe('pod-b');

    // pod-a is 4 sessions hotter than pod-b -> yields under skewThreshold=2.
    expect(evaluateReplicaClaimGate({
      selfReplicaId: 'pod-a',
      larkAppId: 'cli_app',
      localActiveSessions: 6,
      maxSessions: 10,
      loadSkewThreshold: 2,
      cluster,
    })).toMatchObject({ pauseClaims: true, reason: 'load_skew' });

    // pod-b is the lightest replica -> never yields!
    expect(evaluateReplicaClaimGate({
      selfReplicaId: 'pod-b',
      larkAppId: 'cli_app',
      localActiveSessions: 2,
      maxSessions: 10,
      loadSkewThreshold: 2,
      cluster,
    })).toMatchObject({ pauseClaims: false, reason: 'none' });

    // pod-c is at capacity ceiling -> pauses with capacity_full.
    expect(evaluateReplicaClaimGate({
      selfReplicaId: 'pod-c',
      larkAppId: 'cli_app',
      localActiveSessions: 10,
      maxSessions: 10,
      loadSkewThreshold: 2,
      cluster,
    })).toMatchObject({ pauseClaims: true, reason: 'capacity_full' });

    // Equal load across all peers -> nobody yields (deadlock-free).
    const balanced = aggregateReplicaCluster({
      now,
      controls: [],
      nodes: [
        { ...base, replicaId: 'pod-a', activeSessions: 4, activeTurns: 1, maxSessions: 10 },
        { ...base, replicaId: 'pod-b', activeSessions: 4, activeTurns: 1, maxSessions: 10 },
      ],
    });
    expect(evaluateReplicaClaimGate({
      selfReplicaId: 'pod-a',
      larkAppId: 'cli_app',
      localActiveSessions: 4,
      maxSessions: 10,
      loadSkewThreshold: 1,
      cluster: balanced,
    })).toMatchObject({ pauseClaims: false, reason: 'none' });

    // A different app at capacity must not hide a lighter matching bot.
    const multiBot = aggregateReplicaCluster({
      now,
      controls: [],
      nodes: [
        { ...base, replicaId: 'pod-hot', activeSessions: 5, activeTurns: 0, maxSessions: 10 },
        { ...base, replicaId: 'pod-light', activeSessions: 1, activeTurns: 0, maxSessions: 10 },
        {
          ...base,
          replicaId: 'pod-light',
          larkAppId: 'cli_other',
          activeSessions: 10,
          activeTurns: 0,
          maxSessions: 10,
          claimPausedReason: 'capacity_full' as const,
        },
      ],
    });
    expect(multiBot.replicas.find(r => r.replicaId === 'pod-light')).toMatchObject({
      activeSessions: 11,
      maxSessions: 20,
      utilizationRatio: 0.55,
    });
    expect(evaluateReplicaClaimGate({
      selfReplicaId: 'pod-hot',
      larkAppId: 'cli_app',
      localActiveSessions: 5,
      maxSessions: 10,
      loadSkewThreshold: 2,
      cluster: multiBot,
    })).toMatchObject({ pauseClaims: true, reason: 'load_skew' });
    expect(selectTargetReplica(multiBot.replicas, { larkAppId: 'cli_app' })?.replicaId).toBe('pod-light');
    expect(selectTargetReplica(multiBot.replicas, { larkAppId: 'cli_other' })).toBeUndefined();

    // Never compare a capped ratio directly with an uncapped raw count.
    const mixedCaps = aggregateReplicaCluster({
      now,
      controls: [],
      nodes: [
        { ...base, replicaId: 'pod-capped', activeSessions: 99, activeTurns: 0, maxSessions: 100 },
        { ...base, replicaId: 'pod-uncapped', activeSessions: 1, activeTurns: 0 },
      ],
    });
    expect(selectTargetReplica(mixedCaps.replicas, { larkAppId: 'cli_app' })?.replicaId)
      .toBe('pod-uncapped');
  });

  it('rejects malformed envelopes on strict parsing', () => {
    expect(() => parseDurableReplicaNodeState(null)).toThrow();
    expect(() => parseDurableReplicaNodeState({
      version: 1,
      type: 'botmux.replica-pool.node',
      replicaId: 'pod-a',
      component: 'host',
      larkAppId: 'cli_forbidden_on_host',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1,
      heartbeatAt: 1,
      expiresAt: 2,
      appliedControlGeneration: 0,
    })).toThrow(/host/);
    expect(() => parseDurableReplicaControlState({
      version: 1,
      type: 'botmux.replica-pool.control',
      replicaId: 'pod-a',
      mode: 'draining',
      generation: 0,
      requestedAt: 1,
    })).toThrow(/generation/);
    expect(durableReplicaHostNodeKey('pod-a')).toBe('auxiliary::replica-pool::node::pod-a::host');
  });

  it('streams past the old 32-page ceiling and filters offline records on includeOffline=false', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'op', now: () => now, ttlMs: 10_000 });

    // Create 40 historical offline replicas + 2 online replicas; pageLimit=1 forces >32 pages.
    for (let i = 0; i < 40; i += 1) {
      await reg.publishBotNode({
        replicaId: `pod-old-${String(i).padStart(3, '0')}`,
        larkAppId: 'cli_app',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        appliedControlGeneration: 0,
      });
    }
    now = 30_000;
    for (const id of ['pod-live-a', 'pod-live-b']) {
      await reg.publishBotNode({
        replicaId: id,
        larkAppId: 'cli_app',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: id === 'pod-live-a' ? 2 : 0,
        activeTurns: 0,
        startedAt: 25_000,
        appliedControlGeneration: 0,
      });
    }

    const full = await reg.listClusterSnapshot({ pageLimit: 1 });
    expect(full.summary).toMatchObject({ total: 42, online: 2, offline: 40 });
    expect(full.recommendedTarget).toBe('pod-live-b');

    const liveOnly = await reg.listClusterSnapshot({ includeOffline: false, pageLimit: 1 });
    expect(liveOnly.replicas.map(r => r.replicaId)).toEqual(['pod-live-a', 'pod-live-b']);
    expect(liveOnly.summary).toMatchObject({ total: 2, online: 2, offline: 0 });
    await store.close();
  });

  it('prunes expired nodes and orphaned controls past retention with CAS safety', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-owner', now: () => now, ttlMs: 10_000 });

    await reg.publishBotNode({
      replicaId: 'pod-dead',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await reg.setControlMode({ replicaId: 'pod-dead', mode: 'draining', reason: 'old deploy' });

    await reg.publishBotNode({
      replicaId: 'pod-predrained',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    // Inject a corrupt record under the node prefix.
    const corruptKey = durableReplicaBotNodeKey('pod-corrupt', 'cli_a');
    const cLease = await store.acquireSessionLease({ sessionKey: corruptKey, ownerId: 'test', leaseDurationMs: 5_000 });
    if (cLease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({ lease: cLease.lease, expectedRevision: null, value: { broken: true } });
    await store.releaseSessionLease(cLease.lease);

    // Advance past nodeRetention (50_000) but BEFORE controlRetention (200_000).
    now = 80_000;
    await reg.setControlMode({ replicaId: 'pod-predrained', mode: 'draining', reason: 'recent drain' });
    await reg.publishBotNode({
      replicaId: 'pod-alive',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      startedAt: 75_000,
      appliedControlGeneration: 0,
    });

    const pass1 = await reg.pruneStaleRecords({
      nodeRetentionMs: 50_000,
      controlRetentionMs: 200_000,
    });
    expect(pass1).toMatchObject({
      supported: true,
      deletedNodes: 3, // pod-dead, pod-predrained, pod-corrupt
      deletedControls: 0, // neither control is past controlRetention yet
      skippedConflict: 0,
    });
    // Both controls still exist; pod-alive untouched.
    expect(await reg.readControl('pod-dead')).toBeDefined();
    expect(await reg.readControl('pod-predrained')).toBeDefined();
    expect((await reg.listClusterSnapshot()).replicas.find(r => r.replicaId === 'pod-alive')?.liveness).toBe('online');

    // Advance past pod-dead's controlRetention (10_000 + 200_000 = 210_000) but NOT pod-predrained's (80_000 + 200_000 = 280_000).
    now = 220_000;
    await reg.publishBotNode({
      replicaId: 'pod-alive',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      startedAt: 75_000,
      appliedControlGeneration: 0,
    });
    const pass2 = await reg.pruneStaleRecords({
      nodeRetentionMs: 50_000,
      controlRetentionMs: 200_000,
    });
    expect(pass2).toMatchObject({
      supported: true,
      deletedNodes: 0,
      deletedControls: 1, // only pod-dead control pruned; pod-predrained control kept
    });
    expect(await reg.readControl('pod-dead')).toBeUndefined();
    expect(await reg.readControl('pod-predrained')).toMatchObject({ mode: 'draining' });
    await store.close();
  });

  it('aborts deletion on concurrent revival CAS conflict and degrades cleanly on legacy stores', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-a', now: () => now, ttlMs: 5_000 });
    await reg.publishBotNode({
      replicaId: 'pod-reviving',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    now = 100_000;

    // Intercept deleteAuxiliaryState to simulate the Pod coming back online right before delete!
    const targetKey = durableReplicaBotNodeKey('pod-reviving', 'cli_a');
    const racingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      deleteAuxiliaryState: async (input: Parameters<typeof store.deleteAuxiliaryState>[0]) => {
        if (input.lease.sessionKey === targetKey) {
          // Concurrent update bumps revision from 1 -> 2 using the current lease.
          await store.writeAuxiliaryState({
            lease: input.lease,
            expectedRevision: 1,
            value: {
              version: 1,
              type: 'botmux.replica-pool.node',
              replicaId: 'pod-reviving',
              component: 'bot',
              larkAppId: 'cli_a',
              status: 'serving',
              claimPausedReason: 'none',
              activeSessions: 2,
              activeTurns: 1,
              startedAt: 100_000,
              heartbeatAt: 100_000,
              expiresAt: 105_000,
              appliedControlGeneration: 0,
            },
          });
        }
        return store.deleteAuxiliaryState(input);
      },
    });
    const racingReg = createDurableReplicaPoolRegistry({ store: racingStore, ownerId: 'gc-b', now: () => now, ttlMs: 5_000 });
    const res = await racingReg.pruneStaleRecords({ nodeRetentionMs: 10_000, controlRetentionMs: 10_000 });
    expect(res).toMatchObject({ supported: true, deletedNodes: 0, skippedConflict: 1 });
    // Revived node is intact and online!
    const snap = await reg.listClusterSnapshot();
    expect(snap.replicas[0]).toMatchObject({ replicaId: 'pod-reviving', liveness: 'online', activeSessions: 2 });

    // Legacy store without deleteAuxiliaryState returns supported:false cleanly.
    const legacyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      deleteAuxiliaryState: undefined,
    });
    const legacyReg = createDurableReplicaPoolRegistry({ store: legacyStore, ownerId: 'gc-c', now: () => now });
    await expect(legacyReg.pruneStaleRecords()).resolves.toMatchObject({
      supported: false,
      skippedReason: 'unsupported',
    });
    await store.close();
  });

  it('keeps offline nodes inside the retention grace and controls of live replicas past control retention', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-guard', now: () => now, ttlMs: 10_000 });

    // pod-recent-dead: last heartbeat at 10_000 with TTL 10_000 -> expiresAt 20_000.
    await reg.publishBotNode({
      replicaId: 'pod-recent-dead',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    // An old draining control whose requestedAt is already past controlRetention.
    await reg.setControlMode({ replicaId: 'pod-live-drain', mode: 'draining', reason: 'long drain' });
    // Refresh pod-live-drain's node at t=25_000 so it is online during the first pass.
    now = 25_000;
    await reg.publishBotNode({
      replicaId: 'pod-live-drain',
      larkAppId: 'cli_a',
      status: 'draining',
      claimPausedReason: 'operator_drain',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 24_000,
      appliedControlGeneration: 1,
    });

    // At t=25_000 with nodeRetention=60_000 the recent-dead cutoff is 80_000 > now,
    // so its node stays. The control is time-eligible (requestedAt 10_000 + 10_000 <= 25_000)
    // but its replica has an online node, so the retained-replica coupling keeps it.
    const pass1 = await reg.pruneStaleRecords({
      nodeRetentionMs: 60_000,
      controlRetentionMs: 10_000,
    });
    expect(pass1).toMatchObject({ supported: true, deletedNodes: 0, deletedControls: 0, skippedConflict: 0 });
    const snap1 = await reg.listClusterSnapshot();
    expect(snap1.replicas.find(r => r.replicaId === 'pod-recent-dead')).toMatchObject({ liveness: 'offline' });
    expect(await reg.readControl('pod-live-drain')).toMatchObject({ mode: 'draining', requestedAt: 10_000 });

    // Far past both windows: the recent-dead node becomes eligible, while the
    // live-drain control is still protected by its freshly refreshed online node.
    now = 100_000;
    await reg.publishBotNode({
      replicaId: 'pod-live-drain',
      larkAppId: 'cli_a',
      status: 'draining',
      claimPausedReason: 'operator_drain',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 24_000,
      appliedControlGeneration: 1,
    });
    const pass2 = await reg.pruneStaleRecords({
      nodeRetentionMs: 60_000,
      controlRetentionMs: 10_000,
    });
    expect(pass2).toMatchObject({ supported: true, deletedNodes: 1, deletedControls: 0 });
    expect(await reg.readControl('pod-live-drain')).toMatchObject({ mode: 'draining' });
    expect((await reg.listClusterSnapshot()).replicas.map(r => r.replicaId)).not.toContain('pod-recent-dead');
    await store.close();
  });

  it('serializes concurrent GC passes through the cluster gc-lease', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => now, ttlMs: 10_000 });
    for (let i = 0; i < 12; i += 1) {
      await seeder.publishBotNode({
        replicaId: `pod-conc-${String(i).padStart(2, '0')}`,
        larkAppId: 'cli_a',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        appliedControlGeneration: 0,
      });
    }
    now = 100_000;
    const regA = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-conc-a', now: () => now, ttlMs: 10_000 });
    const regB = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-conc-b', now: () => now, ttlMs: 10_000 });
    const [ra, rb] = await Promise.all([
      regA.pruneStaleRecords({ nodeRetentionMs: 10_000, controlRetentionMs: 10_000 }),
      regB.pruneStaleRecords({ nodeRetentionMs: 10_000, controlRetentionMs: 10_000 }),
    ]);
    const deleting = [ra, rb].filter(r => r.skippedReason === undefined);
    const occupied = [ra, rb].filter(r => r.skippedReason === 'occupied');
    expect(deleting).toHaveLength(1);
    expect(occupied).toHaveLength(1);
    expect(deleting[0]).toMatchObject({ supported: true, deletedNodes: 12, deletedControls: 0 });
    expect(occupied[0]).toMatchObject({ supported: true, scannedNodes: 0 });
    expect((await seeder.listClusterSnapshot()).replicas.map(r => r.replicaId)).toEqual([]);
    await store.close();
  });

  it('preserves draining control when a replica revives between node deletion and control deletion', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-owner', now: () => now, ttlMs: 10_000 });
    await reg.publishBotNode({
      replicaId: 'pod-revive-ctl',
      larkAppId: 'cli_a',
      status: 'draining',
      claimPausedReason: 'operator_drain',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 1,
    });
    await reg.setControlMode({ replicaId: 'pod-revive-ctl', mode: 'draining', reason: 'rolling drain' });

    // Advance past both nodeRetention and controlRetention.
    now = 300_000;
    const nodeKey = durableReplicaBotNodeKey('pod-revive-ctl', 'cli_a');
    let revived = false;
    const racingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      releaseSessionLease: async (lease: Parameters<typeof store.releaseSessionLease>[0]) => {
        const res = await store.releaseSessionLease(lease);
        if (!revived && lease.sessionKey === nodeKey && lease.ownerId === 'gc-race') {
          revived = true;
          // Immediately after old node deletion finishes (lease released) and before
          // control deletion starts, the replica revives via real publishBotNode!
          const pub = await reg.publishBotNode({
            replicaId: 'pod-revive-ctl',
            larkAppId: 'cli_a',
            status: 'draining',
            claimPausedReason: 'operator_drain',
            activeSessions: 0,
            activeTurns: 0,
            startedAt: now,
            appliedControlGeneration: 1,
          });
          expect(pub.kind).toBe('published');
        }
        return res;
      },
    });
    const gcReg = createDurableReplicaPoolRegistry({ store: racingStore, ownerId: 'gc-race', now: () => now, ttlMs: 10_000 });
    const result = await gcReg.pruneStaleRecords({
      nodeRetentionMs: 50_000,
      controlRetentionMs: 100_000,
    });
    expect(revived).toBe(true);
    expect(result).toMatchObject({
      supported: true,
      deletedNodes: 1,
      deletedControls: 0,
      skippedConflict: 1,
    });
    // Both the newly revived online node AND the draining control remain intact.
    expect(await reg.readControl('pod-revive-ctl')).toMatchObject({ mode: 'draining', generation: 1 });
    const snap = await reg.listClusterSnapshot();
    expect(snap.replicas.find(r => r.replicaId === 'pod-revive-ctl')).toMatchObject({
      liveness: 'online',
      desiredMode: 'draining',
      lastHeartbeatAt: now,
    });
    await store.close();
  });

  it('prevents ABA deletion when a paused GC loses its gc-lease and a replica recreates the same key', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const podReg = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-aba', now: () => now, ttlMs: 10_000 });
    await podReg.publishBotNode({
      replicaId: 'pod-aba',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    now = 100_000;

    // Pause GC A right after scanning the stale node (revision 1) and before deleting it.
    let resolveScanPaused!: () => void;
    let releaseGcA!: () => void;
    const scanPaused = new Promise<void>(r => { resolveScanPaused = r; });
    const resumeGcA = new Promise<void>(r => { releaseGcA = r; });
    const targetKey = durableReplicaBotNodeKey('pod-aba', 'cli_a');
    let intercepted = false;
    const pausedStoreA = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      acquireSessionLease: async (input: Parameters<typeof store.acquireSessionLease>[0]) => {
        if (!intercepted && input.sessionKey === targetKey) {
          intercepted = true;
          resolveScanPaused();
          await resumeGcA;
        }
        return store.acquireSessionLease(input);
      },
    });
    const gcA = createDurableReplicaPoolRegistry({ store: pausedStoreA, ownerId: 'gc-a', now: () => now, ttlMs: 10_000 });
    const gcB = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-b', now: () => now, ttlMs: 10_000 });

    const passAPromise = gcA.pruneStaleRecords({ nodeRetentionMs: 20_000, controlRetentionMs: 20_000 });
    await scanPaused;

    // Advance past GC A's 30s gc-lease so GC B legitimately takes over and deletes old rev 1.
    now = 140_000;
    const passB = await gcB.pruneStaleRecords({ nodeRetentionMs: 20_000, controlRetentionMs: 20_000 });
    expect(passB).toMatchObject({ supported: true, deletedNodes: 1 });

    // Real heartbeat recreates the exact same key; monotonic floor ensures revision > 1.
    const pub = await podReg.publishBotNode({
      replicaId: 'pod-aba',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 2,
      activeTurns: 0,
      startedAt: now,
      appliedControlGeneration: 0,
    });
    expect(pub.kind).toBe('published');
    if (pub.kind === 'published') expect(pub.record.revision).toBeGreaterThan(1);

    // Resume GC A: it must detect gc_lease_lost and must NOT delete the new online node.
    releaseGcA();
    const passA = await passAPromise;
    expect(passA).toMatchObject({
      supported: true,
      abortedReason: 'gc_lease_lost',
      deletedNodes: 0,
    });
    const snap = await podReg.listClusterSnapshot();
    expect(snap.replicas.find(r => r.replicaId === 'pod-aba')).toMatchObject({
      liveness: 'online',
      activeSessions: 2,
      lastHeartbeatAt: now,
    });
    await store.close();
  });

  it('protects future-version or unparseable node and control records using key-derived replicaId', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'upgrade-test', now: () => now, ttlMs: 10_000 });

    // Case A: online replica pod-v2-ctl has an older future-version control envelope.
    const ctlV2Key = durableReplicaControlKey('pod-v2-ctl');
    const ctlV2Lease = await store.acquireSessionLease({ sessionKey: ctlV2Key, ownerId: 'v2', leaseDurationMs: 5_000 });
    if (ctlV2Lease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({
      lease: ctlV2Lease.lease,
      expectedRevision: null,
      value: { version: 2, type: 'botmux.replica-pool.control', replicaId: 'pod-v2-ctl', mode: 'draining' },
    });
    await store.releaseSessionLease(ctlV2Lease.lease);

    // Case B: pod-skip has a future-version control protected via skipReplicaIds.
    const ctlSkipKey = durableReplicaControlKey('pod-skip');
    const ctlSkipLease = await store.acquireSessionLease({ sessionKey: ctlSkipKey, ownerId: 'v2', leaseDurationMs: 5_000 });
    if (ctlSkipLease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({
      lease: ctlSkipLease.lease,
      expectedRevision: null,
      value: { version: 2, type: 'botmux.replica-pool.control', replicaId: 'pod-skip', mode: 'draining' },
    });
    await store.releaseSessionLease(ctlSkipLease.lease);

    // Case C: pod-v2-node has an old draining control, and a RECENT future-version node within nodeRetentionMs.
    await reg.setControlMode({ replicaId: 'pod-v2-node', mode: 'draining', reason: 'upgrade drain' });

    now = 50_000;
    await reg.publishBotNode({
      replicaId: 'pod-v2-ctl',
      larkAppId: 'cli_a',
      status: 'draining',
      claimPausedReason: 'operator_drain',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 45_000,
      appliedControlGeneration: 1,
    });
    const nodeV2Key = durableReplicaBotNodeKey('pod-v2-node', 'cli_a');
    const nodeV2Lease = await store.acquireSessionLease({ sessionKey: nodeV2Key, ownerId: 'v2', leaseDurationMs: 5_000 });
    if (nodeV2Lease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({
      lease: nodeV2Lease.lease,
      expectedRevision: null,
      value: { version: 2, type: 'botmux.replica-pool.node', replicaId: 'pod-v2-node', component: 'bot' },
    });
    await store.releaseSessionLease(nodeV2Lease.lease);

    // At t=55_000: controlRetention=10_000 (all 3 controls are past controlRetention by updatedAt/requestedAt),
    // nodeRetention=20_000 (nodeV2 updatedAt=50_000 is within retention).
    now = 55_000;
    const pass = await reg.pruneStaleRecords({
      nodeRetentionMs: 20_000,
      controlRetentionMs: 10_000,
      skipReplicaIds: new Set(['pod-skip']),
    });
    expect(pass).toMatchObject({ supported: true, deletedNodes: 0, deletedControls: 0 });
    expect(await store.readAuxiliaryState(ctlV2Key)).toBeDefined();
    expect(await store.readAuxiliaryState(ctlSkipKey)).toBeDefined();
    expect(await store.readAuxiliaryState(nodeV2Key)).toBeDefined();
    expect(await reg.readControl('pod-v2-node')).toMatchObject({ mode: 'draining' });
    await store.close();
  });

  it('makes incremental GC progress across over-cap prefixes until listClusterSnapshot recovers', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'gc-cap', now: () => now, ttlMs: 10_000 });

    // Scenario 1: two expired nodes exceeding pageLimit=1, maxPages=1.
    for (const id of ['pod-cap-1', 'pod-cap-2']) {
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
    now = 100_000;
    await expect(reg.listClusterSnapshot({ pageLimit: 1, maxPages: 1 }))
      .rejects.toThrow('durable_replica_pool_listing_limit_exceeded');

    const p1 = await reg.pruneStaleRecords({ nodeRetentionMs: 10_000, pageLimit: 1, maxPages: 1 });
    expect(p1).toMatchObject({ supported: true, deletedNodes: 1, truncated: true });
    const p2 = await reg.pruneStaleRecords({ nodeRetentionMs: 10_000, pageLimit: 1, maxPages: 1 });
    expect(p2).toMatchObject({ supported: true, deletedNodes: 1 });
    expect(p2.truncated).toBeUndefined();
    expect((await reg.listClusterSnapshot({ pageLimit: 1, maxPages: 1 })).replicas).toEqual([]);

    // Scenario 2: an online node precedes an expired node under pageLimit=1, maxPages=1.
    // Resuming with nextNodeStateKey advances past the online prefix and recovers the store.
    await reg.publishBotNode({
      replicaId: 'pod-z-expired',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 100_000,
      appliedControlGeneration: 0,
    });
    now = 200_000;
    await reg.publishBotNode({
      replicaId: 'pod-a-online',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      startedAt: 195_000,
      appliedControlGeneration: 0,
    });
    const scan1 = await reg.pruneStaleRecords({ nodeRetentionMs: 10_000, pageLimit: 1, maxPages: 1 });
    expect(scan1).toMatchObject({ supported: true, deletedNodes: 0, truncated: true });
    expect(scan1.nextNodeStateKey).toBeDefined();

    const scan2 = await reg.pruneStaleRecords({
      nodeRetentionMs: 10_000,
      pageLimit: 1,
      maxPages: 1,
      startAfterNodeKey: scan1.nextNodeStateKey,
    });
    expect(scan2).toMatchObject({ supported: true, deletedNodes: 1 });
    expect(scan2.nextNodeStateKey).toBeUndefined();
    const recovered = await reg.listClusterSnapshot({ pageLimit: 1, maxPages: 1 });
    expect(recovered.replicas.map(r => r.replicaId)).toEqual(['pod-a-online']);
    await store.close();
  });
});
