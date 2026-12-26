import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SectionHeader } from './dashboard-components.js';
import { confirm } from './confirm-modal.js';
import { useT } from './react-hooks.js';
import { ui } from './ui.js';
import { cancelV3Run, fetchV3RunDetail, fetchV3Runs } from './v3-api.js';
import {
  V3_ATTEMPT_OUTCOME_LABEL,
  V3_DECISION_LABEL,
  V3_DISPLAY_LABEL,
  V3_DISPLAY_LEGEND,
  V3_DISPLAY_STATUS,
  V3_GRAPH,
  V3_NODE_LABEL,
  V3_POLL_MS,
  buildGraphLayout,
  buildRoundMiniDagLayout,
  formatV3Duration,
  graphNodes,
  isTerminalRunStatus,
  loopBudget,
  loopInstances,
  loopRounds,
  nodeBotLine,
  nodeBoxBotLine,
  nodeInMainTopic,
  nodeElapsedMs,
  workflowNodeCountKey,
  nodeStatusLine,
  nodeWaitingMs,
  resolveLoopTerminalNode,
  trunc,
  v3RunIdFromHash,
  nodeBoxHeading,
  nodeRevisionBadge,
  V3_NODE_HEADING,
  V3_REVISION_ROLE_LABEL,
  V3_REVISION_STATE_LABEL,
  V3_INTERVENTION_LABEL,
  V3_INTERVENTION_ROLE_LABEL,
  V3_CHECKPOINT_LABEL,
} from './v3-model.js';
import { nodeTerminalSignature, renderNodeTerminal } from './v3-terminal.js';
import { NewWorkflowEntry, WorkflowDraftPage, WorkflowDraftsSection, WorkflowNewPage, useWorkflowSwitches } from './workflow-draft-page.js';
import { parseWorkflowsRoute, workflowEntryMode } from './workflow-draft-model.js';
import { SaveTemplateDialog, WorkflowLibraryEntry, WorkflowLibraryPage, WorkflowTemplatePage } from './workflow-library-page.js';
import { fetchOrchestratorBots } from './workflow-draft-api.js';
import { CopyWorkflowButton, CopyWorkflowDialog } from './workflow-copy.js';
import type { RunNodeView, RunSummary, RunView } from '../../workflows/v3/ops-projection.js';

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

function useV3RunsList(): RunSummary[] {
  const [runs, setRuns] = useState<RunSummary[]>([]);

  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;

    const schedule = () => {
      timer = window.setTimeout(() => { void poll(); }, V3_POLL_MS);
    };

    async function poll(): Promise<void> {
      if (disposed) return;
      if (!isDocumentHidden()) {
        try {
          const next = await fetchV3Runs();
          if (!disposed) setRuns(next);
        } catch {
          /* transient fetch error; next tick retries */
        }
      }
      if (!disposed) schedule();
    }

    void poll();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  return runs;
}

interface DetailPollState {
  view: RunView | null;
  statusText: string;
}

function useV3RunDetail(runId: string): DetailPollState {
  const [view, setView] = useState<RunView | null>(null);
  const [statusText, setStatusText] = useState('');

  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;

    const schedule = () => {
      timer = window.setTimeout(() => { void poll(); }, V3_POLL_MS);
    };

    async function poll(): Promise<void> {
      if (disposed) return;
      let stop = false;
      if (!isDocumentHidden()) {
        try {
          const result = await fetchV3RunDetail(runId);
          if (disposed) return;
          if (!result.ok) {
            setStatusText(result.status === 404 ? 'not found' : `HTTP ${result.status}`);
          } else {
            setView(result.view);
            setStatusText(result.view.runStatus);
            stop = isTerminalRunStatus(result.view.runStatus);
          }
        } catch {
          /* transient fetch error; next tick retries */
        }
      }
      if (!disposed && !stop) schedule();
    }

    void poll();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [runId]);

  return { view, statusText };
}

function V3ListPage(): React.JSX.Element {
  const tr = useT();
  const runs = useV3RunsList();
  // Dashboard orchestration (design 2026-11-03 §4.1, §4.6): no new entry at
  // all while the workflow switch is off (or not known yet).
  const entryMode = workflowEntryMode(useWorkflowSwitches());
  const headingActions = (
    <div className="page-heading-actions v3r-run-toolbar">
      <span className="v3r-run-count">{runs.length}</span>
      {entryMode === 'ready' ? <WorkflowLibraryEntry /> : null}
      {entryMode !== 'hidden' ? <NewWorkflowEntry mode={entryMode} /> : null}
    </div>
  );

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">{tr('nav.workflows')}</p>
          <h1>{tr('nav.workflows')}</h1>
        </div>
        {headingActions}
      </div>
      <section className="overview-block v3r-runs-section">
        <div className="v3r-run-list">
          {runs.length ? runs.map((run) => (
            <a key={run.runId} className="v3r-run-card" href={`#/workflows/${encodeURIComponent(run.runId)}`}>
              <span className="v3r-run-main">
                <code className="v3r-runid">{run.runId}</code>
                <small>{tr(workflowNodeCountKey(run.nodeCount, 'workflow.v3m.nodeCount'), { n: run.nodeCount })}</small>
              </span>
              <span className={`v3r-pill rs-${run.runStatus}`}>{run.runStatus}</span>
            </a>
          )) : (
            <div className="empty v3r-empty">
              {tr('workflow.v3m.noRuns.before')}<code>/workflow new</code>{tr('workflow.v3m.noRuns.after')}
            </div>
          )}
        </div>
      </section>
      {entryMode === 'ready' ? <WorkflowDraftsSection /> : null}
    </>
  );
}

