/**
 * Deterministic merged-turn membership for turns that a CLI folded mid-turn
 * into an already-running host turn (Claude `attachment(queued_command)`).
 *
 * Membership state lives in the dependency-free `turn-absorption-state.ts`
 * leaf so low-level state modules can consult sameMergedTurnGroup without
 * pulling in the reply-target/session-store module graph. The coverage and
 * folding verdicts below add reply-destination and ledger evidence on top.
 */
import type { CodexAppDeliverySink } from '../types.js';
import type { DaemonSession } from './types.js';
import { isHttpVirtualSession } from './types.js';
import { parseReplyMessageTarget } from './reply-message.js';
import { replyTargetKey, type SessionReplyTarget } from './reply-target.js';
import { isDutyTurn, isDutyOwnerTurn } from '../utils/duty-turn.js';
import {
  absorbedHostForTurn,
  absorbedMembersOfHost,
  canonicalMergedHostTurnId,
  clearTurnAbsorption,
  recordTurnAbsorbedMembers,
  recordTurnAbsorption,
  sameMergedTurnGroup,
  type AbsorbedTurnHost,
} from './turn-absorption-state.js';

export {
  absorbedHostForTurn,
  absorbedMembersOfHost,
  canonicalMergedHostTurnId,
  clearTurnAbsorption,
  recordTurnAbsorbedMembers,
  recordTurnAbsorption,
  sameMergedTurnGroup,
};

export type { AbsorbedTurnHost };

export type AbsorbedTurnCoverage = 'settled' | 'host_execution' | 'pre_send_unmarked';

/** Whether two turns in a chat-scope session address the exact same Lark reply
 *  destination. Thread-scope sessions share one root thread and always return
 *  true; missing chat-scope metadata fails closed (false), except for two
 *  target-less daemon trigger turns that are still bound to the public IM sink
 *  of this chat (see {@link sameChatReplyDestination}).
 *
 *  Native gateways (WeCom/DingTalk/riff) drive http-virtual sessions whose
 *  synthetic chat id (`http_async_*`/`http_wait_*`/`headless_*`) is the whole
 *  destination: one session maps to one post/group with no Lark reply target
 *  metadata. The mid-turn `native_input_consumed` path already treats these as
 *  same-destination; the terminal confirmation/cleanup/historical branches
 *  all funnel through this helper, so the exemption lives here to keep the
 *  absorption link from being cleared at `turn_terminal` (which would let the
 *  merged answer be re-delivered per member).
 *
 *  A missing target is ambiguous: it may be a flat-chat trigger (no anchor was
 *  ever recorded), a `replyTargets`-only topic anchor (`inheritTriggerReplyAnchor`),
 *  or a record that was pruned after the 32/256-entry windows. We therefore
 *  consult both per-turn tables, fail closed on unparseable or known-evicted
 *  destinations, and only extend the chat-default exemption to server-minted
 *  `trg_…` turns whose sink is the public IM chat — HTTP wait/async turns return
 *  to their caller only and cannot cover a group turn's failure card. */
type ChatDestinationDs = Pick<
  DaemonSession,
  | 'scope'
  | 'session'
  | 'pendingWaitPromises'
  | 'asyncTriggerResults'
  | 'settledHttpTerminalTurns'
  | 'suppressedFinalOutputTurns'
  | 'acceptedInputTurns'
  | 'settledInputTurns'
> & { chatId?: string };

type TurnDestinationEvidence =
  | { kind: 'target'; target: SessionReplyTarget }
  | { kind: 'invalid' }
  | { kind: 'evicted' }
  | { kind: 'absent' };

type LedgerEntry = NonNullable<DaemonSession['session']['codexAppDispatchLedger']>[number];
type ReplyContext = NonNullable<DaemonSession['session']['turnReplyContexts']>[string];
type DeliverySinkHistory = NonNullable<ReplyContext['deliverySinkByAttempt']>;

const TURN_LEVEL_SINK_KEY = 'turn';
const LEGACY_ATTEMPT_SINK_KEY = 'legacy';

function sinkKey(dispatchAttempt: number | undefined): string {
  return dispatchAttempt === undefined ? LEGACY_ATTEMPT_SINK_KEY : String(dispatchAttempt);
}

interface SinkHistoryState {
  history: DeliverySinkHistory;
  order: string[];
}

