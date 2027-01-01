import type { DaemonSession } from './types.js';
import { composeSessionQueueState } from './session-queue-state.js';
import { protectedSessionMutationReasons } from './session-mutation-guard.js';
import { hasBackgroundActivity } from './background-activity.js';

/** Live work that an explicit session close would interrupt or discard. */
export interface SessionCloseBusyState {
  /** A main turn, direct input, startup, or other execution is in flight. */
  mainTurn: boolean;
  /** Accepted input/command work is still waiting for execution. */
  queuedInput: boolean;
  /** Background agents, Bash tasks, and Monitors reported by the live worker. */
  backgroundTasks: number;
}

/** Evidence owned by worker-pool / card-command-queue, injected to keep this
 *  predicate side-effect free and straightforward to test. */
export interface SessionCloseBusyEvidence {
  pendingOrdinaryInput?: boolean;
  unsettledAcceptedInput?: boolean;
  rawInputUnsettled?: boolean;
  postTerminalLiveWork?: boolean;
  queuedCardCommand?: boolean;
}

/** The native busy-card dialog and the existing reply-menu confirmation both
 *  count as confirmation. */
export function closeBusyAlreadyConfirmed(value: Record<string, unknown> | undefined): boolean {
  return value?.confirm_busy === '1' || value?.menu_reply_card === '1';
}

function hasDaemonBufferedInput(ds: DaemonSession): boolean {
  return (ds.pendingPrompt?.trim().length ?? 0) > 0
    || ds.pendingRawInput !== undefined
    || ds.pendingFollowUpInput !== undefined
    || (ds.pendingAttachments?.length ?? 0) > 0
    || (ds.pendingAttachmentRefusals?.length ?? 0) > 0
    || (ds.pendingFollowUps?.length ?? 0) > 0
    || ds.pendingCodexAppText !== undefined
    || (ds.pendingCodexAppFollowUps?.length ?? 0) > 0
    || ds.pendingChatContext !== undefined
    || ds.pendingGroupJoinContext !== undefined
    || (ds.cascadeDeferred?.length ?? 0) > 0;
}

/**
 * Re-evaluate close safety from the CURRENT DaemonSession. A stale idle screen
 * is not proof of idleness: accepted-input ledgers, raw-input fences, durable
 * activation queues and background tasks are independent evidence.
 *
 * A dead worker cannot own live screen/background work, but durable or daemon-
 * buffered input still counts: closing would discard work waiting to execute.
 */
export function sessionCloseBusyState(
  ds: DaemonSession,
  evidence: SessionCloseBusyEvidence = {},
): SessionCloseBusyState | undefined {
  const liveWorker = !!ds.worker && !ds.worker.killed;
  const status = ds.lastScreenStatus;
  const busyScreen = liveWorker && (
    status === undefined
    || status === 'starting'
    || status === 'working'
    || status === 'analyzing'
    || status === 'stalled'
    || ds.workerReady === false
  );
  const protectedReasons = protectedSessionMutationReasons(ds);
  const mainTurn = busyScreen
    || !!ds.preparingInteractiveTurn
    || !!ds.activeInteractiveTurn
    || !!ds.principalLaneRunningTurn
    || ds.worktreeCreating === true
    || ds.pendingRepoCommitInFlight === true
    || ds.cascadeInFlight === true
    || protectedReasons.includes('codex_app_dispatch')
    || (liveWorker && (
      evidence.unsettledAcceptedInput === true
      || evidence.rawInputUnsettled === true
      || evidence.postTerminalLiveWork === true
    ));

  const queue = composeSessionQueueState(ds);
  const queuedInput = evidence.pendingOrdinaryInput === true
    || evidence.queuedCardCommand === true
    || hasDaemonBufferedInput(ds)
    || ds.remoteFollowUpQueued !== undefined
    || (queue?.status === 'known' && queue.pendingCount > 0)
    || protectedReasons.some(reason => (
      reason === 'queued_todo'
      || reason === 'activation_head'
      || reason === 'activation_tail'
      || reason === 'principal_lane_tail'
      || reason === 'initial_start'
    ));
  // A dead worker owns no live background work. The hold flag is a zero-count
  // channel for a bounded Monitor / suppressed monitor wake; report a floor of
  // one so the busy-close copy names the background work (same convention as
  // the daemon's CoT hold projection in worker-pool).
  const backgroundTasks = liveWorker && hasBackgroundActivity(ds)
    ? Math.max(ds.backgroundTaskCount ?? 0, ds.lastScreenCotHoldForBackground === true ? 1 : 0)
    : 0;

  if (!mainTurn && !queuedInput && backgroundTasks === 0) return undefined;
  return { mainTurn, queuedInput, backgroundTasks };
}