function V3DetailPage(props: { runId: string }): React.JSX.Element {
  const tr = useT();
  const { view, statusText } = useV3RunDetail(props.runId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [instanceId, setInstanceId] = useState<string | null>(null);
  const [instancePinned, setInstancePinned] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelSubmitted, setCancelSubmitted] = useState(false);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);
  // 「保存为模板」(D5): only with Dashboard orchestration on, on a finished run.
  const entryMode = workflowEntryMode(useWorkflowSwitches());
  const [saving, setSaving] = useState(false);
  const [copying, setCopying] = useState(false);
  const [botNames, setBotNames] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    if (!saving || botNames.size) return;
    void fetchOrchestratorBots().then((result) => {
      if (result.ok) setBotNames(new Map(result.bots.map((bot) => [bot.larkAppId, bot.name])));
    });
  }, [botNames.size, saving]);

  useEffect(() => {
    setSaving(false);
    setCopying(false);
    setSelectedId(null);
    setInstanceId(null);
    setInstancePinned(false);
    setCancelBusy(false);
    setCancelSubmitted(false);
    setCancelNotice(null);
  }, [props.runId]);

  useEffect(() => {
    if (view?.runStatus === 'cancelling') {
      setCancelSubmitted(true);
      setCancelNotice(tr('workflow.v3.cancelPending'));
    } else if (view?.runStatus === 'cancelled') {
      setCancelSubmitted(false);
      setCancelNotice(tr('workflow.v3.cancelled'));
    } else if (isTerminalRunStatus(view?.runStatus)) {
      setCancelSubmitted(false);
    }
  }, [tr, view?.runStatus]);

  useEffect(() => {
    if (!view) return;
    setSelectedId((current) => {
      if (current && view.nodes.some((node) => node.id === current)) return current;
      return graphNodes(view)[0]?.id ?? view.nodes[0]?.id ?? null;
    });
  }, [view]);

  const selectNode = useCallback((id: string) => {
    setSelectedId(id);
    setInstanceId(null);
    setInstancePinned(false);
  }, []);

  const selectInstance = useCallback((id: string) => {
    setInstanceId(id);
    setInstancePinned(true);
  }, []);

  const selectedNode = view?.nodes.find((node) => node.id === selectedId) ?? null;
  const statusClass = view ? `v3r-pill rs-${view.runStatus}` : 'v3r-pill';
  const terminal = isTerminalRunStatus(view?.runStatus);
  const cancelling = cancelBusy || cancelSubmitted || view?.runStatus === 'cancelling';
  const visibleNodeCount = view?.nodes.filter((node) => node.pendingChange !== 'add').length ?? 0;

  const cancelRun = useCallback(async () => {
    if (!view || terminal || cancelling) return;
    if (!await confirm({ title: tr('workflow.v3m.cancelTitle'), message: tr('workflow.v3.cancelConfirm', { runId: props.runId }), danger: true })) return;
    setCancelBusy(true);
    setCancelNotice(null);
    try {
      const result = await cancelV3Run(props.runId);
      if (!result.ok) {
        setCancelNotice(result.status === 401
          ? tr('workflow.v3.cancelAuthRequired')
          : tr('workflow.v3.cancelFailed', { error: result.error }));
        return;
      }
      setCancelNotice(
        result.runStatus === 'cancelled'
          ? tr('workflow.v3.cancelled')
          : result.alreadyTerminal
            ? tr('workflow.v3.cancelAlreadyTerminal')
            : tr('workflow.v3.cancelPending'),
      );
      setCancelSubmitted(result.runStatus !== 'cancelled' && result.alreadyTerminal !== true);
    } catch {
      setCancelNotice(tr('workflow.v3.cancelFailed', { error: 'network_error' }));
    } finally {
      setCancelBusy(false);
    }
  }, [cancelling, props.runId, terminal, tr, view]);

  return (
    <>
      <div className="page-heading v3r-detail-heading">
        <div className="v3r-title-row">
          <p className="eyebrow">{tr('nav.workflows')}</p>
          <a href="#/workflows" className="btn-link v3r-back-link">← {tr('nav.workflows')}</a>
          <h1>{props.runId}</h1>
          <span className={`${statusClass} v3r-run-status-pill`}>{statusText}</span>
        </div>
        <div className="page-heading-actions">
          {entryMode === 'ready' && ui.authed && terminal && !saving ? (
            <button type="button" onClick={() => setSaving(true)}>{tr('workflow.library.saveFromRun')}</button>
          ) : null}
          {/* 「复制为新工作流」(D6): any run, finished or not. */}
          {entryMode === 'ready' && ui.authed ? <CopyWorkflowButton active={copying} onOpen={() => setCopying(true)} /> : null}
          <V3CancelButton
            runStatus={view?.runStatus}
            busy={cancelBusy || cancelSubmitted}
            onCancel={() => { void cancelRun(); }}
          />
        </div>
      </div>
      {cancelNotice ? (
        <div className={`v3r-cancel-notice${view?.runStatus === 'cancelled' ? ' done' : ''}`} role="status">
          {cancelNotice}
        </div>
      ) : null}
      {saving ? <SaveTemplateDialog source={{ kind: 'run', runId: props.runId }} botNames={botNames} onClose={() => setSaving(false)} /> : null}
      {copying && entryMode === 'ready' ? <CopyWorkflowDialog source={{ kind: 'run', runId: props.runId }} onClose={() => setCopying(false)} /> : null}
      <div className="v3r-wrap">
        <section className="overview-block v3r-graph-section">
          <SectionHeader
            title={tr('workflow.v3m.topology')}
            hint={view
              ? `${tr(workflowNodeCountKey(visibleNodeCount, 'workflow.v3m.nodes'), { n: visibleNodeCount })}${view.revision ? ` · ${tr('workflow.v3m.version', { n: view.revision.current })}` : ''}`
              : statusText}
          />
          <div className="v3r-graph-card">
            <DagGraph view={view} selectedId={selectedId} onSelect={selectNode} />
            <V3Legend />
          </div>
          {view?.revision ? <RevisionHistory revision={view.revision} /> : null}
        </section>
        <section className="overview-block v3r-node-section">
          <SectionHeader
            title={tr('workflow.v3m.nodeDetail')}
            hint={selectedNode ? (
              <span className={`v3r-pill v3r-node-status-pill st-${selectedNode.status} ds-${V3_DISPLAY_STATUS[selectedNode.status]}`}>
                <i className="dot" />
                {V3_DISPLAY_LABEL[V3_DISPLAY_STATUS[selectedNode.status]]}
                {V3_DISPLAY_STATUS[selectedNode.status] === 'needsHuman' ? `${tr('workflow.v3m.paren', { text: V3_NODE_LABEL[selectedNode.status] })}` : ''}
              </span>
            ) : tr('workflow.v3m.pickNode')}
          />
          <NodePanel
            runId={props.runId}
            view={view}
            node={selectedNode}
            instanceId={instanceId}
            instancePinned={instancePinned}
            onInstanceSelect={selectInstance}
          />
        </section>
      </div>
    </>
  );
}

