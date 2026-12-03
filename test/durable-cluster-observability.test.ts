import { describe, expect, it } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  aggregateReplicaCluster,
  createDurableReplicaPoolRegistry,
  durableReplicaControlKey,
} from '../src/services/durable-replica-pool.js';
import {
  createDurableScheduleCoordinator,
  DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY,
  DURABLE_SCHEDULE_FIRE_PREFIX,
  durableScheduleFireKey,
} from '../src/services/durable-schedule-coordinator.js';
import {
  aggregateClusterResources,
  collectClusterOverview,
  createReplicaReadinessProbe,
  formatClusterMetricsPrometheus,
  listClusterScheduleClaims,
  summarizeDurableSessions,
  type ClusterObservabilityOverview,
} from '../src/services/durable-cluster-observability.js';
import type { ScheduledTask } from '../src/types.js';

function makeScheduleTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-obs-1',
    name: 'Observability Task',
    prompt: 'SECRET_PROMPT_MUST_NOT_LEAK',
    schedule: '5m',
    parsed: { kind: 'interval', minutes: 5 },
    chatId: 'oc_secret_chat',
    chatType: 'group',
    larkAppId: 'cli_app_a',
    enabled: true,
    createdAt: '2026-12-03T00:00:00.000Z',
    nextRunAt: '2026-12-03T00:05:00.000Z',
    ...overrides,
  };
}

async function writeCanonicalSession(
  store: SqliteDurableCoordinationStore,
  sessionKey: string,
  value: Record<string, unknown>,
): Promise<void> {
  const lease = await store.acquireSessionLease({
    sessionKey,
    ownerId: 'test-seed',
    leaseDurationMs: 10_000,
  });
  if (lease.kind !== 'acquired') throw new Error('expected lease');
  await store.writeSession({
    lease: lease.lease,
    expectedRevision: null,
    value: value as never,
  });
  await store.releaseSessionLease(lease.lease);
}

