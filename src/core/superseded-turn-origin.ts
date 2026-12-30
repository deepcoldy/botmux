/**
 * Conversation-origin checks for interrupted / superseded turns in shared sessions.
 *
 * A turn A cut short to take a newer input may stay silent, close CoT as `done`,
 * render `superseded` ("Continued in a later message"), or borrow a merged final
 * ONLY when A's own reply destination (conversation / topic / private recipient)
 * actually has a live or completed follow-up. Otherwise A must finalize at its
 * own original reply location without cross-topic content forwarding.
 */
import type {
  CodexAppDispatchLedgerEntry,
  FrozenSessionReplyContext,
  FrozenSessionReplyTarget,
} from '../types.js';
import type { CodexAppSteerPolicy } from '../utils/codex-app-steerable.js';
import { TurnReplyCardStore } from '../services/turn-reply-card.js';
import { TurnSendLedger } from '../services/turn-send-ledger.js';
import { privateReplyEnabled } from './private-reply.js';
import { parseHintTurnId } from './decision-board/hint-turn-id.js';
import { parseReplyMessageTarget } from './reply-message.js';
import { chatSessionAnsweredRootAtTopLevel, replyTargetKey } from './reply-target.js';
import {
  resolveTurnDeliverySink,
  sameChatReplyDestination,
  samePrivateReplySender,
} from './turn-absorption.js';
import { isHttpVirtualSession, type DaemonSession } from './types.js';

const ROTATION_SUPERSEDED_ERROR_CODES: ReadonlySet<string> = new Set([
  'antigravity_conversation_retired',
  'pi_session_rotated',
]);

/** Local terminal, scheduled, workflow, board-hint, or maintenance turn IDs
 *  never represent an interactive IM conversation follow-up. */
export function isLocalOrMaintenanceTurnId(turnId: string | undefined): boolean {
  if (!turnId) return true;
  return turnId.startsWith('local-')
    || turnId.startsWith('codex-local-')
    || turnId.startsWith('scheduled-')
    || turnId.startsWith('schedule:')
    || turnId.startsWith('auto-compact:')
    || turnId.startsWith('wf:')
    || parseHintTurnId(turnId) !== null;
}

/** Synthetic or Decision Board turn IDs never correspond to a retryable inbound
 *  IM user message and must not spawn standalone Lark turn-failure cards.
 *  Non-silent `schedule:` and `wf:` turns still own their own failure notices. */
export function isNonImFailureCardTurnId(turnId: string | undefined): boolean {
  if (!turnId) return true;
  return turnId.startsWith('local-')
    || turnId.startsWith('codex-local-')
    || turnId.startsWith('scheduled-')
    || turnId.startsWith('auto-compact:')
    || turnId.startsWith('board:');
}

type CrossChatOrigin = NonNullable<CodexAppDispatchLedgerEntry['crossChatOrigin']>;

type ConversationSinkDs = Pick<
  DaemonSession,
  | 'scope'
  | 'chatId'
  | 'session'
  | 'pendingWaitPromises'
  | 'asyncTriggerResults'
  | 'settledHttpTerminalTurns'
  | 'suppressedFinalOutputTurns'
>;

function turnCrossChatOrigin(
  ds: Pick<DaemonSession, 'session'>,
  turnId: string,
): CrossChatOrigin | undefined {
  return ds.session.turnReplyContexts?.[turnId]?.crossChatOrigin
    ?? ds.session.replyTargets?.[turnId]?.crossChatOrigin;
}

export function sameCrossChatOriginValue(
  a: CrossChatOrigin | undefined,
  b: CrossChatOrigin | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.sourceChatId === b.sourceChatId
    && a.followedChatId === b.followedChatId
    && a.followedRootMessageId === b.followedRootMessageId;
}

export function sameCrossChatOrigin(
  ds: Pick<DaemonSession, 'session'>,
  turnA: string,
  turnB: string,
): boolean {
  return sameCrossChatOriginValue(turnCrossChatOrigin(ds, turnA), turnCrossChatOrigin(ds, turnB));
}

export function turnHasCrossChatOrigin(
  ds: Pick<DaemonSession, 'session'>,
  turnId: string,
): boolean {
  return turnCrossChatOrigin(ds, turnId) !== undefined;
}

function isChatScopedSession(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session'>,
): boolean {
  const scope = ds.scope ?? ds.session?.scope;
  return scope === 'chat' && !isHttpVirtualSession(ds.chatId ?? ds.session?.chatId);
}

/** Whether a follow-up reply (`threadTarget`) directly replied to an earlier
 *  top-level message (`plainTurnId`) in the same chat, promoting that plain
 *  message into the root of a Feishu thread.
 *
 *  Direction is deliberately one-way: replies inside `thread(om_A)` attach
 *  directly to `om_A` and therefore cover `plain(om_A)`, whereas a later
 *  top-level `plain` message does NOT land inside an existing `thread(om_A)`. */
