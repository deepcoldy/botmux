import { describe, expect, it } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableReplicaPoolRegistry } from '../src/services/durable-replica-pool.js';
import {
  startDurableHostReplicaHeartbeat,
  startDurableReplicaPoolRuntime,
} from '../src/services/durable-replica-pool-runtime.js';

describe('durable replica pool runtime', () => {
  it('coordinates remote drain/resume and load-skew yielding across two replicas', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const operator = createDurableReplicaPoolRegistry({
      store,
      ownerId: 'dashboard-op',
      now: () => now,
      ttlMs: 30_000,
    });

    let podASessions = 5;
    let podATurns = 1;
    let podBSessions = 1;
    let podBTurns = 0;

    let podAPaused = false;
    let podBPaused = false;

    const runtimeA = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'daemon-a',
      replicaId: 'pod-a',
      larkAppId: 'cli_shared',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      maxSessions: 6,
      loadSkewThreshold: 2,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: podASessions, activeTurns: podATurns }),
      onClaimGateChange: d => { podAPaused = d.pauseClaims; },
    });
    const runtimeB = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'daemon-b',
      replicaId: 'pod-b',
      larkAppId: 'cli_shared',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      maxSessions: 6,
      loadSkewThreshold: 2,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: podBSessions, activeTurns: podBTurns }),
      onClaimGateChange: d => { podBPaused = d.pauseClaims; },
    });

    await Promise.all([runtimeA.ready, runtimeB.ready]);
    // Reconcile A now that B has published its lighter load (1 vs 5).
    await runtimeA.reconcileNow();
    await runtimeB.reconcileNow();

    expect(podAPaused).toBe(true);
    expect(runtimeA.currentDecision().reason).toBe('load_skew');
    expect(podBPaused).toBe(false);

    // Once B picks up work (3 vs 4), skew drops below threshold=2 and A resumes claiming.
    podASessions = 4;
    podBSessions = 3;
    await runtimeB.reconcileNow();
    await runtimeA.reconcileNow();
    expect(podAPaused).toBe(false);
    expect(podBPaused).toBe(false);

    // Operator drains pod-b remotely -> pod-b pauses claims, pod-a keeps serving.
    await operator.setControlMode({
      replicaId: 'pod-b',
      mode: 'draining',
      reason: 'maintenance',
      requestedBy: 'ou_ops',
    });
    await runtimeB.reconcileNow();
    await runtimeA.reconcileNow();

    expect(podBPaused).toBe(true);
    expect(runtimeB.currentDecision()).toMatchObject({
      pauseClaims: true,
      reason: 'operator_drain',
      effectiveStatus: 'draining',
      appliedControlGeneration: 1,
    });
    expect(podAPaused).toBe(false);

    // While pod-b still has 3 sessions, drained=false; once cleared, drained=true.
    let snap = await operator.listClusterSnapshot();
    expect(snap.replicas.find(r => r.replicaId === 'pod-b')).toMatchObject({
      drainConfirmed: true,
      drained: false,
    });
    podBSessions = 0;
    podBTurns = 0;
    await runtimeB.reconcileNow();
    snap = await operator.listClusterSnapshot();
    expect(snap.replicas.find(r => r.replicaId === 'pod-b')).toMatchObject({
      drainConfirmed: true,
      drained: true,
    });
    expect(snap.recommendedTarget).toBe('pod-a');

    // Operator resumes pod-b -> claims unpause.
    await operator.setControlMode({ replicaId: 'pod-b', mode: 'serving', requestedBy: 'ou_ops' });
    await runtimeB.reconcileNow();
    expect(podBPaused).toBe(false);
    expect(runtimeB.currentDecision().appliedControlGeneration).toBe(2);

    // Graceful stop writes offline tombstone immediately.
    await expect(runtimeA.stop(2_000)).resolves.toEqual({ kind: 'stopped' });
    await expect(runtimeB.stop(2_000)).resolves.toEqual({ kind: 'stopped' });

    const finalSnap = await operator.listClusterSnapshot();
    expect(finalSnap.summary.online).toBe(0);
    expect(finalSnap.summary.offline).toBe(2);
    await store.close();
  });

  it('retains draining state fail-safe if control read transiently fails', async () => {
    const now = 5_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'op', now: () => now });
    await operator.setControlMode({ replicaId: 'pod-x', mode: 'draining' });

    let failReads = false;
    const flakyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readAuxiliaryState: async (key: string) => {
        if (failReads && key.includes('::control::')) {
          throw new Error('transient_timeout');
        }
        return store.readAuxiliaryState(key);
      },
    });

    const warnings: string[] = [];
    const runtime = startDurableReplicaPoolRuntime({
      store: flakyStore,
      ownerId: 'daemon-x',
      replicaId: 'pod-x',
      larkAppId: 'cli_x',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 1, activeTurns: 0 }),
      onClaimGateChange: () => {},
      onWarn: msg => warnings.push(msg),
    });

    await runtime.ready;
    expect(runtime.shouldPauseClaims()).toBe(true);

    failReads = true;
    await runtime.reconcileNow();
    // Must stay paused on transient read error — never un-drain blindly!
    expect(runtime.shouldPauseClaims()).toBe(true);
    expect(warnings.some(w => w.includes('readControl'))).toBe(true);

    await runtime.stop(2_000);
    await store.close();
  });

  it('publishes and cleanly retires host-level metrics heartbeat', async () => {
    const now = 20_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const observer = createDurableReplicaPoolRegistry({ store, ownerId: 'obs', now: () => now });

    const hostHb = startDurableHostReplicaHeartbeat({
      store,
      ownerId: 'host-a',
      replicaId: 'pod-host',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      versionTag: '3.60.1',
      now: () => now,
      sampleHostMetrics: () => ({
        cpuPercent: 18.5,
        memoryUsedBytes: 1_000_000_000,
        memoryLimitBytes: 4_000_000_000,
      }),
    });

    await hostHb.publishNow();
    const onlineSnap = await observer.listClusterSnapshot();
    expect(onlineSnap.replicas).toHaveLength(1);
    expect(onlineSnap.replicas[0]).toMatchObject({
      replicaId: 'pod-host',
      liveness: 'online',
      cpuPercent: 18.5,
      versionTag: '3.60.1',
    });

    await hostHb.stop(2_000);
    const offlineSnap = await observer.listClusterSnapshot();
    expect(offlineSnap.replicas[0].liveness).toBe('offline');
    await store.close();
  });
});
