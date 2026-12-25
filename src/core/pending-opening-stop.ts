import type { DaemonSession } from './types.js';
import type { CliTurnPayload, PendingRepoSetup, Session } from '../types.js';
import * as sessionStore from '../services/session-store.js';

export type PendingRepoSetupMeta = Pick<
  PendingRepoSetup,
  'mode' | 'baseDir' | 'force' | 'worktreePath' | 'branch' | 'reuseExisting' | 'targetSubdir' | 'linkRefMode'
>;

export interface PendingOpeningStopState {
  /** Exact pending opening turnId cancelled before worker spawn. */
  turnId?: string;
  /** True once in-memory + durable opening buffers have been retired. */
  committed: boolean;
  /** Stripped setup metadata kept ONLY in memory while worktreeCreating is
   *  still running, so a subsequent message arriving before worktree completes
   *  can re-stage auto_worktree metadata without restoring the cancelled turn. */
  setupMeta?: PendingRepoSetupMeta;
  /** One-shot receipt for a stop_turn callback that cancelled pre-admission
   *  while commitRepoSelection / forkPendingCli held withBotTurnMutation. */
  cancelledByCardInput?: object;
  /** One-shot receipt for a /stop message that cancelled pre-admission
   *  while commitRepoSelection / forkPendingCli held withBotTurnMutation. */
  cancelledByMessageId?: string;
}

export interface PendingOpeningStopReceipt {
  turnId?: string;
  committed: boolean;
  cancelledByCardInput?: object;
  cancelledByMessageId?: string;
}

export interface PendingOpeningStopEligibilityOptions {
  effectiveCliId: string;
  isRemoteRunner: boolean;
  isRemoteCli: boolean;
  isRemoteBackend: boolean;
  isSessionTransferring: boolean;
  turnId?: string;
  /** Card stop actions bind to a specific reply_card_turn_id and must match exactly. */
  requireExactTurnId?: boolean;
}

export function hasBufferedPendingOpening(ds: DaemonSession): boolean {
  return (ds.pendingPrompt?.trim().length ?? 0) > 0
    || ds.pendingCodexAppText !== undefined
    || (ds.pendingAttachments?.length ?? 0) > 0
    || !!ds.pendingRawInput
    || (ds.pendingFollowUps?.length ?? 0) > 0
    || ds.pendingChatContext !== undefined
    || ds.pendingGroupJoinContext !== undefined;
}

export function hasPendingQueuedActivationTail(
  session: Pick<Session, 'queuedActivationTail' | 'cancelledActivationTurnIds'>,
): boolean {
  const cancelled = new Set(session.cancelledActivationTurnIds ?? []);
  return (session.queuedActivationTail ?? []).some(entry => !cancelled.has(entry.turnId));
}

export function pendingOpeningTurnId(ds: DaemonSession): string | undefined {
  return ds.pendingRawTurnId ?? ds.pendingTurnId ?? ds.session.pendingRepoSetup?.turnId;
}

function extractPendingRepoSetupMeta(setup: PendingRepoSetup | undefined): PendingRepoSetupMeta | undefined {
  if (!setup) return undefined;
  return {
    mode: setup.mode,
    linkRefMode: setup.linkRefMode,
    ...(setup.baseDir ? { baseDir: setup.baseDir } : {}),
    ...(setup.force !== undefined ? { force: setup.force } : {}),
    ...(setup.worktreePath ? { worktreePath: setup.worktreePath } : {}),
    ...(setup.branch ? { branch: setup.branch } : {}),
    ...(setup.reuseExisting !== undefined ? { reuseExisting: setup.reuseExisting } : {}),
    ...(setup.targetSubdir ? { targetSubdir: setup.targetSubdir } : {}),
  };
}

/**
 * Whether `ds` currently has an active, uncancelled pre-worker opening request
 * whose async preparation (`worktreeCreating` or `pendingRepoCommitInFlight`)
 * can be stopped without touching queued follow-ups or static repo pickers.
 */