function isPlainRootPromotedToThread(
  ds: ConversationSinkDs,
  plainTurnId: string,
  coveringTurnId: string,
  plainTarget: FrozenSessionReplyTarget | undefined,
  threadTarget: FrozenSessionReplyTarget | undefined,
  dispatchAttempt?: number,
  plainDispatchAttempt?: number,
): boolean {
  if (!plainTarget || !threadTarget) return false;
  if (plainTarget.mode !== 'plain' || threadTarget.mode !== 'thread') return false;
  // Promotion is a public-Lark relation. Unknown durable sink evidence fails
  // closed after restart; program-only sinks (HTTP/async/suppressed/doc comments)
  // cannot cover a public IM turn.
  if (resolveTurnDeliverySink(ds, plainTurnId, plainDispatchAttempt) !== 'lark') return false;
  if (resolveTurnDeliverySink(ds, coveringTurnId, dispatchAttempt) !== 'lark') return false;
  // `mode: 'plain'` also covers native-topic seeds whose opening message carries
  // thread_id but no root_id. Only an explicit top-level record (`inThread === false`)
  // is the promoted root; missing/legacy evidence stays fail-closed.
  if (!chatSessionAnsweredRootAtTopLevel(
    {
      scope: ds.scope ?? ds.session?.scope,
      turnReplyContexts: ds.session.turnReplyContexts,
    },
    plainTurnId,
  )) {
    return false;
  }
  const sessionChatId = ds.chatId ?? ds.session?.chatId;
  if (!sessionChatId || plainTarget.chatId !== sessionChatId) return false;
  const plainSourceId = ds.session.turnReplyContexts?.[plainTurnId]?.sourceMessageId
    ?? (plainTurnId.startsWith('om_') ? plainTurnId : undefined);
  return !!plainSourceId && threadTarget.rootMessageId === plainSourceId;
}

function chatReplyDestinationCoversTurn(
  ds: ConversationSinkDs,
  coveredTurnId: string,
  coveringTurnId: string,
  dispatchAttempt?: number,
): boolean {
  if (sameChatReplyDestination(ds, coveredTurnId, coveringTurnId, {
    memberDispatchAttempt: dispatchAttempt,
  })) return true;
  const coveredTarget = parseReplyMessageTarget(ds.session.turnReplyContexts?.[coveredTurnId]?.target);
  const coveringTarget = parseReplyMessageTarget(ds.session.turnReplyContexts?.[coveringTurnId]?.target);
  return isPlainRootPromotedToThread(
    ds,
    coveredTurnId,
    coveringTurnId,
    coveredTarget,
    coveringTarget,
    dispatchAttempt,
  );
}

/** Whether two distinct non-local turns address the exact same user-facing
 *  conversation (same topic/target in chat-scope — including when `turnB`
 *  directly replies to a top-level `plain` `turnA`, promoting `turnA` into
 *  its own thread root — same cross-chat thread if any, and same private-reply
 *  recipient when privateReply is enabled). Fails closed when required
 *  destination or recipient metadata is missing. */
export function sameTurnConversation(
  ds: ConversationSinkDs,
  turnA: string | undefined,
  turnB: string | undefined,
  options: { allowPlainRootPromotion?: boolean; dispatchAttempt?: number } = {},
): boolean {
  if (!turnA || !turnB || turnA === turnB) return false;
  if (isLocalOrMaintenanceTurnId(turnA) || isLocalOrMaintenanceTurnId(turnB)) return false;
  if (!sameCrossChatOrigin(ds, turnA, turnB)) return false;
  if (isChatScopedSession(ds)) {
    // Promotion proves interruption/follow-up coverage, not that a final sent
    // to the original top-level destination was delivered into the new thread.
    const sameDestination = options.allowPlainRootPromotion === false
      ? sameChatReplyDestination(ds, turnA, turnB)
      : chatReplyDestinationCoversTurn(ds, turnA, turnB, options.dispatchAttempt);
    if (!sameDestination) return false;
  }
  if (privateReplyEnabled(ds.session) && !samePrivateReplySender(ds, turnA, turnB)) return false;
  return true;
}

/** Whether a completed turn may silently retire or mark `externalFinal` based on
 *  `supersededFinalDelivered: true`. Own durable finals always pass; borrowed
 *  predecessor finals must prove same-conversation destination on shared/private
 *  sessions (identical contract for live terminals and historical restart replay). */