function sinkHistoryState(
  turnId: string,
  context: ReplyContext,
  previousLedger?: readonly LedgerEntry[],
): SinkHistoryState {
  const history: DeliverySinkHistory = { ...(context.deliverySinkByAttempt ?? {}) };
  let summaryKey: string | undefined;
  if (context.deliverySink) {
    summaryKey = context.deliverySinkAttempt !== undefined
      ? sinkKey(context.deliverySinkAttempt)
      : context.deliverySinkOrder?.at(-1)
        ?? (previousLedger?.some(entry => entry.turnId === turnId && entry.dispatchAttempt === undefined)
          ? LEGACY_ATTEMPT_SINK_KEY
          : TURN_LEVEL_SINK_KEY);
    history[summaryKey] ??= context.deliverySink;
  }
  const order = [...(context.deliverySinkOrder ?? [])];
  for (const key of Object.keys(history).sort((a, b) => sinkHistoryOrder(a) - sinkHistoryOrder(b))) {
    if (!order.includes(key)) order.push(key);
  }
  if (summaryKey && history[summaryKey]) {
    const index = order.indexOf(summaryKey);
    if (index >= 0) order.splice(index, 1);
    order.push(summaryKey);
  }
  return { history, order };
}

function sinkHistoryOrder(key: string): number {
  if (key === TURN_LEVEL_SINK_KEY) return -2;
  if (key === LEGACY_ATTEMPT_SINK_KEY) return -1;
  const attempt = Number(key);
  return Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : -3;
}

function normalizedSinkOrder(history: DeliverySinkHistory, order: readonly string[]): string[] {
  const normalized = [...new Set(order.filter(key => history[key] !== undefined))];
  for (const key of Object.keys(history).sort((a, b) => sinkHistoryOrder(a) - sinkHistoryOrder(b))) {
    if (!normalized.includes(key)) normalized.push(key);
  }
  return normalized;
}

function latestSinkInHistory(
  history: DeliverySinkHistory,
  order: readonly string[],
): { sink: CodexAppDeliverySink; attempt?: number } | undefined {
  const key = normalizedSinkOrder(history, order).at(-1);
  if (!key) return undefined;
  const attempt = sinkHistoryOrder(key) >= 0 ? Number(key) : undefined;
  return { sink: history[key]!, ...(attempt !== undefined ? { attempt } : {}) };
}

function applySinkHistory(context: ReplyContext, state: SinkHistoryState): void {
  const latest = latestSinkInHistory(state.history, state.order);
  if (!latest) {
    delete context.deliverySinkByAttempt;
    delete context.deliverySinkOrder;
    delete context.deliverySink;
    delete context.deliverySinkAttempt;
    return;
  }
  context.deliverySinkByAttempt = state.history;
  context.deliverySinkOrder = normalizedSinkOrder(state.history, state.order);
  context.deliverySink = latest.sink;
  if (latest.attempt === undefined) delete context.deliverySinkAttempt;
  else context.deliverySinkAttempt = latest.attempt;
}

export interface TurnDeliverySinkSnapshot {
  deliverySink?: CodexAppDeliverySink;
  deliverySinkAttempt?: number;
  deliverySinkByAttempt?: DeliverySinkHistory;
  deliverySinkOrder?: string[];
}

export function snapshotTurnDeliverySink(ds: ChatDestinationDs, turnId: string): TurnDeliverySinkSnapshot {
  const context = ds.session.turnReplyContexts?.[turnId];
  return {
    ...(context?.deliverySink !== undefined ? { deliverySink: context.deliverySink } : {}),
    ...(context?.deliverySinkAttempt !== undefined ? { deliverySinkAttempt: context.deliverySinkAttempt } : {}),
    ...(context?.deliverySinkByAttempt !== undefined
      ? { deliverySinkByAttempt: { ...context.deliverySinkByAttempt } }
      : {}),
    ...(context?.deliverySinkOrder !== undefined
      ? { deliverySinkOrder: [...context.deliverySinkOrder] }
      : {}),
  };
}

export function restoreTurnDeliverySink(
  ds: ChatDestinationDs,
  turnId: string,
  snapshot: TurnDeliverySinkSnapshot,
): void {
  const context = ds.session.turnReplyContexts?.[turnId];
  if (!context) return;
  delete context.deliverySink;
  delete context.deliverySinkAttempt;
  delete context.deliverySinkByAttempt;
  delete context.deliverySinkOrder;
  if (snapshot.deliverySink !== undefined) context.deliverySink = snapshot.deliverySink;
  if (snapshot.deliverySinkAttempt !== undefined) context.deliverySinkAttempt = snapshot.deliverySinkAttempt;
  if (snapshot.deliverySinkByAttempt !== undefined) {
    context.deliverySinkByAttempt = { ...snapshot.deliverySinkByAttempt };
  }
  if (snapshot.deliverySinkOrder !== undefined) {
    context.deliverySinkOrder = [...snapshot.deliverySinkOrder];
  }
}

