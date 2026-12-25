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
  /** Receipts for stop_turn callbacks that cancelled this same pre-admission
   *  opening while commitRepoSelection / forkPendingCli held withBotTurnMutation. */
  cancelledByCardInputs?: object[];
  /** Receipts for /stop messages that cancelled this same pre-admission opening
   *  while commitRepoSelection / forkPendingCli held withBotTurnMutation. */
  cancelledByMessageIds?: string[];
}

export interface PendingOpeningStopReceipt {
  turnId?: string;
  committed: boolean;
  cancelledByCardInputs?: object[];
  cancelledByMessageIds?: string[];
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

/** The same deterministic head selected by promoteQueuedActivationTail. Preparing
 * its identity before promotion keeps a preparation failure from consuming the
 * durable FIFO entry or its exact payload. */
function nextPendingQueuedActivationTurnId(
  session: Pick<Session, 'queuedActivationTail' | 'cancelledActivationTurnIds'>,
): string | undefined {
  const cancelled = new Set(session.cancelledActivationTurnIds ?? []);
  return [...(session.queuedActivationTail ?? [])]
    .filter(entry => !cancelled.has(entry.turnId))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))[0]?.turnId;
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

function hasPendingOpeningStopWindow(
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
  return !(opts.isRemoteRunner || opts.isRemoteCli || opts.isRemoteBackend);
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
  if (!hasPendingOpeningStopWindow(ds, opts)) return false;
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

function appendPendingOpeningStopReceipt(
  stop: PendingOpeningStopState,
  opts: { cancelledByCardInput?: object; cancelledByMessageId?: string },
): void {
  if (opts.cancelledByCardInput && !stop.cancelledByCardInputs?.includes(opts.cancelledByCardInput)) {
    stop.cancelledByCardInputs = [...(stop.cancelledByCardInputs ?? []), opts.cancelledByCardInput];
  }
  if (opts.cancelledByMessageId && !stop.cancelledByMessageIds?.includes(opts.cancelledByMessageId)) {
    stop.cancelledByMessageIds = [...(stop.cancelledByMessageIds ?? []), opts.cancelledByMessageId];
  }
}

function canAppendPendingOpeningStopReceipt(
  ds: DaemonSession,
  opts: PendingOpeningStopEligibilityOptions,
  currentTurnId: string | undefined,
): boolean {
  const existing = ds.pendingOpeningStop;
  if (!existing || !hasPendingOpeningStopWindow(ds, opts)) return false;
  const sameGeneration = currentTurnId === undefined || existing.turnId === currentTurnId;
  const requestedTurnMatches = opts.turnId === undefined
    || (existing.turnId === opts.turnId && (currentTurnId === undefined || currentTurnId === opts.turnId));
  const exactTurnMatches = !opts.requireExactTurnId
    || (!!opts.turnId && existing.turnId === opts.turnId);
  return sameGeneration && requestedTurnMatches && exactTurnMatches;
}

/** Shared non-mutating predicate used by the real daemon pre-admission gate and
 * markPendingOpeningStopBeforeAdmission, including same-generation duplicates. */
export function canMarkPendingOpeningStopBeforeAdmission(
  ds: DaemonSession,
  opts: PendingOpeningStopEligibilityOptions,
): boolean {
  return canAppendPendingOpeningStopReceipt(ds, opts, pendingOpeningTurnId(ds))
    || isPendingOpeningStopEligible(ds, opts);
}

/**
 * Record an authorized pre-admission stop intent while an async pre-start
 * operation (`worktreeCreating` / `pendingRepoCommitInFlight`) may hold
 * `withBotTurnMutation`. Does not mutate `pendingPrompt` or `ds.session`
 * outside the mutation lock; the mutation owner (or admitted stop handler)
 * performs the atomic retirement via {@link commitPendingOpeningCancellation}.
 * Additional stops for the SAME cancelled generation receive their own no-op
 * receipts, so waking later cannot interrupt a promoted successor.
 */
export function markPendingOpeningStopBeforeAdmission(
  ds: DaemonSession,
  opts: PendingOpeningStopEligibilityOptions & {
    cancelledByCardInput?: object;
    cancelledByMessageId?: string;
  },
): boolean {
  const currentTurnId = pendingOpeningTurnId(ds);
  if (canAppendPendingOpeningStopReceipt(ds, opts, currentTurnId)) {
    appendPendingOpeningStopReceipt(ds.pendingOpeningStop!, opts);
    return true;
  }
  if (!isPendingOpeningStopEligible(ds, opts)) return false;
  ds.pendingOpeningStop = {
    turnId: currentTurnId,
    committed: false,
  };
  appendPendingOpeningStopReceipt(ds.pendingOpeningStop, opts);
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
  ds.pendingCodexAppSubstituteKey = undefined;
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
  if ((stop.cancelledByCardInputs?.length ?? 0) > 0 || (stop.cancelledByMessageIds?.length ?? 0) > 0) {
    ds.pendingOpeningStopReceipt = {
      turnId: stop.turnId,
      committed: stop.committed,
      ...(stop.cancelledByCardInputs?.length ? { cancelledByCardInputs: [...stop.cancelledByCardInputs] } : {}),
      ...(stop.cancelledByMessageIds?.length ? { cancelledByMessageIds: [...stop.cancelledByMessageIds] } : {}),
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
  const active = ds.pendingOpeningStop;
  const activeIndex = active?.cancelledByCardInputs?.indexOf(input) ?? -1;
  if (active && activeIndex >= 0) {
    const { turnId, committed } = active;
    active.cancelledByCardInputs!.splice(activeIndex, 1);
    return { matched: true, turnId, committed };
  }
  const receipt = ds.pendingOpeningStopReceipt;
  const receiptIndex = receipt?.cancelledByCardInputs?.indexOf(input) ?? -1;
  if (receipt && receiptIndex >= 0) {
    const { turnId, committed } = receipt;
    receipt.cancelledByCardInputs!.splice(receiptIndex, 1);
    if (!receipt.cancelledByCardInputs!.length && !receipt.cancelledByMessageIds?.length) {
      ds.pendingOpeningStopReceipt = undefined;
    }
    return { matched: true, turnId, committed };
  }
  return { matched: false, committed: false };
}

export function consumePreAdmissionMessageStop(
  ds: DaemonSession,
  messageId: string | undefined,
): { matched: boolean; turnId?: string; committed: boolean } {
  if (!messageId) return { matched: false, committed: false };
  const active = ds.pendingOpeningStop;
  const activeIndex = active?.cancelledByMessageIds?.indexOf(messageId) ?? -1;
  if (active && activeIndex >= 0) {
    const { turnId, committed } = active;
    active.cancelledByMessageIds!.splice(activeIndex, 1);
    return { matched: true, turnId, committed };
  }
  const receipt = ds.pendingOpeningStopReceipt;
  const receiptIndex = receipt?.cancelledByMessageIds?.indexOf(messageId) ?? -1;
  if (receipt && receiptIndex >= 0) {
    const { turnId, committed } = receipt;
    receipt.cancelledByMessageIds!.splice(receiptIndex, 1);
    if (!receipt.cancelledByMessageIds!.length && !receipt.cancelledByCardInputs?.length) {
      ds.pendingOpeningStopReceipt = undefined;
    }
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
    canPrepareTurn: (ds: DaemonSession, turnId: string) => boolean;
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

  if (!hasTail) {
    ds.session.pendingRepoSetup = undefined;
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

  const finishPromotionRefused = (): CancelledPendingOpeningCommitOutcome => {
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
  };

  // Prepare the exact next head BEFORE consuming it. A rejection therefore
  // leaves both the stripped setup and the durable tail intact for an exact
  // retry, instead of rebuilding an already-promoted payload as a new opening.
  const preparedTurnId = nextPendingQueuedActivationTurnId(ds.session);
  if (preparedTurnId && !opts.canPrepareTurn(ds, preparedTurnId)) {
    return finishPromotionRefused();
  }
  opts.ensureSessionWhiteboard(ds);
  if (preparedTurnId) await opts.prepareTurn?.(ds, preparedTurnId);
  if (!opts.isStillCurrent() || (ds.worker && !ds.worker.killed)) {
    return { kind: 'aborted' };
  }

  // The promoter persists setup removal together with the tokened head. Keeping
  // a separate write here would leave a crash window with neither a setup owner
  // nor a promoted journal for the durable tail.
  ds.session.pendingRepoSetup = undefined;
  const promoted = opts.promoteQueuedActivationTail(ds, { send: false });
  if (!promoted || !ds.session.queuedActivationPending || !ds.session.queuedActivationInput) {
    return finishPromotionRefused();
  }

  const promotedTurnId = ds.session.queuedActivationTurnId;
  if (preparedTurnId && promotedTurnId !== preparedTurnId) {
    // No inbound can reorder the tail under the mutation lease, but fail closed
    // if a custom promoter ever selects a different, unprepared head.
    ds.pendingRepo = false;
    ds.initialStartPending = true;
    opts.publishAttentionPatch(ds);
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