export function isSupersededFinalDeliveryEligible(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session'>,
  input: {
    turnId: string;
    supersededFinalDelivered?: boolean;
    supersededFinalSourceTurnId?: string;
    status: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
    hasOwnFinal: boolean;
    requiresReplyUnanswered: boolean;
    hasOwnFinalCard: boolean;
  },
): boolean {
  if (input.supersededFinalDelivered !== true) return false;
  if (input.status !== 'completed') return false;
  if (input.requiresReplyUnanswered) return false;
  if (input.hasOwnFinalCard) return false;
  if (input.hasOwnFinal) return true;
  if (turnHasCrossChatOrigin(ds, input.turnId)) return false;
  if (input.supersededFinalSourceTurnId && input.supersededFinalSourceTurnId !== input.turnId) {
    return sameTurnConversation(ds, input.supersededFinalSourceTurnId, input.turnId, {
      allowPlainRootPromotion: false,
    });
  }
  // Without an explicit source turnId, only a single-destination session without
  // private-reply splitting can safely assume the predecessor addressed the same user.
  if (isChatScopedSession(ds)) return false;
  if (privateReplyEnabled(ds.session)) return false;
  return true;
}

export interface SupersededFollowUpCheckOptions {
  errorCode?: string;
  /** Explicit replacing turn reported by the worker when known. */
  successorTurnId?: string;
  successorDispatchAttempt?: number;
  /** Worker positively observed that a local/terminal/scheduled turn replaced this turn. */
  successorIsLocal?: boolean;
  /** True when CodexBridgeQueue directly matched `successorTurnId` in the live transcript. */
  successorObservedInTranscript?: boolean;
  /** True during historical / restart replay where live in-memory worker maps may be empty. */
  historical?: boolean;
  /** Returns true when a candidate follow-up is known to have been rejected, failed, or cancelled. */
  isSuccessorRejectedOrFailed?: (candidateTurnId: string, dispatchAttempt?: number) => boolean;
  /** Returns true when a candidate follow-up is known to have already completed / delivered. */
  isSuccessorCompleted?: (candidateTurnId: string, dispatchAttempt?: number) => boolean;
}

function isAttemptSettled(
  ds: Pick<DaemonSession, 'settledInputTurns'>,
  turnId: string,
  dispatchAttempt: number | undefined,
): boolean {
  return ds.settledInputTurns?.has(`${turnId}\0${dispatchAttempt ?? ''}`) === true;
}

function isActivelyRecoveringTurn(
  ds: Pick<DaemonSession, 'session'>,
  candidateTurnId: string,
): boolean {
  const rec = ds.session.ordinaryTurnRecovery;
  return !!rec
    && (rec.status === 'running' || rec.status === 'backoff')
    && (rec.currentTurnId === candidateTurnId || rec.queuedLogicalTurnIds?.includes(candidateTurnId) === true);
}

/** Collect live unsettled attempts for `candidateTurnId` in the current worker
 *  generation or durable queues. A live newer attempt for the same `turnId`
 *  supersedes stale failure records from earlier attempts. */
function collectLiveAttemptsForTurn(
  ds: Pick<DaemonSession, 'acceptedInputTurns' | 'settledInputTurns' | 'workerGeneration' | 'session'>,
  candidateTurnId: string,
): Array<number | undefined> {
  const attempts: Array<number | undefined> = [];
  const pushUnique = (attempt: number | undefined): void => {
    if (!attempts.includes(attempt)) attempts.push(attempt);
  };
  if (ds.acceptedInputTurns) {
    for (const entry of ds.acceptedInputTurns.values()) {
      if (entry.turnId === candidateTurnId
        && entry.workerGeneration === ds.workerGeneration
        && !isAttemptSettled(ds, candidateTurnId, entry.dispatchAttempt)) {
        pushUnique(entry.dispatchAttempt);
      }
    }
  }
  for (const entry of ds.session.codexAppDispatchLedger ?? []) {
    if (entry.turnId === candidateTurnId
      && !isAttemptSettled(ds, candidateTurnId, entry.dispatchAttempt)) {
      pushUnique(entry.dispatchAttempt);
    }
  }
  if (ds.session.queuedActivationTail?.some(entry => entry.turnId === candidateTurnId)) {
    pushUnique(undefined);
  }
  if (isActivelyRecoveringTurn(ds, candidateTurnId)) {
    pushUnique(undefined);
  }
  return attempts;
}

function isTurnAttemptLiveInSession(
  ds: Pick<DaemonSession, 'acceptedInputTurns' | 'settledInputTurns' | 'workerGeneration' | 'session'>,
  candidateTurnId: string,
  requestedAttempt?: number,
): boolean {
  const liveAttempts = collectLiveAttemptsForTurn(ds, candidateTurnId);
  if (liveAttempts.length === 0) return false;
  if (requestedAttempt === undefined) return true;
  if (isAttemptSettled(ds, candidateTurnId, requestedAttempt)) return false;
  return liveAttempts.includes(requestedAttempt);
}