export function isPendingOpeningStopEligible(
  ds: DaemonSession,
  opts: PendingOpeningStopEligibilityOptions,
): boolean {
  if (ds.session.status !== 'active') return false;
  if (!ds.pendingRepo) return false;
  if (!ds.worktreeCreating && !ds.pendingRepoCommitInFlight) return false;
  if (ds.worker && !ds.worker.killed) return false;
  if (opts.isSessionTransferring) return false;
  if (ds.session.pendingForkSession && opts.effectiveCliId === 'antigravity') return false;
  if (opts.effectiveCliId !== 'codex-app' && ds.initConfig?.codexRpcInput === true) return false;
  if (opts.isRemoteRunner || opts.isRemoteCli || opts.isRemoteBackend) return false;
  if (!hasBufferedPendingOpening(ds)) return false;

  const currentTurnId = pendingOpeningTurnId(ds);
  if (opts.requireExactTurnId) {
    if (!opts.turnId || currentTurnId !== opts.turnId) return false;
  } else if (opts.turnId !== undefined && currentTurnId !== opts.turnId) {
    return false;
  }

  if (ds.pendingOpeningStop && (currentTurnId === undefined || ds.pendingOpeningStop.turnId === currentTurnId)) {
    return false;
  }
  if (currentTurnId && (ds.session.cancelledActivationTurnIds ?? []).includes(currentTurnId)) {
    return false;
  }
  return true;
}

/**
 * Record an authorized pre-admission stop intent while an async pre-start
 * operation (`worktreeCreating` / `pendingRepoCommitInFlight`) may hold
 * `withBotTurnMutation`. Does not mutate `pendingPrompt` or `ds.session`
 * outside the mutation lock; the mutation owner (or admitted stop handler)
 * performs the atomic retirement via {@link commitPendingOpeningCancellation}.
 */
export function markPendingOpeningStopBeforeAdmission(
  ds: DaemonSession,
  opts: PendingOpeningStopEligibilityOptions & {
    cancelledByCardInput?: object;
    cancelledByMessageId?: string;
  },
): boolean {
  if (!isPendingOpeningStopEligible(ds, opts)) return false;
  const turnId = pendingOpeningTurnId(ds);
  ds.pendingOpeningStop = {
    turnId,
    committed: false,
    ...(opts.cancelledByCardInput ? { cancelledByCardInput: opts.cancelledByCardInput } : {}),
    ...(opts.cancelledByMessageId ? { cancelledByMessageId: opts.cancelledByMessageId } : {}),
  };
  return true;
}

export function isPendingOpeningCancelled(ds: DaemonSession, turnId?: string): boolean {
  const stop = ds.pendingOpeningStop;
  if (stop && (turnId === undefined || stop.turnId === undefined || stop.turnId === turnId)) {
    return true;
  }
  if (turnId !== undefined && (ds.session.cancelledActivationTurnIds ?? []).includes(turnId)) {
    return true;
  }
  return false;
}

/**
 * Whether `commitRepoSelection` / `forkPendingCli` should settle a cancelled
 * opening instead of launching the opening turn (or an intentional bare start).
 *
 * Covers both live cancellation (`ds.pendingOpeningStop`) and post-restart
 * recovery after a crash mid-`auto_worktree` (where `pendingRepoSetup` was
 * stripped of M1's payload/turnId while retaining worktree metadata and
 * `cancelledActivationTurnIds` / `queuedActivationTail`).
 */
export function shouldSettleCancelledOpeningInCommit(
  ds: DaemonSession,
  hadOpening: boolean,
  turnId?: string,
): boolean {
  if (hadOpening) {
    return isPendingOpeningCancelled(ds, turnId);
  }
  if (ds.pendingOpeningStop !== undefined) return true;
  if (hasPendingQueuedActivationTail(ds.session)) return true;
  if (
    ds.session.pendingRepoSetup?.mode === 'auto_worktree'
    && (ds.session.cancelledActivationTurnIds?.length ?? 0) > 0
  ) {
    return true;
  }
  return false;
}

/**
 * Atomically retire ONLY the pending opening request (both in-memory buffers
 * and durable `Session` fields) so neither completion of the async pre-start
 * work nor a daemon restart can deliver the cancelled turn to the agent.
 *
 * Legitimately queued turns in `ds.session.queuedActivationTail` are never
 * removed or modified.
 */
