import type {
  CognitionOverviewApiSnapshot,
  CognitionPresenceMode,
  CognitionTelemetryLintStatus,
  OpenLoopStatus,
  TrustLevel,
} from '../../core/cognition/types.js';
import { useT } from './react-hooks.js';
import {
  InfoTip,
  OverviewList,
  OverviewListItem,
  OverviewListMain,
  OverviewListTail,
  SectionHeader,
} from './dashboard-components.js';

function formatIndexBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatPrecisionRate(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function trustLevelTone(level: TrustLevel): string {
  if (level === 'L2' || level === 'L3') return 'is-ok';
  if (level === 'L1') return 'is-accent';
  return '';
}

function lintStatusTone(status: CognitionTelemetryLintStatus): string {
  if (status === 'pass') return 'is-ok';
  if (status === 'fail') return 'is-warn';
  return '';
}

function presenceModeTone(mode: CognitionPresenceMode): string {
  if (mode === 'available') return 'is-ok';
  if (mode === 'focus' || mode === 'meeting' || mode === 'creative') return 'is-accent';
  if (mode === 'away') return 'is-warn';
  return '';
}

function loopStatusTone(status: OpenLoopStatus): string {
  if (status === 'escalated') return 'is-warn';
  if (status === 'resolved') return 'is-ok';
  if (status === 'nudged' || status === 'waiting_human') return 'is-accent';
  return '';
}

export function CognitionHealthPanel({
  snapshot,
}: {
  snapshot: CognitionOverviewApiSnapshot | null;
}) {
  const tr = useT();

  if (!snapshot || (snapshot.plugins.length === 0 && snapshot.degradedPlugins.length === 0)) {
    return null;
  }

  const totalActiveLoops = snapshot.plugins.reduce((acc, item) => acc + item.health.openLoops.totalActive, 0);
  const totalOverdueLoops = snapshot.plugins.reduce((acc, item) => acc + item.health.openLoops.overdueCount, 0);
  const failedWikiCount = snapshot.plugins.filter(item => item.health.wikiHealth.lintStatus === 'fail').length;
  const totalPluginCount = snapshot.plugins.length + snapshot.degradedPlugins.length;

  return (
    <section className="overview-block resource-block cognition-health-block" data-cognition-health="">
      <SectionHeader
        title={tr('monitoring.cognition.title')}
        count={`${snapshot.plugins.length}/${totalPluginCount}`}
        hint={tr('monitoring.cognition.hint')}
      >
        <InfoTip label={tr('monitoring.cognition.infoLabel')}>
          {tr('monitoring.cognition.infoBody')}
        </InfoTip>
      </SectionHeader>
      <section className="panel cognition-health-panel">
        <div className="resource-pill-group cognition-summary-pills" data-cognition-summary="">
          <span className={`resource-pill${snapshot.plugins.length > 0 ? ' is-ok' : ''}`}>
            <span>{tr('monitoring.cognition.pluginsOnline')}</span>
            <strong>{snapshot.plugins.length}</strong>
          </span>
          <span className="resource-pill is-accent">
            <span>{tr('monitoring.cognition.activeLoops')}</span>
            <strong>{totalActiveLoops}</strong>
          </span>
          {totalOverdueLoops > 0 ? (
            <span className="resource-pill is-warn" data-cognition-overdue="">
              <span>{tr('monitoring.cognition.overdueLoops')}</span>
              <strong>{totalOverdueLoops}</strong>
            </span>
          ) : null}
          {failedWikiCount > 0 ? (
            <span className="resource-pill is-warn" data-cognition-wiki-failed="">
              <span>{tr('monitoring.cognition.wikiLintFailed')}</span>
              <strong>{failedWikiCount}</strong>
            </span>
          ) : null}
          {snapshot.degradedPlugins.length > 0 ? (
            <span className="resource-pill is-warn">
              <span>{tr('monitoring.cognition.pluginsDegraded')}</span>
              <strong>{snapshot.degradedPlugins.length}</strong>
            </span>
          ) : null}
        </div>

        {snapshot.degradedPlugins.length > 0 ? (
          <p className="cognition-degraded-banner" role="status" data-cognition-degraded="">
            {tr('monitoring.cognition.degradedNotice')}:{' '}
            {snapshot.degradedPlugins
              .map(entry => `${entry.displayName || entry.pluginId} (${entry.error})`)
              .join(', ')}
          </p>
        ) : null}

        {snapshot.plugins.length > 0 ? (
          <div className="cognition-plugin-cards">
            {snapshot.plugins.map(({ pluginId, displayName, health }) => {
              const label = displayName || pluginId;
              const { openLoops, wikiHealth, shadowMetrics, presence, observationStream } = health;
              const budgetExhausted = shadowMetrics.dailyBudgetLimit > 0
                && shadowMetrics.dailyBudgetUsed >= shadowMetrics.dailyBudgetLimit;
              return (
                <article className="cognition-plugin-card" key={pluginId} data-cognition-plugin={pluginId}>
                  <header className="cognition-plugin-head">
                    <div className="cognition-plugin-title">
                      <strong>{label}</strong>
                      {displayName && displayName !== pluginId ? <span>{pluginId}</span> : null}
                    </div>
                    <div className="resource-pill-group">
                      <span
                        className={`resource-pill ${trustLevelTone(health.trustLevel)}`.trim()}
                        data-cognition-trust={health.trustLevel}
                      >
                        <span>{tr('monitoring.cognition.trustLevel')}</span>
                        <strong>{health.trustLevel}</strong>
                      </span>
                      {presence ? (
                        <>
                          <span
                            className={`resource-pill ${presenceModeTone(presence.mode)}`.trim()}
                            data-cognition-presence={presence.mode}
                          >
                            <span>{tr('monitoring.cognition.presence')}</span>
                            <strong>{tr(`monitoring.cognition.presenceMode.${presence.mode}`)}</strong>
                          </span>
                          {presence.deferringNudges ? (
                            <span className="resource-pill is-warn" data-cognition-deferring="">
                              <span>{tr('monitoring.cognition.deferringNudges')}</span>
                              {presence.deferredCount !== undefined ? (
                                <strong>{presence.deferredCount}</strong>
                              ) : null}
                            </span>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </header>

                  <div className="cognition-metrics-grid">
                    <section className="metric-card cognition-metric-card" data-cognition-open-loops="">
                      <span>{tr('monitoring.cognition.openLoops')}</span>
                      <strong>
                        {openLoops.totalActive}
                        {openLoops.overdueCount > 0 ? (
                          <span className="resource-pill is-warn cognition-inline-pill">
                            <span>{tr('monitoring.cognition.overdueLoops')}</span>
                            <strong>{openLoops.overdueCount}</strong>
                          </span>
                        ) : null}
                      </strong>
                      <small>
                        {tr('monitoring.cognition.loopStatus.watching')} {openLoops.byStatus.watching}
                        {' · '}
                        {tr('monitoring.cognition.loopStatus.nudged')} {openLoops.byStatus.nudged}
                        {' · '}
                        {tr('monitoring.cognition.loopStatus.waiting_human')} {openLoops.byStatus.waiting_human}
                        {' · '}
                        {tr('monitoring.cognition.loopStatus.escalated')} {openLoops.byStatus.escalated}
                      </small>
                    </section>

                    <section className="metric-card cognition-metric-card" data-cognition-wiki-health="">
                      <span>{tr('monitoring.cognition.wikiHealth')}</span>
                      <strong>
                        <span className={`resource-pill ${lintStatusTone(wikiHealth.lintStatus)}`.trim()}>
                          <strong>{tr(`monitoring.cognition.lintStatus.${wikiHealth.lintStatus}`)}</strong>
                        </span>
                        {wikiHealth.lintErrorCount > 0 ? (
                          <span className="resource-pill is-warn cognition-inline-pill">
                            <span>{tr('monitoring.cognition.lintErrors')}</span>
                            <strong>{wikiHealth.lintErrorCount}</strong>
                          </span>
                        ) : null}
                      </strong>
                      <small>
                        {tr('monitoring.cognition.indexSize')} {tr('monitoring.cognition.indexLines', { count: wikiHealth.indexLines })}
                        {' · '}
                        {formatIndexBytes(wikiHealth.indexBytes)}
                        {' · '}
                        {tr('monitoring.cognition.pendingInbox')} {wikiHealth.pendingInboxNotes}
                        {wikiHealth.revision ? ` · ${tr('monitoring.cognition.revision')} ${wikiHealth.revision}` : ''}
                        {wikiHealth.lastCompiledAt ? ` · ${tr('monitoring.cognition.lastCompiled')} ${wikiHealth.lastCompiledAt}` : ''}
                      </small>
                    </section>

                    <section className="metric-card cognition-metric-card" data-cognition-shadow-metrics="">
                      <span>{tr('monitoring.cognition.shadowMetrics')}</span>
                      <strong>
                        {formatPrecisionRate(shadowMetrics.precisionRate)}
                        <span className={`resource-pill${budgetExhausted ? ' is-warn' : ' is-accent'} cognition-inline-pill`}>
                          <span>{tr('monitoring.cognition.dailyBudget')}</span>
                          <strong>{shadowMetrics.dailyBudgetUsed}/{shadowMetrics.dailyBudgetLimit}</strong>
                        </span>
                      </strong>
                      <small>
                        {tr('monitoring.cognition.precision')} · {tr('monitoring.cognition.windowDays', { days: shadowMetrics.windowDays })}
                        {shadowMetrics.quietDayFalseNudges !== undefined
                          ? ` · ${tr('monitoring.cognition.quietDayFalseNudges')} ${shadowMetrics.quietDayFalseNudges}`
                          : ''}
                      </small>
                    </section>

                    {observationStream ? (
                      <section className="metric-card cognition-metric-card" data-cognition-observation-stream="">
                        <span>{tr('monitoring.cognition.observationStream')}</span>
                        <strong>
                          {observationStream.eventsIngested}
                          {observationStream.droppedReported > 0 ? (
                            <span className="resource-pill is-warn cognition-inline-pill">
                              <span>{tr('monitoring.cognition.droppedReported')}</span>
                              <strong>{observationStream.droppedReported}</strong>
                            </span>
                          ) : null}
                        </strong>
                        <small>
                          {tr('monitoring.cognition.eventsIngested')} {observationStream.eventsIngested}
                          {' · '}
                          {tr('monitoring.cognition.eventsDeduplicated')} {observationStream.eventsDeduplicated}
                          {' · '}
                          {tr('monitoring.cognition.droppedReported')} {observationStream.droppedReported}
                          {observationStream.lastDeliveryAt
                            ? ` · ${tr('monitoring.cognition.lastDelivery')} ${observationStream.lastDeliveryAt}`
                            : ''}
                        </small>
                      </section>
                    ) : null}
                  </div>

                  {openLoops.topItems.length > 0 ? (
                    <div className="resource-list-shell cognition-top-loops" data-cognition-top-loops="">
                      <p className="muted cognition-top-loops-title">{tr('monitoring.cognition.topLoopsTitle')}</p>
                      <OverviewList className="resource-runtime-list cognition-top-loops-list">
                        {openLoops.topItems.map((item, idx) => (
                          <OverviewListItem
                            className="resource-list-item cognition-top-loop-item"
                            key={`${item.loopId}:${idx}`}
                          >
                            <OverviewListMain>
                              <strong title={item.title}>{item.title}</strong>
                              <span>
                                {item.loopId}
                                {' · '}
                                {tr(`monitoring.cognition.loopKind.${item.kind}`)}
                                {item.dueAt ? ` · ${tr('monitoring.cognition.dueAt')} ${item.dueAt}` : ''}
                              </span>
                            </OverviewListMain>
                            <OverviewListTail>
                              <span className={`resource-pill ${loopStatusTone(item.status)}`.trim()}>
                                <strong>{tr(`monitoring.cognition.loopStatus.${item.status}`)}</strong>
                              </span>
                            </OverviewListTail>
                          </OverviewListItem>
                        ))}
                      </OverviewList>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : null}

        <p className="muted cognition-metrics-hint" data-cognition-metrics-hint="">
          {tr('monitoring.cognition.metricsHint')}
        </p>
      </section>
    </section>
  );
}