function latestLiveDispatchAttemptForTurn(
  ds: Pick<DaemonSession, 'acceptedInputTurns' | 'settledInputTurns' | 'workerGeneration' | 'session'>,
  candidateTurnId: string,
): number | undefined {
  const liveAttempts = collectLiveAttemptsForTurn(ds, candidateTurnId);
  let best: number | undefined;
  for (const attempt of liveAttempts) {
    if (attempt !== undefined && (best === undefined || attempt > best)) {
      best = attempt;
    }
  }
  return best;
}

/** Resolve Turn A's immutable original reply destination from durable
 *  `turnReplyContexts` (survives 32-entry `replyTargets` eviction and routes
 *  cross-chat followed-thread turns back to their followed thread root). */
export function frozenReplyTargetForTurnOrigin(
  ds: Pick<DaemonSession, 'scope' | 'session'>,
  turnId: string | undefined,
): FrozenSessionReplyTarget | undefined {
  if (!turnId) return undefined;
  const ctx = ds.session.turnReplyContexts?.[turnId];
  const cross = ctx?.crossChatOrigin ?? ds.session.replyTargets?.[turnId]?.crossChatOrigin;
  if (cross?.followedRootMessageId) {
    return { mode: 'thread', rootMessageId: cross.followedRootMessageId };
  }
  if (ctx?.target) {
    if (ds.scope === 'thread' && ctx.target.mode === 'plain') return undefined;
    return { ...ctx.target };
  }
  return undefined;
}

/** Freeze Turn A's original reply context (topic target + authenticated private-reply
 *  requester, excluding any third-party quoted author) so outbox retries keep the
 *  exact original recipient and destination even after bounded reply indexes prune
 *  `turnId`. */
export function frozenReplyContextForTurnOrigin(
  ds: Pick<DaemonSession, 'scope' | 'session'>,
  turnId: string | undefined,
): FrozenSessionReplyContext | undefined {
  if (!turnId) return undefined;
  const ctx = ds.session.turnReplyContexts?.[turnId];
  const replyTargetEntry = ds.session.replyTargets?.[turnId];
  const originTarget = frozenReplyTargetForTurnOrigin(ds, turnId);
  const target: FrozenSessionReplyTarget | undefined = originTarget
    ?? ctx?.target
    ?? (ds.scope === 'thread' && ds.session.rootMessageId
      ? { mode: 'thread', rootMessageId: ds.session.rootMessageId }
      : undefined);
  const requesterOpenId = ctx?.requesterOpenId ?? replyTargetEntry?.senderOpenId;
  if (!target || (!ctx && !requesterOpenId)) return undefined;
  const requesterIsBot = ctx?.requesterIsBot
    ?? (requesterOpenId
      ? replyTargetEntry?.participants?.find(p => p.openId === requesterOpenId)?.isBot
      : undefined);
  const isForeignQuote = ctx?.quoteTargetId !== undefined
    && ctx.quoteTargetId !== turnId
    && (ctx.sourceMessageId === undefined || ctx.quoteTargetId !== ctx.sourceMessageId);
  return {
    target: { ...target },
    ...(requesterOpenId ? { requesterOpenId } : {}),
    ...(requesterIsBot !== undefined ? { requesterIsBot } : {}),
    ...(ctx?.sourceMessageId ? { sourceMessageId: ctx.sourceMessageId } : {}),
    ...(ctx?.quoteTargetId ? { quoteTargetId: ctx.quoteTargetId } : {}),
    ...(!isForeignQuote && ctx?.replyTargetSenderOpenId
      ? { replyTargetSenderOpenId: ctx.replyTargetSenderOpenId }
      : {}),
    ...(!isForeignQuote && ctx?.replyTargetSenderIsBot !== undefined
      ? { replyTargetSenderIsBot: ctx.replyTargetSenderIsBot }
      : {}),
    ...(ctx?.crossChatOrigin ? { crossChatOrigin: { ...ctx.crossChatOrigin } } : {}),
    ...(ctx?.inThread !== undefined ? { inThread: ctx.inThread } : {}),
  };
}

function defaultSuccessorRejectedOrFailed(
  ds: Pick<DaemonSession, 'session' | 'settledInputTurns' | 'acceptedInputTurns' | 'workerGeneration'>,
  candidateTurnId: string,
  completed: boolean,
  dispatchAttempt?: number,
): boolean {
  if (completed) return false;
  // Exact attempt already settled without completion is definitively failed/rejected.
  if (dispatchAttempt !== undefined && isAttemptSettled(ds, candidateTurnId, dispatchAttempt)) {
    return true;
  }
  // A live unsettled attempt for this same turnId (e.g. an accepted retry attempt 2
  // after attempt 1 failed) supersedes stale turn-level failure records like
  // `lastFailedTurn`, `cancelledActivationTurnIds`, or an older settled attempt.
  if (isTurnAttemptLiveInSession(ds, candidateTurnId, dispatchAttempt)) {
    return false;
  }
  if (ds.session.lastFailedTurn?.turnId === candidateTurnId) return true;
  if (ds.session.cancelledActivationTurnIds?.includes(candidateTurnId)) return true;
  // Settled in this generation without completion (e.g. rejected or dropped) is not live.
  if (ds.settledInputTurns) {
    const prefix = `${candidateTurnId}\0`;
    for (const key of ds.settledInputTurns.keys()) {
      if (key.startsWith(prefix)) return true;
    }
  }
  return false;
}

