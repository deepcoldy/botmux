/**
 * 撤回消息对应的「尚未送到 CLI 的轮次」在 daemon 侧队列里的取消逻辑。
 *
 * worker 侧 pendingMessages 由 cancelQueuedWorkerTurn 处理；这里只覆盖 daemon
 * 自己持有的 pending opening（选仓/确认）、激活队列尾（queuedActivationTail）、
 * 激活 journal head 以及选仓期间缓冲的 follow-up 列表。
 */
import type { DaemonSession } from './types.js';
import type { Session } from '../types.js';

export interface RecallQueuedCancelRuntime {
  updateSession: (session: Session) => void;
  clearTombstonedActivationHeadForRelease: (ds: DaemonSession) => boolean;
  promoteQueuedActivationTail: (ds: DaemonSession) => boolean;
  commitPendingOpeningCancellation: (
    ds: DaemonSession,
    opts: { expectedTurnId: string },
  ) => { cancelled: boolean };
  commitInitialStartOpeningCancellation: (
    ds: DaemonSession,
    opts: { expectedTurnId: string },
  ) => { cancelled: boolean };
  pendingOpeningTurnId: (ds: DaemonSession) => string | undefined;
}

export function cancelDaemonQueuedTurnForRecall(
  ds: DaemonSession,
  turnId: string,
  runtime: RecallQueuedCancelRuntime,
): boolean {
  if (ds.session.status !== 'active') return false;
  if (ds.pendingRepo && runtime.pendingOpeningTurnId(ds) === turnId) {
    return runtime.commitPendingOpeningCancellation(ds, { expectedTurnId: turnId }).cancelled;
  }
  // Pinned-working-dir openings skip repo selection (pendingRepo=false) and go
  // straight to forkReservedInitialSession; recall can still land while that
  // async handler awaits before the fork.
  if (!ds.pendingRepo && !(ds.worker && !ds.worker.killed)
    && runtime.pendingOpeningTurnId(ds) === turnId
    && runtime.commitInitialStartOpeningCancellation(ds, { expectedTurnId: turnId }).cancelled) {
    return true;
  }
  // Buffered follow-ups behind a pending repo selection are in-memory parallel
  // arrays; remove the recalled one before it is folded into the opening turn.
  const followUpIndex = ds.pendingFollowUpTurnIds?.indexOf(turnId) ?? -1;
  if (followUpIndex >= 0) {
    const parallelLength = ds.pendingFollowUpTurnIds!.length;
    const removeAt = (list: unknown[] | undefined) => {
      if (list && list.length === parallelLength) list.splice(followUpIndex, 1);
    };
    removeAt(ds.pendingFollowUps);
    ds.pendingFollowUpTurnIds!.splice(followUpIndex, 1);
    removeAt(ds.pendingCodexAppFollowUps);
    removeAt(ds.pendingCodexAppFollowUpContexts);
    removeAt(ds.pendingCodexAppFollowUpGateAccepted);
    if (ds.pendingFollowUpTurnId === turnId) {
      ds.pendingFollowUpTurnId = ds.pendingFollowUpTurnIds!.at(-1);
    }
    if (ds.pendingFollowUpTurnIds!.length === 0) ds.pendingFollowUpTurnIds = undefined;
    return true;
  }
  if (ds.pendingFollowUpInput?.turnId === turnId) {
    ds.pendingFollowUpInput = undefined;
    return true;
  }
  const inTail = !!ds.session.queuedActivationTail?.some(entry => entry.turnId === turnId);
  const isJournalHead = ds.session.queuedActivationPending === true
    && ds.session.queuedActivationTurnId === turnId;
  if (!inTail && !isJournalHead) return false;

  const previous = {
    cancelledActivationTurnIds: ds.session.cancelledActivationTurnIds
      ? [...ds.session.cancelledActivationTurnIds] : undefined,
    queuedActivationTail: ds.session.queuedActivationTail
      ? [...ds.session.queuedActivationTail] : undefined,
    queuedActivationPending: ds.session.queuedActivationPending,
    queuedActivationToken: ds.session.queuedActivationToken,
    queuedActivationInput: ds.session.queuedActivationInput,
    queuedActivationTurnId: ds.session.queuedActivationTurnId,
    queuedActivationDispatchAttempt: ds.session.queuedActivationDispatchAttempt,
    queuedActivationResume: ds.session.queuedActivationResume,
    queuedActivationRawInput: ds.session.queuedActivationRawInput,
    queuedActivationRawTurnId: ds.session.queuedActivationRawTurnId,
    queuedActivationLocalRejection: ds.session.queuedActivationLocalRejection,
    initialStartPending: ds.initialStartPending,
    pendingPrompt: ds.pendingPrompt,
    pendingPromptEnqueuedAt: ds.pendingPromptEnqueuedAt,
    activationCancellationPending: ds.activationCancellationPending,
  };
  const restore = () => {
    ds.session.cancelledActivationTurnIds = previous.cancelledActivationTurnIds;
    ds.session.queuedActivationTail = previous.queuedActivationTail;
    ds.session.queuedActivationPending = previous.queuedActivationPending;
    ds.session.queuedActivationToken = previous.queuedActivationToken;
    ds.session.queuedActivationInput = previous.queuedActivationInput;
    ds.session.queuedActivationTurnId = previous.queuedActivationTurnId;
    ds.session.queuedActivationDispatchAttempt = previous.queuedActivationDispatchAttempt;
    ds.session.queuedActivationResume = previous.queuedActivationResume;
    ds.session.queuedActivationRawInput = previous.queuedActivationRawInput;
    ds.session.queuedActivationRawTurnId = previous.queuedActivationRawTurnId;
    ds.session.queuedActivationLocalRejection = previous.queuedActivationLocalRejection;
    ds.initialStartPending = previous.initialStartPending;
    ds.pendingPrompt = previous.pendingPrompt;
    ds.pendingPromptEnqueuedAt = previous.pendingPromptEnqueuedAt;
    ds.activationCancellationPending = previous.activationCancellationPending;
  };

  ds.session.cancelledActivationTurnIds = [
    ...new Set([...(ds.session.cancelledActivationTurnIds ?? []), turnId]),
  ];
  const retained = ds.session.queuedActivationTail?.filter(entry => entry.turnId !== turnId);
  ds.session.queuedActivationTail = retained && retained.length > 0 ? retained : undefined;
  let persisted = false;
  if (isJournalHead && ds.session.queuedActivationPending) {
    persisted = runtime.clearTombstonedActivationHeadForRelease(ds);
  } else {
    try {
      runtime.updateSession(ds.session);
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (!persisted) {
    restore();
    return false;
  }
  if (isJournalHead && retained && retained.length > 0 && ds.worker && !ds.worker.killed) {
    try {
      runtime.promoteQueuedActivationTail(ds);
    } catch {
      // The next ready edge retries promotion; the cancelled turn is already
      // tombstoned and cannot execute.
    }
  }
  return true;
}