export function V3CancelButton(props: {
  runStatus: RunView['runStatus'] | undefined;
  busy: boolean;
  onCancel: () => void;
}): React.JSX.Element | null {
  const tr = useT();
  if (!ui.authed) return null;
  const terminal = isTerminalRunStatus(props.runStatus);
  const cancelling = props.busy || props.runStatus === 'cancelling';
  return (
    <button
      type="button"
      className="danger v3r-cancel-button"
      disabled={!props.runStatus || terminal || cancelling}
      title={terminal ? tr('workflow.v3.cancelTerminal') : tr('workflow.v3.cancelTitle')}
      onClick={props.onCancel}
    >
      {cancelling
        ? tr('workflow.v3.cancelling')
        : terminal
          ? tr('workflow.v3.cancelTerminal')
          : tr('workflow.v3.cancel')}
    </button>
  );
}

export function V3Legend(): React.JSX.Element {
  const tr = useT();
  return (
    <div className="v3r-legend">
      {V3_DISPLAY_LEGEND.map((status) => (
        <span key={status} className={`lg ds-${status}`}>{V3_DISPLAY_LABEL[status]}</span>
      ))}
      <span className="lg lg-loop">⟳ {tr('workflow.v3m.loopContainer')}</span>
    </div>
  );
}

/** The run-detail flow graph. Also the draft page's (design 2026-11-03
 *  workflow-dashboard-orchestration §4.4): `statusLineOf` replaces the third
 *  row, `interactive` makes boxes keyboard-focusable buttons. */