/**
 * Determine whether an interrupted/superseded turn A genuinely has a live or
 * completed follow-up in A's OWN conversation.
 *
 * Works identically for live turn settlement and restart/historical recovery.
 */
export function hasSupersededSameConversationFollowUp(
  ds: Pick<
    DaemonSession,
    | 'scope'
    | 'chatId'
    | 'session'
    | 'workerGeneration'
    | 'acceptedInputTurns'
    | 'settledInputTurns'
    | 'currentTurnId'
    | 'lastCliInputTurnId'
  >,
  turnId: string,
  opts: SupersededFollowUpCheckOptions = {},
): boolean {
  if (!turnId || isLocalOrMaintenanceTurnId(turnId)) return false;
  if (opts.successorIsLocal === true) return false;

  const isCompleted = (candidateTurnId: string): boolean => {
    const attempt = candidateTurnId === opts.successorTurnId ? opts.successorDispatchAttempt : undefined;
    if (opts.isSuccessorCompleted?.(candidateTurnId, attempt) === true) return true;
    const lastTurn = ds.session.lastTurn;
    return lastTurn?.turnId === candidateTurnId
      && lastTurn.outcome === 'delivered'
      && (attempt === undefined || lastTurn.dispatchAttempt === attempt);
  };
  const isRejectedOrFailed = (candidateTurnId: string): boolean => {
    const attempt = candidateTurnId === opts.successorTurnId ? opts.successorDispatchAttempt : undefined;
    const completed = isCompleted(candidateTurnId);
    if (opts.isSuccessorRejectedOrFailed?.(candidateTurnId, attempt) === true) return true;
    return defaultSuccessorRejectedOrFailed(ds, candidateTurnId, completed, attempt);
  };

  const isRotationCode = opts.errorCode !== undefined && ROTATION_SUPERSEDED_ERROR_CODES.has(opts.errorCode);

  // 1. Explicit successor reported by the worker: evaluate it directly (fail closed).
  if (opts.successorTurnId !== undefined) {
    const succ = opts.successorTurnId;
    if (!sameTurnConversation(ds, turnId, succ, {
      dispatchAttempt: opts.successorDispatchAttempt,
    })) return false;
    if (isRejectedOrFailed(succ)) return false;
    if (opts.successorObservedInTranscript === true) return true;
    if (isRotationCode) return true;
    return isTurnAttemptLiveInSession(ds, succ, opts.successorDispatchAttempt) || isCompleted(succ);
  }

  // 2. Single-topic conversation rotation (/new, /fork in the user's own thread)
  //    stays quiet when there is no local/cross-topic contradiction. Shared
  //    chat-scope, private-reply, or cross-chat sessions still require positive proof.
  if (isRotationCode
    && !isChatScopedSession(ds)
    && !privateReplyEnabled(ds.session)
    && !turnHasCrossChatOrigin(ds, turnId)) {
    return true;
  }

  // 3. Scan live obligations (accepted inputs, Codex App ledger, queued tail, recovery).
  const liveCandidates = new Set<string>();
  if (ds.acceptedInputTurns) {
    for (const entry of ds.acceptedInputTurns.values()) {
      if (entry.workerGeneration === ds.workerGeneration
        && entry.turnId !== turnId
        && !isAttemptSettled(ds, entry.turnId, entry.dispatchAttempt)) {
        liveCandidates.add(entry.turnId);
      }
    }
  }
  for (const entry of ds.session.codexAppDispatchLedger ?? []) {
    if (entry.turnId !== turnId
      && !isAttemptSettled(ds, entry.turnId, entry.dispatchAttempt)) {
      liveCandidates.add(entry.turnId);
    }
  }
  for (const entry of ds.session.queuedActivationTail ?? []) {
    if (entry.turnId !== turnId) liveCandidates.add(entry.turnId);
  }
  const rec = ds.session.ordinaryTurnRecovery;
  if (rec && (rec.status === 'running' || rec.status === 'backoff')) {
    if (rec.currentTurnId && rec.currentTurnId !== turnId) liveCandidates.add(rec.currentTurnId);
    for (const qid of rec.queuedLogicalTurnIds ?? []) {
      if (qid && qid !== turnId) liveCandidates.add(qid);
    }
  }
  for (const candidateId of liveCandidates) {
    if (sameTurnConversation(ds, turnId, candidateId) && !isRejectedOrFailed(candidateId)) {
      return true;
    }
  }

  // 4. Scan already-completed same-conversation successors (covers historical
  //    replay after restart or batched drains where the successor already finished).
  const completedCandidates = new Set<string>();
  for (const candidateId of [
    ds.currentTurnId,
    ds.lastCliInputTurnId,
    ds.session.lastCliInputTurnId,
    ds.session.lastTurn?.turnId,
  ]) {
    if (candidateId && candidateId !== turnId) completedCandidates.add(candidateId);
  }
  for (const candidateId of completedCandidates) {
    if (sameTurnConversation(ds, turnId, candidateId)
      && !isRejectedOrFailed(candidateId)
      && isCompleted(candidateId)) {
      return true;
    }
  }

  return false;
}