export function resolveTurnDeliverySink(
  ds: ChatDestinationDs,
  turnId: string,
  dispatchAttempt?: number,
): CodexAppDeliverySink | 'unknown' {
  const armedThrough = dispatchAttempt !== undefined
    ? ds.suppressedFinalOutputTurns?.get(turnId)
    : undefined;
  if (armedThrough !== undefined && dispatchAttempt! <= armedThrough) return 'suppressed';

  if (isDutyTurn(turnId) || isDutyOwnerTurn(turnId)) return 'http_wait';
  if (ds.pendingWaitPromises?.has(turnId)) return 'http_wait';
  if (ds.asyncTriggerResults?.has(turnId)) return 'http_async';
  if (ds.settledHttpTerminalTurns?.has(turnId)) return 'http_wait';

  const entries = ds.session.codexAppDispatchLedger?.filter(entry => entry.turnId === turnId) ?? [];
  let ledgerEntry: LedgerEntry | undefined;
  if (dispatchAttempt !== undefined) {
    ledgerEntry = entries.find(entry => entry.dispatchAttempt === dispatchAttempt);
  } else if (entries.length > 0) {
    // Ledger order is acceptance order. An attempt-less accept may legitimately
    // follow a numeric attempt, so attempt numbers alone cannot order recency.
    ledgerEntry = entries.at(-1);
  }
  if (ledgerEntry) return ledgerEntry.deliverySink ?? 'lark';

  const context = ds.session.turnReplyContexts?.[turnId];
  if (dispatchAttempt !== undefined) {
    const history = context?.deliverySinkByAttempt;
    const historicalSink = history?.[sinkKey(dispatchAttempt)];
    if (historicalSink) return historicalSink;
    if (history && Object.keys(history).length > 0) return 'unknown';
    if (context?.deliverySink && (context.deliverySinkAttempt === undefined
      || context.deliverySinkAttempt === dispatchAttempt)) {
      return context.deliverySink;
    }
    return 'unknown';
  }
  if (context?.deliverySinkByAttempt) {
    const state = sinkHistoryState(turnId, context);
    const latest = latestSinkInHistory(state.history, state.order);
    if (latest) return latest.sink;
  }
  return context?.deliverySink ?? 'unknown';
}

export function isProgramOnlySinkTurn(
  ds: ChatDestinationDs,
  turnId: string,
  dispatchAttempt?: number,
): boolean {
  const sink = resolveTurnDeliverySink(ds, turnId, dispatchAttempt);
  return sink !== 'lark' && sink !== 'unknown';
}

/** Record one accepted attempt without discarding older durable evidence. */
export function recordTurnDeliverySink(
  ds: ChatDestinationDs,
  turnId: string,
  sink: CodexAppDeliverySink,
  dispatchAttempt?: number,
): void {
  const context = ds.session.turnReplyContexts?.[turnId];
  if (!context) return;
  const state = sinkHistoryState(turnId, context);
  const key = sinkKey(dispatchAttempt);
  state.history[key] = sink;
  state.order = [...state.order.filter(candidate => candidate !== key), key];
  applySinkHistory(context, state);
}

/** Reconcile history with the remaining ledger after cancellation. The rollback
 * identity is an object so an attempt-less legacy dispatch can be removed too. */
export function syncTurnDeliverySinkFromLedger(
  ds: ChatDestinationDs,
  turnId: string,
  rollback?: { dispatchAttempt?: number; previousLedger?: readonly LedgerEntry[] },
): void {
  const context = ds.session.turnReplyContexts?.[turnId];
  if (!context) return;
  const state = sinkHistoryState(turnId, context, rollback?.previousLedger);
  if (rollback) {
    const key = sinkKey(rollback.dispatchAttempt);
    delete state.history[key];
    state.order = state.order.filter(candidate => candidate !== key);
  }
  const entries = ds.session.codexAppDispatchLedger?.filter(entry => entry.turnId === turnId) ?? [];
  for (const entry of entries) {
    const key = sinkKey(entry.dispatchAttempt);
    state.history[key] = entry.deliverySink ?? 'lark';
    state.order = [...state.order.filter(candidate => candidate !== key), key];
  }
  applySinkHistory(context, state);
}