export function commitPendingOpeningCancellation(
  ds: DaemonSession,
  opts?: { expectedTurnId?: string },
): { cancelled: boolean; turnId?: string } {
  if (ds.session.status !== 'active' || !ds.pendingRepo || (ds.worker && !ds.worker.killed)) {
    return { cancelled: false };
  }
  const activeTurnId = pendingOpeningTurnId(ds);
  const targetTurnId = activeTurnId ?? ds.pendingOpeningStop?.turnId;
  if (opts?.expectedTurnId !== undefined && targetTurnId !== opts.expectedTurnId) {
    return { cancelled: false };
  }
  if (ds.pendingOpeningStop?.committed && !hasBufferedPendingOpening(ds)) {
    return { cancelled: true, turnId: ds.pendingOpeningStop.turnId };
  }
  if (!hasBufferedPendingOpening(ds) && !ds.pendingOpeningStop) {
    return { cancelled: false };
  }

  const setupMeta = extractPendingRepoSetupMeta(ds.session.pendingRepoSetup)
    ?? ds.pendingOpeningStop?.setupMeta;
  const hasTail = hasPendingQueuedActivationTail(ds.session);

  const priorSession = {
    queued: ds.session.queued,
    queuedPrompt: ds.session.queuedPrompt,
    queuedCodexAppText: ds.session.queuedCodexAppText,
    queuedCodexAppMessageContext: ds.session.queuedCodexAppMessageContext,
    pendingRepoSetup: ds.session.pendingRepoSetup,
    cancelledActivationTurnIds: ds.session.cancelledActivationTurnIds
      ? [...ds.session.cancelledActivationTurnIds]
      : undefined,
    initialUserTurnPending: ds.session.initialUserTurnPending,
  };

  if (targetTurnId) {
    ds.session.cancelledActivationTurnIds = [
      ...new Set([...(ds.session.cancelledActivationTurnIds ?? []), targetTurnId]),
    ];
  }
  ds.session.queuedPrompt = undefined;
  ds.session.queuedCodexAppText = undefined;
  ds.session.queuedCodexAppMessageContext = undefined;
  // Keep stripped auto_worktree metadata on disk while worktreeCreating is still
  // running (or whenever a legitimate tail remains) so a crash before worktree
  // completion cannot lose worktree/sandbox isolation or strand queued tail turns.
  const keepSetupForRecovery = hasTail
    || (ds.worktreeCreating === true && setupMeta?.mode === 'auto_worktree');
  if (keepSetupForRecovery) {
    ds.session.queued = true;
    ds.session.pendingRepoSetup = setupMeta
      ? { ...setupMeta, prompt: '' }
      : undefined;
    if (!hasTail) {
      ds.session.initialUserTurnPending = true;
    }
  } else {
    ds.session.queued = false;
    ds.session.pendingRepoSetup = undefined;
    ds.session.initialUserTurnPending = true;
  }

  try {
    sessionStore.updateSession(ds.session);
  } catch {
    ds.session.queued = priorSession.queued;
    ds.session.queuedPrompt = priorSession.queuedPrompt;
    ds.session.queuedCodexAppText = priorSession.queuedCodexAppText;
    ds.session.queuedCodexAppMessageContext = priorSession.queuedCodexAppMessageContext;
    ds.session.pendingRepoSetup = priorSession.pendingRepoSetup;
    ds.session.cancelledActivationTurnIds = priorSession.cancelledActivationTurnIds;
    ds.session.initialUserTurnPending = priorSession.initialUserTurnPending;
    if (ds.pendingOpeningStop && !ds.pendingOpeningStop.committed) {
      ds.pendingOpeningStop = undefined;
    }
    return { cancelled: false };
  }

  ds.pendingPrompt = undefined;
  ds.pendingPromptEnqueuedAt = undefined;
  ds.pendingTurnId = undefined;
  if (!targetTurnId || ds.openingDisplayTurnId === targetTurnId) {
    ds.openingDisplayTurnId = undefined;
  }
  if (!targetTurnId || ds.pendingStructuredOpeningTurnId === targetTurnId) {
    ds.pendingStructuredOpeningTurnId = undefined;
  }
  ds.pendingRawInput = undefined;
  ds.pendingRawInputEnqueuedAt = undefined;
  ds.pendingRawTurnId = undefined;
  ds.pendingRawDurablePrimary = undefined;
  ds.pendingCodexAppText = undefined;
  ds.pendingAcceptedInput = undefined;
  ds.pendingCodexAppApplicationContext = undefined;
  ds.pendingCodexAppMessageContext = undefined;
  ds.pendingAttachments = undefined;
  ds.pendingInlineMention = undefined;
  ds.pendingMentions = undefined;
  ds.pendingSubstituteTrigger = undefined;
  ds.pendingSubstituteControlCard = undefined;
  ds.pendingSender = undefined;
  ds.pendingTrustedCaller = undefined;
  ds.pendingCodexAppSteerable = undefined;
  ds.pendingCodexAppReceiveSteer = undefined;
  ds.pendingFollowUps = undefined;
  ds.pendingFollowUpTurnId = undefined;
  ds.pendingFollowUpTurnIds = undefined;
  ds.pendingCodexAppFollowUps = undefined;
  ds.pendingCodexAppFollowUpContexts = undefined;
  ds.pendingCodexAppFollowUpGateAccepted = undefined;
  ds.pendingChatContext = undefined;
  ds.pendingGroupJoinContext = undefined;

  ds.pendingOpeningStop = {
    ...(ds.pendingOpeningStop ?? {}),
    turnId: targetTurnId,
    committed: true,
    ...(setupMeta ? { setupMeta } : {}),
  };
  return { cancelled: true, turnId: targetTurnId };
}