interface CodexAppConversationEntry {
  turnId: string;
  deliverySink?: CodexAppDispatchLedgerEntry['deliverySink'];
  replyTarget?: FrozenSessionReplyTarget;
  quoteTargetId?: string;
  requesterOpenId?: string;
  replyTargetSenderOpenId?: string;
  crossChatOrigin?: CrossChatOrigin;
  codexAppSubstituteKey?: string;
}

function resolveEntryReplyTarget(
  ds: Pick<DaemonSession, 'session'>,
  entry: CodexAppConversationEntry,
): FrozenSessionReplyTarget | undefined {
  return entry.replyTarget ?? parseReplyMessageTarget(ds.session.turnReplyContexts?.[entry.turnId]?.target);
}

function resolveEntrySenderOpenId(
  ds: Pick<DaemonSession, 'session'>,
  entry: CodexAppConversationEntry,
): string | undefined {
  if (entry.requesterOpenId) return entry.requesterOpenId;
  const ctx = ds.session.turnReplyContexts?.[entry.turnId];
  if (ctx?.requesterOpenId) return ctx.requesterOpenId;
  const replyTargetSender = ds.session.replyTargets?.[entry.turnId]?.senderOpenId;
  if (replyTargetSender) return replyTargetSender;
  const quoteTargetId = entry.quoteTargetId ?? ctx?.quoteTargetId;
  const exactQuote = quoteTargetId !== undefined && (
    quoteTargetId === entry.turnId
    || (ctx?.sourceMessageId !== undefined && quoteTargetId === ctx.sourceMessageId)
  );
  const exactFollowedSender = !!(entry.crossChatOrigin ?? ctx?.crossChatOrigin)
    && ctx?.sourceMessageId === entry.turnId
    && ctx?.replyTargetSenderIsBot !== undefined;
  if (exactQuote || exactFollowedSender) {
    return entry.replyTargetSenderOpenId ?? ctx?.replyTargetSenderOpenId;
  }
  return undefined;
}

/** Whether two Codex App ledger entries share the same user-facing conversation
 *  (same delivery sink, same cross-chat origin, same topic/target in chat-scope,
 *  and same private-reply recipient when privateReply is enabled). */
export function codexAppLedgerEntriesShareConversation(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session'>,
  a: CodexAppConversationEntry,
  b: CodexAppConversationEntry,
): boolean {
  const sinkA = a.deliverySink ?? 'lark';
  const sinkB = b.deliverySink ?? 'lark';
  if (sinkA !== sinkB) return false;
  if (!sameCrossChatOriginValue(
    a.crossChatOrigin ?? turnCrossChatOrigin(ds, a.turnId),
    b.crossChatOrigin ?? turnCrossChatOrigin(ds, b.turnId),
  )) {
    return false;
  }
  if (sinkA === 'lark') {
    if (isChatScopedSession(ds)) {
      const targetA = resolveEntryReplyTarget(ds, a);
      const targetB = resolveEntryReplyTarget(ds, b);
      if (!targetA || !targetB) return false;
      if (replyTargetKey(targetA) !== replyTargetKey(targetB)) return false;
    }
    if (privateReplyEnabled(ds.session)) {
      const senderA = resolveEntrySenderOpenId(ds, a);
      const senderB = resolveEntrySenderOpenId(ds, b);
      if (!senderA || !senderB || senderA !== senderB) return false;
    }
  }
  return true;
}

/**
 * Prevent a Codex App message from steering across topics, cross-chat threads,
 * or private-reply recipients in a shared session.
 *
 * Downgrades cross-conversation `codexAppSteerable: true` to `codexAppReceiveSteer: true`
 * (already supported on the existing runner wire protocol) so the turn waits
 * serially behind the preceding conversation's turn while remaining eligible to
 * receive same-conversation follow-ups once it becomes root.
 */