export function DagGraph(props: {
  view: RunView | null;
  selectedId: string | null;
  onSelect: (nodeId: string) => void;
  statusLineOf?: (node: RunNodeView) => string;
  interactive?: boolean;
  nodeLabelOf?: (node: RunNodeView) => string;
}): React.JSX.Element {
  const layout = useMemo(() => props.view ? buildGraphLayout(props.view) : null, [props.view]);
  const topologyKey = layout
    ? `${layout.width}:${layout.height}:${layout.nodes.map(box => box.node.id).join('\u0000')}`
    : '';
  const graphRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const graph = graphRef.current;
    if (!graph || !topologyKey) return undefined;

    let frame = 0;
    const centerGraph = () => {
      frame = 0;
      graph.scrollLeft = Math.max(0, (graph.scrollWidth - graph.clientWidth) / 2);
      graph.scrollTop = Math.max(0, (graph.scrollHeight - graph.clientHeight) / 2);
    };
    const scheduleCenter = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(centerGraph);
    };

    scheduleCenter();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleCenter);
    observer?.observe(graph);
    const stage = graph.querySelector('.v3r-graph-stage');
    if (stage) observer?.observe(stage);

    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [topologyKey]);

  return (
    <div id="v3-graph" className="v3r-graph" ref={graphRef}>
      {layout ? (
        <div className="v3r-graph-stage">
          <svg width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`}>
            <defs>
              <marker id="v3arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" fill="var(--faint, #8b98aa)" />
              </marker>
            </defs>
            {layout.edges.map((edge) => (
              <path
                key={`${edge.fromId}->${edge.toId}`}
                className={`v3r-edge${edge.live ? ' live' : ''}${edge.pending ? ' pending' : ''}`}
                d={`M${edge.x1},${edge.y1} C${edge.mx},${edge.y1} ${edge.mx},${edge.y2} ${edge.x2},${edge.y2}`}
                markerEnd="url(#v3arrow)"
              />
            ))}
            {layout.nodes.map((box) => (
              <DagNode
                key={box.node.id}
                box={box}
                generatedAt={props.view?.generatedAt}
                selected={box.node.id === props.selectedId}
                onSelect={props.onSelect}
                {...(props.statusLineOf ? { statusLine: props.statusLineOf(box.node) } : {})}
                {...(props.interactive ? { ariaLabel: props.nodeLabelOf?.(box.node) ?? box.node.id } : {})}
              />
            ))}
          </svg>
        </div>
      ) : null}
    </div>
  );
}

export function DagNode(props: {
  box: ReturnType<typeof buildGraphLayout>['nodes'][number];
  generatedAt: number | undefined;
  selected: boolean;
  onSelect: (nodeId: string) => void;
  /** Third row override (draft flow graph). */
  statusLine?: string;
  /** Set: the box is a focusable button with this accessible name. */
  ariaLabel?: string;
}): React.JSX.Element {
  useT(); // re-render on locale change: status / bot lines resolve labels at call time
  const { box, selected } = props;
  const node = box.node;
  if (node.isLoop) {
    return <LoopGraphNode box={box} generatedAt={props.generatedAt} selected={selected} onSelect={props.onSelect} statusLine={props.statusLine} ariaLabel={props.ariaLabel} />;
  }
  const botLine = nodeBoxBotLine(node);
  const fit = boxTextFit(box.width);
  const heading = nodeBoxHeading(node, box.width, fit(22));
  return (
    <g
      className={`v3r-node st-${node.status} ds-${V3_DISPLAY_STATUS[node.status]}${selected ? ' sel' : ''}${node.pendingChange ? ` pending pending-${node.pendingChange}` : ''}${node.revisionMark ? ` rev-${node.revisionMark}` : ''}`}
      data-node={node.id}
      onClick={() => props.onSelect(node.id)}
      {...nodeButtonProps(props.ariaLabel, selected, () => props.onSelect(node.id))}
    >
      {heading.badgeTitle ? <title>{heading.badgeTitle}</title> : null}
      <rect className="v3r-box" x={box.x} y={box.y} width={box.width} height={V3_GRAPH.plainHeight} rx="10" />
      <text className="v3r-nid" x={box.x + V3_NODE_HEADING.inset} y={box.y + 20}>{trunc(node.id, heading.idChars)}</text>
      {heading.badge ? (
        <text className="v3r-nrev" x={box.x + box.width - V3_NODE_HEADING.badgeInset} y={box.y + 20} textAnchor="end">{heading.badge}</text>
      ) : null}
      <text className={`v3r-nbot${botLine ? '' : ' empty'}`} x={box.x + 14} y={box.y + 38}>
        {botLine ? trunc(botLine, fit(24)) : '—'}
      </text>
      <text className="v3r-nstatus" x={box.x + 14} y={box.y + 55}>
        {trunc(props.statusLine ?? nodeStatusLine(node, props.generatedAt), fit(22))}
      </text>
    </g>
  );
}

/** Keyboard affordance of a graph box (draft page only; run detail keeps its markup). */
function nodeButtonProps(ariaLabel: string | undefined, selected: boolean, activate: () => void): React.SVGProps<SVGGElement> {
  if (ariaLabel === undefined) return {};
  return {
    role: 'button',
    tabIndex: 0,
    'aria-label': ariaLabel,
    'aria-pressed': selected,
    onKeyDown: (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      activate();
    },
  };
}

/** Truncation budget for a box narrower than the standard width (the sidebar's
 *  vertical layout); the standard box keeps its historical budgets. */
function boxTextFit(width: number): (chars: number) => number {
  return (chars) => (width >= V3_GRAPH.nodeWidth ? chars : Math.max(8, Math.floor(chars * width / V3_GRAPH.nodeWidth)));
}

function LoopGraphNode(props: {
  box: ReturnType<typeof buildGraphLayout>['nodes'][number];
  generatedAt: number | undefined;
  selected: boolean;
  onSelect: (nodeId: string) => void;
  statusLine?: string;
  ariaLabel?: string;
}): React.JSX.Element {
  const tr = useT();
  const { box, selected } = props;
  const node = box.node;
  const ls = node.loopState;
  const budget = loopBudget(node);
  const label = V3_DISPLAY_LABEL[V3_DISPLAY_STATUS[node.status]];
  const elapsed = props.generatedAt !== undefined ? nodeElapsedMs(node, props.generatedAt) : undefined;
  const statusLine = props.statusLine ?? [
    label,
    ls ? tr('workflow.v3m.loopRound', { n: `${ls.iteration}${budget !== undefined ? `/${budget}` : ''}` }) : 'loop',
    ...(elapsed !== undefined ? [formatV3Duration(elapsed)] : []),
  ].join(' · ');
  const maxIterations = ls?.maxIterations;

  return (
    <g
      className={`v3r-node v3r-loopnode st-${node.status} ds-${V3_DISPLAY_STATUS[node.status]}${selected ? ' sel' : ''}`}
      data-node={node.id}
      onClick={() => props.onSelect(node.id)}
      {...nodeButtonProps(props.ariaLabel, selected, () => props.onSelect(node.id))}
    >
      <rect className="v3r-cap" x={box.x - 4} y={box.y - 4} width={box.width + 8} height={V3_GRAPH.loopHeight + 8} rx="14" />
      <rect className="v3r-box" x={box.x} y={box.y} width={box.width} height={V3_GRAPH.loopHeight} rx="10" />
      <text className="v3r-spin" x={box.x + 14} y={box.y + 21}>⟳</text>
      <text className="v3r-nid" x={box.x + 30} y={box.y + 21}>{trunc(node.id, boxTextFit(box.width)(20))}</text>
      <text className="v3r-nstatus" x={box.x + 14} y={box.y + 39}>{statusLine}</text>
      {ls && budget !== undefined && budget <= V3_GRAPH.maxDots ? (
        <LoopBudgetDots node={node} x={box.x} y={box.y} budget={budget} maxIterations={maxIterations} />
      ) : null}
    </g>
  );
}

function LoopBudgetDots(props: {
  node: RunNodeView;
  x: number;
  y: number;
  budget: number;
  maxIterations: number | undefined;
}): React.JSX.Element {
  const ls = props.node.loopState!;
  const cy = props.y + V3_GRAPH.loopHeight - 13;
  const dots = Array.from({ length: props.budget }, (_, idx) => idx + 1);

  return (
    <>
      {dots.map((k) => {
        const cls = k < ls.iteration
          ? 'v3r-dot done'
          : k === ls.iteration
            ? `v3r-dot cur${props.node.status === 'running' ? ' live' : ''}`
            : 'v3r-dot todo';
        const grant = props.maxIterations !== undefined && k > props.maxIterations ? ' grant' : '';
        return <circle key={k} className={`${cls}${grant}`} cx={props.x + 14 + (k - 1) * 15} cy={cy} r="3.6" />;
      })}
      {ls.lastDecision === 'exit' ? (
        <text className="v3r-dots-verdict ok" x={props.x + 14 + props.budget * 15 + 4} y={cy + 4}>✓</text>
      ) : null}
      {ls.lastDecision === 'exhausted' && props.node.status === 'blocked' ? (
        <text className="v3r-dots-verdict warn" x={props.x + 14 + props.budget * 15 + 4} y={cy + 4}>⚠</text>
      ) : null}
    </>
  );
}

function NodePanel(props: {
  runId: string;
  view: RunView | null;
  node: RunNodeView | null;
  instanceId: string | null;
  instancePinned: boolean;
  onInstanceSelect: (nodeId: string) => void;
}): React.JSX.Element {
  const tr = useT();
  const node = props.node;
  const instances = useMemo(
    () => node?.isLoop ? loopInstances(props.view, node.id) : [],
    [node, props.view],
  );
  const termNode = node?.isLoop
    ? resolveLoopTerminalNode(instances, props.instanceId, props.instancePinned)
    : node;
  const activeInstanceId = node?.isLoop ? termNode?.id ?? null : null;

  if (!node) {
    return (
      <div id="v3-node-panel" className="v3r-panel">
        <p className="muted">{tr('workflow.v3m.pickNodeHint')}</p>
      </div>
    );
  }

  return (
    <div id="v3-node-panel" className="v3r-panel">
      <div id="v3-node-meta">
        {nodeRevisionBadge(node) ? (
          <p className="v3r-rev-note">{tr('workflow.v3m.revNote')}{nodeRevisionBadge(node)}</p>
        ) : null}
        {node.goal ? <p className="v3r-goal">{node.goal}</p> : null}
        <NodeExecution node={node} generatedAt={props.view?.generatedAt} />
        {nodeInMainTopic(node) ? (
          // §5.5: no stable link to a single message — say when and what to
          // look for in the main topic.
          <p className="v3r-exec-row">
            <span>{tr('workflow.v3m.landing')}</span>{tr('workflow.v3m.mainTopic')}
            {node.handoff?.at !== undefined ? ` · ${tr('workflow.v3m.handoffAt', { time: formatClock(node.handoff.at) })}` : tr('workflow.v3m.notHandedOff')}
            {node.handoff?.queued ? ` · ${tr('workflow.v3m.queuedDetail')}` : ''}
            {node.handoff?.title ? ` · ${tr('workflow.v3m.findInTopic', { title: node.handoff.title })}` : ''}
          </p>
        ) : null}
        {node.checkpoint ? <p className="v3r-checkpoint">{V3_CHECKPOINT_LABEL[node.checkpoint]}</p> : null}
        {node.waitingOnCheckpoint?.length ? (
          <p className="v3r-checkpoint">{tr('workflow.v3m.waitCheckpoint', { ids: node.waitingOnCheckpoint.join(tr('workflow.v3m.listSep')) })}</p>
        ) : null}
        <NodeInterventions node={node} />
        {node.depends.length ? (
          <p className="v3r-deps">
            <span>{tr('workflow.v3m.depends')}</span>
            {node.depends.map((dep) => <span key={dep} className="v3r-dep">{dep}</span>)}
          </p>
        ) : null}
        {node.errorClass ? <NodeErrorLine node={node} /> : null}
        {node.isLoop ? (
          <LoopTimeline
            runId={props.runId}
            node={node}
            instances={instances}
            activeInstanceId={activeInstanceId}
            onInstanceSelect={props.onInstanceSelect}
          />
        ) : null}
      </div>
      <div id="v3-inst-strip">
        {node.isLoop && termNode ? (
          <InstanceStrip node={termNode} auto={!props.instancePinned} />
        ) : null}
      </div>
      <TerminalSlot runId={props.runId} node={termNode} />
    </div>
  );
}

/** Revision history (design §13.7): time, who, summary, confirmed or not.
 *  Also the workflow sidebar's version panel (§11.3). */
export function RevisionHistory(props: { revision: NonNullable<RunView['revision']> }): React.JSX.Element {
  const tr = useT();
  const { revision } = props;
  return (
    <div className="v3r-revisions">
      <p className="v3r-revisions-title">
        {tr('workflow.v3m.flowVersion', { n: revision.current })}
        {revision.pending ? <span className="v3r-rev-pending"> · {tr('workflow.v3m.versionPending', { n: revision.pending.revision })}</span> : null}
        {revision.integrityError ? <span className="v3r-rev-error"> · {tr('workflow.v3m.integrityError')}</span> : null}
      </p>
      <ol className="v3r-revisions-list">
        {revision.history.map((entry) => (
          <li key={entry.revision} className={`v3r-rev-entry rev-${entry.state}`}>
            <span className="v3r-rev-num">{tr('workflow.v3m.version', { n: entry.revision })}</span>
            <span className="v3r-rev-time">{formatClock(entry.at)}</span>
            <span className="v3r-rev-by">{V3_REVISION_ROLE_LABEL[entry.by]}</span>
            <span className="v3r-rev-summary">{entry.summary}</span>
            <span className="v3r-rev-state">
              {V3_REVISION_STATE_LABEL[entry.state]}{entry.confirmed ? ` · ${tr('workflow.v3m.confirmed')}` : ''}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Who runs the node, how long it took / has been waiting, and every attempt. */
export function NodeExecution(props: { node: RunNodeView; generatedAt: number | undefined }): React.JSX.Element | null {
  const tr = useT();
  const { node, generatedAt } = props;
  const botLine = nodeBotLine(node);
  const elapsed = generatedAt !== undefined ? nodeElapsedMs(node, generatedAt) : undefined;
  const waiting = generatedAt !== undefined ? nodeWaitingMs(node, generatedAt) : undefined;
  if (!botLine && elapsed === undefined && waiting === undefined && node.attempts.length === 0) return null;
  return (
    <div className="v3r-exec">
      {botLine ? (
        <p className="v3r-exec-row"><span>{tr('workflow.v3m.exec')}</span>{botLine}{node.bot?.model ? ` · ${node.bot.model}` : ''}</p>
      ) : null}

      {elapsed !== undefined ? (
        <p className="v3r-exec-row">
          <span>{tr('workflow.v3m.elapsed')}</span>{formatV3Duration(elapsed)}{node.status === 'running' ? tr('workflow.v3m.paren', { text: tr('workflow.v3m.display.running') }) : ''}
        </p>
      ) : null}
      {waiting !== undefined ? (
        <p className="v3r-exec-row">
          <span>{tr('workflow.v3m.waitHuman')}</span>{tr('workflow.v3m.waitedFor', { duration: formatV3Duration(waiting), reason: node.status === 'gateWaiting' ? tr('workflow.v3m.waitApproval') : tr('workflow.v3m.waitBlocked') })}
        </p>
      ) : null}
      {node.attempts.length > 1 || node.attempts.some((attempt) => attempt.outcome && attempt.outcome !== 'succeeded') ? (
        <ol className="v3r-attempts">
          {node.attempts.map((attempt, index) => {
            const end = attempt.endedAt ?? (attempt.outcome === undefined ? generatedAt : undefined);
            return (
              <li key={attempt.attemptId}>
                <span className="n">{tr('workflow.v3m.attemptN', { n: index + 1 })}</span>
                <span className="t">{formatClock(attempt.startedAt)}</span>
                {end !== undefined ? <span className="d">{formatV3Duration(end - attempt.startedAt)}</span> : null}
                <span className={`o${attempt.outcome ? ` o-${attempt.outcome}` : ' o-running'}`}>
                  {attempt.outcome ? V3_ATTEMPT_OUTCOME_LABEL[attempt.outcome] ?? attempt.outcome : tr('workflow.v3m.display.running')}
                  {attempt.errorCode ? ` (${attempt.errorCode})` : ''}
                </span>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

/** Every automatic handling by the main bot and every hand-over to a
 *  person, with the reason as given (design §13.6). */
export function NodeInterventions(props: { node: RunNodeView }): React.JSX.Element | null {
  const tr = useT();
  const items = props.node.interventions ?? [];
  if (items.length === 0) return null;
  return (
    <div className="v3r-interventions">
      <p className="v3r-interventions-title">{tr('workflow.v3m.interventions')}</p>
      <ol className="v3r-interventions-list">
        {items.map((item, index) => (
          <li key={`${item.at}-${index}`} className={`v3r-intervention kind-${item.kind}`}>
            <span className="t">{formatClock(item.at)}</span>
            <span className="k">{V3_INTERVENTION_LABEL[item.kind]}</span>
            {item.kind === 'handedToHuman' && item.by !== 'mainBot' ? (
              <span className="b">{tr('workflow.v3m.paren', { text: V3_INTERVENTION_ROLE_LABEL[item.by] })}</span>
            ) : null}
            {item.reason ? <span className="r">{item.reason}</span> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function NodeErrorLine(props: { node: RunNodeView }): React.JSX.Element {
  const tr = useT();
  const node = props.node;
  return (
    <p className="v3r-err">
      {tr('workflow.v3m.reason')}{node.errorClass}{node.errorCode ? ` (${node.errorCode})` : ''}
      {node.status === 'blocked' && !node.isLoop ? (
        <> — {tr('workflow.v3m.retry.before')}<code>botmux workflow retry</code>{tr('workflow.v3m.retry.after')}</>
      ) : null}
    </p>
  );
}

function InstanceStrip(props: { node: RunNodeView; auto: boolean }): React.JSX.Element {
  const tr = useT();
  const loop = props.node.loop!;
  return (
    <div className="v3r-inst-strip">
      <span className="lbl">{tr('workflow.v3m.instanceTerminal')}</span>
      <span className="v3r-nodeid sm">{props.node.id}</span>
      <span className={`v3r-pill st-${props.node.status}`}><i className="dot" />{V3_NODE_LABEL[props.node.status]}</span>
      <span className="muted">{tr('workflow.v3m.round', { n: loop.iteration })} · {loop.bodyNodeId}{props.auto ? ` · ${tr('workflow.v3m.autoFollow')}` : ''}</span>
    </div>
  );
}

function LoopTimeline(props: {
  runId: string;
  node: RunNodeView;
  instances: RunNodeView[];
  activeInstanceId: string | null;
  onInstanceSelect: (nodeId: string) => void;
}): React.JSX.Element {
  const tr = useT();
  const ls = props.node.loopState;
  if (!ls) return <p className="muted">{tr('workflow.v3m.loopNotStarted')}</p>;

  const budget = loopBudget(props.node);
  const verdictOf = new Map(ls.decisions.map((decision) => [decision.iteration, decision.decision]));
  const rounds = loopRounds(props.instances);

  return (
    <div className="v3r-loop-sec">
      <div className="v3r-loop-meter">
        <span className="num">{tr('workflow.v3m.round.before')}<b>{ls.iteration}</b>{budget !== undefined ? <> / <b>{budget}</b></> : null}{tr('workflow.v3m.round.after')}</span>
        {ls.granted > 0 ? <span className="v3r-granted-tag">{tr('workflow.v3m.grantedExtra', { n: ls.granted })}</span> : null}
        {ls.lastDecision === 'exit' ? <span className="v3r-verdict vd-exit">✓ {tr('workflow.v3m.converged')}</span> : null}
      </div>
      <div className="v3r-rounds">
        {rounds.map((round) => {
          const verdict = verdictOf.get(round.iteration);
          const isCurrent = round.iteration === ls.iteration;
          const granted = ls.maxIterations !== undefined && round.iteration > ls.maxIterations;
          return (
            <div key={round.iteration} className={`v3r-round${isCurrent ? ' cur' : ''}${verdict ? ` vd-${verdict}` : ''}`}>
              <div className="v3r-round-head">
                <span className="rn">R{round.iteration}</span>
                {granted ? <span className="v3r-granted-tag">➕ {tr('workflow.v3m.extraRound')}</span> : null}
                {verdict ? (
                  <span className={`v3r-verdict vd-${verdict}`}>{V3_DECISION_LABEL[verdict]}</span>
                ) : isCurrent && props.node.status === 'running' ? (
                  <span className="v3r-verdict vd-live">▶ {tr('workflow.v3m.display.running')}</span>
                ) : null}
              </div>
              <RoundMiniDag
                template={ls.bodyTemplate}
                instances={round.instances}
                activeInstanceId={props.activeInstanceId}
                onInstanceSelect={props.onInstanceSelect}
              />
            </div>
          );
        })}
      </div>
      {props.node.status === 'blocked' ? (
        <div className="v3r-cta">
          ⚠ {tr('workflow.v3m.exhausted.before')}<code>botmux workflow grant {props.runId}</code>
        </div>
      ) : null}
    </div>
  );
}

function RoundMiniDag(props: {
  template: Array<{ id: string; depends: string[] }>;
  instances: RunNodeView[];
  activeInstanceId: string | null;
  onInstanceSelect: (nodeId: string) => void;
}): React.JSX.Element {
  const instanceByBodyId = useMemo(
    () => new Map(props.instances.map((instance) => [instance.loop!.bodyNodeId, instance])),
    [props.instances],
  );
  const layout = useMemo(
    () => buildRoundMiniDagLayout(props.template, instanceByBodyId),
    [props.template, instanceByBodyId],
  );

  return (
    <svg className="v3r-mini-svg" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`}>
      <defs>
        <marker id="v3arrow-mini" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="var(--faint, #8b98aa)" />
        </marker>
      </defs>
      {layout.edges.map((edge) => (
        <path
          key={`${edge.fromId}->${edge.toId}`}
          className={`v3r-edge${edge.live ? ' live' : ''}`}
          d={`M${edge.x1},${edge.y1} C${edge.mx},${edge.y1} ${edge.mx},${edge.y2} ${edge.x2},${edge.y2}`}
          markerEnd="url(#v3arrow-mini)"
        />
      ))}
      {layout.nodes.map((box) => {
        const node = box.node;
        const status = node?.status ?? 'pending';
        const selected = node?.id === props.activeInstanceId;
        return (
          <g
            key={box.templateId}
            className={`v3r-node v3r-mini st-${status}${selected ? ' sel' : ''}${node ? '' : ' ghost'}`}
            data-sel={node?.id}
            style={node ? { cursor: 'pointer' } : undefined}
            onClick={(event) => {
              if (!node) return;
              event.stopPropagation();
              props.onInstanceSelect(node.id);
            }}
          >
            <rect className="v3r-box" x={box.x} y={box.y} width={box.width} height={box.height} rx="8" />
            <circle className="v3r-mini-dot" cx={box.x + 13} cy={box.y + box.height / 2} r="3.4" />
            <text className="v3r-nid" x={box.x + 24} y={box.y + box.height / 2 + 4}>{trunc(box.templateId, 12)}</text>
          </g>
        );
      })}
    </svg>
  );
}

