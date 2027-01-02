/**
 * Applies a session's saved Advisor choice (worker-pool setSessionClaudeAdvisor)
 * to its running Claude Code process with an in-place reload: `--resume` keeps
 * the conversation, and the respawn carries the choice
 * (services/claude-advisor-session.ts).
 *
 * Right after a pick when the session is at a settled turn boundary, otherwise
 * at its next one (an idle frame or a turn terminal), under the same lock and
 * admission as queued /fork and card command clicks, so input that was already
 * waiting runs first and a reload never cuts into a turn. Each choice gets one
 * reload: one that could not be handed to the worker, or that ended without the
 * new process carrying the choice, is not retried on every edge. The card then
 * says the next start applies it, and picking it again asks for a new reload.
 */
import { localeForBot, t } from '../i18n/index.js';
import { hasQueuedCardCommand } from './card-command-queue.js';
import { buildRestartStatusCard, restartStatusCardNotifier } from './restart-status-card.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { sessionAnchorId, type DaemonSession } from './types.js';
import { missingStartDir } from './working-dir-recovery.js';
import { hasBackgroundActivity } from './background-activity.js';
import {
  claudeAdvisorControl,
  findActiveBySessionId,
  isSessionRestartInFlight,
  liveSessionAtTurnBoundary,
  requestSessionRestart,
  storedSessionCliDisplayName,
} from './worker-pool.js';

/** A new pick, or the pending one picked again, gets its own reload. */
export function forgetClaudeAdvisorApplyAttempt(ds: DaemonSession): void {
  delete ds.claudeAdvisorReloadRequested;
}

export interface ClaudeAdvisorApplyDeps {
  /** Post the restart status card into the session's thread; resolves to its message id. */
  postCard(ds: DaemonSession, rootId: string, cardJson: string): Promise<string | undefined>;
  log?(ds: DaemonSession, line: string): void;
}

/**
 * `restarting`: an in-place reload was requested for the pending choice.
 * `waiting`: pending, but not at a settled turn boundary (a later edge retries).
 * `none`: nothing to do now (not pending, its reload already spent, no live
 * process, or a reload could not resume this conversation; the next start
 * applies it).
 */
export type ClaudeAdvisorApplyOutcome = 'none' | 'waiting' | 'restarting';

export function applyPendingClaudeAdvisor(
  ds: DaemonSession,
  deps: ClaudeAdvisorApplyDeps,
  rootId: string = sessionAnchorId(ds),
): ClaudeAdvisorApplyOutcome {
  const control = claudeAdvisorControl(ds);
  if (!control?.pending || control.nextStart || ds.claudeAdvisorReloadRequested === control.selected) return 'none';
  // Without the native id a reload starts a new conversation; without the
  // start directory it is refused. The next start applies the choice.
  if (!ds.session.cliSessionId || missingStartDir(ds)) return 'none';
  // A reload kills the CLI together with any live background work, including
  // a bounded Monitor held via the zero-count cotHold channel.
  if (hasBackgroundActivity(ds) || isSessionRestartInFlight(ds) || hasQueuedCardCommand(ds)
    || ds.pendingRawInput || ds.pendingFollowUpInput || hasProtectedSessionMutationOwnership(ds)
    || !liveSessionAtTurnBoundary(ds)) return 'waiting';
  const loc = localeForBot(ds.larkAppId);
  const cliName = storedSessionCliDisplayName(ds);
  const restart = requestSessionRestart(ds, {
    source: 'card',
    notify: restartStatusCardNotifier({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      render: status => buildRestartStatusCard({
        status, cliName, source: 'advisor', locale: loc,
        ...(status === 'cancelled' ? {} : { body: t(`card.advisor.restart_${status}`, undefined, loc) }),
      }),
      post: card => deps.postCard(ds, rootId, card),
    }),
  }, { launchSettingChange: true });
  // Joined: another restart is already respawning on its own snapshot; this
  // choice waits for the edge after it.
  if (!restart || restart.joined) return 'waiting';
  ds.claudeAdvisorReloadRequested = control.selected;
  if (restart.startFailure) return 'none';
  deps.log?.(ds, `Advisor ${control.selected} pending; in-place reload requested`);
  return 'restarting';
}

export interface ClaudeAdvisorEdgeRuntime extends ClaudeAdvisorApplyDeps {
  /** Run under the session's delivery lock and bot turn admission. */
  serialize(ds: DaemonSession, run: () => void): Promise<void>;
}

/** The session edges the daemon forwards: an idle screen frame and a turn
 *  terminal may each be the moment a pending choice can be applied. */
export function claudeAdvisorEdges(rt: ClaudeAdvisorEdgeRuntime) {
  const maybeApply = (ds: DaemonSession) => {
    // Cheap test first: every session's idle edge passes here, and a session
    // that never used the picker has neither field.
    if (!ds.session.claudeAdvisor && !ds.session.claudeAdvisorLaunch) return undefined;
    const control = claudeAdvisorControl(ds);
    if (!control?.pending || control.nextStart) return undefined;
    const sessionId = ds.session.sessionId;
    return rt.serialize(ds, () => {
      if (findActiveBySessionId(sessionId) !== ds) return;
      applyPendingClaudeAdvisor(ds, rt);
    }).catch(err => rt.log?.(ds, `pending Advisor reload failed: ${String(err)}`));
  };
  return {
    screenStatus: (ds: DaemonSession, status: string) => (status === 'idle' ? maybeApply(ds) : undefined),
    turnTerminal: (ds: DaemonSession) => maybeApply(ds),
  };
}