describe('durable cluster observability and readiness probe', () => {
  it('evaluates drain-aware readiness with single-flight caching, shutdown override, and fail-closed errors', async () => {
    let now = 10_000;
    let shuttingDown = false;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'op', now: () => now });

    // Non-primary modes never touch the coordination store.
    let disabledReads = 0;
    const disabledProbe = createReplicaReadinessProbe({
      coordinationMode: 'disabled',
      replicaId: 'pod-local',
      store: {
        readAuxiliaryState: async () => {
          disabledReads += 1;
          return undefined;
        },
      },
      isShuttingDown: () => shuttingDown,
      now: () => now,
    });
    expect(await disabledProbe.check()).toEqual({ ready: true, mode: 'disabled', status: 'serving' });
    expect(disabledReads).toBe(0);

    // Primary mode: single-flight deduplication + TTL cache.
    let readCalls = 0;
    let releaseRead!: () => void;
    let blockNextRead = false;
    const countingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      readAuxiliaryState: async (key: string) => {
        readCalls += 1;
        if (blockNextRead) {
          blockNextRead = false;
          await new Promise<void>(r => { releaseRead = r; });
        }
        return store.readAuxiliaryState(key);
      },
    });
    const probe = createReplicaReadinessProbe({
      coordinationMode: 'primary',
      replicaId: 'pod-a',
      store: countingStore,
      isShuttingDown: () => shuttingDown,
      cacheTtlMs: 2_000,
      probeTimeoutMs: 500,
      now: () => now,
    });

    blockNextRead = true;
    const concurrent = Promise.all([probe.check(), probe.check(), probe.check(), probe.check()]);
    // Wait one tick so all 4 enter single-flight before releasing.
    await new Promise(r => setTimeout(r, 5));
    releaseRead();
    const results = await concurrent;
    expect(readCalls).toBe(1);
    expect(results.every(r => r.ready && r.status === 'serving')).toBe(true);

    // Cached hit within TTL does not query store again.
    now = 11_000;
    expect(await probe.check()).toEqual({ ready: true, mode: 'primary', status: 'serving' });
    expect(readCalls).toBe(1);

    // Draining becomes visible after cache invalidation / TTL expiry.
    await reg.setControlMode({ replicaId: 'pod-a', mode: 'draining', reason: 'deploy' });
    probe.invalidate();
    expect(await probe.check()).toEqual({ ready: false, mode: 'primary', status: 'draining' });
    expect(readCalls).toBe(2);

    // Resume flips back to serving once cache expires.
    await reg.setControlMode({ replicaId: 'pod-a', mode: 'serving', reason: 'done' });
    now = 14_000;
    expect(await probe.check()).toEqual({ ready: true, mode: 'primary', status: 'serving' });
    expect(readCalls).toBe(3);

    // Graceful shutdown overrides warm serving cache immediately without waiting for TTL.
    shuttingDown = true;
    expect(await probe.check()).toEqual({ ready: false, mode: 'primary', status: 'shutting_down' });
    shuttingDown = false;

    // Corrupt control record fails closed (unavailable).
    const ctlKey = durableReplicaControlKey('pod-corrupt');
    const cLease = await store.acquireSessionLease({ sessionKey: ctlKey, ownerId: 'seed', leaseDurationMs: 5_000 });
    if (cLease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({ lease: cLease.lease, expectedRevision: null, value: { broken: true } });
    await store.releaseSessionLease(cLease.lease);
    const warnings: string[] = [];
    const corruptProbe = createReplicaReadinessProbe({
      coordinationMode: 'primary',
      replicaId: 'pod-corrupt',
      store,
      isShuttingDown: () => false,
      now: () => now,
      onWarn: msg => warnings.push(msg),
    });
    expect(await corruptProbe.check()).toEqual({ ready: false, mode: 'primary', status: 'unavailable' });
    expect(warnings.length).toBeGreaterThan(0);

    // Slow store exceeding probeTimeoutMs fails closed promptly.
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    const slowProbe = createReplicaReadinessProbe({
      coordinationMode: 'primary',
      replicaId: 'pod-slow',
      store: {
        readAuxiliaryState: async () => new Promise(resolve => {
          slowTimer = setTimeout(() => resolve(undefined), 2_000);
          slowTimer.unref?.();
        }),
      },
      isShuttingDown: () => false,
      probeTimeoutMs: 40,
      cacheTtlMs: 0,
      now: () => now,
    });
    expect(await slowProbe.check()).toEqual({ ready: false, mode: 'primary', status: 'unavailable' });
    if (slowTimer) clearTimeout(slowTimer);
    await store.close();
  });

  it('aggregates cluster resources across online replicas without mixing bounded and unbounded memory', () => {
    const snap = aggregateReplicaCluster({
      now: 10_000,
      controls: [],
      nodes: [
        {
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'pod-1',
          component: 'host',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          cpuPercent: 20,
          memoryUsedBytes: 1_000,
          memoryLimitBytes: 4_000,
          startedAt: 1_000,
          heartbeatAt: 9_000,
          expiresAt: 20_000,
          appliedControlGeneration: 0,
        },
        {
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'pod-2',
          component: 'host',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          cpuPercent: 60,
          memoryUsedBytes: 2_000,
          memoryLimitBytes: 4_000,
          startedAt: 1_000,
          heartbeatAt: 9_000,
          expiresAt: 20_000,
          appliedControlGeneration: 0,
        },
        {
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'pod-offline',
          component: 'host',
          status: 'offline',
          claimPausedReason: 'shutdown',
          activeSessions: 0,
          activeTurns: 0,
          cpuPercent: 99,
          memoryUsedBytes: 9_000,
          memoryLimitBytes: 10_000,
          startedAt: 1_000,
          heartbeatAt: 1_000,
          expiresAt: 2_000,
          appliedControlGeneration: 0,
        },
      ],
    });
    expect(aggregateClusterResources(snap.replicas)).toEqual({
      onlineReplicas: 2,
      reportingCpuReplicas: 2,
      avgCpuPercent: 40,
      maxCpuPercent: 60,
      reportingMemoryReplicas: 2,
      totalMemoryUsedBytes: 3_000,
      totalMemoryLimitBytes: 8_000,
      memoryUtilizationRatio: 0.375,
    });

    // If one online replica omits memoryLimitBytes, totalMemoryLimitBytes & ratio are omitted.
    const mixed = aggregateReplicaCluster({
      now: 10_000,
      controls: [],
      nodes: [
        {
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'pod-1',
          component: 'host',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          memoryUsedBytes: 1_000,
          memoryLimitBytes: 4_000,
          startedAt: 1_000,
          heartbeatAt: 9_000,
          expiresAt: 20_000,
          appliedControlGeneration: 0,
        },
        {
          version: 1,
          type: 'botmux.replica-pool.node',
          replicaId: 'pod-2',
          component: 'host',
          status: 'serving',
          claimPausedReason: 'none',
          activeSessions: 0,
          activeTurns: 0,
          memoryUsedBytes: 2_000,
          startedAt: 1_000,
          heartbeatAt: 9_000,
          expiresAt: 20_000,
          appliedControlGeneration: 0,
        },
      ],
    });
    const mixedResources = aggregateClusterResources(mixed.replicas);
    expect(mixedResources.totalMemoryUsedBytes).toBe(3_000);
    expect(mixedResources.totalMemoryLimitBytes).toBeUndefined();
    expect(mixedResources.memoryUtilizationRatio).toBeUndefined();
  });

  it('aggregates primary cluster overview across replicas, canonical sessions, and schedule claims without leaking secrets', async () => {
    let now = 50_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const regA = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-a', now: () => now, ttlMs: 30_000 });
    const regB = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-b', now: () => now, ttlMs: 30_000 });

    await regA.publishBotNode({
      replicaId: 'pod-a',
      larkAppId: 'cli_app_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 2,
      activeTurns: 1,
      maxSessions: 10,
      startedAt: 10_000,
      appliedControlGeneration: 0,
    });
    await regA.publishHostNode({
      replicaId: 'pod-a',
      status: 'serving',
      cpuPercent: 25,
      memoryUsedBytes: 512_000_000,
      memoryLimitBytes: 1_024_000_000,
      startedAt: 10_000,
      appliedControlGeneration: 0,
    });
    await regB.publishBotNode({
      replicaId: 'pod-b',
      larkAppId: 'cli_app_b',
      status: 'draining',
      claimPausedReason: 'operator_drain',
      activeSessions: 1,
      activeTurns: 0,
      maxSessions: 10,
      startedAt: 10_000,
      appliedControlGeneration: 1,
    });
    await regB.setControlMode({ replicaId: 'pod-b', mode: 'draining', reason: 'upgrade' });

    // Seed canonical sessions across 2 apps + 1 malformed record (carrying secret prompt text).
    await writeCanonicalSession(store, 'session-1', {
      version: 1,
      type: 'botmux.session.primary',
      session: { larkAppId: 'cli_app_a', status: 'active', prompt: 'SECRET_SESSION_PROMPT' },
    });
    await writeCanonicalSession(store, 'session-2', {
      version: 1,
      type: 'botmux.session.primary',
      session: { larkAppId: 'cli_app_a', status: 'closed' },
    });
    await writeCanonicalSession(store, 'session-3', {
      version: 1,
      type: 'botmux.session.primary',
      session: { larkAppId: 'cli_app_b', status: 'active' },
    });
    await writeCanonicalSession(store, 'session-corrupt', { broken: true });

    // Seed schedule claims: 1 active settled on pod-a, 1 active on pod-b, 1 expired, 1 corrupt, plus gc-lease.
    const schedA = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      retentionMs: 20_000,
    });
    const schedB = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-b',
      ownerId: 'sched-b',
      now: () => now,
      retentionMs: 20_000,
    });

    // Expired claim at t=10_000 (expires at 30_000 < 50_000).
    now = 10_000;
    await schedA.claimOccurrence({
      task: makeScheduleTask({ id: 'task-expired', larkAppId: 'cli_app_a', nextRunAt: '2026-12-03T00:05:00.000Z' }),
      larkAppId: 'cli_app_a',
      deadlineDue: false,
      runId: 'run-exp',
    });

    // Active claims at t=50_000.
    now = 50_000;
    const taskA = makeScheduleTask({ id: 'task-live-a', larkAppId: 'cli_app_a', nextRunAt: '2026-12-03T00:10:00.000Z' });
    const claimA = await schedA.claimOccurrence({
      task: taskA,
      larkAppId: 'cli_app_a',
      deadlineDue: false,
      plannedNextRunAt: '2026-12-03T00:15:00.000Z',
      runId: 'run-a',
    });
    expect(claimA.kind).toBe('claimed');
    const settleRes = await schedA.settleOccurrence({
      task: taskA,
      larkAppId: 'cli_app_a',
      runId: 'run-a',
      ...(claimA.kind === 'claimed' ? { occurrenceKey: claimA.record.occurrenceKey } : {}),
      settlement: { outcome: 'ok', settledAt: now, repeat: { completed: 1, exhausted: false } },
    });
    expect(settleRes).toMatchObject({ kind: 'settled' });
    now = 51_000;
    await schedB.claimOccurrence({
      task: makeScheduleTask({ id: 'task-live-b', larkAppId: 'cli_app_b', nextRunAt: '2026-12-03T00:15:00.000Z' }),
      larkAppId: 'cli_app_b',
      deadlineDue: false,
      runId: 'run-b',
    });

    // Inject gc-lease key (must be ignored, NOT quarantined) and 1 corrupt schedule key (quarantined).
    for (const [key, val] of [
      [DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY, { gc: true }],
      [durableScheduleFireKey('cli_app_a', 'task-bad', 'interval:5:9'), { corrupt: true }],
    ] as const) {
      const l = await store.acquireSessionLease({ sessionKey: key, ownerId: 'seed', leaseDurationMs: 5_000 });
      if (l.kind !== 'acquired') throw new Error('expected lease');
      await store.writeAuxiliaryState({ lease: l.lease, expectedRevision: null, value: val as never });
      await store.releaseSessionLease(l.lease);
    }

    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-a',
      store,
      localFallback: { localReplicaId: 'pod-a', startedAt: 10_000, listLocalBots: () => [] },
      now: () => now,
    });

    expect(overview.degradedSections).toEqual([]);
    expect(overview.replicas.summary).toMatchObject({
      total: 2,
      online: 2,
      serving: 1,
      draining: 1,
      totalActiveSessions: 3,
      totalActiveTurns: 1,
      totalMaxSessions: 20,
    });
    expect(overview.replicas.recommendedTarget).toBe('pod-a');
    expect(overview.resources).toMatchObject({
      onlineReplicas: 2,
      reportingCpuReplicas: 1,
      avgCpuPercent: 25,
      reportingMemoryReplicas: 1,
      totalMemoryUsedBytes: 512_000_000,
      totalMemoryLimitBytes: 1_024_000_000,
      memoryUtilizationRatio: 0.5,
    });
    expect(overview.sessions).toEqual({
      supported: true,
      total: 3,
      active: 2,
      closed: 1,
      quarantined: 1,
      byApp: [
        { larkAppId: 'cli_app_a', total: 2, active: 1, closed: 1 },
        { larkAppId: 'cli_app_b', total: 1, active: 1, closed: 0 },
      ],
      truncated: false,
    });
    expect(overview.schedules).toMatchObject({
      supported: true,
      activeClaims: 2,
      expiredClaims: 1,
      quarantined: 1, // corrupt record counted; gc-lease NOT counted!
      byReplica: [
        { replicaId: 'pod-a', activeClaims: 1, lastClaimedAt: 50_000 },
        { replicaId: 'pod-b', activeClaims: 1, lastClaimedAt: 51_000 },
      ],
      byApp: [
        { larkAppId: 'cli_app_a', activeClaims: 1 },
        { larkAppId: 'cli_app_b', activeClaims: 1 },
      ],
      truncated: false,
    });
    expect(overview.schedules.recentClaims[0]).toMatchObject({
      taskId: 'task-live-b',
      ownerReplicaId: 'pod-b',
    });
    expect(overview.schedules.recentClaims[1]).toMatchObject({
      taskId: 'task-live-a',
      ownerReplicaId: 'pod-a',
      settlementOutcome: 'ok',
    });

    // Privacy invariant: raw prompt/chat secrets must never appear in overview JSON or Prometheus output.
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain('SECRET_PROMPT_MUST_NOT_LEAK');
    expect(serialized).not.toContain('SECRET_SESSION_PROMPT');
    expect(serialized).not.toContain('oc_secret_chat');

    // Prometheus exposition output includes key gauges and valid syntax.
    const prom = formatClusterMetricsPrometheus(overview);
    expect(prom).toContain('# TYPE botmux_cluster_replicas gauge');
    expect(prom).toContain('botmux_cluster_replicas{state="online"} 2');
    expect(prom).toContain('botmux_cluster_active_sessions 3');
    expect(prom).toContain('botmux_replica_up{replica_id="pod-a"} 1');
    expect(prom).toContain('botmux_replica_draining{replica_id="pod-b"} 1');
    expect(prom).toContain('botmux_cluster_durable_sessions{status="active"} 2');
    expect(prom).toContain('botmux_cluster_schedule_claims{state="active"} 2');
    expect(prom).toContain('botmux_cluster_schedule_claims_by_replica{replica_id="pod-a"} 1');
    expect(prom.endsWith('\n')).toBe(true);

    // Scoped schedule-claims query narrows by larkAppId and taskId, and respects includeExpired.
    const appAClaims = await listClusterScheduleClaims(store, {
      now,
      larkAppId: 'cli_app_a',
      includeExpired: false,
    });
    expect(appAClaims.claims.map(c => c.taskId)).toEqual(['task-live-a']);

    const appAAll = await listClusterScheduleClaims(store, {
      now,
      larkAppId: 'cli_app_a',
      includeExpired: true,
    });
    expect(appAAll.claims.map(c => c.taskId)).toEqual(['task-live-a', 'task-expired']);

    // Client-side re-filtering works even if a provider ignores listSessions hints.
    const hintIgnoringStore = {
      listSessions: async (arg: { afterSessionKey?: string; limit: number }) =>
        store.listSessions({ limit: arg.limit, ...(arg.afterSessionKey ? { afterSessionKey: arg.afterSessionKey } : {}) }),
    };
    const filteredSessions = await summarizeDurableSessions(hintIgnoringStore, { larkAppId: 'cli_app_b' });
    expect(filteredSessions).toMatchObject({ total: 1, active: 1, closed: 0 });

    // Pagination cap sets truncated: true without throwing.
    const capped = await summarizeDurableSessions(store, { pageLimit: 1, maxPages: 1 });
    expect(capped.truncated).toBe(true);
    expect(capped.total).toBe(1);

    // Partial degradation: failing listSessions does not break replicas or schedules.
    const partialStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listSessions: async () => { throw new Error('sessions_timeout'); },
    });
    const partialOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-a',
      store: partialStore,
      localFallback: { localReplicaId: 'pod-a', startedAt: 10_000, listLocalBots: () => [] },
      now: () => now,
    });
    expect(partialOverview.degradedSections).toEqual([{ section: 'sessions', error: 'sessions_timeout' }]);
    expect(partialOverview.replicas.summary.online).toBe(2);
    expect(partialOverview.schedules.activeClaims).toBe(2);

    await store.close();
  });

  it('quarantines a parseable schedule record stored under a key that disagrees with its envelope identity', async () => {
    const now = 90_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const sched = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-a',
      ownerId: 'sched-keyguard',
      now: () => now,
    });
    const task = makeScheduleTask({ id: 'task-keyguard', larkAppId: 'cli_app_a' });
    const claim = await sched.claimOccurrence({
      task,
      larkAppId: 'cli_app_a',
      deadlineDue: false,
      runId: 'run-keyguard',
    });
    expect(claim.kind).toBe('claimed');

    // Take the genuine envelope and re-seed its payload under a tampered key
    // whose segments do not match the record's larkAppId/taskId/occurrenceKey.
    const listed = await store.listAuxiliaryStates({ prefix: DURABLE_SCHEDULE_FIRE_PREFIX, limit: 100 });
    const genuine = listed.records.find(
      rec => rec.stateKey.startsWith(DURABLE_SCHEDULE_FIRE_PREFIX) && rec.stateKey.includes('task-keyguard'),
    );
    expect(genuine).toBeDefined();
    const tamperedKey = durableScheduleFireKey('cli_app_a', 'task-TAMPERED', 'occ-tampered');
    const lease = await store.acquireSessionLease({
      sessionKey: tamperedKey,
      ownerId: 'seed',
      leaseDurationMs: 5_000,
    });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value: genuine!.value });
    await store.releaseSessionLease(lease.lease);

    const result = await listClusterScheduleClaims(store, { now, includeExpired: true, limit: 200 });
    // The tampered key/envelope mismatch is quarantined exactly once; the genuine
    // record is still counted once and the tampered identity never appears.
    expect(result.quarantinedCount).toBe(1);
    expect(result.claims.some(c => c.taskId === 'task-TAMPERED')).toBe(false);
    expect(result.claims.filter(c => c.taskId === 'task-keyguard')).toHaveLength(1);

    await store.close();
  });

  it('escapes Prometheus label values and caps samples per metric family', () => {
    const evilReplicaId = 'pod"x\n\\y';
    const overview = {
      observedAt: 1,
      coordinationMode: 'primary',
      localReplicaId: 'local-1',
      replicas: {
        observedAt: 1,
        replicas: [{
          replicaId: evilReplicaId,
          liveness: 'online',
          effectiveStatus: 'serving',
          desiredMode: 'serving',
          controlGeneration: 0,
          drainConfirmed: false,
          drained: false,
          claimPausedReasons: [],
          activeSessions: 0,
          activeTurns: 0,
        }],
        summary: {
          total: 1, online: 1, serving: 1, draining: 0, drained: 0, offline: 0,
          totalActiveSessions: 0, totalActiveTurns: 0,
        },
        quarantinedCount: 0,
      },
      resources: { onlineReplicas: 1, reportingCpuReplicas: 0, reportingMemoryReplicas: 0 },
      sessions: { supported: false, total: 0, active: 0, closed: 0, quarantined: 0, byApp: [], truncated: false },
      schedules: {
        supported: true,
        activeClaims: 250,
        expiredClaims: 0,
        quarantined: 0,
        byReplica: Array.from({ length: 250 }, (_, i) => ({
          replicaId: `pod-cap-${i}`,
          activeClaims: 1,
          lastClaimedAt: 1,
        })),
        byApp: [],
        recentClaims: [],
        truncated: false,
      },
      degradedSections: [],
    } as unknown as ClusterObservabilityOverview;

    const prom = formatClusterMetricsPrometheus(overview);
    const replicaUpLine = prom.split('\n').find(line => line.startsWith('botmux_replica_up{'))!;
    expect(replicaUpLine).toContain('replica_id="pod\\"x\\n\\\\y"');
    expect(replicaUpLine).not.toContain('pod"x');
    expect(prom.split('\n').filter(line => line.startsWith('botmux_replica_up{'))).toHaveLength(1);

    const claimByReplicaLines = prom.split('\n')
      .filter(line => line.startsWith('botmux_cluster_schedule_claims_by_replica{'));
    expect(claimByReplicaLines).toHaveLength(200);
  });
});