export function scopeCodexAppSteerPolicyForSession(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session'>,
  basePolicy: CodexAppSteerPolicy,
  incoming: CodexAppConversationEntry,
): CodexAppSteerPolicy {
  const ledger = ds.session.codexAppDispatchLedger;
  if (!ledger || ledger.length === 0) return basePolicy;
  const previous = ledger[ledger.length - 1]!;
  if (basePolicy.codexAppSteerable === true) {
    if (codexAppLedgerEntriesShareConversation(ds, previous, incoming)) return basePolicy;
    return { codexAppReceiveSteer: true };
  }
  if (basePolicy.codexAppSubstituteKey) {
    if (previous.codexAppSubstituteKey === basePolicy.codexAppSubstituteKey
      && !codexAppLedgerEntriesShareConversation(ds, previous, incoming)) {
      return {};
    }
  }
  return basePolicy;
}

/** Daemon-side defense-in-depth for `disposition: 'steer_superseded'`:
 *  a Lark head may only be silently superseded when the immediate ledger
 *  successor addresses the exact same conversation (or directly replies to a
 *  top-level `plain` head, promoting it into the successor's thread root). */
export function codexAppSupersededHeadMatchesSuccessor(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session'>,
  settledHead: CodexAppDispatchLedgerEntry,
  nextSuccessor: CodexAppDispatchLedgerEntry | undefined,
): boolean {
  if (!nextSuccessor) return false;
  if ((settledHead.deliverySink ?? 'lark') !== 'lark') return true;
  if (codexAppLedgerEntriesShareConversation(ds, settledHead, nextSuccessor)) return true;
  if ((nextSuccessor.deliverySink ?? 'lark') !== 'lark' || !isChatScopedSession(ds)) return false;
  if (!sameCrossChatOriginValue(
    settledHead.crossChatOrigin ?? turnCrossChatOrigin(ds, settledHead.turnId),
    nextSuccessor.crossChatOrigin ?? turnCrossChatOrigin(ds, nextSuccessor.turnId),
  )) {
    return false;
  }
  const headTarget = resolveEntryReplyTarget(ds, settledHead);
  const nextTarget = resolveEntryReplyTarget(ds, nextSuccessor);
  if (!isPlainRootPromotedToThread(
    ds,
    settledHead.turnId,
    nextSuccessor.turnId,
    headTarget,
    nextTarget,
    nextSuccessor.dispatchAttempt,
    settledHead.dispatchAttempt,
  )) return false;
  if (privateReplyEnabled(ds.session)) {
    const headSender = resolveEntrySenderOpenId(ds, settledHead);
    const nextSender = resolveEntrySenderOpenId(ds, nextSuccessor);
    if (!headSender || !nextSender || headSender !== nextSender) return false;
  }
  return true;
}

/** Check whether this exact turn already has its own durable final answer
 *  (card final, external final, or send-ledger final) so interruption closure
 *  never overwrites or double-notifies an already-answered request. */
export function turnHasOwnDurableFinal(
  ds: Pick<DaemonSession, 'larkAppId' | 'session'>,
  dataDir: string | undefined,
  turnId: string,
  dispatchAttempt?: number,
): boolean {
  if (!dataDir || !turnId) return false;
  try {
    const record = new TurnReplyCardStore(dataDir).read({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId,
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    });
    if (record && ((record.finalDelivered === true && record.failureFinal !== true)
      || (!!record.finalCard && record.failureFinal !== true)
      || record.externalFinal === true)) {
      return true;
    }
  } catch { /* fail open to ledger check */ }
  try {
    const final = new TurnSendLedger(dataDir).readFinalForAttempt({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId,
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    });
    if (final?.messageId) return true;
  } catch { /* unreadable ledger -> no positive proof */ }
  return false;
}

/** Store-aware wrapper around {@link hasSupersededSameConversationFollowUp}
 *  shared identically by live turn settlement, historical restart replay,
 *  and `thinking_superseded` / HOL-drop settlement. */