/** Positive admission/settlement evidence for the current worker generation.
 *  Runtime maps are cleared at generation end and absent after restart; without
 *  this proof a missing destination cannot be told apart from a pruned one, so
 *  historical replay must stay fail-closed. Keys are `turnId\0dispatchAttempt`. */
function hasLiveInputEvidence(ds: ChatDestinationDs, turnId: string): boolean {
  for (const entry of ds.acceptedInputTurns?.values() ?? []) {
    if (entry?.turnId === turnId) return true;
  }
  for (const key of ds.settledInputTurns?.keys() ?? []) {
    if (key.split('\0', 1)[0] === turnId) return true;
  }
  return false;
}

function resolveTurnDestination(ds: ChatDestinationDs, turnId: string): TurnDestinationEvidence {
  const contextTarget = ds.session.turnReplyContexts?.[turnId]?.target;
  if (contextTarget !== undefined) {
    const parsed = parseReplyMessageTarget(contextTarget);
    // An explicit but unparseable target must stay fail-closed rather than be
    // mistaken for a target-less chat-default trigger.
    return parsed ? { kind: 'target', target: parsed } : { kind: 'invalid' };
  }
  const replyEntry = ds.session.replyTargets?.[turnId];
  const rootMessageId = replyEntry?.rootMessageId;
  if (typeof rootMessageId === 'string' && rootMessageId.length > 0) {
    // `oc_…` is a chat id, never a thread root: the destination is the chat.
    if (rootMessageId.startsWith('oc_')) {
      return { kind: 'target', target: { mode: 'plain', chatId: ds.chatId ?? rootMessageId } };
    }
    return {
      kind: 'target',
      target: replyEntry?.quoteOnly
        ? { mode: 'quote', rootMessageId }
        : { mode: 'thread', rootMessageId },
    };
  }
  // The per-turn maps are bounded (32 reply targets / 256 contexts). A pruned
  // turn whose admission time is retained must not be treated as target-less.
  if (ds.session.replyTargetsEvictedAt?.[turnId]) return { kind: 'evicted' };
  return { kind: 'absent' };
}

export function sameChatReplyDestination(
  ds: ChatDestinationDs,
  hostTurnId: string,
  memberTurnId: string,
  options: { hostDispatchAttempt?: number; memberDispatchAttempt?: number } = {},
): boolean {
  if (ds.scope === 'thread') return true;
  if (isHttpVirtualSession(ds.chatId ?? ds.session?.chatId)) return true;
  const hostSink = resolveTurnDeliverySink(ds, hostTurnId, options.hostDispatchAttempt);
  const memberSink = resolveTurnDeliverySink(ds, memberTurnId, options.memberDispatchAttempt);
  const sinkCompatible = (a: CodexAppDeliverySink | 'unknown', b: CodexAppDeliverySink | 'unknown'): boolean => {
    if (a === b) return true;
    // Unknown may be a legacy public turn, so it remains compatible only with
    // another unknown/public sink — never with a proven non-Lark consumer.
    if (a === 'unknown') return b === 'lark';
    if (b === 'unknown') return a === 'lark';
    return false;
  };
  // An explicitly selected attempt must have exact evidence. A newer summary or
  // a different attempt's ledger entry must never stand in for it.
  if ((options.hostDispatchAttempt !== undefined && hostSink === 'unknown')
    || (options.memberDispatchAttempt !== undefined && memberSink === 'unknown')) {
    return false;
  }
  if (!sinkCompatible(hostSink, memberSink)) return false;
  const hostProgramOnly = hostSink !== 'lark' && hostSink !== 'unknown';
  const memberProgramOnly = memberSink !== 'lark' && memberSink !== 'unknown';
  const host = resolveTurnDestination(ds, hostTurnId);
  const member = resolveTurnDestination(ds, memberTurnId);
  if (host.kind === 'invalid' || member.kind === 'invalid') return false;
  if (host.kind === 'evicted' || member.kind === 'evicted') return false;
  if (host.kind === 'target' || member.kind === 'target') {
    return host.kind === 'target'
      && member.kind === 'target'
      && replyTargetKey(host.target) === replyTargetKey(member.target);
  }
  // Both turns have no retained destination record and no eviction trace. Only
  // daemon-minted triggers bound to the public IM sink default to this chat, and
  // only while current-generation admission/settlement evidence still exists:
  // after generation end/restart those maps are empty and replay must fail closed.
  if (hostProgramOnly || memberProgramOnly) return false;
  if (!hostTurnId.startsWith('trg_') || !memberTurnId.startsWith('trg_')) return false;
  return hasLiveInputEvidence(ds, hostTurnId) && hasLiveInputEvidence(ds, memberTurnId);
}

