import { describe, expect, it, vi } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableReplicaPoolRegistry, DURABLE_REPLICA_POOL_GC_LEASE_KEY } from '../src/services/durable-replica-pool.js';
import { durableLarkMessageEvent } from '../src/services/durable-inbox-shadow.js';
import { startDurableInboxPrimaryConsumer } from '../src/services/durable-inbox-primary-consumer.js';
import { setDurablePrimaryInboxClaimsPaused } from '../src/services/durable-lark-primary-runtime.js';
import {
  startDurableHostReplicaHeartbeat,
  startDurableReplicaPoolRuntime,
} from '../src/services/durable-replica-pool-runtime.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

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

  it('withholds drain confirmation until an in-flight claim is requeued without dispatch', async () => {
    const now = 8_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    await store.enqueueInbox(durableLarkMessageEvent({
      larkAppId: 'cli_barrier',
      eventId: 'im.message.receive_v1:cli_barrier:om_barrier',
      partitionKey: 'lark-message-routing:cli_barrier:oc_test',
      data: { message: { message_id: 'om_barrier' } },
      now,
    }));
    const entered = deferred();
    const release = deferred();
    let holdClaim = true;
    const gatedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      claimNextInbox: async (input: Parameters<typeof store.claimNextInbox>[0]) => {
        if (holdClaim) {
          holdClaim = false;
          entered.resolve();
          await release.promise;
        }
        return store.claimNextInbox(input);
      },
    });
    const dispatch = vi.fn();
    const consumer = startDurableInboxPrimaryConsumer({
      store: gatedStore,
      workerId: 'barrier-consumer',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => now,
      dispatch: async () => { dispatch(); return { kind: 'ignored', reason: 'must not dispatch' }; },
    });
    await entered.promise;
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now: () => now });
    let gateApplication: Promise<void> | undefined;
    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'daemon-barrier',
      replicaId: 'pod-barrier',
      larkAppId: 'cli_barrier',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({
        activeSessions: 0,
        activeTurns: consumer.inFlightClaims(),
      }),
      onClaimGateChange: decision => {
        const application = setDurablePrimaryInboxClaimsPaused(
          [{ inbox: consumer }],
          decision.pauseClaims,
        );
        if (application) gateApplication = application;
        return application;
      },
    });
    await runtime.ready;
    await operator.setControlMode({ replicaId: 'pod-barrier', mode: 'draining' });
    await runtime.reconcileNow();

    const pending = await operator.listClusterSnapshot();
    expect(pending.replicas[0]).toMatchObject({
      desiredMode: 'draining',
      effectiveStatus: 'draining',
      controlGeneration: 1,
      bots: [{ appliedControlGeneration: 0 }],
      drainConfirmed: false,
      drained: false,
      activeTurns: 1,
    });
    expect(dispatch).not.toHaveBeenCalled();

    release.resolve();
    await gateApplication;
    await runtime.reconcileNow();
    const settled = await operator.listClusterSnapshot();
    expect(settled.replicas[0]).toMatchObject({
      controlGeneration: 1,
      drainConfirmed: true,
      drained: true,
      activeTurns: 0,
      activeSessions: 0,
    });
    expect(dispatch).not.toHaveBeenCalled();

    // The paused replica requeued, rather than dropped, the durable row.
    const peerDispatch = vi.fn();
    const peer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'peer-consumer',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => now,
      dispatch: async message => {
        peerDispatch(message.messageId);
        return { kind: 'ignored', reason: 'peer completed' };
      },
    });
    await peer.ready;
    expect(peerDispatch).toHaveBeenCalledWith('om_barrier');

    await peer.stop();
    await runtime.stop();
    await consumer.stop();
    await store.close();
  });

  it('does not let a late drain application overwrite a newer resume generation', async () => {
    const now = 8_500;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now: () => now });
    const slowDrain = deferred();
    let drainApplications = 0;
    let resumeApplications = 0;
    let locallyPaused = false;
    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'daemon-intervened',
      replicaId: 'pod-intervened',
      larkAppId: 'cli_intervened',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 0, activeTurns: 0 }),
      onClaimGateChange: decision => {
        locallyPaused = decision.pauseClaims;
        if (decision.reason === 'operator_drain' && decision.appliedControlGeneration === 1) {
          drainApplications += 1;
          return slowDrain.promise;
        }
        if (!decision.pauseClaims && decision.appliedControlGeneration === 2) {
          resumeApplications += 1;
        }
      },
    });
    await runtime.ready;
    await operator.setControlMode({ replicaId: 'pod-intervened', mode: 'draining' });
    await runtime.reconcileNow();
    expect(drainApplications).toBe(1);
    expect(locallyPaused).toBe(true);

    await operator.setControlMode({ replicaId: 'pod-intervened', mode: 'serving' });
    await runtime.reconcileNow();
    expect(locallyPaused).toBe(false);
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      desiredMode: 'serving', controlGeneration: 2, effectiveStatus: 'serving',
      bots: [{ appliedControlGeneration: 2 }],
    });

    slowDrain.resolve();
    await slowDrain.promise;
    await runtime.reconcileNow();
    expect(runtime.shouldPauseClaims()).toBe(false);
    expect(locallyPaused).toBe(false);
    expect(drainApplications).toBe(1);
    expect(resumeApplications).toBe(1);
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      desiredMode: 'serving', controlGeneration: 2,
      bots: [{ appliedControlGeneration: 2 }],
    });

    await runtime.stop();
    await store.close();
  });

  it('starts paused under a persisted drain and never admits before the first reconciliation', async () => {
    const now = 9_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now: () => now });
    await operator.setControlMode({ replicaId: 'pod-restart', mode: 'draining' });
    await store.enqueueInbox(durableLarkMessageEvent({
      larkAppId: 'cli_restart',
      eventId: 'im.message.receive_v1:cli_restart:om_restart',
      partitionKey: 'lark-message-routing:cli_restart:oc_test',
      data: { message: { message_id: 'om_restart' } },
      now,
    }));
    const dispatch = vi.fn();
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'restart-consumer',
      initiallyPaused: true,
      intervalMs: 60_000,
      now: () => now,
      dispatch: async () => { dispatch(); return { kind: 'ignored', reason: 'fixture' }; },
    });
    await consumer.ready;
    expect(dispatch).not.toHaveBeenCalled();

    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'restart-daemon',
      replicaId: 'pod-restart',
      larkAppId: 'cli_restart',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 0, activeTurns: consumer.inFlightClaims() }),
      onClaimGateChange: decision => setDurablePrimaryInboxClaimsPaused(
        [{ inbox: consumer }],
        decision.pauseClaims,
      ),
    });
    await runtime.ready;
    expect(runtime.shouldPauseClaims()).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    const snapshot = await operator.listClusterSnapshot();
    expect(snapshot.replicas[0]).toMatchObject({ drainConfirmed: true, drained: true });

    await runtime.stop();
    await consumer.stop();
    await store.close();
  });

  it('keeps the initial gate closed on control-read failure and resumes only after success', async () => {
    const now = 9_500;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    let failControlReads = true;
    const flakyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readAuxiliaryState: async (key: string) => {
        if (failControlReads && key.includes('::control::')) throw new Error('transient_timeout');
        return store.readAuxiliaryState(key);
      },
    });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'initial-fence-consumer',
      initiallyPaused: true,
      intervalMs: 60_000,
      now: () => now,
      dispatch: async () => ({ kind: 'ignored', reason: 'fixture' }),
    });
    const runtime = startDurableReplicaPoolRuntime({
      store: flakyStore,
      ownerId: 'initial-fence-daemon',
      replicaId: 'pod-initial-fence',
      larkAppId: 'cli_initial_fence',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 0, activeTurns: consumer.inFlightClaims() }),
      onClaimGateChange: decision => setDurablePrimaryInboxClaimsPaused(
        [{ inbox: consumer }],
        decision.pauseClaims,
      ),
    });
    await runtime.ready;
    expect(runtime.shouldPauseClaims()).toBe(true);
    expect(consumer.inFlightClaims()).toBe(0);
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'observer', now: () => now });
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      liveness: 'online',
      effectiveStatus: 'draining',
      desiredMode: 'serving',
      drainConfirmed: false,
      drained: false,
      activeSessions: 0,
      activeTurns: 0,
      bots: [{ appliedControlGeneration: 0 }],
    });

    failControlReads = false;
    await runtime.reconcileNow();
    expect(runtime.shouldPauseClaims()).toBe(false);
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      liveness: 'online', effectiveStatus: 'serving',
    });

    await runtime.stop();
    await consumer.stop();
    await store.close();
  });

  it('reports fail-closed restored metrics instead of a control-only drained phantom', async () => {
    const now = 9_750;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now: () => now });
    await operator.setControlMode({ replicaId: 'pod-restored', mode: 'draining' });
    let failControlRead = true;
    const flakyStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readAuxiliaryState: async (key: string) => {
        if (failControlRead && key.includes('::control::')) throw new Error('control_timeout');
        return store.readAuxiliaryState(key);
      },
    });
    const runtime = startDurableReplicaPoolRuntime({
      store: flakyStore,
      ownerId: 'restored-daemon',
      replicaId: 'pod-restored',
      larkAppId: 'cli_restored',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 2, activeTurns: 1 }),
      onClaimGateChange: () => {},
    });
    await runtime.ready;
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      liveness: 'online',
      effectiveStatus: 'draining',
      desiredMode: 'draining',
      controlGeneration: 1,
      drainConfirmed: false,
      drained: false,
      activeSessions: 2,
      activeTurns: 1,
      bots: [{ appliedControlGeneration: 0 }],
    });

    failControlRead = false;
    await runtime.reconcileNow();
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      drainConfirmed: true,
      drained: false,
      activeSessions: 2,
      activeTurns: 1,
      bots: [{ appliedControlGeneration: 1 }],
    });
    await runtime.stop();
    await store.close();
  });

  it('times out without an offline tombstone while the admission gate is unresolved', async () => {
    const now = 9_800;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now: () => now });
    const barrier = deferred();
    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'stop-barrier-daemon',
      replicaId: 'pod-stop-barrier',
      larkAppId: 'cli_stop_barrier',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 0, activeTurns: 1 }),
      onClaimGateChange: decision => decision.pauseClaims ? barrier.promise : undefined,
    });
    await runtime.ready;
    await operator.setControlMode({ replicaId: 'pod-stop-barrier', mode: 'draining' });
    await runtime.reconcileNow();
    await expect(runtime.stop(30)).resolves.toEqual({ kind: 'timed_out' });
    expect((await operator.listClusterSnapshot()).replicas[0]).toMatchObject({
      liveness: 'online',
      effectiveStatus: 'draining',
      drainConfirmed: false,
      drained: false,
      activeTurns: 1,
      bots: [{ appliedControlGeneration: 0 }],
    });

    barrier.resolve();
    await barrier.promise;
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

  it('does not publish an old host heartbeat after stop resumes a pending read', async () => {
    const now = 21_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const entered = deferred();
    const release = deferred();
    let holdFirstRead = true;
    const gatedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readAuxiliaryState: async (key: string) => {
        if (holdFirstRead && key.includes('::control::')) {
          holdFirstRead = false;
          entered.resolve();
          await release.promise;
        }
        return store.readAuxiliaryState(key);
      },
    });
    const hostHb = startDurableHostReplicaHeartbeat({
      store: gatedStore,
      ownerId: 'host-stop',
      replicaId: 'pod-host-stop',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      now: () => now,
      sampleHostMetrics: () => ({ cpuPercent: 1 }),
    });
    const inFlight = hostHb.publishNow();
    await entered.promise;
    await hostHb.stop(50);
    release.resolve();
    await inFlight;

    const observer = createDurableReplicaPoolRegistry({ store, ownerId: 'observer', now: () => now });
    expect((await observer.listClusterSnapshot()).replicas).toEqual([]);
    await store.close();
  });

  it('runs periodic GC after gcIntervalMs and preserves its own replica state', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => now, ttlMs: 5_000 });
    await seeder.publishBotNode({
      replicaId: 'pod-stale',
      larkAppId: 'cli_gc',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    now = 50_000;
    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'live-daemon',
      replicaId: 'pod-live',
      larkAppId: 'cli_gc',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      nodeRetentionMs: 10_000,
      controlRetentionMs: 10_000,
      gcIntervalMs: 30_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 1, activeTurns: 0 }),
      onClaimGateChange: () => {},
    });
    await runtime.ready;

    // Immediately after startup, periodic GC has not fired yet -> pod-stale still present.
    expect((await seeder.listClusterSnapshot()).replicas.map(r => r.replicaId).sort())
      .toEqual(['pod-live', 'pod-stale']);

    // Advance past gcIntervalMs and trigger reconcile -> pod-stale is pruned, pod-live stays online.
    now = 90_000;
    await runtime.reconcileNow();
    const pruneRes = await runtime.pruneNow();
    expect(pruneRes.supported).toBe(true);
    const snap = await seeder.listClusterSnapshot();
    expect(snap.replicas.map(r => r.replicaId)).toEqual(['pod-live']);

    await runtime.stop(2_000);
    await store.close();
  });

  it('fires periodic GC from reconcile automatically without an explicit pruneNow call', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => now, ttlMs: 5_000 });
    await seeder.publishBotNode({
      replicaId: 'pod-stale-auto',
      larkAppId: 'cli_gc',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    let gcLeaseAcquisitions = 0;
    const originalAcquire = store.acquireSessionLease.bind(store);
    store.acquireSessionLease = (
      input: Parameters<SqliteDurableCoordinationStore['acquireSessionLease']>[0],
    ) => {
      if (input.sessionKey === 'auxiliary::replica-pool::gc-lease') gcLeaseAcquisitions += 1;
      return originalAcquire(input);
    };

    now = 50_000;
    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'live-daemon-auto',
      replicaId: 'pod-live-auto',
      larkAppId: 'cli_gc',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      nodeRetentionMs: 10_000,
      controlRetentionMs: 10_000,
      gcIntervalMs: 30_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 1, activeTurns: 0 }),
      onClaimGateChange: () => {},
    });
    await runtime.ready;
    // The startup reconcile happens within the first GC interval: no GC pass yet.
    expect(gcLeaseAcquisitions).toBe(0);
    expect((await seeder.listClusterSnapshot()).replicas.map(r => r.replicaId).sort())
      .toEqual(['pod-live-auto', 'pod-stale-auto']);

    now = 90_000;
    await runtime.reconcileNow();
    // The periodic GC is fire-and-forget from reconcile; wait for the real async pass.
    const leaseDeadline = Date.now() + 5_000;
    while (gcLeaseAcquisitions === 0 && Date.now() < leaseDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(gcLeaseAcquisitions).toBeGreaterThanOrEqual(1);

    let ids = (await seeder.listClusterSnapshot()).replicas.map(r => r.replicaId);
    const pruneDeadline = Date.now() + 5_000;
    while (ids.includes('pod-stale-auto') && Date.now() < pruneDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
      ids = (await seeder.listClusterSnapshot()).replicas.map(r => r.replicaId);
    }
    expect(ids).toEqual(['pod-live-auto']);

    await runtime.stop(2_000);
    store.acquireSessionLease = originalAcquire;
    await store.close();
  });

  it('returns timed_out from stop() when an in-flight GC pass exceeds the shutdown budget', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const entered = deferred();
    const release = deferred();
    let blockNextList = false;
    const gatedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async (input: Parameters<typeof store.listAuxiliaryStates>[0]) => {
        if (blockNextList) {
          blockNextList = false;
          entered.resolve();
          await release.promise;
        }
        return store.listAuxiliaryStates(input);
      },
    });

    const runtime = startDurableReplicaPoolRuntime({
      store: gatedStore,
      ownerId: 'gc-stop-daemon',
      replicaId: 'pod-gc-stop',
      larkAppId: 'cli_gc_stop',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      gcIntervalMs: 60_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 0, activeTurns: 0 }),
      onClaimGateChange: () => {},
    });
    await runtime.ready;

    blockNextList = true;
    const gcPromise = runtime.pruneNow();
    await entered.promise;

    const stopRes = await runtime.stop(60);
    expect(stopRes).toEqual({ kind: 'timed_out' });

    release.resolve();
    const gcRes = await gcPromise;
    expect(gcRes.supported).toBe(true);
    await store.close();
  });

  it('prunes retired bot keys on the same replica while keeping its active bot key and control', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => now, ttlMs: 5_000 });
    await seeder.publishBotNode({
      replicaId: 'pod-self',
      larkAppId: 'cli_old',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await seeder.setControlMode({ replicaId: 'pod-self', mode: 'serving', reason: 'active replica' });

    now = 100_000;
    const runtime = startDurableReplicaPoolRuntime({
      store,
      ownerId: 'self-new-daemon',
      replicaId: 'pod-self',
      larkAppId: 'cli_new',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      nodeRetentionMs: 10_000,
      controlRetentionMs: 10_000,
      gcIntervalMs: 60_000,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 1, activeTurns: 0 }),
      onClaimGateChange: () => {},
    });
    await runtime.ready;

    const pruneRes = await runtime.pruneNow();
    expect(pruneRes).toMatchObject({
      supported: true,
      deletedNodes: 1,
      deletedControls: 0,
    });
    const snap = await seeder.listClusterSnapshot();
    const self = snap.replicas.find(r => r.replicaId === 'pod-self');
    expect(self?.bots.map(b => b.larkAppId)).toEqual(['cli_new']);
    expect(await seeder.readControl('pod-self')).toMatchObject({ mode: 'serving' });

    await runtime.stop(2_000);
    await store.close();
  });

  it('persists GC resume cursors returned after gc_lease_lost so the next pass continues', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const seeder = createDurableReplicaPoolRegistry({ store, ownerId: 'seeder', now: () => now, ttlMs: 10_000 });
    for (const id of ['pod-a-stale', 'pod-b-stale', 'pod-c-stale']) {
      await seeder.publishBotNode({
        replicaId: id,
        larkAppId: 'cli_gc',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        startedAt: 1_000,
        appliedControlGeneration: 0,
      });
    }
    now = 100_000;

    const listAfterKeys: Array<string | undefined> = [];
    let deletedCount = 0;
    const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async (input: Parameters<typeof store.listAuxiliaryStates>[0]) => {
        listAfterKeys.push(input.afterStateKey);
        return store.listAuxiliaryStates(input);
      },
      deleteAuxiliaryState: async (input: Parameters<typeof store.deleteAuxiliaryState>[0]) => {
        const out = await store.deleteAuxiliaryState(input);
        if (out.kind === 'deleted') {
          deletedCount += 1;
          // Advance local clock past the GC lease renewal threshold so the
          // next ensureGcLeaseCurrent attempts a renew.
          now += 20_000;
        }
        return out;
      },
      renewSessionLease: async (input: Parameters<typeof store.renewSessionLease>[0]) => {
        if (input.lease.sessionKey === DURABLE_REPLICA_POOL_GC_LEASE_KEY && deletedCount >= 1) {
          return { kind: 'stale' as const };
        }
        return store.renewSessionLease(input);
      },
    });

    const runtime = startDurableReplicaPoolRuntime({
      store: wrappedStore,
      ownerId: 'live-daemon',
      replicaId: 'pod-self',
      larkAppId: 'cli_gc',
      heartbeatMs: 60_000,
      ttlMs: 90_000,
      nodeRetentionMs: 10_000,
      controlRetentionMs: 10_000,
      gcIntervalMs: 999_999_999,
      now: () => now,
      sampleMetrics: () => ({ activeSessions: 0, activeTurns: 0 }),
      onClaimGateChange: () => {},
    });
    await runtime.ready;

    const first = await runtime.pruneNow();
    expect(first.abortedReason).toBe('gc_lease_lost');
    expect(first.nextNodeStateKey).toBeTruthy();

    listAfterKeys.length = 0;
    await runtime.pruneNow();
    // The runtime must carry the returned cursor into the next pass rather
    // than restarting the node prefix from the beginning.
    expect(listAfterKeys[0]).toBe(first.nextNodeStateKey);

    await runtime.stop(2_000);
    await store.close();
  });
});
