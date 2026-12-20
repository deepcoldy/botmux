import { useState } from 'react';
import { controlCsrfHeaders } from './control-csrf.js';
import { useT } from './react-hooks.js';
import {
  OverviewList,
  OverviewListItem,
  OverviewListMain,
  OverviewListTail,
  SectionHeader,
} from './dashboard-components.js';

export type ReplicaPoolBotRow = {
  larkAppId: string;
  status: 'serving' | 'draining' | 'offline';
  liveness: 'online' | 'offline';
  claimPausedReason: string;
  activeSessions: number;
  activeTurns: number;
  maxSessions?: number;
  appliedControlGeneration: number;
};

export type ReplicaPoolRow = {
  replicaId: string;
  liveness: 'online' | 'offline';
  effectiveStatus: 'serving' | 'draining' | 'offline';
  desiredMode: 'serving' | 'draining';
  controlGeneration: number;
  drainConfirmed: boolean;
  drained: boolean;
  claimPausedReasons: string[];
  activeSessions: number;
  activeTurns: number;
  maxSessions?: number;
  cpuPercent?: number;
  memoryUsedBytes?: number;
  memoryLimitBytes?: number;
  versionTag?: string;
  bots: ReplicaPoolBotRow[];
};

export type ReplicaPoolApiSnapshot = {
  ok?: boolean;
  coordinationMode: 'disabled' | 'shadow' | 'primary';
  localReplicaId: string;
  observedAt: number;
  recommendedTarget?: string;
  quarantinedCount?: number;
  summary: {
    total: number;
    online: number;
    serving: number;
    draining: number;
    drained: number;
    offline: number;
    totalActiveSessions: number;
    totalActiveTurns: number;
    totalMaxSessions?: number;
  };
  replicas: ReplicaPoolRow[];
};

export type ClusterOverviewScheduleClaim = {
  larkAppId: string;
  taskId: string;
  occurrenceKey: string;
  ownerReplicaId: string;
  runId: string;
  claimedAt: number;
  expiresAt: number;
  state: 'live_fence' | 'reclaimable' | 'settled_retained' | 'gc_eligible';
  gcEligible: boolean;
  settlementOutcome?: 'ok' | 'error' | 'skipped';
};

export type ClusterOverviewApiSnapshot = {
  ok?: boolean;
  coordinationMode: 'disabled' | 'shadow' | 'primary';
  localReplicaId?: string;
  observedAt?: number;
  resources?: {
    onlineReplicas: number;
    reportingCpuReplicas: number;
    avgCpuPercent?: number;
    maxCpuPercent?: number;
    reportingMemoryReplicas: number;
    totalMemoryUsedBytes?: number;
    totalMemoryLimitBytes?: number;
    memoryUtilizationRatio?: number;
  };
  sessions?: {
    supported: boolean;
    total: number;
    active: number;
    closed: number;
    quarantined: number;
    truncated: boolean;
  };
  schedules?: {
    supported: boolean;
    liveFenceClaims: number;
    settledRetainedClaims: number;
    reclaimableClaims: number;
    gcEligibleClaims: number;
    quarantined: number;
    recentClaims: ClusterOverviewScheduleClaim[];
    truncated: boolean;
  };
  queues?: {
    supported: boolean;
    alertLevel: 'ok' | 'warning' | 'critical';
    inbox: {
      queued: number;
      claimed: number;
      expiredClaims: number;
      completed: number;
      oldestQueuedAgeMs?: number;
    };
    outbox: {
      pending: number;
      reserved: number;
      attempting: number;
      ambiguous: number;
      delivered: number;
      oldestPendingAgeMs?: number;
      oldestAmbiguousAgeMs?: number;
      expiredReserved?: number;
      expiredAttempting?: number;
      oldestExpiredAttemptingAgeMs?: number;
    };
    controlOperations: {
      pending: number;
      attempting: number;
      ambiguous: number;
      completed: number;
      oldestAmbiguousAgeMs?: number;
    };
  };
  degradedSections?: Array<{
    section: 'replicas' | 'sessions' | 'schedules' | 'queues';
    // Wire contract of ClusterDegradedSection: `error` is the sanitized detail
    // code; `reason` is only the failed|truncated classification.
    error: string;
    reason?: 'failed' | 'truncated';
  }>;
};

function formatScheduleStateBadge(
  state: ClusterOverviewScheduleClaim['state'],
): { key: string; tone: string } {
  if (state === 'live_fence') return { key: 'monitoring.replicas.scheduleStateLiveFence', tone: 'ok' };
  if (state === 'reclaimable') return { key: 'monitoring.replicas.scheduleStateReclaimable', tone: 'warn' };
  if (state === 'gc_eligible') return { key: 'monitoring.replicas.scheduleStateGcEligible', tone: 'accent' };
  return { key: 'monitoring.replicas.scheduleStateSettled', tone: 'accent' };
}

