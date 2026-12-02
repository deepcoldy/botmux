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
  onMutated,
  mutateReplica,
}: {
  snapshot: ReplicaPoolApiSnapshot | null;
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
      </section>
    </section>
  );
}
