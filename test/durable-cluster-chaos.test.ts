import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScheduledTask } from '../src/types.js';
import {
  collectClusterOverview,
  createReplicaReadinessProbe,
  formatClusterMetricsPrometheus,
  listClusterScheduleClaims,
} from '../src/services/durable-cluster-observability.js';
import {
  createDurableReplicaPoolRegistry,
  durableReplicaBotNodeKey,
  durableReplicaControlKey,
  selectTargetReplica,
} from '../src/services/durable-replica-pool.js';
import {
  startDurableHostReplicaHeartbeat,
  startDurableReplicaPoolRuntime,
  type DurableHostReplicaHeartbeat,
  type DurableReplicaPoolRuntime,
} from '../src/services/durable-replica-pool-runtime.js';
import {
  createDurableScheduleCoordinator,
  DURABLE_SCHEDULE_FIRE_PREFIX,
} from '../src/services/durable-schedule-coordinator.js';
import {
  createDurableTerminalRouteRegistry,
  durableTerminalRouteSessionKey,
} from '../src/services/durable-terminal-route.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const APP_ID = 'cli_chaos_bot_1';

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];
const activeRuntimes: Array<{ stop(budgetMs?: number): Promise<unknown> }> = [];

function createClockStore(initialNowMs = 1_700_000_000_000) {
  let nowMs = initialNowMs;
  const dir = mkdtempSync(join(tmpdir(), 'botmux-cluster-chaos-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), {
    now: () => nowMs,
  });
  activeStores.push(store);
  return {
    store,
    now: () => nowMs,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

function stubLocalFallback(localReplicaId: string) {
  return {
    localReplicaId,
    listLocalBots: () => [],
    sampleHostMetrics: () => ({}),
  };
}

function makeScheduledTask(overrides?: Partial<ScheduledTask>): ScheduledTask {
  return {
    id: 'sched_chaos_1',
    name: 'Chaos Hourly Check',
    prompt: 'check cluster health',
    chatId: 'oc_chaos_chat_1',
    parsed: { kind: 'interval', minutes: 1 },
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    nextRunAt: '2026-12-05T12:00:00.000Z',
    ...overrides,
  } as ScheduledTask;
}

interface ChaosReplicaNode {
  replicaId: string;
  hostIp: string;
  port: number;
  metrics: { activeSessions: number; activeTurns: number; cpuPercent?: number };
  shuttingDown: boolean;
  botRuntime: DurableReplicaPoolRuntime;
  hostHeartbeat: DurableHostReplicaHeartbeat;
  readiness: ReturnType<typeof createReplicaReadinessProbe>;
  schedule: ReturnType<typeof createDurableScheduleCoordinator>;
  terminalRoutes: ReturnType<typeof createDurableTerminalRouteRegistry>;
  reconcile(): Promise<void>;
  gracefulStop(): Promise<void>;
}

async function bootChaosReplica(input: {
  store: SqliteDurableCoordinationStore;
  now: () => number;
  replicaId: string;
  hostIp: string;
  port: number;
  maxSessions?: number;
  loadSkewThreshold?: number;
  ttlMs?: number;
  unadmittedTimeoutMs?: number;
  initialSessions?: number;
  initialTurns?: number;
}): Promise<ChaosReplicaNode> {
  const metrics = {
    activeSessions: input.initialSessions ?? 0,
    activeTurns: input.initialTurns ?? 0,
    cpuPercent: 12,
  };
  let shuttingDown = false;
  const ttlMs = input.ttlMs ?? 30_000;

  const botRuntime = startDurableReplicaPoolRuntime({
    store: input.store,
    ownerId: `bot-runtime:${input.replicaId}`,
    replicaId: input.replicaId,
    larkAppId: APP_ID,
    heartbeatMs: 60_000, // driven explicitly via reconcile() in deterministic chaos tests
    ttlMs,
    ...(input.maxSessions !== undefined ? { maxSessions: input.maxSessions } : {}),
    ...(input.loadSkewThreshold !== undefined ? { loadSkewThreshold: input.loadSkewThreshold } : {}),
    versionTag: '3.60.1-chaos',
    now: input.now,
    sampleMetrics: () => ({ ...metrics }),
    onClaimGateChange: () => undefined,
  });
  activeRuntimes.push(botRuntime);

  const hostHeartbeat = startDurableHostReplicaHeartbeat({
    store: input.store,
    ownerId: `host-hb:${input.replicaId}`,
    replicaId: input.replicaId,
    heartbeatMs: 60_000,
    ttlMs,
    versionTag: '3.60.1-chaos',
    now: input.now,
    sampleHostMetrics: () => ({ cpuPercent: metrics.cpuPercent, memoryUsedBytes: 512_000_000, memoryLimitBytes: 2_048_000_000 }),
  });
  activeRuntimes.push(hostHeartbeat);

  const readiness = createReplicaReadinessProbe({
    coordinationMode: 'primary',
    replicaId: input.replicaId,
    store: input.store,
    isShuttingDown: () => shuttingDown,
    cacheTtlMs: 0,
    now: input.now,
  });

  const schedule = createDurableScheduleCoordinator({
    store: input.store,
    replicaId: input.replicaId,
    ownerId: `sched:${input.replicaId}`,
    now: input.now,
    ...(input.unadmittedTimeoutMs !== undefined ? { unadmittedTimeoutMs: input.unadmittedTimeoutMs } : {}),
    shouldYield: () => ({
      yield: botRuntime.shouldPauseClaims(),
      reason: botRuntime.currentDecision().reason,
    }),
  });

  const terminalRoutes = createDurableTerminalRouteRegistry({
    store: input.store,
    ownerId: `term:${input.replicaId}`,
    now: input.now,
    ttlMs,
  });

  await botRuntime.ready;
  await hostHeartbeat.publishNow();

  return {
    replicaId: input.replicaId,
    hostIp: input.hostIp,
    port: input.port,
    metrics,
    get shuttingDown() { return shuttingDown; },
    set shuttingDown(v: boolean) { shuttingDown = v; },
    botRuntime,
    hostHeartbeat,
    readiness,
    schedule,
    terminalRoutes,
    async reconcile() {
      await botRuntime.reconcileNow();
      await hostHeartbeat.publishNow();
    },
    async gracefulStop() {
      shuttingDown = true;
      readiness.invalidate();
      await botRuntime.stop(1_000);
      await hostHeartbeat.stop(1_000);
    },
  };
}

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    await rt.stop(500).catch(() => undefined);
  }
  while (activeStores.length > 0) {
    activeStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('multi-replica end-to-end chaos and handover verification', () => {
  it('converges rolling drain across readiness, claim gate, schedule yielding, metrics, shutdown, and resume', async () => {
    const { store, now, advance } = createClockStore();
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now });

    const rA = await bootChaosReplica({ store, now, replicaId: 'replica-a', hostIp: '10.0.0.1', port: 18081, initialSessions: 2, initialTurns: 1 });
    const rB = await bootChaosReplica({ store, now, replicaId: 'replica-b', hostIp: '10.0.0.2', port: 18082, initialSessions: 1, initialTurns: 0 });
    const rC = await bootChaosReplica({ store, now, replicaId: 'replica-c', hostIp: '10.0.0.3', port: 18083, initialSessions: 3, initialTurns: 0 });
    await Promise.all([rA.reconcile(), rB.reconcile(), rC.reconcile()]);

    // Baseline: all 3 serving & ready; least-loaded target is replica-b.
    expect((await rA.readiness.check()).ready).toBe(true);
    expect((await rB.readiness.check()).ready).toBe(true);
    expect((await rC.readiness.check()).ready).toBe(true);
    const baselineSnap = await operator.listClusterSnapshot();
    expect(selectTargetReplica(baselineSnap.replicas, { larkAppId: APP_ID })?.replicaId).toBe('replica-b');

    // Step 1: Operator drains replica-a.
    const drainRes = await operator.setControlMode({ replicaId: 'replica-a', mode: 'draining', reason: 'rolling deploy' });
    expect(drainRes.kind).toBe('applied');
    await rA.reconcile();

    // Readiness flips 503 on replica-a while peers stay 200.
    const readyA = await rA.readiness.check();
    expect(readyA.ready).toBe(false);
    expect(readyA.status).toBe('draining');
    expect((await rB.readiness.check()).ready).toBe(true);

    // Replica-a claim gate pauses with operator_drain and yields schedule firing.
    expect(rA.botRuntime.shouldPauseClaims()).toBe(true);
    expect(rA.botRuntime.currentDecision().reason).toBe('operator_drain');

    const task = makeScheduledTask({ repeat: { times: 3, completed: 0 } });
    const aClaim = await rA.schedule.gate.claimOccurrence({
      task,
      larkAppId: APP_ID,
      deadlineDue: false,
      nextRunAt: task.nextRunAt,
      plannedNextRunAt: '2026-12-05T12:01:00.000Z',
      runId: 'run-a-1',
    });
    expect(aClaim.kind).toBe('yielded');
    if (aClaim.kind === 'yielded') expect(aClaim.reason).toBe('operator_drain');

    // Healthy peer replica-b claims, admits, and settles the schedule occurrence once; replica-c observes already_claimed.
    const bClaim = await rB.schedule.gate.claimOccurrence({
      task,
      larkAppId: APP_ID,
      deadlineDue: false,
      nextRunAt: task.nextRunAt,
      plannedNextRunAt: '2026-12-05T12:01:00.000Z',
      runId: 'run-b-1',
    });
    expect(bClaim.kind).toBe('claimed');
    if (bClaim.kind === 'claimed') {
      const admitted = await rB.schedule.gate.admitOccurrence?.({
        task,
        larkAppId: APP_ID,
        runId: 'run-b-1',
        occurrenceKey: bClaim.record.occurrenceKey,
      });
      expect(admitted?.kind).toBe('admitted');
      const settled = await rB.schedule.gate.settleOccurrence({
        task,
        larkAppId: APP_ID,
        runId: 'run-b-1',
        occurrenceKey: bClaim.record.occurrenceKey,
        settlement: {
          outcome: 'ok',
          settledAt: now(),
          repeat: { completed: 1, exhausted: false },
        },
      });
      expect(settled).toMatchObject({ kind: 'settled' });
    }
    const cClaim = await rC.schedule.gate.claimOccurrence({
      task,
      larkAppId: APP_ID,
      deadlineDue: false,
      nextRunAt: task.nextRunAt,
      plannedNextRunAt: '2026-12-05T12:01:00.000Z',
      runId: 'run-c-1',
    });
    expect(['already_claimed', 'repeat_state']).toContain(cClaim.kind);

    // Step 2: replica-a finishes in-flight sessions -> confirmed drained in cluster overview & Prometheus metrics.
    rA.metrics.activeSessions = 0;
    rA.metrics.activeTurns = 0;
    await rA.reconcile();

    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'replica-b',
      store,
      localFallback: stubLocalFallback('replica-b'),
      now,
    });
    expect(overview.replicas?.summary.serving).toBe(2);
    expect(overview.replicas?.summary.draining).toBe(1);
    expect(overview.replicas?.summary.drained).toBe(1);
    expect(overview.schedules.settledRetainedClaims).toBe(1);
    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_replicas{state="draining"} 1');
    expect(prom).toContain('botmux_cluster_replicas{state="drained"} 1');
    expect(prom).toContain('botmux_cluster_schedule_claims{state="settled_retained"} 1');

    // Step 3: Graceful shutdown of replica-a publishes offline tombstone immediately.
    await rA.gracefulStop();
    const afterStopOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'replica-b',
      store,
      localFallback: stubLocalFallback('replica-b'),
      now,
    });
    expect(afterStopOverview.replicas?.summary.online).toBe(2);
    expect(afterStopOverview.replicas?.summary.offline).toBe(1);

    // Step 4: Resume replica-a after rollout -> new instance starts serving with higher control generation.
    advance(5_000);
    await operator.setControlMode({ replicaId: 'replica-a', mode: 'serving', reason: 'deploy done' });
    const rA2 = await bootChaosReplica({ store, now, replicaId: 'replica-a', hostIp: '10.0.0.1', port: 18081 });
    await rA2.reconcile();
    expect((await rA2.readiness.check()).ready).toBe(true);
    expect(rA2.botRuntime.shouldPauseClaims()).toBe(false);
    expect(rA2.botRuntime.currentDecision().appliedControlGeneration).toBe(2);
  });

  it('recovers cleanly from hard replica crash without graceful shutdown across pool, routes, schedules, and inbox', async () => {
    const { store, now, advance } = createClockStore();
    const ttlMs = 20_000;
    const unadmittedTimeoutMs = 15_000;

    const rA = await bootChaosReplica({ store, now, replicaId: 'replica-a', hostIp: '10.0.0.1', port: 18081, ttlMs, unadmittedTimeoutMs });
    const rB = await bootChaosReplica({ store, now, replicaId: 'replica-b', hostIp: '10.0.0.2', port: 18082, ttlMs, unadmittedTimeoutMs });
    await Promise.all([rA.reconcile(), rB.reconcile()]);

    // Replica A acquires: (1) terminal route, (2) unadmitted schedule claim, (3) session lease, (4) inbox claim.
    const pubRoute = await rA.terminalRoutes.publish({
      larkAppId: APP_ID,
      sessionId: 'sess-crash-1',
      ownerInstanceId: 'replica-a',
      host: '10.0.0.1',
      port: 18081,
    });
    expect(pubRoute.kind).toBe('published');

    const task = makeScheduledTask({
      id: 'sched_crash_1',
      repeat: { times: 3, completed: 0 },
    });
    const crashClaim = await rA.schedule.gate.claimOccurrence({
      task,
      larkAppId: APP_ID,
      deadlineDue: false,
      nextRunAt: task.nextRunAt,
      runId: 'run-crash-a',
    });
    expect(crashClaim.kind).toBe('claimed');

    const leaseA = await store.acquireSessionLease({
      sessionKey: 'lark:sess-crash-1',
      ownerId: 'replica-a',
      leaseDurationMs: 10_000,
    });
    expect(leaseA.kind).toBe('acquired');

    await store.enqueueInbox({
      eventId: 'evt-crash-1',
      partitionKey: 'lark:sess-crash-1',
      payload: { text: 'hello after crash' },
      visibleAt: now(),
      createdAt: now(),
    });
    const inboxClaimA = await store.claimNextInbox({
      workerId: 'replica-a',
      leaseDurationMs: 10_000,
    });
    expect(inboxClaimA?.event.eventId).toBe('evt-crash-1');

    // Before expiry: Replica A is alive — Replica B must respect fences!
    expect((await rB.terminalRoutes.resolveSession('sess-crash-1', 'replica-b'))?.ownerInstanceId).toBe('replica-a');
    expect((await store.acquireSessionLease({
      sessionKey: 'lark:sess-crash-1',
      ownerId: 'replica-b',
      leaseDurationMs: 10_000,
    })).kind).toBe('occupied');
    expect((await rB.schedule.gate.claimOccurrence({
      task,
      larkAppId: APP_ID,
      deadlineDue: false,
      nextRunAt: task.nextRunAt,
      runId: 'run-crash-b-early',
    })).kind).toBe('already_claimed');

    // HARD CRASH of Replica A: no gracefulStop(), clock advances past all TTLs/leases while Replica B keeps heartbeating.
    advance(25_000);
    await rB.reconcile();

    // 1. Cluster overview marks Replica A offline and Replica B online/serving.
    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'replica-b',
      store,
      localFallback: stubLocalFallback('replica-b'),
      unadmittedTimeoutMs,
      now,
    });
    const viewA = overview.replicas?.replicas.find(r => r.replicaId === 'replica-a');
    const viewB = overview.replicas?.replicas.find(r => r.replicaId === 'replica-b');
    expect(viewA?.liveness).toBe('offline');
    expect(viewB?.liveness).toBe('online');

    // 2. Stale terminal route expired; Replica B takes over route ownership.
    expect(await rB.terminalRoutes.resolveSession('sess-crash-1', 'replica-b')).toBeUndefined();
    expect((await rB.terminalRoutes.publish({
      larkAppId: APP_ID,
      sessionId: 'sess-crash-1',
      ownerInstanceId: 'replica-b',
      host: '10.0.0.2',
      port: 18082,
    })).kind).toBe('published');
    expect((await rA.terminalRoutes.resolveSession('sess-crash-1', 'replica-a'))?.ownerInstanceId).toBe('replica-b');

    // 3. Unadmitted lifecycle schedule claim timed out -> observability marks it reclaimable and Replica B recovers it.
    const claimsBeforeTakeover = await listClusterScheduleClaims(store, {
      now: now(),
      unadmittedTimeoutMs,
      state: 'all',
    });
    expect(claimsBeforeTakeover.claims[0]?.state).toBe('reclaimable');
    const takeoverClaim = await rB.schedule.gate.claimOccurrence({
      task,
      larkAppId: APP_ID,
      deadlineDue: false,
      nextRunAt: task.nextRunAt,
      runId: 'run-crash-b-takeover',
    });
    expect(takeoverClaim.kind).toBe('claimed');

    // 4. Expired session lease & inbox claim are taken over by Replica B; zombie Replica A is strictly fenced!
    const leaseB = await store.acquireSessionLease({
      sessionKey: 'lark:sess-crash-1',
      ownerId: 'replica-b',
      leaseDurationMs: 10_000,
    });
    expect(leaseB.kind).toBe('acquired');
    if (leaseB.kind === 'acquired') {
      const writeB = await store.writeSession({
        lease: leaseB.lease,
        expectedRevision: null,
        value: { owner: 'replica-b', step: 1 },
      });
      expect(writeB.kind).toBe('written');
    }

    // Zombie Replica A wakes up after GC pause with its stale lease & inbox claim -> strictly rejected!
    if (leaseA.kind === 'acquired') {
      const zombieWrite = await store.writeSession({
        lease: leaseA.lease,
        expectedRevision: 1,
        value: { owner: 'zombie-a', step: 999 },
      });
      expect(zombieWrite.kind).not.toBe('written');
    }

    const inboxClaimB = await store.claimNextInbox({
      workerId: 'replica-b',
      leaseDurationMs: 10_000,
    });
    expect(inboxClaimB?.event.eventId).toBe('evt-crash-1');
    expect(inboxClaimB?.claimEpoch).toBeGreaterThan(inboxClaimA!.claimEpoch);
    // Zombie Replica A tries to complete with old epoch -> rejected!
    const zombieComplete = await store.completeInboxClaim(inboxClaimA!);
    expect(zombieComplete.kind).not.toBe('applied');
    // Replica B completes cleanly.
    const bComplete = await store.completeInboxClaim(inboxClaimB!);
    expect(bComplete.kind).toBe('applied');
  });

  it('prevents load-skew livelock when the only lighter peer drains or saturates', async () => {
    const { store, now } = createClockStore();
    const operator = createDurableReplicaPoolRegistry({ store, ownerId: 'operator', now });

    // rA is at capacity (5/5), rB is skewed (4/5 vs rC 0/5 with threshold=2), rC is idle (0/5).
    const rA = await bootChaosReplica({ store, now, replicaId: 'replica-a', hostIp: '10.0.0.1', port: 18081, maxSessions: 5, loadSkewThreshold: 2, initialSessions: 5 });
    const rB = await bootChaosReplica({ store, now, replicaId: 'replica-b', hostIp: '10.0.0.2', port: 18082, maxSessions: 5, loadSkewThreshold: 2, initialSessions: 4 });
    const rC = await bootChaosReplica({ store, now, replicaId: 'replica-c', hostIp: '10.0.0.3', port: 18083, maxSessions: 5, loadSkewThreshold: 2, initialSessions: 0 });
    // Two reconcile rounds so every replica observes peer load.
    await Promise.all([rA.reconcile(), rB.reconcile(), rC.reconcile()]);
    await Promise.all([rA.reconcile(), rB.reconcile(), rC.reconcile()]);

    expect(rA.botRuntime.currentDecision().reason).toBe('capacity_full');
    expect(rB.botRuntime.currentDecision().reason).toBe('load_skew');
    expect(rC.botRuntime.currentDecision().reason).toBe('none');
    expect(rC.botRuntime.shouldPauseClaims()).toBe(false);

    // Now drain rC: rB must IMMEDIATELY unpause load_skew so the cluster never livelocks!
    await operator.setControlMode({ replicaId: 'replica-c', mode: 'draining' });
    await rC.reconcile();
    await rB.reconcile();
    expect(rC.botRuntime.currentDecision().reason).toBe('operator_drain');
    expect(rB.botRuntime.currentDecision().reason).toBe('none');
    expect(rB.botRuntime.shouldPauseClaims()).toBe(false);
  });

  it('guarantees at-most-once schedule claim winner when 5 replicas race concurrently on the same slot', async () => {
    const { store, now } = createClockStore();
    const coordinators = Array.from({ length: 5 }, (_, idx) =>
      createDurableScheduleCoordinator({
        store,
        replicaId: `replica-${idx + 1}`,
        ownerId: `sched-race-${idx + 1}`,
        now,
      }),
    );

    const task = makeScheduledTask({ id: 'sched_storm_1' });
    const outcomes = await Promise.all(
      coordinators.map((coord, idx) =>
        coord.gate.claimOccurrence({
          task,
          larkAppId: APP_ID,
          deadlineDue: false,
          nextRunAt: task.nextRunAt,
          plannedNextRunAt: '2026-12-05T12:01:00.000Z',
          runId: `run-storm-${idx + 1}`,
        }),
      ),
    );

    const winners = outcomes.filter(o => o.kind === 'claimed');
    expect(winners).toHaveLength(1);
    const nonWinners = outcomes.filter(o => o.kind !== 'claimed');
    expect(nonWinners).toHaveLength(4);
    for (const loser of nonWinners) {
      expect(['already_claimed', 'unavailable']).toContain(loser.kind);
    }
  });

  it('quarantines corrupt or key-mismatched records across all namespaces without degrading healthy replicas', async () => {
    const { store, now } = createClockStore();
    const rA = await bootChaosReplica({ store, now, replicaId: 'replica-a', hostIp: '10.0.0.1', port: 18081 });
    await rA.reconcile();

    const writeRaw = async (key: string, value: Record<string, unknown>) => {
      const lease = await store.acquireSessionLease({ sessionKey: key, ownerId: 'chaos-corrupt', leaseDurationMs: 5_000 });
      expect(lease.kind).toBe('acquired');
      if (lease.kind === 'acquired') {
        await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value });
        await store.releaseSessionLease(lease.lease);
      }
    };

    // Inject corrupt/mismatched records into replica-pool node, control, schedule-fire, and terminal-route.
    await writeRaw(durableReplicaBotNodeKey('replica-forged', APP_ID), {
      version: 1,
      type: 'botmux.replica-pool.node',
      component: 'bot',
      replicaId: 'replica-other', // key mismatch!
      larkAppId: APP_ID,
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 0,
      activeTurns: 0,
      startedAt: now(),
      heartbeatAt: now(),
      expiresAt: now() + 30_000,
      appliedControlGeneration: 0,
    });
    await writeRaw(durableReplicaControlKey('replica-corrupt-ctrl'), {
      version: 99,
      type: 'wrong.type',
    });
    await writeRaw(`${DURABLE_SCHEDULE_FIRE_PREFIX}${APP_ID}::sched_bad::slot_1`, {
      version: 1,
      type: 'botmux.schedule-fire',
      larkAppId: 'cli_different_app', // identity mismatch!
      taskId: 'sched_bad',
      occurrenceKey: 'slot_1',
      ownerReplicaId: 'replica-x',
      runId: 'run-bad',
      claimedAt: now(),
      expiresAt: now() + 60_000,
    });
    await writeRaw(durableTerminalRouteSessionKey('sess-poison'), {
      version: 1,
      type: 'botmux.terminal-route',
      larkAppId: APP_ID,
      sessionId: 'sess-poison',
      ownerInstanceId: 'replica-x',
      host: 'metadata.internal.example', // non-literal IP SSRF attempt!
      port: 80,
      expiresAt: now() + 30_000,
    });

    // All read surfaces must stay healthy and quarantine poisoned records cleanly.
    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'replica-a',
      store,
      localFallback: stubLocalFallback('replica-a'),
      now,
    });
    expect(overview.degradedSections).toEqual([]);
    expect(overview.replicas?.summary.online).toBe(1);
    expect(overview.replicas?.quarantinedCount).toBe(2);
    expect(overview.schedules.quarantined).toBe(1);
    expect(await rA.terminalRoutes.resolveSession('sess-poison', 'replica-a')).toBeUndefined();

    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('botmux_cluster_replicas{state="online"} 1');
    expect(prom).toContain('botmux_cluster_quarantined_records{source="replicas"} 2');
    expect(prom).toContain('botmux_cluster_quarantined_records{source="schedules"} 1');
    expect(prom).not.toContain('metadata.internal.example');
  });
});
