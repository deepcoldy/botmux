import type { DaemonSession } from './types.js';
import type { CliTurnPayload, PendingRepoSetup, QueuedActivationTailEntry, Session } from '../types.js';
import { config } from '../config.js';
import * as sessionStore from '../services/session-store.js';
import { removePromptContextForTurn } from '../services/prompt-context-store.js';
import { TRIGGER_USER_AUTH_TOOLS } from '../services/trigger-user-auth.js';
import { releaseActiveIdentityTurn } from './active-identity-turns.js';
import {
  clearSessionIdentity,
  clearSessionIdentityIfUnchanged,
  readSessionIdentityBodyForInvalidation,
} from './cli-identity.js';
import { rememberLarkToolDelegation } from './lark-tool-delegation.js';
import { hostedTurnProvenance } from './hosted-turn-provenance.js';
import { persistedCancelledCardTurnId, recordCancelledPreparationTurn } from './pending-repo-journal.js';

export { persistedCancelledCardTurnId } from './pending-repo-journal.js';

export type PendingRepoSetupMeta = Pick<
  PendingRepoSetup,
  | 'mode'
  | 'requiresConfirmation'
  | 'repoCardMessageId'
  | 'preparedWorktree'
  | 'baseDir'
  | 'force'
  | 'worktreePath'
  | 'branch'
  | 'reuseExisting'
  | 'targetSubdir'
  | 'linkRefMode'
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
    || (ds.pendingAttachmentRefusals?.length ?? 0) > 0
    || !!ds.pendingRawInput
    || !!ds.pendingFollowUpInput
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

function hasRecoverablePromotedActivation(
  session: Pick<Session, 'queuedActivationPending' | 'queuedActivationInput' | 'queuedActivationTurnId' | 'cancelledActivationTurnIds'>,
): boolean {
  if (session.queuedActivationPending !== true || !session.queuedActivationInput) return false;
  if (session.queuedActivationTurnId && (session.cancelledActivationTurnIds ?? []).includes(session.queuedActivationTurnId)) {
    return false;
  }
  return true;
}

/** The same deterministic head selected by promoteQueuedActivationTail. Preparing
 * its identity before promotion keeps a preparation failure from consuming the
 * durable FIFO entry or its exact payload. */
export function nextPendingQueuedActivationHead(
  session: Pick<Session, 'queuedActivationTail' | 'cancelledActivationTurnIds'>,
): QueuedActivationTailEntry | undefined {
  const cancelled = new Set(session.cancelledActivationTurnIds ?? []);
  return [...(session.queuedActivationTail ?? [])]
    .filter(entry => !cancelled.has(entry.turnId))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))[0];
}

export function pendingOpeningTurnId(ds: DaemonSession): string | undefined {
  return ds.pendingRawTurnId
    ?? ds.pendingTurnId
    ?? ds.pendingFollowUpInput?.turnId
    ?? ds.session.pendingRepoSetup?.turnId;
}