/**
 * Preserve any unconsumed pre-admission receipt on `ds.pendingOpeningStopReceipt`
 * before clearing `ds.pendingOpeningStop` (so a blocked stop click or `/stop`
 * waking after `withBotTurnMutation` still receives its stop confirmation while
 * the session itself is clean for promoted tail or subsequent turns).
 */
export function transferPendingOpeningStopReceipt(ds: DaemonSession): void {
  const stop = ds.pendingOpeningStop;
  if (!stop) return;
  if (stop.cancelledByCardInput || stop.cancelledByMessageId) {
    ds.pendingOpeningStopReceipt = {
      turnId: stop.turnId,
      committed: stop.committed,
      ...(stop.cancelledByCardInput ? { cancelledByCardInput: stop.cancelledByCardInput } : {}),
      ...(stop.cancelledByMessageId ? { cancelledByMessageId: stop.cancelledByMessageId } : {}),
    };
  }
  ds.pendingOpeningStop = undefined;
}

export function clearPendingOpeningStopOnReplacement(ds: DaemonSession): void {
  transferPendingOpeningStopReceipt(ds);
}

export function clearPendingOpeningStopState(ds: DaemonSession): void {
  ds.pendingOpeningStop = undefined;
  ds.pendingOpeningStopReceipt = undefined;
}

export function consumePreAdmissionCardStop(
  ds: DaemonSession,
  input: unknown,
): { matched: boolean; turnId?: string; committed: boolean } {
  if (!input || typeof input !== 'object') return { matched: false, committed: false };
  if (ds.pendingOpeningStop?.cancelledByCardInput === input) {
    const { turnId, committed } = ds.pendingOpeningStop;
    ds.pendingOpeningStop.cancelledByCardInput = undefined;
    return { matched: true, turnId, committed };
  }
  if (ds.pendingOpeningStopReceipt?.cancelledByCardInput === input) {
    const { turnId, committed } = ds.pendingOpeningStopReceipt;
    ds.pendingOpeningStopReceipt = undefined;
    return { matched: true, turnId, committed };
  }
  return { matched: false, committed: false };
}

export function consumePreAdmissionMessageStop(
  ds: DaemonSession,
  messageId: string | undefined,
): { matched: boolean; turnId?: string; committed: boolean } {
  if (!messageId) return { matched: false, committed: false };
  if (ds.pendingOpeningStop?.cancelledByMessageId === messageId) {
    const { turnId, committed } = ds.pendingOpeningStop;
    ds.pendingOpeningStop.cancelledByMessageId = undefined;
    return { matched: true, turnId, committed };
  }
  if (ds.pendingOpeningStopReceipt?.cancelledByMessageId === messageId) {
    const { turnId, committed } = ds.pendingOpeningStopReceipt;
    ds.pendingOpeningStopReceipt = undefined;
    return { matched: true, turnId, committed };
  }
  return { matched: false, committed: false };
}

export type CancelledPendingOpeningCommitOutcome =
  | { kind: 'cancelled_idle'; cancelledTurnId?: string }
  | { kind: 'promoted_tail'; cancelledTurnId?: string; forkAccepted: boolean }
  | { kind: 'aborted' };

/**
 * Shared atomic commit-time handler when the pending opening turn was stopped
 * before `forkWorker` ran (either during `maybeCreateDefaultWorktree` or
 * pre-admission while `withBotTurnMutation` awaited `getAvailableBots` /
 * `prepareTurn`). Never forks the cancelled opening turn; promotes the oldest
 * legitimately queued follow-up turn in `queuedActivationTail` if one exists,
 * or leaves the session cleanly idle with `initialUserTurnPending` set.
 */