/** Whether two turns in a private-reply session belong to the exact same human
 *  recipient. Prefers the exact inbound requester (`requesterOpenId` /
 *  `replyTargets[turnId].senderOpenId`) and refuses to treat a third-party
 *  quoted author (`replyTargetSenderOpenId` paired with a foreign `quoteTargetId`)
 *  as the requester. Missing sender metadata fails closed (false). */
export function samePrivateReplySender(
  ds: Pick<DaemonSession, 'session'>,
  hostTurnId: string,
  memberTurnId: string,
): boolean {
  const senderOf = (turnId: string): string | undefined => {
    const ctx = ds.session.turnReplyContexts?.[turnId];
    if (ctx?.requesterOpenId) return ctx.requesterOpenId;
    const replyTargetSender = ds.session.replyTargets?.[turnId]?.senderOpenId;
    if (replyTargetSender) return replyTargetSender;
    const isForeignQuote = ctx?.quoteTargetId !== undefined
      && ctx.quoteTargetId !== turnId
      && (ctx.sourceMessageId === undefined || ctx.quoteTargetId !== ctx.sourceMessageId);
    if (isForeignQuote) return undefined;
    return ctx?.replyTargetSenderOpenId;
  };
  const hostSender = senderOf(hostTurnId);
  const memberSender = senderOf(memberTurnId);
  return !!hostSender && !!memberSender && hostSender === memberSender;
}

export interface AbsorbedTurnCoverageInput {
  turnId: string;
  turnDispatchAttempt?: number;
  turnMarkTimeMs?: number;
  hostTurnId: string | undefined;
  hostDispatchAttempt?: number;
  /** Whether the host turn is a synthesised local/scheduled turn (`local-*`, `scheduled-*`). */
  hostIsLocal?: boolean;
  /** This absorbed turn delivered its own explicit final or final_output. */
  hasOwnFinal: boolean;
  /** Durable per-turn ledger proof that the member's own final was delivered.
   * Unlike a transient marker, this permits a completed terminal and the
   * external-final display protocol after a later host failure. */
  ownFinalDelivered?: boolean;
  /** Host turn delivered (or has ledger evidence of) an explicit `botmux send --response-kind final`. */
  hostHasExplicitFinal: boolean;
  /** Host's explicit final durably settled this turn (#3880 settledAbsorbedTurnIds / legacy marker). */
  settledByHostFinal: boolean;
  /** Ledger lookup status for the host turn's explicit final. */
  ledgerKind?: 'ledger' | 'legacy' | 'unknown';
  /** Timestamp at which the host turn's explicit final was sent. */
  hostFinalSentAtMs?: number;
  /** Delivery kind recorded on the host final's bridge/ledger marker. */
  hostFinalDeliveryKind?: string;
  /** True when the host's explicit final carried flags that forbid settling
   *  absorbed follow-ups (e.g. `--reply-to`, `--quote`, routing override, excluded send kind). */
  hostFinalSettlementIneligible?: boolean;
  /** Wall-clock ms sampled BEFORE the worker persisted `absorbedIntoTurnId` on
   *  the PID marker for this turn. When `<= hostFinalSentAtMs`, `cli.ts` already
   *  evaluated this turn through #3880's settlement gate; omission from
   *  `settledByHostFinal` then means an explicit gate refusal that must stay fail-closed. */
  absorbedMarkerWrittenAtMs?: number;
  /** Cross-principal isolation detected incompatible or unproven principals between host and member. */
  crossPrincipalMismatch?: boolean;
  /** Both host and absorbed member ended in a failed/ambiguous terminal
   *  propagated from the host's failure (e.g. StopFailure / API error). An
   *  earlier explicit final on the host must not prevent failure-folding. */
  hostAndMemberFailed?: boolean;
}

/** Worker-side deterministic classification of whether an absorbed turn was
 *  covered by its host turn's execution/final, or must remain standalone. */