export function hasSupersededSameConversationFollowUpWithStores(
  ds: Pick<
    DaemonSession,
    | 'larkAppId'
    | 'scope'
    | 'chatId'
    | 'session'
    | 'workerGeneration'
    | 'acceptedInputTurns'
    | 'settledInputTurns'
    | 'currentTurnId'
    | 'lastCliInputTurnId'
  >,
  dataDir: string | undefined,
  turnId: string,
  opts: SupersededFollowUpCheckOptions & {
    hasCompletedTurn?: (candidateTurnId: string, dispatchAttempt?: number) => boolean;
  } = {},
): boolean {
  const cardStore = dataDir ? new TurnReplyCardStore(dataDir) : undefined;
  const sendLedger = dataDir ? new TurnSendLedger(dataDir) : undefined;
  const attemptForCandidate = (candidateTurnId: string): number | undefined => {
    if (candidateTurnId === opts.successorTurnId && opts.successorDispatchAttempt !== undefined) {
      return opts.successorDispatchAttempt;
    }
    return latestLiveDispatchAttemptForTurn(ds, candidateTurnId);
  };
  const readCard = (candidateTurnId: string, dispatchAttempt: number | undefined = attemptForCandidate(candidateTurnId)) => {
    if (!cardStore) return undefined;
    try {
      return cardStore.read({
        larkAppId: ds.larkAppId,
        sessionId: ds.session.sessionId,
        turnId: candidateTurnId,
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
    } catch {
      return undefined;
    }
  };
  const hasNewerSettledAttempt = (candidateTurnId: string, attempt: number | undefined): boolean => {
    if (!ds.settledInputTurns) return false;
    const prefix = `${candidateTurnId}\0`;
    const base = attempt ?? -1;
    for (const key of ds.settledInputTurns.keys()) {
      if (!key.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length);
      if (suffix === '') continue;
      const num = Number(suffix);
      if (Number.isFinite(num) && num > base) return true;
    }
    return false;
  };
  const isCandidateCompleted = (candidateTurnId: string): boolean => {
    const dispatchAttempt = attemptForCandidate(candidateTurnId);
    if (opts.isSuccessorRejectedOrFailed?.(candidateTurnId, dispatchAttempt) === true) return false;
    if (opts.isSuccessorCompleted?.(candidateTurnId, dispatchAttempt) === true) return true;
    if (opts.hasCompletedTurn?.(candidateTurnId, dispatchAttempt) === true) return true;
    const lastTurn = ds.session.lastTurn;
    if (lastTurn?.turnId === candidateTurnId
      && lastTurn.outcome === 'delivered'
      && (dispatchAttempt === undefined || lastTurn.dispatchAttempt === dispatchAttempt)) {
      return true;
    }
    const card = readCard(candidateTurnId, dispatchAttempt);
    if (card && (card.phase === 'completed'
      || (card.finalDelivered === true && card.failureFinal !== true)
      || card.externalFinal === true)) {
      return true;
    }
    if (sendLedger) {
      try {
        if (sendLedger.readFinalForAttempt({
          larkAppId: ds.larkAppId,
          sessionId: ds.session.sessionId,
          turnId: candidateTurnId,
          ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
        })?.messageId) {
          return true;
        }
        // When no specific dispatchAttempt was requested (e.g. post-restart or
        // attempt-less terminal after `lastTurn` advanced), recognize a durable
        // completed attempt in the session's send ledger only if that turn has
        // no recorded failure/cancellation or newer unsettled/failed attempt.
        if (dispatchAttempt === undefined
          && ds.session.lastFailedTurn?.turnId !== candidateTurnId
          && !ds.session.cancelledActivationTurnIds?.includes(candidateTurnId)) {
          const finals = sendLedger.listFinalsForSession({
            larkAppId: ds.larkAppId,
            sessionId: ds.session.sessionId,
          }).filter(rec => rec.turnId === candidateTurnId && !!rec.final?.messageId);
          for (const rec of finals) {
            if (hasNewerSettledAttempt(candidateTurnId, rec.dispatchAttempt)) continue;
            const recCard = readCard(candidateTurnId, rec.dispatchAttempt);
            if (recCard && (recCard.phase === 'failed' || recCard.phase === 'cancelled' || recCard.phase === 'ambiguous')
              && !(recCard.finalDelivered === true && recCard.failureFinal !== true)
              && recCard.externalFinal !== true) {
              continue;
            }
            const nextAttempt = (rec.dispatchAttempt ?? -1) + 1;
            const nextCard = readCard(candidateTurnId, nextAttempt);
            if (nextCard && (nextCard.phase === 'failed' || nextCard.phase === 'cancelled' || nextCard.phase === 'ambiguous')
              && !(nextCard.finalDelivered === true && nextCard.failureFinal !== true)
              && nextCard.externalFinal !== true) {
              continue;
            }
            return true;
          }
        }
      } catch { /* unreadable ledger */ }
    }
    return false;
  };
  return hasSupersededSameConversationFollowUp(ds, turnId, {
    ...opts,
    isSuccessorCompleted: isCandidateCompleted,
    isSuccessorRejectedOrFailed: (candidateTurnId, attempt) => {
      const effectiveAttempt = attempt ?? attemptForCandidate(candidateTurnId);
      if (opts.isSuccessorRejectedOrFailed?.(candidateTurnId, effectiveAttempt) === true) return true;
      if (isCandidateCompleted(candidateTurnId)) return false;
      if (effectiveAttempt === undefined && isActivelyRecoveringTurn(ds, candidateTurnId)) {
        return false;
      }
      const card = readCard(candidateTurnId, effectiveAttempt);
      if (card && (card.phase === 'failed' || card.phase === 'cancelled' || card.phase === 'ambiguous')
        && !(card.finalDelivered === true && card.failureFinal !== true)
        && card.externalFinal !== true) {
        return true;
      }
      return false;
    },
  });
}