export async function settleCancelledPendingOpeningInCommit(
  ds: DaemonSession,
  opts: {
    expectedTurnId?: string;
    pinWorkingDir: () => void;
    ensureSessionWhiteboard: (ds: DaemonSession) => void;
    prepareTurn?: (ds: DaemonSession, turnId: string) => Promise<void> | undefined;
    isStillCurrent: () => boolean;
    isCodexApp: boolean;
    wasAutoWorktree?: boolean;
    promoteQueuedActivationTail: (ds: DaemonSession, opts?: { send?: boolean }) => boolean;
    forkWorker: (
      ds: DaemonSession,
      prompt: string | CliTurnPayload,
      turnOpts?: any,
      forkOptions?: any,
    ) => boolean | void;
    observeAutoWorktreeReaction?: (ds: DaemonSession, sourceMessageId: string, turnId: string) => any;
    markInitialUserTurnPending: (ds: DaemonSession) => void;
    publishAttentionPatch: (ds: DaemonSession) => void;
  },
): Promise<CancelledPendingOpeningCommitOutcome> {
  let cancelledTurnId = ds.pendingOpeningStop?.turnId ?? opts.expectedTurnId;
  if ((ds.pendingOpeningStop && !ds.pendingOpeningStop.committed) || hasBufferedPendingOpening(ds)) {
    const res = commitPendingOpeningCancellation(
      ds,
      opts.expectedTurnId ? { expectedTurnId: opts.expectedTurnId } : undefined,
    );
    if (!res.cancelled) return { kind: 'aborted' };
    if (res.turnId) cancelledTurnId = res.turnId;
  }

  opts.pinWorkingDir();
  const hasTail = hasPendingQueuedActivationTail(ds.session);
  transferPendingOpeningStopReceipt(ds);
  ds.session.pendingRepoSetup = undefined;

  if (!hasTail) {
    ds.session.queued = false;
    ds.session.queuedPrompt = undefined;
    ds.session.queuedCodexAppText = undefined;
    ds.session.queuedCodexAppMessageContext = undefined;
    opts.markInitialUserTurnPending(ds);
    sessionStore.updateSession(ds.session);
    ds.pendingRepo = false;
    ds.initialStartPending = false;
    opts.publishAttentionPatch(ds);
    return { kind: 'cancelled_idle', cancelledTurnId };
  }

  sessionStore.updateSession(ds.session);
  const promoted = opts.promoteQueuedActivationTail(ds, { send: false });
  if (!promoted || !ds.session.queuedActivationPending || !ds.session.queuedActivationInput) {
    ds.pendingRepo = false;
    if (hasPendingQueuedActivationTail(ds.session)) {
      ds.quarantinedActivationTailPromotion = true;
      ds.initialStartPending = true;
    } else {
      ds.initialStartPending = false;
      ds.session.queued = false;
      opts.markInitialUserTurnPending(ds);
      sessionStore.updateSession(ds.session);
    }
    opts.publishAttentionPatch(ds);
    return { kind: 'cancelled_idle', cancelledTurnId };
  }

  opts.ensureSessionWhiteboard(ds);
  const promotedTurnId = ds.session.queuedActivationTurnId;
  if (promotedTurnId) await opts.prepareTurn?.(ds, promotedTurnId);
  if (!opts.isStillCurrent() || (ds.worker && !ds.worker.killed)) {
    return { kind: 'aborted' };
  }

  const sourceMessageId = opts.wasAutoWorktree && promotedTurnId
    ? ds.session.turnReplyContexts?.[promotedTurnId]?.sourceMessageId
    : undefined;
  const forkInput = opts.isCodexApp ? '' : ds.session.queuedActivationInput;
  const forkTurnOpts = {
    resume: false,
    ...(promotedTurnId ? { turnId: promotedTurnId } : {}),
    ...(ds.session.queuedActivationDispatchAttempt !== undefined
      ? { dispatchAttempt: ds.session.queuedActivationDispatchAttempt }
      : {}),
    ...(ds.session.queuedActivationInput.trustedCaller
      ? { trustedCaller: ds.session.queuedActivationInput.trustedCaller }
      : {}),
  };
  const forkOptions = sourceMessageId && promotedTurnId && opts.observeAutoWorktreeReaction
    ? opts.observeAutoWorktreeReaction(ds, sourceMessageId, promotedTurnId)
    : undefined;
  const forkAccepted = (forkOptions !== undefined
    ? opts.forkWorker(ds, forkInput, forkTurnOpts, forkOptions)
    : opts.forkWorker(ds, forkInput, forkTurnOpts)) !== false;
  ds.pendingRepo = false;
  ds.initialStartPending = forkAccepted ? ds.session.queuedActivationPending === true : false;
  opts.publishAttentionPatch(ds);
  return { kind: 'promoted_tail', cancelledTurnId, forkAccepted };
}