export function resolveAbsorbedTurnCoverage(
  input: AbsorbedTurnCoverageInput,
): AbsorbedTurnCoverage | undefined {
  if (!input.hostTurnId || input.hostTurnId === input.turnId) return undefined;
  if (input.hasOwnFinal && input.ownFinalDelivered !== true) return undefined;
  // Non-Lark / local / scheduled hosts have no unified Lark reply card and may
  // suppress output/failure terminals; never fold a real Lark turn into them.
  if (input.hostIsLocal === true || !input.hostTurnId.startsWith('om_')) return undefined;
  if (input.turnDispatchAttempt !== undefined || input.hostDispatchAttempt !== undefined) return undefined;
  if (input.turnId.startsWith('schedule:') || input.turnId.startsWith('wf:')) return undefined;
  if (input.crossPrincipalMismatch) return undefined;
  // Positive own-final delivery settles the member, not the host's remaining
  // work. Keep all host/attempt/XPI guards above: this is not permission to
  // merge an otherwise ineligible destination.
  if (input.ownFinalDelivered === true) return 'settled';
  if (!input.hostHasExplicitFinal) return 'host_execution';
  // A durable host final that explicitly settled this member is stronger than
  // a later host failure: the member's answer already went out. Failure folding
  // only covers members that were NOT settled by that earlier final.
  if (input.settledByHostFinal) return 'settled';
  if (input.hostAndMemberFailed === true) return 'host_execution';
  if (input.ledgerKind === 'unknown') return undefined;
  if (input.hostFinalSettlementIneligible) return undefined;
  if (input.hostFinalDeliveryKind !== undefined && input.hostFinalDeliveryKind !== 'current_session_send') {
    return undefined;
  }
  if (input.turnMarkTimeMs === undefined || input.hostFinalSentAtMs === undefined) return undefined;
  // TOCTOU: input was folded AFTER host's final was sent; host's answer could
  // not have addressed it.
  if (input.turnMarkTimeMs > input.hostFinalSentAtMs) return undefined;
  if (input.ledgerKind === 'legacy') return 'pre_send_unmarked';
  // Ledger exists and did NOT settle this turn: if the PID marker already carried
  // `absorbedIntoTurnId` before the send, #3880's gate explicitly refused settlement
  // (e.g. --reply-to, destination mismatch, privateReply, XPI). Stay fail-closed.
  if (input.absorbedMarkerWrittenAtMs !== undefined && input.absorbedMarkerWrittenAtMs <= input.hostFinalSentAtMs) {
    return undefined;
  }
  return 'pre_send_unmarked';
}

export interface DaemonAbsorbedFoldInput {
  turnId: string;
  absorbedIntoTurnId?: string;
  absorbedCoverage?: AbsorbedTurnCoverage;
  /** Terminal status of this absorbed member turn (defaults to 'completed' when omitted). */
  status?: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
  /** True when this member turn already has a visible reply card (created or POST in flight). */
  memberHasVisibleCard?: boolean;
  /** Whether the daemon session's scope is `'thread'` or `'chat'`. */
  scope?: 'chat' | 'thread';
  /** Whether private-reply mode is active on this session. */
  privateReply: boolean;
  /** Required when `privateReply` is true (verified via host ledger or matching sender). */
  samePrivateReplyRecipient?: boolean;
  /** Whether the member turn came from a cross-chat followed thread. */
  memberHasCrossChatOrigin: boolean;
  /** Whether this turn has its own final card, externalFinal, carrier, or ledger final. */
  hasOwnFinal: boolean;
  /** Fail-closed #3911 rule: IM sink required an answer and neither this turn nor
   *  its host proved delivery. */
  requiresReplyUnanswered: boolean;
  /** Whether host and member share the same reply destination (or host ledger settled member). */
  sameDestination: boolean;
}

/** Daemon-side deterministic verdict for whether an absorbed member's terminal
 *  should silently fold into its host turn instead of creating/settling a
 *  standalone unified reply card or legacy receipt strip. */
export function shouldFoldAbsorbedTurnReplyCard(input: DaemonAbsorbedFoldInput): boolean {
  if (!input.absorbedIntoTurnId || input.absorbedIntoTurnId === input.turnId) return false;
  if (!input.absorbedCoverage) return false;
  // A failed/non-completed absorbed member that already created its own visible
  // card must update that existing card in place (never turn green or stay stuck
  // working). Only unshown queued/absorbed failures fold into the host card.
  if (input.status && input.status !== 'completed' && input.memberHasVisibleCard === true) {
    return false;
  }
  if (input.hasOwnFinal || input.requiresReplyUnanswered) return false;
  if (input.memberHasCrossChatOrigin) return false;
  if (input.privateReply && input.samePrivateReplyRecipient !== true) return false;
  if (!input.sameDestination) return false;
  if (input.absorbedCoverage === 'pre_send_unmarked') {
    return input.scope === 'thread';
  }
  return true;
}