function extractPendingRepoSetupMeta(setup: PendingRepoSetup | undefined): PendingRepoSetupMeta | undefined {
  if (!setup) return undefined;
  return {
    mode: setup.mode,
    linkRefMode: setup.linkRefMode,
    ...(setup.requiresConfirmation ? { requiresConfirmation: true as const } : {}),
    ...(setup.repoCardMessageId ? { repoCardMessageId: setup.repoCardMessageId } : {}),
    ...(setup.preparedWorktree ? { preparedWorktree: structuredClone(setup.preparedWorktree) } : {}),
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

const MAX_PENDING_OPENING_STOP_RECEIPTS = 64;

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
  const priorSetupMeta = ds.pendingOpeningStop?.setupMeta;
  if (ds.pendingOpeningStop) {
    transferPendingOpeningStopReceipt(ds);
  }
  ds.pendingOpeningStop = {
    turnId: currentTurnId,
    committed: false,
    ...(priorSetupMeta ? { setupMeta: priorSetupMeta } : {}),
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
  if (hasRecoverablePromotedActivation(ds.session)) return true;
  if (hadOpening) {
    return isPendingOpeningCancelled(ds, turnId);
  }
  if (ds.pendingOpeningStop !== undefined) return true;
  if (hasPendingQueuedActivationTail(ds.session)) return true;
  if (
    ds.session.pendingRepoSetup
    && (ds.session.pendingRepoSetup.mode === 'auto_worktree'
      || persistedCancelledCardTurnId(ds.session) !== undefined)
    && (ds.session.cancelledActivationTurnIds?.length ?? 0) > 0
  ) {
    return true;
  }
  return false;
}

function collectPendingOpeningTurnIds(
  ds: DaemonSession,
  targetTurnId: string | undefined,
): string[] {
  return [...new Set([
    targetTurnId,
    ds.pendingRawTurnId,
    ds.pendingTurnId,
    ds.pendingFollowUpInput?.turnId,
    ds.pendingFollowUpTurnId,
    ...(ds.pendingFollowUpTurnIds ?? []),
    ds.session.pendingRepoSetup?.turnId,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

function collectPendingPreparationTurnIds(
  ds: DaemonSession,
  targetTurnId: string | undefined,
): string[] {
  return [...new Set([
    targetTurnId,
    ds.pendingRawTurnId,
    ds.pendingTurnId,
    ds.session.pendingRepoSetup?.turnId,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

function filterRetirableOpeningTurnIds(
  ds: DaemonSession,
  turnIds: readonly string[],
): string[] {
  if (turnIds.length === 0) return [];
  const cancelledSet = new Set(ds.session.cancelledActivationTurnIds ?? []);
  const liveTailTurns = new Set(
    (ds.session.queuedActivationTail ?? [])
      .filter(entry => !cancelledSet.has(entry.turnId))
      .map(entry => entry.turnId),
  );
  const protectedPromotedTurn = ds.session.queuedActivationPending
    ? ds.session.queuedActivationTurnId
    : undefined;
  return turnIds.filter(
    turnId => !!turnId && !liveTailTurns.has(turnId) && turnId !== protectedPromotedTurn,
  );
}

function singleIdentityMatchesTurn(body: string, turnId: string): boolean {
  const expectedLine = `BOTMUX_IDENTITY_TURN='${turnId.replaceAll("'", "'\\''")}'`;
  return body.split('\n').includes(expectedLine);
}

/**
 * Release daemon-side prepared identity material, delegation, provenance, and
 * prompt-context sidecars strictly scoped to the cancelled opening turn(s).
 * Never touches a promoted successor, queued tail entry, or live worker turn.
 */
function retireCancelledOpeningTurnArtifacts(
  ds: DaemonSession,
  turnIds: readonly string[],
): void {
  if (turnIds.length === 0) return;
  if (ds.worker && !ds.worker.killed) return;
  const sessionId = ds.session.sessionId;
  const dataDir = config.session.dataDir;
  const retirableTurnIds = filterRetirableOpeningTurnIds(ds, turnIds);

  let retiredAny = false;
  for (const turnId of retirableTurnIds) {
    retiredAny = true;
    try {
      removePromptContextForTurn(sessionId, turnId, dataDir);
    } catch { /* best-effort: keep retiring remaining credentials/handles */ }
    try {
      releaseActiveIdentityTurn(dataDir, sessionId, turnId);
    } catch { /* best-effort */ }
    try {
      rememberLarkToolDelegation(dataDir, sessionId, turnId, undefined);
    } catch { /* best-effort */ }
    for (const tool of TRIGGER_USER_AUTH_TOOLS) {
      try {
        clearSessionIdentity(dataDir, sessionId, tool, turnId, 'proven');
      } catch { /* best-effort */ }
      try {
        const singleBody = readSessionIdentityBodyForInvalidation(dataDir, sessionId, tool, turnId, 'single');
        if (singleBody !== undefined && singleIdentityMatchesTurn(singleBody, turnId)) {
          clearSessionIdentityIfUnchanged(dataDir, sessionId, tool, turnId, 'single', singleBody);
        }
      } catch { /* best-effort */ }
    }
    let released = false;
    let stillBound = false;
    try {
      released = hostedTurnProvenance.releaseTurn(ds.larkAppId, sessionId, turnId);
    } catch { /* best-effort */ }
    if (!released) {
      try {
        stillBound = Boolean(hostedTurnProvenance.boundSourceRefForTurn(ds.larkAppId, sessionId, turnId));
      } catch { /* best-effort */ }
    }
    if (released || !stillBound) {
      ds.hostedTurnSourceRefs?.delete(turnId);
      if (ds.hostedTurnSourceRefs?.size === 0) ds.hostedTurnSourceRefs = undefined;
    }
  }
  if (retiredAny) {
    ds.lastPublishedIdentityModel = undefined;
  }
}

function clearBufferedPendingOpeningFields(
  ds: DaemonSession,
  targetTurnId: string | undefined,
): void {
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
  ds.pendingFollowUpInput = undefined;
  ds.pendingCodexAppText = undefined;
  ds.pendingAcceptedInput = undefined;
  ds.pendingCodexAppApplicationContext = undefined;
  ds.pendingCodexAppMessageContext = undefined;
  ds.pendingAttachments = undefined;
  ds.pendingAttachmentRefusals = undefined;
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

  const legacyCardTurnId = persistedCancelledCardTurnId(ds.session);
  const setupMeta = extractPendingRepoSetupMeta(ds.session.pendingRepoSetup)
    ?? ds.pendingOpeningStop?.setupMeta;
  const hasTail = hasPendingQueuedActivationTail(ds.session);

  const priorSession = {
    queued: ds.session.queued,
    queuedPrompt: ds.session.queuedPrompt,
    queuedCodexAppText: ds.session.queuedCodexAppText,
    queuedCodexAppMessageContext: ds.session.queuedCodexAppMessageContext,
    queuedAttachmentRefusals: ds.session.queuedAttachmentRefusals,
    pendingRepoSetup: ds.session.pendingRepoSetup,
    cancelledActivationTurnIds: ds.session.cancelledActivationTurnIds
      ? [...ds.session.cancelledActivationTurnIds]
      : undefined,
    cancelledPreparationTurnIds: ds.session.cancelledPreparationTurnIds
      ? [...ds.session.cancelledPreparationTurnIds]
      : undefined,
    initialUserTurnPending: ds.session.initialUserTurnPending,
  };

  const openingTurnIds = filterRetirableOpeningTurnIds(
    ds,
    collectPendingOpeningTurnIds(ds, targetTurnId),
  );
  const preparationTurnIds = filterRetirableOpeningTurnIds(
    ds,
    collectPendingPreparationTurnIds(ds, targetTurnId),
  );

  recordCancelledPreparationTurn(ds.session, legacyCardTurnId);
  if (openingTurnIds.length > 0) {
    ds.session.cancelledActivationTurnIds = [
      ...new Set([...(ds.session.cancelledActivationTurnIds ?? []), ...openingTurnIds]),
    ];
  }
  for (const prepTurnId of preparationTurnIds) {
    recordCancelledPreparationTurn(ds.session, prepTurnId);
  }
  ds.session.queuedPrompt = undefined;
  ds.session.queuedCodexAppText = undefined;
  ds.session.queuedCodexAppMessageContext = undefined;
  ds.session.queuedAttachmentRefusals = undefined;
  // Keep stripped auto_worktree metadata on disk while worktreeCreating is still
  // running (or whenever a legitimate tail remains) so a crash before worktree
  // completion cannot lose worktree/sandbox isolation or strand queued tail turns.
  const keepSetupForRecovery = hasTail
    || (ds.worktreeCreating === true && (setupMeta?.mode === 'auto_worktree' || setupMeta?.requiresConfirmation === true))
    || (ds.pendingRepoCommitInFlight === true && setupMeta?.requiresConfirmation === true);
  if (keepSetupForRecovery) {
    ds.session.queued = true;
    ds.session.pendingRepoSetup = setupMeta
      ? {
          ...setupMeta,
          prompt: '',
          ...(targetTurnId ? { cancelledCardTurnId: targetTurnId } : {}),
        }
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
    ds.session.queuedAttachmentRefusals = priorSession.queuedAttachmentRefusals;
    ds.session.pendingRepoSetup = priorSession.pendingRepoSetup;
    ds.session.cancelledActivationTurnIds = priorSession.cancelledActivationTurnIds;
    ds.session.cancelledPreparationTurnIds = priorSession.cancelledPreparationTurnIds;
    ds.session.initialUserTurnPending = priorSession.initialUserTurnPending;
    if (ds.pendingOpeningStop && !ds.pendingOpeningStop.committed) {
      ds.pendingOpeningStop = undefined;
    }
    return { cancelled: false };
  }

  clearBufferedPendingOpeningFields(ds, targetTurnId);
  retireCancelledOpeningTurnArtifacts(ds, openingTurnIds);

  ds.pendingOpeningStop = {
    ...(ds.pendingOpeningStop ?? {}),
    turnId: targetTurnId,
    committed: true,
    ...(setupMeta ? { setupMeta } : {}),
  };
  if (!keepSetupForRecovery && !ds.worktreeCreating && !ds.pendingRepoCommitInFlight) {
    ds.pendingRepo = false;
    ds.initialStartPending = false;
    transferPendingOpeningStopReceipt(ds);
  }
  return { cancelled: true, turnId: targetTurnId };
}

/**
 * Preserve any unconsumed pre-admission receipt on `ds.pendingOpeningStopReceipt`
 * before clearing `ds.pendingOpeningStop` (so a blocked stop click or `/stop`
 * waking after `withBotTurnMutation` or takeover still receives its safe
 * confirmation/no-op while the session itself is clean for promoted tail,
 * subsequent turns, or an adopted live worker).
 */
export function transferPendingOpeningStopReceipt(ds: DaemonSession): void {
  const stop = ds.pendingOpeningStop;
  if (!stop) return;
  if ((stop.cancelledByCardInputs?.length ?? 0) > 0 || (stop.cancelledByMessageIds?.length ?? 0) > 0) {
    const nextEntry: PendingOpeningStopReceipt = {
      turnId: stop.turnId,
      committed: stop.committed,
      ...(stop.cancelledByCardInputs?.length ? { cancelledByCardInputs: [...stop.cancelledByCardInputs] } : {}),
      ...(stop.cancelledByMessageIds?.length ? { cancelledByMessageIds: [...stop.cancelledByMessageIds] } : {}),
    };
    const nextReceipts = [...(ds.pendingOpeningStopReceipt ?? []), nextEntry];
    ds.pendingOpeningStopReceipt = nextReceipts.length > MAX_PENDING_OPENING_STOP_RECEIPTS
      ? nextReceipts.slice(-MAX_PENDING_OPENING_STOP_RECEIPTS)
      : nextReceipts;
  }
  ds.pendingOpeningStop = undefined;
}

export function clearPendingOpeningStopOnReplacement(ds: DaemonSession): void {
  transferPendingOpeningStopReceipt(ds);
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
  const receipts = ds.pendingOpeningStopReceipt;
  if (receipts) {
    for (let i = 0; i < receipts.length; i++) {
      const receipt = receipts[i]!;
      const receiptIndex = receipt.cancelledByCardInputs?.indexOf(input) ?? -1;
      if (receiptIndex >= 0) {
        const { turnId, committed } = receipt;
        receipt.cancelledByCardInputs!.splice(receiptIndex, 1);
        if (!receipt.cancelledByCardInputs!.length && !receipt.cancelledByMessageIds?.length) {
          receipts.splice(i, 1);
        }
        if (receipts.length === 0) ds.pendingOpeningStopReceipt = undefined;
        return { matched: true, turnId, committed };
      }
    }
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
  const receipts = ds.pendingOpeningStopReceipt;
  if (receipts) {
    for (let i = 0; i < receipts.length; i++) {
      const receipt = receipts[i]!;
      const receiptIndex = receipt.cancelledByMessageIds?.indexOf(messageId) ?? -1;
      if (receiptIndex >= 0) {
        const { turnId, committed } = receipt;
        receipt.cancelledByMessageIds!.splice(receiptIndex, 1);
        if (!receipt.cancelledByMessageIds!.length && !receipt.cancelledByCardInputs?.length) {
          receipts.splice(i, 1);
        }
        if (receipts.length === 0) ds.pendingOpeningStopReceipt = undefined;
        return { matched: true, turnId, committed };
      }
    }
  }
  return { matched: false, committed: false };
}

function shouldUpgradeTailHeadToOpening(
  ds: DaemonSession,
  head: QueuedActivationTailEntry,
): boolean {
  if (ds.hasHistory || ds.session.cliSessionId) return false;
  return head.cliInput.isFollowUp === true || head.openingSource !== undefined;
}

async function fetchAvailableBotsForPromotedOpening(
  ds: DaemonSession,
): Promise<Array<{ name: string; displayName: string; openId: string }>> {
  // Fail closed: a roster error must abort the opening rebuild (and preserve
  // the tail for retry) rather than start the first turn without peer-bot
  // routing context.
  const { getAvailableBots } = await import('./session-manager.js');
  return getAvailableBots(ds.larkAppId, ds.chatId);
}

async function buildPromotedOpeningCliInput(
  ds: DaemonSession,
  head: QueuedActivationTailEntry,
  availableBots: Array<{ name: string; displayName: string; openId: string }>,
): Promise<CliTurnPayload> {
  const { getBot } = await import('../bot-registry.js');
  // Fail closed: without the bot config we cannot build the real opening
  // envelope. Throw so the caller preserves the durable tail for an exact
  // retry instead of silently promoting a follow-up-shaped first turn.
  const selfBot = getBot(ds.larkAppId);
  const botCfg = selfBot.config;
  const effectiveCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? botCfg.cliId;
  const [
    { buildNewTopicCliInput },
    { sessionCliPathOverride },
    { plannedOpeningBackendType },
    { sessionPromptInjection },
    { localeForBot },
    { removePromptContextForTurn },
    { codexAppSteerFields },
  ] = await Promise.all([
    import('./session-manager.js'),
    import('./cli-selection-snapshot.js'),
    import('./opening-backend.js'),
    import('./prompt-injection.js'),
    import('../i18n/index.js'),
    import('../services/prompt-context-store.js'),
    import('../utils/codex-app-steerable.js'),
  ]);

  if (head.turnId) {
    removePromptContextForTurn(ds.session.sessionId, head.turnId);
  }

  const source = head.openingSource;
  const prior = head.cliInput;
  const rebuilt = buildNewTopicCliInput(
    head.userPrompt,
    ds.session.sessionId,
    effectiveCliId,
    sessionCliPathOverride(ds.session, botCfg),
    source?.attachments,
    source?.mentions,
    availableBots,
    undefined,
    { name: selfBot.botName, openId: selfBot.botOpenId },
    localeForBot(ds.larkAppId),
    source?.sender,
    {
      larkAppId: ds.larkAppId,
      chatId: ds.chatId,
      whiteboardId: ds.session.whiteboardId,
      substituteTrigger: source?.substituteTrigger,
      displayText: prior.displayText ?? source?.codexAppText,
      codexAppText: source?.codexAppText,
      acceptedInput: source?.acceptedInput,
      codexAppApplicationContext: source?.codexAppApplicationContext,
      codexAppMessageContext: source?.codexAppMessageContext,
      ...(source?.attachmentRefusals?.length ? { attachmentRefusals: source.attachmentRefusals } : {}),
      linkRefMode: prior.linkRefs?.mode,
      linkRefSourceType: source?.linkRefSourceType,
      trustedCaller: prior.trustedCaller,
      solo: source?.solo ?? ds.soloSession,
      selfMention: { name: selfBot.botName, openId: selfBot.botOpenId },
      ...(source?.traexRpcContextEnabled ? { traexRpcContextEnabled: true } : {}),
      larkToolResume: false,
      turnId: head.turnId,
      sessionBackendType: plannedOpeningBackendType(ds, effectiveCliId, botCfg),
      promptInjection: sessionPromptInjection(ds),
    },
  );

  let mergedCodexAppInput: CliTurnPayload['codexAppInput'];
  if (prior.codexAppInput) {
    if (rebuilt.codexAppInput) {
      mergedCodexAppInput = {
        ...rebuilt.codexAppInput,
        ...(!rebuilt.codexAppInput.localImages?.length && prior.codexAppInput.localImages?.length
          ? { localImages: prior.codexAppInput.localImages.map(img => ({ ...img })) }
          : {}),
        ...(prior.codexAppInput.steerTargetTurnId && !rebuilt.codexAppInput.steerTargetTurnId
          ? { steerTargetTurnId: prior.codexAppInput.steerTargetTurnId }
          : {}),
        ...(prior.codexAppInput.clientUserMessageId && !rebuilt.codexAppInput.clientUserMessageId
          ? { clientUserMessageId: prior.codexAppInput.clientUserMessageId }
          : {}),
      };
    } else {
      mergedCodexAppInput = prior.codexAppInput;
    }
  }

  const localImages = rebuilt.localImages?.length
    ? rebuilt.localImages
    : prior.localImages?.length
      ? [...prior.localImages]
      : undefined;

  return {
    content: rebuilt.content,
    ...(rebuilt.displayText
      ? { displayText: rebuilt.displayText }
      : prior.displayText
        ? { displayText: prior.displayText }
        : {}),
    ...(rebuilt.compactRole ? { compactRole: rebuilt.compactRole } : {}),
    ...(rebuilt.hookEnvelope ? { hookEnvelope: rebuilt.hookEnvelope } : {}),
    ...(mergedCodexAppInput ? { codexAppInput: mergedCodexAppInput } : {}),
    ...(localImages ? { localImages } : {}),
    ...(prior.linkRefs
      ? { linkRefs: prior.linkRefs }
      : rebuilt.linkRefs
        ? { linkRefs: rebuilt.linkRefs }
        : {}),
    ...codexAppSteerFields(prior),
    ...(prior.trustedCaller ? { trustedCaller: prior.trustedCaller } : {}),
    ...(prior.trustedController ? { trustedController: prior.trustedController } : {}),
  };
}

/** Upgrade a fresh restored tail head to a full opening before its promotion.
 * Existing full-opening payloads pass through unchanged; all reconstruction
 * failures propagate so the caller can retain the durable head for retry. */
export async function upgradeRestoredQueuedActivationHeadToOpening(
  ds: DaemonSession,
  head: QueuedActivationTailEntry,
): Promise<CliTurnPayload | undefined> {
  if (ds.session.cliSessionId || head.cliInput.isFollowUp !== true) return head.cliInput;
  const availableBots = await fetchAvailableBotsForPromotedOpening(ds);
  return buildPromotedOpeningCliInput(ds, head, availableBots);
}

export type CancelledPendingOpeningCommitOutcome =
  | { kind: 'cancelled_idle'; cancelledTurnId?: string }
  | { kind: 'promoted_tail'; cancelledTurnId?: string; forkAccepted: boolean }
  | { kind: 'retry_pending' }
  | { kind: 'aborted' };

/**
 * Shared atomic commit-time handler when the pending opening turn was stopped
 * before `forkWorker` ran (either during `maybeCreateDefaultWorktree` or
 * pre-admission while `withBotTurnMutation` awaited `getAvailableBots` /
 * `prepareTurn`). Never forks the cancelled opening turn; promotes the oldest
 * legitimately queued follow-up turn in `queuedActivationTail` if one exists
 * (upgrading it to a full new-topic opening on a brand-new session), replays
 * an already-promoted activation journal cleanly if a prior `forkWorker` threw,
 * or leaves the session cleanly idle with `initialUserTurnPending` set.
 */
export async function settleCancelledPendingOpeningInCommit(
  ds: DaemonSession,
  opts: {
    expectedTurnId?: string;
    pinWorkingDir: () => void;
    /** Optional atomic launch-selection commit (e.g. topic-start directory +
     *  validated modelPin write) invoked synchronously only right before
     *  promoting/forking a surviving tail head after every async check and
     *  `isStillCurrent()` have passed. Must return a rollback callback invoked
     *  if promotion or fork fails/aborts. Never called on cancelled-idle or
     *  aborted paths. */
    commitLaunchSelection?: () => () => void;
    /** When true (topic-start confirmation form), a rejected or throwing
     *  promoted-tail fork preserves `pendingRepo` and stripped confirmation-form
     *  metadata (`requiresConfirmation`, card id, `preparedWorktree`, empty
     *  prompt) so the user can retry from the exact same card without consuming
     *  it or re-wrapping the already-promoted activation journal. */
    retainTopicStartRetry?: boolean;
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
  const buildStrippedTopicStartRetrySetup = (
    setup: PendingRepoSetup | undefined,
  ): PendingRepoSetup | undefined => {
    if (!opts.retainTopicStartRetry) return undefined;
    const meta = extractPendingRepoSetupMeta(setup) ?? ds.pendingOpeningStop?.setupMeta;
    if (!meta?.requiresConfirmation) return undefined;
    return { ...meta, prompt: '' };
  };

  const forkPromotedJournal = (
    cancelledTurnId: string | undefined,
    onForkFailure?: () => void,
  ): CancelledPendingOpeningCommitOutcome => {
    const promotedInput = ds.session.queuedActivationInput!;
    const promotedTurnId = ds.session.queuedActivationTurnId;
    const sourceMessageId = opts.wasAutoWorktree && promotedTurnId
      ? ds.session.turnReplyContexts?.[promotedTurnId]?.sourceMessageId
      : undefined;
    const forkInput = opts.isCodexApp ? '' : promotedInput;
    const forkTurnOpts = {
      resume: ds.session.queuedActivationResume ?? false,
      ...(promotedTurnId ? { turnId: promotedTurnId } : {}),
      ...(ds.session.queuedActivationDispatchAttempt !== undefined
        ? { dispatchAttempt: ds.session.queuedActivationDispatchAttempt }
        : {}),
      ...(promotedInput.trustedCaller
        ? { trustedCaller: promotedInput.trustedCaller }
        : {}),
    };
    const forkOptions = sourceMessageId && promotedTurnId && opts.observeAutoWorktreeReaction
      ? opts.observeAutoWorktreeReaction(ds, sourceMessageId, promotedTurnId)
      : undefined;
    let forkAccepted: boolean;
    try {
      forkAccepted = (forkOptions !== undefined
        ? opts.forkWorker(ds, forkInput, forkTurnOpts, forkOptions)
        : opts.forkWorker(ds, forkInput, forkTurnOpts)) !== false;
    } catch (err) {
      // Clear the promoted prompt mirror and initialStartPending so a retry
      // via commitRepoSelection / /repo re-enters the promoted-journal path
      // directly without double-wrapping or losing turnId.
      ds.pendingPrompt = undefined;
      ds.pendingPromptEnqueuedAt = undefined;
      ds.initialStartPending = false;
      try {
        onForkFailure?.();
      } catch { /* best-effort rollback must not mask the original forkWorker error */ }
      opts.publishAttentionPatch(ds);
      throw err;
    }
    ds.pendingPrompt = undefined;
    ds.pendingPromptEnqueuedAt = undefined;
    if (!forkAccepted && opts.retainTopicStartRetry) {
      // Keep the topic-start confirmation card retryable instead of consuming
      // it or clearing pendingRepo when forkWorker declines the launch.
      ds.initialStartPending = false;
      onForkFailure?.();
      opts.publishAttentionPatch(ds);
      return { kind: 'retry_pending' };
    }
    if (!forkAccepted && opts.commitLaunchSelection) {
      onForkFailure?.();
    }
    ds.pendingRepo = false;
    ds.initialStartPending = forkAccepted ? ds.session.queuedActivationPending === true : false;
    opts.publishAttentionPatch(ds);
    return { kind: 'promoted_tail', cancelledTurnId, forkAccepted };
  };

  const restoredCardTurnId = persistedCancelledCardTurnId(ds.session);
  let cancelledTurnId = ds.pendingOpeningStop?.turnId ?? opts.expectedTurnId;
  const resolvedCancelledCardTurnId = (): string | undefined => cancelledTurnId ?? restoredCardTurnId;
  const needsCancel = (ds.pendingOpeningStop !== undefined && !ds.pendingOpeningStop.committed)
    || hasBufferedPendingOpening(ds);

  // Path 1: A prior attempt already promoted the tail head into the durable
  // activation journal, then forkWorker returned false or threw before clearing
  // pendingRepo. Replay that exact promoted journal without re-promoting or re-wrapping.
  if (!needsCancel && hasRecoverablePromotedActivation(ds.session)) {
    if (ds.session.status !== 'active' || !opts.isStillCurrent() || (ds.worker && !ds.worker.killed)) {
      return { kind: 'aborted' };
    }
    transferPendingOpeningStopReceipt(ds);
    const promotedTurnId = ds.session.queuedActivationTurnId;
    opts.ensureSessionWhiteboard(ds);
    if (promotedTurnId) await opts.prepareTurn?.(ds, promotedTurnId);
    if (
      ds.session.status !== 'active'
      || !opts.isStillCurrent()
      || (ds.worker && !ds.worker.killed)
      || !hasRecoverablePromotedActivation(ds.session)
      || ds.session.queuedActivationTurnId !== promotedTurnId
    ) {
      return { kind: 'aborted' };
    }
    const priorWorkingDir = ds.workingDir;
    const priorSessionWorkingDir = ds.session.workingDir;
    const priorRiffRepoDirs = ds.session.riffRepoDirs ? [...ds.session.riffRepoDirs] : undefined;
    const priorPendingRepoSetup = ds.session.pendingRepoSetup;
    const retrySetup = buildStrippedTopicStartRetrySetup(priorPendingRepoSetup);
    const priorCancelledPreparationTurnIds = ds.session.cancelledPreparationTurnIds
      ? [...ds.session.cancelledPreparationTurnIds]
      : undefined;
    recordCancelledPreparationTurn(ds.session, restoredCardTurnId);
    // Clear pendingRepoSetup atomically with committing the validated launch
    // selection right before forkWorker so a successful launch (or post-commit
    // crash) never leaves a stale confirmation gate on disk. Restore retry
    // metadata atomically with workingDir/modelPin rollback if fork fails.
    if (priorPendingRepoSetup) ds.session.pendingRepoSetup = undefined;
    let rollbackLaunch: (() => void) | undefined;
    if (opts.commitLaunchSelection) {
      try {
        rollbackLaunch = opts.commitLaunchSelection();
      } catch (err) {
        ds.session.pendingRepoSetup = priorPendingRepoSetup;
        ds.session.cancelledPreparationTurnIds = priorCancelledPreparationTurnIds;
        throw err;
      }
    } else {
      opts.pinWorkingDir();
      try {
        sessionStore.updateSession(ds.session);
      } catch (err) {
        ds.workingDir = priorWorkingDir;
        ds.session.workingDir = priorSessionWorkingDir;
        ds.session.riffRepoDirs = priorRiffRepoDirs;
        ds.session.pendingRepoSetup = priorPendingRepoSetup;
        ds.session.cancelledPreparationTurnIds = priorCancelledPreparationTurnIds;
        throw err;
      }
      rollbackLaunch = () => {
        ds.workingDir = priorWorkingDir;
        ds.session.workingDir = priorSessionWorkingDir;
        ds.session.riffRepoDirs = priorRiffRepoDirs;
        sessionStore.updateSession(ds.session);
      };
    }
    return forkPromotedJournal(resolvedCancelledCardTurnId(), () => {
      if (retrySetup) ds.session.pendingRepoSetup = retrySetup;
      else if (priorPendingRepoSetup && !opts.retainTopicStartRetry) {
        ds.session.pendingRepoSetup = priorPendingRepoSetup;
      }
      rollbackLaunch?.();
    });
  }

  const hasTail = hasPendingQueuedActivationTail(ds.session);

  // Path 2: No queued tail — atomically persist cancellation (if pending),
  // workingDir pin, setup cleanup, and initialUserTurnPending in ONE store
  // write. Any persistence error rolls back all in-memory fields without
  // transferring a false committed stop receipt or wedging pendingRepo.
  if (!hasTail) {
    let targetTurnId = cancelledTurnId;
    if (needsCancel) {
      if (ds.session.status !== 'active' || !ds.pendingRepo || (ds.worker && !ds.worker.killed)) {
        return { kind: 'aborted' };
      }
      const activeTurnId = pendingOpeningTurnId(ds);
      targetTurnId = activeTurnId ?? ds.pendingOpeningStop?.turnId;
      if (opts.expectedTurnId !== undefined && targetTurnId !== opts.expectedTurnId) {
        return { kind: 'aborted' };
      }
      if (!hasBufferedPendingOpening(ds) && !ds.pendingOpeningStop) {
        return { kind: 'aborted' };
      }
      if (targetTurnId) cancelledTurnId = targetTurnId;
    }

    const openingTurnIds = needsCancel
      ? filterRetirableOpeningTurnIds(ds, collectPendingOpeningTurnIds(ds, targetTurnId))
      : (cancelledTurnId ? filterRetirableOpeningTurnIds(ds, [cancelledTurnId]) : []);
    const preparationTurnIds = needsCancel
      ? filterRetirableOpeningTurnIds(ds, collectPendingPreparationTurnIds(ds, targetTurnId))
      : [];
    const priorWorkingDir = ds.workingDir;
    const priorSession = {
      workingDir: ds.session.workingDir,
      riffRepoDirs: ds.session.riffRepoDirs ? [...ds.session.riffRepoDirs] : undefined,
      queued: ds.session.queued,
      queuedPrompt: ds.session.queuedPrompt,
      queuedCodexAppText: ds.session.queuedCodexAppText,
      queuedCodexAppMessageContext: ds.session.queuedCodexAppMessageContext,
      queuedAttachmentRefusals: ds.session.queuedAttachmentRefusals,
      pendingRepoSetup: ds.session.pendingRepoSetup,
      cancelledActivationTurnIds: ds.session.cancelledActivationTurnIds
        ? [...ds.session.cancelledActivationTurnIds]
        : undefined,
      cancelledPreparationTurnIds: ds.session.cancelledPreparationTurnIds
        ? [...ds.session.cancelledPreparationTurnIds]
        : undefined,
      initialUserTurnPending: ds.session.initialUserTurnPending,
    };

    // Upgrade the pre-independent-journal nested key in the SAME write that
    // removes its setup owner, so two consecutive crashes cannot strand it.
    recordCancelledPreparationTurn(ds.session, restoredCardTurnId);
    if (needsCancel) {
      if (openingTurnIds.length > 0) {
        ds.session.cancelledActivationTurnIds = [
          ...new Set([...(ds.session.cancelledActivationTurnIds ?? []), ...openingTurnIds]),
        ];
      }
      for (const prepTurnId of preparationTurnIds) {
        recordCancelledPreparationTurn(ds.session, prepTurnId);
      }
    }
    opts.pinWorkingDir();
    ds.session.pendingRepoSetup = undefined;
    ds.session.queued = false;
    ds.session.queuedPrompt = undefined;
    ds.session.queuedCodexAppText = undefined;
    ds.session.queuedCodexAppMessageContext = undefined;
    ds.session.queuedAttachmentRefusals = undefined;
    if (!ds.adoptedFrom) ds.session.initialUserTurnPending = true;

    try {
      sessionStore.updateSession(ds.session);
    } catch (err) {
      ds.workingDir = priorWorkingDir;
      ds.session.workingDir = priorSession.workingDir;
      ds.session.riffRepoDirs = priorSession.riffRepoDirs;
      ds.session.queued = priorSession.queued;
      ds.session.queuedPrompt = priorSession.queuedPrompt;
      ds.session.queuedCodexAppText = priorSession.queuedCodexAppText;
      ds.session.queuedCodexAppMessageContext = priorSession.queuedCodexAppMessageContext;
      ds.session.queuedAttachmentRefusals = priorSession.queuedAttachmentRefusals;
      ds.session.pendingRepoSetup = priorSession.pendingRepoSetup;
      ds.session.cancelledActivationTurnIds = priorSession.cancelledActivationTurnIds;
      ds.session.cancelledPreparationTurnIds = priorSession.cancelledPreparationTurnIds;
      ds.session.initialUserTurnPending = priorSession.initialUserTurnPending;
      if (needsCancel) {
        if (ds.pendingOpeningStop && !ds.pendingOpeningStop.committed) {
          ds.pendingOpeningStop = undefined;
        }
        return { kind: 'aborted' };
      }
      throw err;
    }

    if (needsCancel) {
      clearBufferedPendingOpeningFields(ds, targetTurnId);
      ds.pendingOpeningStop = {
        ...(ds.pendingOpeningStop ?? {}),
        turnId: targetTurnId,
        committed: true,
      };
    }
    retireCancelledOpeningTurnArtifacts(ds, openingTurnIds);
    transferPendingOpeningStopReceipt(ds);
    opts.markInitialUserTurnPending(ds);
    ds.pendingRepo = false;
    ds.initialStartPending = false;
    opts.publishAttentionPatch(ds);
    return { kind: 'cancelled_idle', cancelledTurnId: resolvedCancelledCardTurnId() };
  }

  // Path 3: Queued tail exists — commit M1 cancellation (retaining stripped
  // setup on disk until promotion succeeds), prepare the head, upgrade it to a
  // full opening when this session has never started, promote atomically, then fork.
  if (needsCancel) {
    const res = commitPendingOpeningCancellation(
      ds,
      opts.expectedTurnId ? { expectedTurnId: opts.expectedTurnId } : undefined,
    );
    if (!res.cancelled) return { kind: 'aborted' };
    if (res.turnId) cancelledTurnId = res.turnId;
  } else if (cancelledTurnId) {
    retireCancelledOpeningTurnArtifacts(ds, [cancelledTurnId]);
  }

  transferPendingOpeningStopReceipt(ds);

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
    return { kind: 'cancelled_idle', cancelledTurnId: resolvedCancelledCardTurnId() };
  };

  // Prepare the exact next head BEFORE consuming it. A rejection therefore
  // leaves both the stripped setup and the durable tail intact for an exact
  // retry, instead of rebuilding an already-promoted payload as a new opening.
  const preparedHead = nextPendingQueuedActivationHead(ds.session);
  const preparedTurnId = preparedHead?.turnId;
  const resolvePreparedTailHead = (): QueuedActivationTailEntry | undefined => {
    if (ds.session.status !== 'active' || !opts.isStillCurrent() || (ds.worker && !ds.worker.killed)) {
      return undefined;
    }
    if (!preparedHead) return undefined;
    const liveHead = nextPendingQueuedActivationHead(ds.session);
    if (!liveHead || liveHead.id !== preparedHead.id || liveHead.turnId !== preparedHead.turnId) {
      return undefined;
    }
    return liveHead;
  };
  if (!resolvePreparedTailHead()) {
    return { kind: 'aborted' };
  }
  if (preparedTurnId && !opts.canPrepareTurn(ds, preparedTurnId)) {
    opts.pinWorkingDir();
    return finishPromotionRefused();
  }
  opts.ensureSessionWhiteboard(ds);
  if (preparedTurnId) await opts.prepareTurn?.(ds, preparedTurnId);
  if (!resolvePreparedTailHead()) {
    return { kind: 'aborted' };
  }

  let upgradedHead: QueuedActivationTailEntry | undefined;
  let priorHeadCliInput: CliTurnPayload | undefined;
  if (preparedHead && shouldUpgradeTailHeadToOpening(ds, preparedHead)) {
    const availableBots = await fetchAvailableBotsForPromotedOpening(ds);
    const liveHead = resolvePreparedTailHead();
    if (!liveHead) {
      return { kind: 'aborted' };
    }
    const upgradedInput = await buildPromotedOpeningCliInput(ds, liveHead, availableBots);
    const verifiedHead = resolvePreparedTailHead();
    if (!verifiedHead || verifiedHead !== liveHead || !upgradedInput) {
      // Defensive fail-closed guard: abort if the head changed/cancelled across
      // async module imports or the builder returned no real opening payload.
      return { kind: 'aborted' };
    }
    upgradedHead = verifiedHead;
    priorHeadCliInput = verifiedHead.cliInput;
    verifiedHead.cliInput = upgradedInput;
  }

  const priorWorkingDir = ds.workingDir;
  const priorSessionWorkingDir = ds.session.workingDir;
  const priorRiffRepoDirs = ds.session.riffRepoDirs ? [...ds.session.riffRepoDirs] : undefined;
  const priorPendingRepoSetup = ds.session.pendingRepoSetup;
  const retrySetup = buildStrippedTopicStartRetrySetup(priorPendingRepoSetup);
  const priorInitialUserTurnPending = ds.session.initialUserTurnPending;
  const priorCancelledPreparationTurnIds = ds.session.cancelledPreparationTurnIds
    ? [...ds.session.cancelledPreparationTurnIds]
    : undefined;

  if (retrySetup) {
    // Topic-start confirmation form: write stripped confirmation-gate metadata
    // atomically WITH tail promotion BEFORE committing dir/model. Every crash
    // point then observes a consistent durable state:
    //  - Crash after promotion, before launch-selection commit (or after fork
    //    failure rollback): pendingRepoSetup.requiresConfirmation=true +
    //    uncommitted dir/model → restore rebuilds the confirmation card and
    //    never auto-forks M2 without confirmed dir/model.
    //  - Crash after launch-selection commit: pendingRepoSetup=undefined +
    //    committed workingDir/modelPin → restore recovers M2 with the exact
    //    confirmed dir/model.
    recordCancelledPreparationTurn(ds.session, restoredCardTurnId);
    ds.session.pendingRepoSetup = retrySetup;
    delete ds.session.initialUserTurnPending;
    let promoted = false;
    try {
      promoted = opts.promoteQueuedActivationTail(ds, { send: false });
    } catch (err) {
      if (upgradedHead && priorHeadCliInput) upgradedHead.cliInput = priorHeadCliInput;
      ds.session.pendingRepoSetup = priorPendingRepoSetup;
      ds.session.initialUserTurnPending = priorInitialUserTurnPending;
      ds.session.cancelledPreparationTurnIds = priorCancelledPreparationTurnIds;
      throw err;
    }
    if (!promoted || !ds.session.queuedActivationPending || !ds.session.queuedActivationInput) {
      if (upgradedHead && priorHeadCliInput) upgradedHead.cliInput = priorHeadCliInput;
      ds.session.pendingRepoSetup = priorPendingRepoSetup;
      ds.session.initialUserTurnPending = priorInitialUserTurnPending;
      ds.session.cancelledPreparationTurnIds = priorCancelledPreparationTurnIds;
      return finishPromotionRefused();
    }

    const promotedTurnId = ds.session.queuedActivationTurnId;
    if (preparedTurnId && promotedTurnId !== preparedTurnId) {
      ds.pendingPrompt = undefined;
      ds.pendingPromptEnqueuedAt = undefined;
      // Keep pendingRepo aligned with the persisted requiresConfirmation gate
      // (retrySetup) on disk instead of clearing pendingRepo while leaving a
      // confirmation gate durable.
      ds.pendingRepo = true;
      ds.initialStartPending = false;
      opts.publishAttentionPatch(ds);
      return { kind: 'aborted' };
    }

    // Atomically clear the confirmation gate TOGETHER with committing the
    // validated workingDir/modelPin right before forkWorker.
    ds.session.pendingRepoSetup = undefined;
    let rollbackLaunch: () => void;
    if (opts.commitLaunchSelection) {
      try {
        rollbackLaunch = opts.commitLaunchSelection();
      } catch (err) {
        ds.session.pendingRepoSetup = retrySetup;
        throw err;
      }
    } else {
      opts.pinWorkingDir();
      try {
        sessionStore.updateSession(ds.session);
      } catch (err) {
        ds.workingDir = priorWorkingDir;
        ds.session.workingDir = priorSessionWorkingDir;
        ds.session.riffRepoDirs = priorRiffRepoDirs;
        ds.session.pendingRepoSetup = retrySetup;
        throw err;
      }
      rollbackLaunch = () => {
        ds.workingDir = priorWorkingDir;
        ds.session.workingDir = priorSessionWorkingDir;
        ds.session.riffRepoDirs = priorRiffRepoDirs;
        sessionStore.updateSession(ds.session);
      };
    }

    return forkPromotedJournal(resolvedCancelledCardTurnId(), () => {
      ds.session.pendingRepoSetup = retrySetup;
      rollbackLaunch();
    });
  }

  // Non-topic-start paths: apply directory (and any custom commitLaunchSelection)
  // before promoting so the promoter removes pendingRepoSetup together with
  // the tokened head in one store write.
  let rollbackLaunch: (() => void) | undefined;
  let persistLaunchRollback = false;
  if (opts.commitLaunchSelection) {
    try {
      rollbackLaunch = opts.commitLaunchSelection();
    } catch (err) {
      if (upgradedHead && priorHeadCliInput) upgradedHead.cliInput = priorHeadCliInput;
      throw err;
    }
  } else {
    opts.pinWorkingDir();
    persistLaunchRollback = true;
    rollbackLaunch = () => {
      ds.workingDir = priorWorkingDir;
      ds.session.workingDir = priorSessionWorkingDir;
      ds.session.riffRepoDirs = priorRiffRepoDirs;
    };
  }

  recordCancelledPreparationTurn(ds.session, restoredCardTurnId);
  ds.session.pendingRepoSetup = undefined;
  delete ds.session.initialUserTurnPending;
  let promoted = false;
  try {
    promoted = opts.promoteQueuedActivationTail(ds, { send: false });
  } catch (err) {
    if (upgradedHead && priorHeadCliInput) upgradedHead.cliInput = priorHeadCliInput;
    ds.session.pendingRepoSetup = priorPendingRepoSetup;
    ds.session.initialUserTurnPending = priorInitialUserTurnPending;
    ds.session.cancelledPreparationTurnIds = priorCancelledPreparationTurnIds;
    rollbackLaunch();
    throw err;
  }
  if (!promoted || !ds.session.queuedActivationPending || !ds.session.queuedActivationInput) {
    if (upgradedHead && priorHeadCliInput) upgradedHead.cliInput = priorHeadCliInput;
    ds.session.pendingRepoSetup = priorPendingRepoSetup;
    ds.session.initialUserTurnPending = priorInitialUserTurnPending;
    ds.session.cancelledPreparationTurnIds = priorCancelledPreparationTurnIds;
    rollbackLaunch();
    return finishPromotionRefused();
  }

  const promotedTurnId = ds.session.queuedActivationTurnId;
  if (preparedTurnId && promotedTurnId !== preparedTurnId) {
    // No inbound can reorder the tail under the mutation lease, but fail closed
    // if a custom promoter ever selects a different, unprepared head.
    ds.pendingPrompt = undefined;
    ds.pendingPromptEnqueuedAt = undefined;
    ds.pendingRepo = false;
    ds.initialStartPending = true;
    if (opts.commitLaunchSelection) {
      rollbackLaunch();
    } else if (persistLaunchRollback) {
      rollbackLaunch();
      if (priorPendingRepoSetup && !opts.retainTopicStartRetry) {
        ds.session.pendingRepoSetup = priorPendingRepoSetup;
      }
      sessionStore.updateSession(ds.session);
    }
    opts.publishAttentionPatch(ds);
    return { kind: 'aborted' };
  }

  return forkPromotedJournal(resolvedCancelledCardTurnId(), () => {
    if (priorPendingRepoSetup && !opts.retainTopicStartRetry) {
      ds.session.pendingRepoSetup = priorPendingRepoSetup;
    }
    rollbackLaunch?.();
    if (persistLaunchRollback) {
      sessionStore.updateSession(ds.session);
    }
  });
}