export function TerminalSlot(props: { runId: string; node: RunNodeView | null }): React.JSX.Element {
  useT(); // re-render on locale change so the locale-bearing signature rebuilds the panel HTML
  const ref = useRef<HTMLDivElement | null>(null);
  const renderedSignatureRef = useRef<string | null>(null);
  const signature = props.node ? `${props.runId}|${props.node.id}|${nodeTerminalSignature(props.node)}` : null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!props.node || !signature) {
      el.innerHTML = '';
      renderedSignatureRef.current = null;
      return;
    }
    if (renderedSignatureRef.current === signature) return;
    renderNodeTerminal(el, props.runId, props.node);
    renderedSignatureRef.current = signature;
  }, [props.runId, props.node, signature]);

  return <div id="v3-term-slot" className="v3r-term-slot" ref={ref} />;
}

/** The template pages exist only with Dashboard orchestration on (§10). */
function LibraryGate(props: { children: React.ReactNode }): React.JSX.Element {
  const mode = workflowEntryMode(useWorkflowSwitches());
  return mode === 'ready' ? <>{props.children}</> : <V3ListPage />;
}

export function V3RunsPage(): React.JSX.Element {
  // Route table (E13): new / drafts / library before run detail.
  const route = parseWorkflowsRoute(typeof location !== 'undefined' ? location.hash : '');
  const runId = route.kind === 'run' ? v3RunIdFromHash() : null;
  return (
    <section className="page workflows-page v3-page">
      {route.kind === 'new'
        ? <WorkflowNewPage />
        : route.kind === 'draft'
          ? <WorkflowDraftPage runId={route.runId} />
          : route.kind === 'library'
            ? <LibraryGate><WorkflowLibraryPage /></LibraryGate>
            : route.kind === 'template'
              ? <LibraryGate><WorkflowTemplatePage workflowId={route.workflowId} /></LibraryGate>
              : runId ? <V3DetailPage runId={runId} /> : <V3ListPage />}
    </section>
  );
}
