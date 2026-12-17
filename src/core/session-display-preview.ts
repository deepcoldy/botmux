import type { Session } from '../types.js';
import type { DaemonSession } from './types.js';
import { currentCliAutoTitle } from './cli-auto-title.js';
import { dashboardEventBus } from './dashboard-events.js';
import { buildSessionMessagePreview, hasDedicatedTitle } from './session-message-preview.js';
import { canFollowSessionTask, type SessionDisplayFields } from './session-display-title.js';

/** Private display fields shared by live, restored and closed snapshots.
 *  Anonymous REST and SSE projections omit preview-prefixed fields. */
export function sessionDisplayPreview(s: Session, ds?: DaemonSession) {
  return {
    previewCliTitle: sessionCliTitlePreview(s, ds),
    previewFixedTitle: hasDedicatedTitle(s) || undefined,
    previewTaskSince: s.dashboardTaskSinceMs,
    nativeSessionTitleUserDefined: s.nativeSessionTitleUserDefined,
    previewRuntime: sessionRuntimePreview(s, ds),
  };
}

function sessionCliTitlePreview(s: Session, ds?: DaemonSession): string | null {
  if (!canFollowSessionTask(s) || hasDedicatedTitle(s) || s.adoptedFrom || ds?.adoptedFrom || s.pendingSharedResumeImport) return null;
  return currentCliAutoTitle(s) ?? null;
}

/** Preserve the distinction between what a worker actually reported and
 *  the session's last launch. Never splice another model's effort into it. */
function sessionRuntimePreview(s: Session, ds?: DaemonSession): SessionDisplayFields['previewRuntime'] {
  if (ds?.activeModel && !ds.statuslineActiveModelStale && !ds.activeModelFromSeed) {
    return { model: ds.activeModel, reasoningEffort: ds.activeReasoningEffort, source: 'observed' };
  }
  if (s.adoptedFrom || ds?.adoptedFrom || s.pendingSharedResumeImport) return null;
  const observed = s.dispatchLaunchSpec?.effectiveRuntime;
  if (observed && !ds?.statuslineActiveModelStale && observed.workerGeneration === (ds?.workerGeneration ?? s.workerGeneration)) {
    return { model: observed.model, reasoningEffort: observed.reasoningEffort, source: 'observed' };
  }
  const { model, reasoningEffort } = ds?.initConfig ?? s;
  return model || reasoningEffort ? { model, reasoningEffort, source: 'saved' } : null;
}

// Card refreshes also run for unrelated changes (e.g. usage). Only publish
// when the model or effort actually changes, even for bots with cards off.
const lastRuntimePreview = new WeakMap<DaemonSession, {
  generation: DaemonSession['workerGeneration'];
  runtime: ReturnType<typeof sessionRuntimePreview>;
}>();
export function publishSessionRuntimePreview(ds: DaemonSession): void {
  if (ds.session.status === 'closed') return;
  const next = sessionRuntimePreview(ds.session, ds);
  const last = lastRuntimePreview.get(ds);
  const prev = last?.runtime;
  if (last && last.generation === ds.workerGeneration && prev?.model === next?.model
    && prev?.reasoningEffort === next?.reasoningEffort && prev?.source === next?.source) return;
  lastRuntimePreview.set(ds, { generation: ds.workerGeneration, runtime: next });
  dashboardEventBus.publish({ type: 'session.update', body: {
    sessionId: ds.session.sessionId, patch: { previewRuntime: next },
  } });
}

export function publishSessionCliTitlePreview(ds: DaemonSession): void {
  if (ds.session.status === 'closed') return;
  const previewTaskSince = ds.session.dashboardTaskSinceMs;
  dashboardEventBus.publish({ type: 'session.update', body: {
    sessionId: ds.session.sessionId,
    patch: {
      previewCliTitle: sessionCliTitlePreview(ds.session, ds),
      // A new native session invalidates queued requests even without a new IM turn.
      ...(previewTaskSince ? { previewTaskSince, previewTaskTitle: buildSessionMessagePreview(ds.session).previewTaskTitle } : {}),
    },
  } });
}
