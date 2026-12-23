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
  classifyScheduleFireClaim,
  collectClusterOverview,
  createReplicaReadinessProbe,
  formatClusterMetricsPrometheus,
  listClusterScheduleClaims,
  summarizeDurableSessions,
  type ClusterObservabilityOverview,
} from '../src/services/durable-cluster-observability.js';
import { durablePrimarySessionProjection } from '../src/services/durable-session-primary.js';
import { durableSessionShadowProjection } from '../src/services/durable-session-shadow.js';
import type { ScheduledTask, Session } from '../src/types.js';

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

function makeSession(overrides: Partial<Session> & { sessionId: string; larkAppId: string }): Session {
  return {
    chatId: `oc_${overrides.sessionId}`,
    rootMessageId: `om_root_${overrides.sessionId}`,
    title: 'SECRET_SESSION_PROMPT',
    status: 'active',
    cliId: 'claude',
    workingDir: '/tmp/secret-dir',
    createdAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  } as Session;
}

async function writeRawSession(
  store: SqliteDurableCoordinationStore,
  sessionKey: string,
  value: unknown,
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

async function writeCanonicalPrimarySession(
  store: SqliteDurableCoordinationStore,
  session: Session,
): Promise<void> {
  const larkAppId = session.larkAppId!;
  const messageId = `om_msg_${session.sessionId}`;
  const seeded = durablePrimarySessionProjection(session, {
    eventId: `im.message.receive_v1:${larkAppId}:${messageId}`,
    partitionKey: `lark-message-routing:${larkAppId}:${session.chatId}`,
    larkAppId,
    messageId,
    data: {},
  });
  await writeRawSession(store, seeded.sessionKey, seeded.value);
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

    // Seed canonical primary sessions across 2 apps + 1 malformed record (carrying secret prompt text).
    await writeCanonicalPrimarySession(store, makeSession({
      sessionId: 'session-1',
      larkAppId: 'cli_app_a',
      status: 'active',
    }));
    await writeCanonicalPrimarySession(store, makeSession({
      sessionId: 'session-2',
      larkAppId: 'cli_app_a',
      status: 'closed',
    }));
    await writeCanonicalPrimarySession(store, makeSession({
      sessionId: 'session-3',
      larkAppId: 'cli_app_b',
      status: 'active',
    }));
    await writeRawSession(store, 'session-corrupt', { broken: true });

    // Seed schedule claims: 1 settled retained on pod-a, 1 live fence on pod-b, 1 expired, 1 corrupt, plus gc-lease.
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

    // Expired non-lifecycle claim at t=10_000 (expires at 30_000 < 50_000 -> gc_eligible).
    now = 10_000;
    await schedA.claimOccurrence({
      task: makeScheduleTask({ id: 'task-expired', larkAppId: 'cli_app_a', nextRunAt: '2026-12-03T00:05:00.000Z' }),
      larkAppId: 'cli_app_a',
      deadlineDue: false,
      runId: 'run-exp',
    });

    // Settled repeat claim at t=50_000 (settled_retained -> NOT counted in liveFenceClaims or recentClaims).
    now = 50_000;
    const taskA = makeScheduleTask({
      id: 'task-settled-a',
      larkAppId: 'cli_app_a',
      nextRunAt: '2026-12-03T00:10:00.000Z',
      repeat: { times: 3, completed: 0 },
    });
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
    // Live fence claim on pod-b at t=51_000.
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
    expect(overview.scope).toEqual({ kind: 'cluster' });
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
    expect(overview.sessions).toMatchObject({
      supported: true,
      total: 3,
      active: 2,
      closed: 1,
      quarantined: 1,
      totalRows: 4,
      byApp: [
        { larkAppId: 'cli_app_a', total: 2, active: 1, closed: 1 },
        { larkAppId: 'cli_app_b', total: 1, active: 1, closed: 0 },
      ],
      truncated: false,
      capacity: {
        totalRows: 4,
        limit: 10_240,
        alertLevel: 'ok',
      },
    });
    expect(overview.schedules).toMatchObject({
      supported: true,
      liveFenceClaims: 1,
      settledRetainedClaims: 1,
      reclaimableClaims: 0,
      gcEligibleClaims: 1,
      quarantined: 1, // corrupt record counted; gc-lease NOT counted!
      byReplica: [
        { replicaId: 'pod-b', liveFenceClaims: 1, lastClaimedAt: 51_000 },
      ],
      byApp: [
        { larkAppId: 'cli_app_b', liveFenceClaims: 1 },
      ],
      truncated: false,
    });
    expect(overview.schedules.recentClaims).toHaveLength(1);
    expect(overview.schedules.recentClaims[0]).toMatchObject({
      taskId: 'task-live-b',
      ownerReplicaId: 'pod-b',
      state: 'live_fence',
      gcEligible: false,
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
    expect(prom).toContain('botmux_cluster_schedule_claims{state="live_fence"} 1');
    expect(prom).toContain('botmux_cluster_schedule_claims{state="settled_retained"} 1');
    expect(prom).toContain('botmux_cluster_schedule_claims{state="gc_eligible"} 1');
    expect(prom).toContain('botmux_cluster_schedule_claims_by_replica{replica_id="pod-b"} 1');
    expect(prom).toContain('botmux_cluster_section_degraded{section="replicas"} 0');
    expect(prom).toContain('botmux_cluster_section_truncated{section="sessions"} 0');
    expect(prom.endsWith('\n')).toBe(true);

    // Scoped schedule-claims query: default returns only live_fence; includeSettled/includeExpired expand it.
    const appALiveOnly = await listClusterScheduleClaims(store, { now, larkAppId: 'cli_app_a' });
    expect(appALiveOnly.claims).toEqual([]);

    const appAWithSettled = await listClusterScheduleClaims(store, {
      now,
      larkAppId: 'cli_app_a',
      includeSettled: true,
    });
    expect(appAWithSettled.claims).toMatchObject([{
      taskId: 'task-settled-a',
      state: 'settled_retained',
      settlementOutcome: 'ok',
    }]);

    const appAAll = await listClusterScheduleClaims(store, {
      now,
      larkAppId: 'cli_app_a',
      state: 'all',
    });
    expect(appAAll.claims.map(c => c.taskId)).toEqual(['task-settled-a', 'task-expired']);

    // Client-side re-filtering works even if a provider ignores listSessions hints.
    const hintIgnoringStore = {
      listSessions: async (arg: { afterSessionKey?: string; limit: number }) =>
        store.listSessions({ limit: arg.limit, ...(arg.afterSessionKey ? { afterSessionKey: arg.afterSessionKey } : {}) }),
    };
    const filteredSessions = await summarizeDurableSessions(hintIgnoringStore, { larkAppId: 'cli_app_b' });
    expect(filteredSessions).toMatchObject({ total: 1, active: 1, closed: 0 });

    // Pagination cap sets truncated: true, records degradedSections, and omits incomplete Prometheus totals.
    const cappedOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-a',
      store,
      localFallback: { localReplicaId: 'pod-a', startedAt: 10_000, listLocalBots: () => [] },
      sessionPageLimit: 1,
      sessionMaxPages: 1,
      now: () => now,
    });
    expect(cappedOverview.sessions.truncated).toBe(true);
    expect(cappedOverview.degradedSections).toContainEqual({
      section: 'sessions',
      error: 'pagination_truncated',
      reason: 'truncated',
    });
    const cappedProm = formatClusterMetricsPrometheus(cappedOverview);
    expect(cappedProm).toContain('botmux_cluster_section_truncated{section="sessions"} 1');
    expect(cappedProm).toContain('botmux_cluster_section_degraded{section="sessions"} 1');
    expect(cappedProm).not.toContain('botmux_cluster_durable_sessions{');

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
    expect(partialOverview.degradedSections).toEqual([{ section: 'sessions', error: 'sessions_timeout', reason: 'failed' }]);
    expect(partialOverview.replicas.summary.online).toBe(2);
    expect(partialOverview.schedules.liveFenceClaims).toBe(1);

    await store.close();
  });

  it('aligns schedule claim states with coordinator live-fence, settled-retention, released-open, and unadmitted-timeout semantics', async () => {
    let now = 100_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const coordA = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      retentionMs: 5_000,
    });
    const coordB = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-b',
      ownerId: 'sched-b',
      now: () => now,
      retentionMs: 5_000,
    });

    // 1. Repeat occurrence claimed at 100_000 and settled at 104_000 -> expiresAt extended to 109_000,
    //    must be classified as settled_retained (NOT live_fence, NOT in recentClaims).
    const repeatTask = makeScheduleTask({
      id: 'task-repeat-settled',
      larkAppId: 'cli_sem',
      repeat: { times: 5, completed: 0 },
    });
    const c1 = await coordA.claimOccurrence({
      task: repeatTask,
      larkAppId: 'cli_sem',
      deadlineDue: false,
      runId: 'run-r1',
    });
    expect(c1.kind).toBe('claimed');
    now = 104_000;
    const s1 = await coordA.settleOccurrence({
      task: repeatTask,
      larkAppId: 'cli_sem',
      runId: 'run-r1',
      ...(c1.kind === 'claimed' ? { occurrenceKey: c1.record.occurrenceKey } : {}),
      settlement: { outcome: 'ok', settledAt: now, repeat: { completed: 1, exhausted: false } },
    });
    expect(s1.kind).toBe('settled');

    // 2. Admitted lifecycle occurrence that passes retention (expiresAt <= now) without settling:
    //    still a live coordination fence (coordinator returns already_claimed), so state must be live_fence!
    now = 100_000;
    const liveTask = makeScheduleTask({
      id: 'task-repeat-admitted-live',
      larkAppId: 'cli_sem',
      repeat: { times: 5, completed: 0 },
    });
    const c2 = await coordA.claimOccurrence({
      task: liveTask,
      larkAppId: 'cli_sem',
      deadlineDue: false,
      runId: 'run-r2',
    });
    expect(c2.kind).toBe('claimed');
    if (c2.kind !== 'claimed') throw new Error('expected claim');
    const a2 = await coordA.admitOccurrence({
      task: liveTask,
      larkAppId: 'cli_sem',
      occurrenceKey: c2.record.occurrenceKey,
      runId: 'run-r2',
    });
    expect(a2.kind).toBe('admitted');

    // 3. Released-open untilDone closing run (no finalRetryAt) -> reclaimable within retention.
    const releasedTask = makeScheduleTask({
      id: 'task-ud-released',
      larkAppId: 'cli_sem',
      untilDone: { status: 'open', attempts: 1, deadline: '2026-12-03T00:05:00.000Z' },
    });
    now = 108_000;
    const c3 = await coordA.claimOccurrence({
      task: releasedTask,
      larkAppId: 'cli_sem',
      deadlineDue: true,
      runId: 'run-ud1',
    });
    expect(c3.kind).toBe('claimed');
    if (c3.kind !== 'claimed') throw new Error('expected claim');
    const s3 = await coordA.settleOccurrence({
      task: releasedTask,
      larkAppId: 'cli_sem',
      runId: 'run-ud1',
      occurrenceKey: c3.record.occurrenceKey,
      settlement: { outcome: 'skipped', settledAt: now, untilDone: releasedTask.untilDone! },
    });
    expect(s3.kind).toBe('settled');

    // Evaluate at t=108_500:
    // - task-repeat-settled: expiresAt=109_000 -> settled_retained
    // - task-repeat-admitted-live: expiresAt=105_000 < 108_500, admitted & unsettled -> STILL live_fence!
    // - task-ud-released: expiresAt=113_000, released-open -> reclaimable
    now = 108_500;
    // Verify coordinator itself still blocks peer claim on task-repeat-admitted-live:
    const peerRetry = await coordB.claimOccurrence({
      task: liveTask,
      larkAppId: 'cli_sem',
      deadlineDue: false,
      runId: 'run-r2-peer',
    });
    expect(peerRetry.kind).toBe('already_claimed');

    const defaultList = await listClusterScheduleClaims(store, { now, larkAppId: 'cli_sem' });
    expect(defaultList.totalMatched).toBe(1);
    expect(defaultList.claims[0]).toMatchObject({
      taskId: 'task-repeat-admitted-live',
      state: 'live_fence',
      gcEligible: false,
    });

    const overview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-a',
      store,
      localFallback: { localReplicaId: 'pod-a', startedAt: 1_000, listLocalBots: () => [] },
      larkAppId: 'cli_sem',
      now: () => now,
    });
    expect(overview.schedules).toMatchObject({
      liveFenceClaims: 1,
      settledRetainedClaims: 1,
      reclaimableClaims: 1,
      gcEligibleClaims: 0,
    });
    expect(overview.schedules.recentClaims.map(c => c.taskId)).toEqual(['task-repeat-admitted-live']);

    // Direct classifier check for timed-out unadmitted lifecycle claim -> reclaimable (not gcEligible).
    expect(classifyScheduleFireClaim({
      version: 1,
      type: 'botmux.schedule-fire',
      larkAppId: 'cli_sem',
      taskId: 'task-unadmitted',
      occurrenceKey: 'interval:5:1',
      ownerReplicaId: 'pod-a',
      runId: 'run-u',
      claimedAt: 1_000,
      expiresAt: 100_000,
      lifecycle: 'repeat',
    }, 70_000)).toEqual({ state: 'reclaimable', gcEligible: false });

    await store.close();
  });

  it('skips valid shadow session rows and quarantines forged or key-mismatched primary envelopes', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 10_000 });
    const shadow = durableSessionShadowProjection(makeSession({
      sessionId: 'shadow-only',
      larkAppId: 'cli_app_a',
      status: 'active',
    }));
    await writeRawSession(store, shadow.sessionKey, shadow.value);

    // Forged primary with version=999 and missing admission must be quarantined (not counted!).
    await writeRawSession(store, 'fake-primary-key', {
      version: 999,
      type: 'botmux.session.primary',
      session: { sessionId: 'forged-1', larkAppId: 'cli_app_a', status: 'active' },
    });

    // Valid primary payload stored under a mismatched sessionKey must also be quarantined.
    const validProj = durablePrimarySessionProjection(makeSession({
      sessionId: 'mismatch-1',
      larkAppId: 'cli_app_a',
      status: 'active',
    }), {
      eventId: 'im.message.receive_v1:cli_app_a:om_m1',
      partitionKey: 'lark-message-routing:cli_app_a:oc_mismatch-1',
      larkAppId: 'cli_app_a',
      messageId: 'om_m1',
      data: {},
    });
    await writeRawSession(store, 'wrong-routing-key', validProj.value);

    const summary = await summarizeDurableSessions(store);
    expect(summary).toMatchObject({
      supported: true,
      total: 0,
      active: 0,
      closed: 0,
      quarantined: 2, // forged primary + key-mismatched primary; shadow counted separately as residualShadow!
      residualShadow: 1,
      totalRows: 3,
      byApp: [],
      truncated: false,
      capacity: {
        totalRows: 3,
        limit: 10_240,
        alertLevel: 'ok',
      },
    });
    await store.close();
  });

  it('omits replica gauges instead of synthesizing zeros when replicas section fails, and scopes larkAppId consistently', async () => {
    const now = 50_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-shared', now: () => now, ttlMs: 30_000 });
    await reg.publishBotNode({
      replicaId: 'pod-shared',
      larkAppId: 'cli_app_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 2,
      activeTurns: 1,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await reg.publishBotNode({
      replicaId: 'pod-shared',
      larkAppId: 'cli_app_b',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 7,
      activeTurns: 3,
      maxSessions: 20,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    for (let i = 0; i < 2; i += 1) {
      await writeCanonicalPrimarySession(store, makeSession({ sessionId: `a-${i}`, larkAppId: 'cli_app_a', status: 'active' }));
    }
    for (let i = 0; i < 7; i += 1) {
      await writeCanonicalPrimarySession(store, makeSession({ sessionId: `b-${i}`, larkAppId: 'cli_app_b', status: 'active' }));
    }

    // 1. App-scoped primary overview: replicas.summary, bots, and sessions all match cli_app_a (2, NOT 9!).
    const appAOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-shared',
      store,
      localFallback: { localReplicaId: 'pod-shared', startedAt: 1_000, listLocalBots: () => [] },
      larkAppId: 'cli_app_a',
      now: () => now,
    });
    expect(appAOverview.scope).toEqual({ kind: 'app', larkAppId: 'cli_app_a' });
    expect(appAOverview.sessions.total).toBe(2);
    expect(appAOverview.replicas.summary).toMatchObject({
      total: 1,
      online: 1,
      totalActiveSessions: 2,
      totalActiveTurns: 1,
      totalMaxSessions: 10,
    });
    expect(appAOverview.replicas.replicas[0]?.bots.map(b => b.larkAppId)).toEqual(['cli_app_a']);

    // 2. App-scoped local disabled fallback matches the same consistency.
    const localAppA = await collectClusterOverview({
      coordinationMode: 'disabled',
      localReplicaId: 'pod-local',
      localFallback: {
        localReplicaId: 'pod-local',
        startedAt: 1_000,
        listLocalBots: () => [
          { larkAppId: 'cli_app_a', activeSessions: 2, activeTurns: 1 },
          { larkAppId: 'cli_app_b', activeSessions: 7, activeTurns: 3 },
        ],
        listLocalSessions: () => [
          { larkAppId: 'cli_app_a', status: 'working' },
          { larkAppId: 'cli_app_a', status: 'idle' },
          { larkAppId: 'cli_app_b', status: 'working' },
        ],
      },
      larkAppId: 'cli_app_a',
      now: () => now,
    });
    expect(localAppA.replicas.summary.totalActiveSessions).toBe(2);
    expect(localAppA.replicas.replicas[0]?.bots.map(b => b.larkAppId)).toEqual(['cli_app_a']);
    expect(localAppA.sessions.total).toBe(2);

    // 3. Replicas/schedules auxiliary listing failure while sessions succeed:
    //    Prometheus must NOT synthesize botmux_cluster_replicas 0 or botmux_cluster_active_sessions 0!
    const auxBrokenStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async () => { throw new Error('aux_listing_down'); },
    });
    const degradedOverview = await collectClusterOverview({
      coordinationMode: 'primary',
      localReplicaId: 'pod-shared',
      store: auxBrokenStore,
      localFallback: { localReplicaId: 'pod-shared', startedAt: 1_000, listLocalBots: () => [] },
      now: () => now,
    });
    expect(degradedOverview.degradedSections.map(d => d.section).sort()).toEqual(['replicas', 'schedules']);
    // JSON contract: a failed replicas section is projected as null, never as a synthesized zero cluster.
    expect(degradedOverview.replicas).toBeNull();
    expect(degradedOverview.resources).toBeNull();
    const degradedProm = formatClusterMetricsPrometheus(degradedOverview);
    expect(degradedProm).toContain('botmux_cluster_section_degraded{section="replicas"} 1');
    expect(degradedProm).toContain('botmux_cluster_section_degraded{section="schedules"} 1');
    expect(degradedProm).toContain('botmux_cluster_section_degraded{section="sessions"} 0');
    expect(degradedProm).toContain('botmux_cluster_durable_sessions{status="active"} 9');
    expect(degradedProm).not.toContain('botmux_cluster_replicas{');
    expect(degradedProm).not.toContain('botmux_cluster_active_sessions');
    expect(degradedProm).not.toContain('botmux_replica_up');
    expect(degradedProm).not.toContain('botmux_cluster_schedule_claims{');

    await store.close();
  });

  it('preserves host-only draining in the app-scoped projection so recommendedTarget does not invert', async () => {
    const now = 50_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-target', now: () => now, ttlMs: 30_000 });

    // Two replicas host the same app; both app bots are serving, pod-a is less loaded.
    await reg.publishBotNode({
      replicaId: 'pod-a', larkAppId: 'cli_app_a', status: 'serving', claimPausedReason: 'none',
      activeSessions: 0, activeTurns: 0, maxSessions: 10, startedAt: 1_000, appliedControlGeneration: 0,
    });
    await reg.publishBotNode({
      replicaId: 'pod-b', larkAppId: 'cli_app_a', status: 'serving', claimPausedReason: 'none',
      activeSessions: 1, activeTurns: 0, maxSessions: 10, startedAt: 1_000, appliedControlGeneration: 0,
    });
    // pod-a reports a HOST-only draining heartbeat with no control record and a serving bot.
    await reg.publishHostNode({
      replicaId: 'pod-a', status: 'draining', claimPausedReason: 'operator_drain',
      startedAt: 1_000, appliedControlGeneration: 0,
    });
    await reg.publishHostNode({
      replicaId: 'pod-b', status: 'serving', claimPausedReason: 'none',
      cpuPercent: 10, memoryUsedBytes: 1, memoryLimitBytes: 2,
      startedAt: 1_000, appliedControlGeneration: 0,
    });

    const fallback = { localReplicaId: 'pod-a', startedAt: 1_000, listLocalBots: () => [] };

    // Unscoped cluster honors the host drain and prefers the healthy pod-b.
    const cluster = await collectClusterOverview({
      coordinationMode: 'primary', localReplicaId: 'pod-a', store, localFallback: fallback, now: () => now,
    });
    expect(cluster.replicas).not.toBeNull();
    expect(cluster.replicas?.recommendedTarget).toBe('pod-b');
    expect(cluster.replicas?.replicas.find(r => r.replicaId === 'pod-a')?.effectiveStatus).toBe('draining');

    // App-scoped view must keep the replica-wide host drain instead of inverting to pod-a.
    const scoped = await collectClusterOverview({
      coordinationMode: 'primary', localReplicaId: 'pod-a', store, localFallback: fallback,
      larkAppId: 'cli_app_a', now: () => now,
    });
    expect(scoped.scope).toEqual({ kind: 'app', larkAppId: 'cli_app_a' });
    expect(scoped.replicas).not.toBeNull();
    expect(scoped.replicas?.replicas.find(r => r.replicaId === 'pod-a')?.effectiveStatus).toBe('draining');
    expect(scoped.replicas?.recommendedTarget).toBe('pod-b');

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
        liveFenceClaims: 250,
        settledRetainedClaims: 0,
        reclaimableClaims: 0,
        gcEligibleClaims: 0,
        quarantined: 0,
        byReplica: Array.from({ length: 250 }, (_, i) => ({
          replicaId: `pod-cap-${i}`,
          liveFenceClaims: 1,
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