function formatReplicaStatusBadge(row: ReplicaPoolRow): { key: string; tone: string } {
  if (row.liveness === 'offline') return { key: 'monitoring.replicas.statusOffline', tone: 'warn' };
  if (row.drained) return { key: 'monitoring.replicas.statusDrained', tone: 'accent' };
  if (row.effectiveStatus === 'draining') return { key: 'monitoring.replicas.statusDraining', tone: 'warn' };
  return { key: 'monitoring.replicas.statusServing', tone: 'ok' };
}

function formatMemPair(used?: number, limit?: number): string | undefined {
  if (used === undefined || !Number.isFinite(used)) return undefined;
  const gib = (v: number) => `${(v / (1024 ** 3)).toFixed(1)} GiB`;
  return limit !== undefined && limit > 0 ? `${gib(used)} / ${gib(limit)}` : gib(used);
}

export function ReplicaPoolPanel({
  snapshot,
  overview = null,
  onMutated,
  mutateReplica,
}: {
  snapshot: ReplicaPoolApiSnapshot | null;
  overview?: ClusterOverviewApiSnapshot | null;
  onMutated?: () => void | Promise<void>;
  mutateReplica?: (replicaId: string, action: 'drain' | 'resume') => Promise<{ ok: boolean; error?: string }>;
}) {
  const tr = useT();
  // One in-flight set per row: a single busy id would let starting row B
  // clear row A's disabled/working state when A's request settles.
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!snapshot || snapshot.coordinationMode !== 'primary') {
    return null;
  }

  const runAction = async (replicaId: string, action: 'drain' | 'resume') => {
    setBusyIds(prev => new Set(prev).add(replicaId));
    setErrorMsg(null);
    try {
      const result = mutateReplica
        ? await mutateReplica(replicaId, action)
        : await (async () => {
            const res = await fetch(`/api/replicas/${encodeURIComponent(replicaId)}/${action}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...controlCsrfHeaders(),
              },
              body: JSON.stringify({}),
            });
            const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string };
            return { ok: res.ok && body.ok !== false, error: body.error };
          })();
      if (!result.ok) {
        setErrorMsg(result.error || tr('monitoring.replicas.actionFailed'));
      } else {
        await onMutated?.();
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : tr('monitoring.replicas.actionFailed'));
    } finally {
      setBusyIds(prev => {
        const next = new Set(prev);
        next.delete(replicaId);
        return next;
      });
    }
  };

  const s = snapshot.summary;
  const capSummary = s.totalMaxSessions !== undefined
    ? `${s.totalActiveSessions}/${s.totalMaxSessions}`
    : String(s.totalActiveSessions);
  const activeOverview = overview && overview.coordinationMode === 'primary' ? overview : null;
  const clusterMemVal = formatMemPair(
    activeOverview?.resources?.totalMemoryUsedBytes,
    activeOverview?.resources?.totalMemoryLimitBytes,
  );
  const totalQuarantined = (snapshot.quarantinedCount ?? 0)
    + (activeOverview?.sessions?.quarantined ?? 0)
    + (activeOverview?.schedules?.quarantined ?? 0);
  const recentScheduleClaims = (activeOverview?.schedules?.recentClaims ?? []).slice(0, 5);
  const degradedSections = activeOverview?.degradedSections ?? [];

  return (
    <section className="overview-block resource-block replica-pool-block">
      <SectionHeader
        title={tr('monitoring.replicas.title')}
        hint={tr('monitoring.replicas.hint')}
      />
      <section className="panel replica-pool-panel">
        <div className="resource-pill-group replica-pool-summary">
          <span className="resource-pill is-ok">
            <span>{tr('monitoring.replicas.online')}</span>
            <strong>{s.online}/{s.total}</strong>
          </span>
          <span className="resource-pill">
            <span>{tr('monitoring.replicas.serving')}</span>
            <strong>{s.serving}</strong>
          </span>
          <span className={`resource-pill${s.draining > 0 ? ' is-warn' : ''}`}>
            <span>{tr('monitoring.replicas.draining')}</span>
            <strong>{s.draining}</strong>
          </span>
          <span className="resource-pill is-accent">
            <span>{tr('monitoring.replicas.sessions')}</span>
            <strong>{capSummary}</strong>
          </span>
          <span className="resource-pill">
            <span>{tr('monitoring.replicas.turns')}</span>
            <strong>{s.totalActiveTurns}</strong>
          </span>
          {snapshot.recommendedTarget ? (
            <span className="resource-pill is-ok">
              <span>{tr('monitoring.replicas.recommended')}</span>
              <strong>{snapshot.recommendedTarget}</strong>
            </span>
          ) : null}
        </div>

        {activeOverview ? (
          <div className="resource-pill-group replica-pool-observability" data-cluster-observability="">
            {activeOverview.sessions?.supported ? (
              <span className="resource-pill">
                <span>{tr('monitoring.replicas.durableSessions')}</span>
                <strong>
                  {activeOverview.sessions.active}/{activeOverview.sessions.total}
                  {activeOverview.sessions.truncated ? '+' : ''}
                </strong>
              </span>
            ) : null}
            {activeOverview.schedules?.supported ? (
              <>
                <span className="resource-pill is-ok">
                  <span>{tr('monitoring.replicas.scheduleFences')}</span>
                  <strong>
                    {activeOverview.schedules.liveFenceClaims}
                    {activeOverview.schedules.truncated ? '+' : ''}
                  </strong>
                </span>
                {activeOverview.schedules.reclaimableClaims > 0 ? (
                  <span className="resource-pill is-warn">
                    <span>{tr('monitoring.replicas.scheduleReclaimable')}</span>
                    <strong>{activeOverview.schedules.reclaimableClaims}</strong>
                  </span>
                ) : null}
                {activeOverview.schedules.settledRetainedClaims > 0 ? (
                  <span className="resource-pill">
                    <span>{tr('monitoring.replicas.scheduleSettled')}</span>
                    <strong>{activeOverview.schedules.settledRetainedClaims}</strong>
                  </span>
                ) : null}
                {activeOverview.schedules.gcEligibleClaims > 0 ? (
                  <span className="resource-pill" data-cluster-schedule-gc-eligible="">
                    <span>{tr('monitoring.replicas.scheduleGcEligible')}</span>
                    <strong>{activeOverview.schedules.gcEligibleClaims}</strong>
                  </span>
                ) : null}
              </>
            ) : null}
            {activeOverview.queues?.supported ? (
              <>
                <span
                  className={`resource-pill${activeOverview.queues.alertLevel !== 'ok' ? ' is-warn' : ''}`}
                  data-cluster-queues-backlog=""
                >
                  <span>{tr('monitoring.replicas.queueBacklog')}</span>
                  <strong>
                    {activeOverview.queues.inbox.queued + activeOverview.queues.inbox.claimed}
                    {' / '}
                    {activeOverview.queues.outbox.pending
                      + activeOverview.queues.outbox.reserved
                      + activeOverview.queues.outbox.attempting}
                  </strong>
                </span>
                {activeOverview.queues.outbox.ambiguous
                  + (activeOverview.queues.outbox.expiredAttempting ?? 0)
                  + activeOverview.queues.controlOperations.ambiguous > 0 ? (
                  <span className="resource-pill is-warn" data-cluster-queues-ambiguous="">
                    <span>{tr('monitoring.replicas.queueAmbiguous')}</span>
                    <strong>
                      {activeOverview.queues.outbox.ambiguous
                        + (activeOverview.queues.outbox.expiredAttempting ?? 0)
                        + activeOverview.queues.controlOperations.ambiguous}
                    </strong>
                  </span>
                ) : null}
                {activeOverview.queues.inbox.expiredClaims
                  + (activeOverview.queues.outbox.expiredReserved ?? 0) > 0 ? (
                  <span className="resource-pill is-warn" data-cluster-queues-expired-claims="">
                    <span>{tr('monitoring.replicas.queueExpiredClaims')}</span>
                    <strong>
                      {activeOverview.queues.inbox.expiredClaims
                        + (activeOverview.queues.outbox.expiredReserved ?? 0)}
                    </strong>
                  </span>
                ) : null}
              </>
            ) : null}
            {activeOverview.resources?.avgCpuPercent !== undefined ? (
              <span className="resource-pill">
                <span>{tr('monitoring.replicas.clusterCpu')}</span>
                <strong>
                  {activeOverview.resources.avgCpuPercent.toFixed(1)}%
                  {activeOverview.resources.maxCpuPercent !== undefined
                    ? ` / ${activeOverview.resources.maxCpuPercent.toFixed(1)}%`
                    : ''}
                </strong>
              </span>
            ) : null}
            {clusterMemVal ? (
              <span className="resource-pill">
                <span>{tr('monitoring.replicas.clusterMemory')}</span>
                <strong>{clusterMemVal}</strong>
              </span>
            ) : null}
            {totalQuarantined > 0 ? (
              <span className="resource-pill is-warn" data-cluster-quarantined="">
                <span>{tr('monitoring.replicas.quarantined')}</span>
                <strong>{totalQuarantined}</strong>
              </span>
            ) : null}
          </div>
        ) : null}

        {degradedSections.length > 0 ? (
          <p className="replica-pool-error" role="status" data-cluster-degraded="">
            {tr('monitoring.replicas.degradedNotice')}: {degradedSections.map(d => `${d.section} (${d.error || d.reason || 'unknown'})`).join(', ')}
          </p>
        ) : null}

        {errorMsg ? (
          <p className="replica-pool-error" role="alert">{errorMsg}</p>
        ) : null}

        <div className="resource-list-shell">
          <OverviewList className="resource-runtime-list replica-pool-list">
            {snapshot.replicas.length ? snapshot.replicas.map(row => {
              const badge = formatReplicaStatusBadge(row);
              const isLocal = row.replicaId === snapshot.localReplicaId;
              const isRecommended = row.replicaId === snapshot.recommendedTarget;
              const isDrainingDesired = row.desiredMode === 'draining';
              const action: 'drain' | 'resume' = isDrainingDesired ? 'resume' : 'drain';
              const sessionsVal = row.maxSessions !== undefined
                ? `${row.activeSessions}/${row.maxSessions}`
                : String(row.activeSessions);
              const memVal = formatMemPair(row.memoryUsedBytes, row.memoryLimitBytes);
              const subParts = [
                row.versionTag ? `v${row.versionTag}` : undefined,
                row.bots.length ? row.bots.map(b => b.larkAppId).join(', ') : undefined,
                row.claimPausedReasons.length ? row.claimPausedReasons.join(', ') : undefined,
              ].filter(Boolean);

              return (
                <OverviewListItem className="resource-list-item replica-pool-item" key={row.replicaId}>
                  <OverviewListMain>
                    <strong>
                      {row.replicaId}
                      {isLocal ? ` (${tr('monitoring.replicas.local')})` : ''}
                      {isRecommended ? ` · ${tr('monitoring.replicas.recommendedBadge')}` : ''}
                    </strong>
                    <span>{subParts.join(' · ') || tr('monitoring.replicas.noBots')}</span>
                  </OverviewListMain>
                  <OverviewListTail>
                    <div className="resource-pill-group">
                      <span className={`resource-pill is-${badge.tone}`}>
                        <strong>{tr(badge.key)}</strong>
                      </span>
                      <span className="resource-pill is-accent">
                        <span>{tr('monitoring.replicas.sessions')}</span>
                        <strong>{sessionsVal}</strong>
                      </span>
                      <span className="resource-pill">
                        <span>{tr('monitoring.replicas.turns')}</span>
                        <strong>{row.activeTurns}</strong>
                      </span>
                      {row.cpuPercent !== undefined ? (
                        <span className="resource-pill">
                          <span>{tr('monitoring.cpu')}</span>
                          <strong>{row.cpuPercent.toFixed(1)}%</strong>
                        </span>
                      ) : null}
                      {memVal ? (
                        <span className="resource-pill">
                          <span>{tr('monitoring.replicas.memory')}</span>
                          <strong>{memVal}</strong>
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className={`btn btn-sm replica-pool-action ${action === 'drain' ? 'btn-warn' : 'btn-primary'}`}
                        disabled={busyIds.has(row.replicaId)}
                        onClick={() => void runAction(row.replicaId, action)}
                      >
                        {busyIds.has(row.replicaId)
                          ? tr('monitoring.replicas.working')
                          : action === 'drain'
                            ? tr('monitoring.replicas.drainBtn')
                            : tr('monitoring.replicas.resumeBtn')}
                      </button>
                    </div>
                  </OverviewListTail>
                </OverviewListItem>
              );
            }) : <li className="empty">{tr('monitoring.replicas.empty')}</li>}
          </OverviewList>
        </div>

        {recentScheduleClaims.length > 0 ? (
          <div className="resource-list-shell" data-cluster-schedule-claims="">
            <p className="muted">{tr('monitoring.replicas.recentSchedulesTitle')}</p>
            <OverviewList className="resource-runtime-list replica-pool-schedule-list">
              {recentScheduleClaims.map(claim => {
                const badge = formatScheduleStateBadge(claim.state);
                const sub = [
                  claim.ownerReplicaId,
                  claim.larkAppId,
                  claim.occurrenceKey,
                  claim.settlementOutcome ? claim.settlementOutcome : undefined,
                ].filter(Boolean).join(' · ');
                return (
                  <OverviewListItem
                    className="resource-list-item replica-pool-schedule-item"
                    key={`${claim.larkAppId}:${claim.taskId}:${claim.occurrenceKey}`}
                  >
                    <OverviewListMain>
                      <strong>{claim.taskId}</strong>
                      <span>{sub}</span>
                    </OverviewListMain>
                    <OverviewListTail>
                      <span className={`resource-pill is-${badge.tone}`}>
                        <strong>{tr(badge.key)}</strong>
                      </span>
                    </OverviewListTail>
                  </OverviewListItem>
                );
              })}
            </OverviewList>
          </div>
        ) : null}

        <p className="muted" data-cluster-metrics-hint="">{tr('monitoring.replicas.metricsHint')}</p>
      </section>
    </section>
  );
}
