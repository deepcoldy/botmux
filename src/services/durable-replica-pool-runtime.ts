import type { DurableCoordinationStore } from './durable-coordination.js';
import {
  createDurableReplicaPoolRegistry,
  DURABLE_REPLICA_GC_INTERVAL_DEFAULT_MS,
  DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS,
  DURABLE_REPLICA_TTL_DEFAULT_MS,
  durableReplicaBotNodeKey,
  evaluateReplicaClaimGate,
  type DurableReplicaClusterSnapshot,
  type DurableReplicaControlState,
  type PruneStaleReplicaRecordsResult,
  type ReplicaClaimGateDecision,
} from './durable-replica-pool.js';

export interface DurableReplicaPoolMetricsSample {
  activeSessions: number;
  activeTurns: number;
  cpuPercent?: number;
  memoryUsedBytes?: number;
  memoryLimitBytes?: number;
}

export interface StartDurableReplicaPoolRuntimeInput {
  store: DurableCoordinationStore;
  ownerId: string;
  replicaId: string;
  larkAppId: string;
  heartbeatMs?: number;
  ttlMs?: number;
  maxSessions?: number;
  loadSkewThreshold?: number;
  nodeRetentionMs?: number;
  controlRetentionMs?: number;
  gcIntervalMs?: number;
  versionTag?: string;
  now?: () => number;
  sampleMetrics(): DurableReplicaPoolMetricsSample;
  onClaimGateChange(decision: ReplicaClaimGateDecision): void | Promise<void>;
  onWarn?(message: string): void;
}

export interface DurableReplicaPoolRuntime {
  readonly replicaId: string;
  readonly larkAppId: string;
  readonly ready: Promise<void>;
  reconcileNow(): Promise<ReplicaClaimGateDecision>;
  pruneNow(): Promise<PruneStaleReplicaRecordsResult>;
  currentDecision(): ReplicaClaimGateDecision;
  shouldPauseClaims(): boolean;
  stop(budgetMs?: number): Promise<{ kind: 'stopped' | 'timed_out' }>;
}

function boundedRace<T>(promise: Promise<T>, timeoutMs: number): Promise<'done' | 'timed_out'> {
  if (timeoutMs <= 0) return Promise.resolve('timed_out');
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('timed_out'), timeoutMs);
    timer.unref?.();
    void promise.then(
      () => { clearTimeout(timer); resolve('done'); },
      () => { clearTimeout(timer); resolve('done'); },
    );
  });
}

function sameClaimGateDecision(
  a: ReplicaClaimGateDecision | undefined,
  b: ReplicaClaimGateDecision,
): boolean {
  return Boolean(a
    && a.pauseClaims === b.pauseClaims
    && a.reason === b.reason
    && a.effectiveStatus === b.effectiveStatus
    && a.appliedControlGeneration === b.appliedControlGeneration);
}

export function startDurableReplicaPoolRuntime(
  input: StartDurableReplicaPoolRuntimeInput,
): DurableReplicaPoolRuntime {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const heartbeatMs = input.heartbeatMs ?? DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS;
  const ttlMs = input.ttlMs ?? DURABLE_REPLICA_TTL_DEFAULT_MS;
  const gcIntervalMs = input.gcIntervalMs ?? DURABLE_REPLICA_GC_INTERVAL_DEFAULT_MS;
  const registry = createDurableReplicaPoolRegistry({
    store: input.store,
    ownerId: input.ownerId,
    now,
    ttlMs,
  });

  let stopped = false;
  let lastGcAttemptAt = startedAt;
  let gcInFlight: Promise<PruneStaleReplicaRecordsResult> | undefined;
  let gcResumeNodeKey: string | undefined;
  let gcResumeControlKey: string | undefined;
  const selfNodeKey = durableReplicaBotNodeKey(input.replicaId, input.larkAppId);
  let lastKnownControl: DurableReplicaControlState | undefined;
  let hasSuccessfulControlRead = false;
  // Pool-enabled consumers start paused too. Before the first control read has
  // succeeded, publish only a fail-closed draining report with real metrics and
  // generation zero; never mistake an unread control state for serving.
  let lastDecision: ReplicaClaimGateDecision = {
    pauseClaims: true,
    reason: 'none',
    effectiveStatus: 'draining',
    appliedControlGeneration: 0,
  };
  let lastAppliedDecision: ReplicaClaimGateDecision | undefined;
  let gateTarget: {
    decision: ReplicaClaimGateDecision;
    application: Promise<void>;
  } | undefined;
  let inFlight: Promise<ReplicaClaimGateDecision> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function applyClaimGate(decision: ReplicaClaimGateDecision): void {
    if (stopped || sameClaimGateDecision(lastAppliedDecision, decision)) return;
    if (gateTarget && sameClaimGateDecision(gateTarget.decision, decision)) return;
    // Invalidate an older asynchronous application before starting this one.
    // Its late completion must not reopen or re-pause a newer target.
    gateTarget = undefined;
    let application: void | Promise<void>;
    try {
      application = input.onClaimGateChange(decision);
    } catch (error) {
      input.onWarn?.(
        `onClaimGateChange(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (!application) {
      lastAppliedDecision = decision;
      return;
    }
    const target = { decision, application: Promise.resolve(application) };
    gateTarget = target;
    void target.application.then(
      () => {
        if (gateTarget !== target) return;
        gateTarget = undefined;
        lastAppliedDecision = decision;
      },
      (error: unknown) => {
        if (gateTarget === target) gateTarget = undefined;
        input.onWarn?.(
          `onClaimGateChange(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }

  function reportedControlGeneration(decision: ReplicaClaimGateDecision): number {
    if (sameClaimGateDecision(lastAppliedDecision, decision)) {
      return decision.appliedControlGeneration;
    }
    // The callback is still applying this decision (for example draining an
    // in-flight admission). Keep heartbeats alive, but never acknowledge the
    // new control generation before that application has completed.
    return Math.min(
      decision.appliedControlGeneration,
      lastAppliedDecision?.appliedControlGeneration ?? 0,
    );
  }

  async function publishDecision(
    decision: ReplicaClaimGateDecision,
    metrics: DurableReplicaPoolMetricsSample,
  ): Promise<void> {
    if (stopped) return;
    try {
      const published = await registry.publishBotNode({
        replicaId: input.replicaId,
        larkAppId: input.larkAppId,
        status: decision.effectiveStatus,
        claimPausedReason: decision.reason,
        activeSessions: metrics.activeSessions,
        activeTurns: metrics.activeTurns,
        ...(input.maxSessions !== undefined ? { maxSessions: input.maxSessions } : {}),
        ...(metrics.cpuPercent !== undefined ? { cpuPercent: metrics.cpuPercent } : {}),
        ...(metrics.memoryUsedBytes !== undefined ? { memoryUsedBytes: metrics.memoryUsedBytes } : {}),
        ...(metrics.memoryLimitBytes !== undefined ? { memoryLimitBytes: metrics.memoryLimitBytes } : {}),
        ...(input.versionTag !== undefined ? { versionTag: input.versionTag } : {}),
        startedAt,
        appliedControlGeneration: reportedControlGeneration(decision),
      });
      if (published.kind !== 'published' && published.kind !== 'occupied') {
        input.onWarn?.(`publishBotNode(${input.replicaId}) returned ${published.kind}`);
      }
    } catch (error) {
      input.onWarn?.(
        `publishBotNode(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function runReconcile(): Promise<ReplicaClaimGateDecision> {
    if (stopped) return lastDecision;
    const metrics = input.sampleMetrics();

    try {
      lastKnownControl = await registry.readControl(input.replicaId);
      hasSuccessfulControlRead = true;
    } catch (error) {
      // Fail-safe: keep lastKnownControl so a transient store error never
      // un-drains a draining replica. Before the first success there is no
      // known serving state, so the startup gate remains closed.
      input.onWarn?.(
        `readControl(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!hasSuccessfulControlRead) {
      lastDecision = {
        pauseClaims: true,
        reason: 'none',
        effectiveStatus: 'draining',
        appliedControlGeneration: 0,
      };
      applyClaimGate(lastDecision);
      await publishDecision(lastDecision, metrics);
      return lastDecision;
    }

    let cluster: DurableReplicaClusterSnapshot | undefined;
    if (input.loadSkewThreshold !== undefined && lastKnownControl?.mode !== 'draining') {
      try {
        cluster = await registry.listClusterSnapshot({
          botAppIdFilter: input.larkAppId,
          includeOffline: false,
        });
      } catch (error) {
        input.onWarn?.(
          `listClusterSnapshot(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const decision = evaluateReplicaClaimGate({
      selfReplicaId: input.replicaId,
      larkAppId: input.larkAppId,
      localActiveSessions: metrics.activeSessions,
      ...(input.maxSessions !== undefined ? { maxSessions: input.maxSessions } : {}),
      ...(input.loadSkewThreshold !== undefined ? { loadSkewThreshold: input.loadSkewThreshold } : {}),
      ...(lastKnownControl ? { control: lastKnownControl } : {}),
      ...(cluster ? { cluster } : {}),
    });

    lastDecision = decision;
    applyClaimGate(decision);

    await publishDecision(decision, metrics);

    if (!stopped && input.store.deleteAuxiliaryState && now() - lastGcAttemptAt >= gcIntervalMs) {
      lastGcAttemptAt = now();
      void pruneNow().catch(error => {
        input.onWarn?.(
          `pruneStaleRecords(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }

    return decision;
  }

  function pruneNow(): Promise<PruneStaleReplicaRecordsResult> {
    if (gcInFlight) return gcInFlight;
    const task = registry.pruneStaleRecords({
      ...(input.nodeRetentionMs !== undefined ? { nodeRetentionMs: input.nodeRetentionMs } : {}),
      ...(input.controlRetentionMs !== undefined ? { controlRetentionMs: input.controlRetentionMs } : {}),
      skipNodeKeys: new Set([selfNodeKey]),
      ...(gcResumeNodeKey ? { startAfterNodeKey: gcResumeNodeKey } : {}),
      ...(gcResumeControlKey ? { startAfterControlKey: gcResumeControlKey } : {}),
      isCancelled: () => stopped,
    }).then(result => {
      // A lease-loss/cancellation abort still returns the last safely handled
      // cursor; persist it so the next pass resumes instead of rescanning from
      // the beginning. Only the "occupied" early return carries no cursor.
      if (result.skippedReason === undefined) {
        gcResumeNodeKey = result.nextNodeStateKey;
        gcResumeControlKey = result.nextControlStateKey;
      }
      return result;
    }).finally(() => {
      if (gcInFlight === task) gcInFlight = undefined;
    });
    gcInFlight = task;
    return task;
  }

  function reconcileNow(): Promise<ReplicaClaimGateDecision> {
    if (inFlight) return inFlight;
    const task = runReconcile().finally(() => {
      if (inFlight === task) inFlight = undefined;
    });
    inFlight = task;
    return task;
  }

  function scheduleNext(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void reconcileNow().finally(scheduleNext);
    }, heartbeatMs);
    timer.unref?.();
  }

  const ready = reconcileNow().then(() => {
    scheduleNext();
  }, () => {
    scheduleNext();
  });

  return {
    replicaId: input.replicaId,
    larkAppId: input.larkAppId,
    ready,
    reconcileNow,
    pruneNow,
    currentDecision: () => lastDecision,
    shouldPauseClaims: () => lastDecision.pauseClaims,
    async stop(budgetMs = 3_000): Promise<{ kind: 'stopped' | 'timed_out' }> {
      if (stopped) return { kind: 'stopped' };
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      const deadline = Date.now() + Math.max(0, budgetMs);
      if (inFlight) {
        const halfBudget = Math.max(0, Math.min(deadline - Date.now(), Math.ceil(budgetMs / 2)));
        const waitRes = await boundedRace(inFlight, halfBudget);
        if (waitRes === 'timed_out') return { kind: 'timed_out' };
      }
      if (gcInFlight) {
        const gcBudget = Math.max(0, Math.min(deadline - Date.now(), Math.ceil(budgetMs / 2)));
        const gcWait = await boundedRace(gcInFlight, gcBudget);
        if (gcWait === 'timed_out') return { kind: 'timed_out' };
      }
      const pendingGate = gateTarget?.application;
      if (pendingGate) {
        const beforeGate = Math.max(0, deadline - Date.now());
        const waitRes = await boundedRace(pendingGate, Math.ceil(beforeGate / 2));
        if (waitRes === 'timed_out') return { kind: 'timed_out' };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: 'timed_out' };
      const metrics = input.sampleMetrics();
      const ts = now();
      const offlinePublish = registry.publishBotNode({
        replicaId: input.replicaId,
        larkAppId: input.larkAppId,
        status: 'offline',
        claimPausedReason: 'shutdown',
        activeSessions: metrics.activeSessions,
        activeTurns: metrics.activeTurns,
        ...(input.maxSessions !== undefined ? { maxSessions: input.maxSessions } : {}),
        ...(input.versionTag !== undefined ? { versionTag: input.versionTag } : {}),
        startedAt,
        appliedControlGeneration: lastAppliedDecision?.appliedControlGeneration ?? 0,
        expiresAt: ts,
      }).catch(error => {
        input.onWarn?.(
          `offline tombstone(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const done = await boundedRace(offlinePublish, remaining);
      return done === 'done' ? { kind: 'stopped' } : { kind: 'timed_out' };
    },
  };
}

export interface StartDurableHostReplicaHeartbeatInput {
  store: DurableCoordinationStore;
  ownerId: string;
  replicaId: string;
  heartbeatMs?: number;
  ttlMs?: number;
  versionTag?: string;
  now?: () => number;
  sampleHostMetrics(): {
    cpuPercent?: number;
    memoryUsedBytes?: number;
    memoryLimitBytes?: number;
  };
  onWarn?(message: string): void;
}

export interface DurableHostReplicaHeartbeat {
  publishNow(): Promise<void>;
  stop(budgetMs?: number): Promise<void>;
}

export function startDurableHostReplicaHeartbeat(
  input: StartDurableHostReplicaHeartbeatInput,
): DurableHostReplicaHeartbeat {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const heartbeatMs = input.heartbeatMs ?? DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS;
  const ttlMs = input.ttlMs ?? DURABLE_REPLICA_TTL_DEFAULT_MS;
  const registry = createDurableReplicaPoolRegistry({
    store: input.store,
    ownerId: input.ownerId,
    now,
    ttlMs,
  });

  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastKnownControl: DurableReplicaControlState | undefined;

  async function publishOnce(): Promise<void> {
    if (stopped) return;
    try {
      lastKnownControl = await registry.readControl(input.replicaId);
    } catch { /* retain last known control */ }
    if (stopped) return;
    const metrics = input.sampleHostMetrics();
    try {
      await registry.publishHostNode({
        replicaId: input.replicaId,
        status: lastKnownControl?.mode === 'draining' ? 'draining' : 'serving',
        claimPausedReason: lastKnownControl?.mode === 'draining' ? 'operator_drain' : 'none',
        ...(metrics.cpuPercent !== undefined ? { cpuPercent: metrics.cpuPercent } : {}),
        ...(metrics.memoryUsedBytes !== undefined ? { memoryUsedBytes: metrics.memoryUsedBytes } : {}),
        ...(metrics.memoryLimitBytes !== undefined ? { memoryLimitBytes: metrics.memoryLimitBytes } : {}),
        ...(input.versionTag !== undefined ? { versionTag: input.versionTag } : {}),
        startedAt,
        appliedControlGeneration: lastKnownControl?.generation ?? 0,
      });
    } catch (error) {
      input.onWarn?.(
        `publishHostNode(${input.replicaId}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function publishNow(): Promise<void> {
    if (inFlight) return inFlight;
    const task = publishOnce().finally(() => {
      if (inFlight === task) inFlight = undefined;
    });
    inFlight = task;
    return task;
  }

  function scheduleNext(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void publishNow().finally(scheduleNext);
    }, heartbeatMs);
    timer.unref?.();
  }

  void publishNow().finally(scheduleNext);

  return {
    publishNow,
    async stop(budgetMs = 1_500): Promise<void> {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      const deadline = Date.now() + Math.max(0, budgetMs);
      if (inFlight) {
        const waitResult = await boundedRace(
          inFlight,
          Math.max(0, Math.min(deadline - Date.now(), Math.ceil(budgetMs / 2))),
        );
        // Never place a tombstone behind an unresolved older publish. The
        // stopped recheck in publishOnce covers a pending read; an already
        // pending provider write is left to TTL rather than risk inversion.
        if (waitResult === 'timed_out') return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const ts = now();
      await boundedRace(
        registry.publishHostNode({
          replicaId: input.replicaId,
          status: 'offline',
          claimPausedReason: 'shutdown',
          ...(input.versionTag !== undefined ? { versionTag: input.versionTag } : {}),
          startedAt,
          appliedControlGeneration: lastKnownControl?.generation ?? 0,
          expiresAt: ts,
        }).catch(() => undefined),
        remaining,
      );
    },
  };
}
