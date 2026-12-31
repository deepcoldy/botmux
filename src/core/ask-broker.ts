/**
 * In-memory broker for `botmux ask` (v0.1.8).
 *
 * Holds the pending-ask registry, runs the deadline timers, and arbitrates
 * click resolution. IM-agnostic: the im/lark side wires a dispatcher via
 * `setCardDispatcher` so the broker doesn't import Lark types.
 *
 * §3 / §6 / §7 / §8 of /tmp/botmux-ask.md.
 */

import { hasAskForm, parseAskFormValues } from './ask-form.js';
import { randomUUID } from 'node:crypto';

import { logger } from '../utils/logger.js';
import { dashboardEventBus } from './dashboard-events.js';
import { gateHumanDecisionAttempt } from './human-decision-store.js';
import {
  askKeyFor,
  askPersistVersionForQuestions,
  dispatchUuidForAsk,
  HANDOFF_RETENTION_MS,
  type AskPersistStore,
  type PersistedAsk,
} from './ask-persist-store.js';
import type {
  AskCardDispatcher,
  AskClickOutcome,
  AskResult,
  CliPermissionOutcome,
  CreateAskInput,
  PendingAsk,
} from './ask-types.js';
import { AskDispatchError, nativeGatewayExecutionEndedResult, pickAskCardShell } from './ask-types.js';
import type { NativeGatewayAnswerAction } from './native-gateway-contract.js';
import { supportsAskCustomInput, parseAskCustomFields } from './ask-custom-input.js';
import { askChoiceProblem, splitAskTexts } from './ask-choice.js';
import { isHookPermissionAsk, isPermissionApprovalAsk, PERMISSION_ALLOW_ALWAYS_KEY } from './ask-hook/types.js';
import { allowsTaskOwnerAnswer, type AskOwnerBinding } from './ask-owner-answer.js';

/** Origins for which restart-resume + durable handoff are enabled. Only a
 *  caller that has a reconnecting claimant after a daemon restart may persist:
 *  the hook process survives in the CLI's tmux/persistent-backend session and
 *  re-POSTs with the same requestId. An explicit `botmux ask buttons` CLI exits
 *  on restart (no claimant) and a PTY-backend hook doesn't survive, so those
 *  must NOT persist/handoff — else they leave orphan records (codex P1-4). */
const RESUMABLE_ORIGINS = new Set(['hook']);

/** How long a dormant hook ask waits for its hook to re-attach before the CLI
 *  is treated as no longer waiting. A live hook re-POSTs with backoff capped at
 *  5s (cli.ts runHook); after a restart its requests are held behind the IPC
 *  ready gate, and this clock only starts once that gate opens. So a hook that
 *  is still there re-attaches within seconds — 60s leaves ≥12 retries of
 *  headroom on a loaded host. */
const HOOK_RECLAIM_GRACE_MS = 60_000;

interface InternalPending extends Omit<PendingAsk, 'selections'> {
  /** Stable identity = larkAppId.sessionId.originKind.requestId (see
   *  ask-persist-store.askKeyFor). NOT a bearer secret — scoped to the
   *  authenticated session so another session can't reclaim by reusing a
   *  requestId (codex P1-3). */
  askKey: string;
  /** Per-invocation id (hook generates once, reuses across reconnect retries). */
  requestId: string;
  /** Caller kind ('hook' | 'explicit' | …) namespacing the identity. */
  originKind: string;
  /** Whether this ask is eligible for persistence + restart resume (its origin
   *  has a reconnecting claimant). */
  resumable: boolean;
  /** Waiter Promise resolvers. Normally one; an active same-requestId replay
   *  (client reset mid-POST → re-POST) JOINS the same ask and adds another
   *  waiter here so all callers get the one result — no second ask/card
   *  (codex P1-1 active-replay). */
  waiters: Array<(result: AskResult) => void>;
  timeoutHandle?: NodeJS.Timeout;
  /** Relative timeout retained so host-owned asks can start the human action
   *  window only after the card is confirmed delivered. */
  timeoutMs: number;
  timeoutStartsAfterDelivery: boolean;
  timeoutStartedAt?: number;
  /** epoch ms when settle ran; undefined while still pending. */
  settledAt?: number;
  /** Terminal result, retained briefly after settle so a same-requestId replay
   *  in the ambiguous window gets the identical answer instead of a stale/new
   *  ask (codex P1-1). */
  terminalResult?: AskResult;
  /**
   * Restored from disk after a daemon restart, not yet re-claimed. See
   * reattachByRequest for the two sub-cases (awaiting click / stashed answer).
   */
  dormant?: boolean;
  /** Runtime-only fence captured by the daemon for hook permission cards.
   *  Restored dormant cards deliberately have no such live execution proof. */
  permissionOriginIsCurrent?: () => boolean;
  /** Durable handoff: a terminal result that arrived while dormant, held until
   *  the reconnecting hook claims it. */
  answeredResult?: AskResult;
  /** Absolute-expiry timer for an unclaimed handoff stash (codex P1-4). Armed on
   *  stash + on restore-of-a-stashed-answer; fires at answeredAt + retention to
   *  reap memory + disk together. Cleared when the hook claims the stash. */
  handoffExpiryHandle?: NodeJS.Timeout;
  /** Reclaim deadline for a dormant hook ask: fires if no hook re-attaches in
   *  time, invalidating the ask (and any stashed answer nobody can claim).
   *  Cleared on re-attach or settle. */
  reclaimHandle?: NodeJS.Timeout;
  /** Aborted immediately when `settle()` runs so in-flight upload/retry
   *  backoff sleeps exit without waiting out long Retry-After windows. */
  dispatchAbort?: AbortController;
  /**
   * 按问题序号（questionIndex）累积的勾选 key 集合。
   */
  selections: Map<number, Set<string>>;
  /**
   * True only for legacy pre-isolation v2 chat-scope records restored without
   * `topicIsolated: true` or `cardRootMessageId`: their original card topic was
   * never persisted, so text matching falls back to the pre-change chat-wide
   * predicate until reattach supplies a topic root or the ask settles.
   */
  legacyUnscopedChatText?: boolean;
}

const pending = new Map<string, InternalPending>();
let dispatcher: AskCardDispatcher | null = null;

/** The row predicate and the event payload deliberately use the same pending-set
 *  derivation. Never toggle the boolean per ask: two permission cards can overlap
 *  on one session, so settling one must not clear the other's needs-you signal. */
function hasPendingPermissionApprovalAsk(larkAppId: string, sessionId: string): boolean {
  return listPendingAsks().some(ask =>
    ask.larkAppId === larkAppId && ask.sessionId === sessionId && isPermissionApprovalAsk(ask));
}

/** Publish only at a permission ask's actual pending-state edges. The bus catches
 *  subscriber failures, so dashboard delivery cannot interrupt broker settlement. */
function publishPermissionPromptActive(ask: InternalPending): void {
  if (!isPermissionApprovalAsk(ask)) return;
  dashboardEventBus.publish({
    type: 'session.update',
    body: {
      sessionId: ask.sessionId,
      patch: { permissionPromptActive: hasPendingPermissionApprovalAsk(ask.larkAppId, ask.sessionId) },
    },
  });
}

/** Injected durable store (codex P1-4: no global-dataDir reads from the broker).
 *  Wired once at daemon bootstrap via setAskPersistStore; null → persistence is
 *  a no-op (unit tests that don't exercise restart-resume需要绑定各自 temp
 *  store，绝不回落到全局目录). */
let persistStore: AskPersistStore | null = null;
let explicitAskSessionChecker: ((ask: PendingAsk) => boolean) | null = null;

export function setExplicitAskSessionChecker(checker: (ask: PendingAsk) => boolean): void {
  explicitAskSessionChecker = checker;
}

/** Effective handoff-retention window. Defaults to the durable-store constant;
 *  a test may shrink it via `_setHandoffRetentionForTest` so the absolute-expiry
 *  reaper (codex P1-4) can be exercised with real timers instead of a 24h wait
 *  or fake-timer gymnastics around the async dispatch loop. */
let handoffRetentionMs: number = HANDOFF_RETENTION_MS;

/** Effective reclaim grace (tests shrink it via `_setHookReclaimGraceForTest`). */
let hookReclaimGraceMs: number = HOOK_RECLAIM_GRACE_MS;

/** Restored asks only start their reclaim clock once the daemon can actually
 *  serve the hook's re-POST (see startHookAskReclaim). */
let reclaimClockStarted = false;

/** Wire the durable persist store. Called once at daemon bootstrap with the
 *  real dir; tests inject a temp store (and only clean their own sentinel dir). */
export function setAskPersistStore(store: AskPersistStore | null): void {
  persistStore = store;
}

/** Shrink the handoff-retention window — for tests only, so the absolute-expiry
 *  reaper (codex P1-4) can be verified with a short real timer. Restored to the
 *  default by `_resetForTest`. */
export function _setHandoffRetentionForTest(ms: number): void {
  handoffRetentionMs = ms;
}

/** Shrink the dormant-hook reclaim grace — for tests only. Restored to the
 *  default by `_resetForTest`. */
export function _setHookReclaimGraceForTest(ms: number): void {
  hookReclaimGraceMs = ms;
}

/** Optional actor context for the talk check. Card-click paths (toggle/submit)
 *  omit it — Lark card-action callbacks carry no sender union / bot flag, so the
 *  checker degrades to the human `evaluateTalk(openId, chatType)`. The custom
 *  text-reply path (submitCustomReply) DOES have the full message event, so it
 *  passes actor context and the checker dispatches to the same predicate as the
 *  dispatcher gate / quota recheck (bot → evaluateBotTalk, human → evaluateTalk
 *  with the teamMember union leg). Without this, a cross-deployment team bot or a
 *  platform teamMember human answering by text is wrongly rejected. */
const answerActors = new WeakMap<AskResult, AskAnswerActor>();
/** In-process attribution, deliberately absent from the public AskResult JSON. */
export function askAnswerActorFor(result: AskResult): AskAnswerActor | undefined { return answerActors.get(result); }

/** Who clicked a card, and the topic that card sits in (undefined: the chat's top level). */
export interface AskCardClick { openId: string; rootMessageId: string | undefined }
/** Results settled by a card click that passed the nonce and talk gates. Lark only
 *  delivers card actions of real people, so the answerer is a person here; every other
 *  answer path (text, document, Desktop, gateway) leaves its result out, and so does a
 *  group card stored before topics were recorded, whose place is unknown. In process only, like
 *  answerActors. */
const cardClicks = new WeakMap<AskResult, AskCardClick>();
export function askCardClickFor(result: AskResult): AskCardClick | undefined { return cardClicks.get(result); }
function cardClickAnswer(ask: InternalPending, result: AskResult & { kind: 'answered' }): AskResult {
  if (!ask.legacyUnscopedChatText) {
    cardClicks.set(result, { openId: result.by, rootMessageId: normalizeCardRoot(ask.cardRootMessageId, ask.chatId)
      ?? normalizeCardRoot(ask.rootMessageId ?? undefined, ask.chatId) });
  }
  return result;
}

export interface AskAnswerActor {
  senderType?: 'user' | 'bot';
  /** Feishu-stamped bot sender (sender_type ∈ app|bot, or a cross-ref sibling). */
  botSender?: boolean;
  /** Bot-locked union (evaluateTalk teamBot leg / evaluateBotTalk). */
  senderUnionId?: string;
  /** Feishu-stamped bot app_id, paired with senderUnionId for external roster entries. */
  senderAppId?: string;
  /** Raw sender union (evaluateTalk teamMember leg — may be a human union). */
  memberUnionId?: string;
}

/** IM-side canTalk predicate, wired by the daemon at bootstrap. Lets the broker
 *  honour the bot's canTalk gate without importing Lark types: whoever may
 *  address the bot in this chat may answer its `botmux ask`. Returns false until
 *  wired, so an unwired broker authorizes no one (daemon always wires it).
 *  `actor` carries optional union / bot context (see AskAnswerActor); omitted on
 *  card-click paths, supplied on the text-reply path. */
let canTalkChecker:
  | ((larkAppId: string, chatId: string, openId: string, chatType?: 'group' | 'p2p', actor?: AskAnswerActor) => boolean)
  | null = null;

let askOwnerResolver: ((ask: AskOwnerBinding) => string | undefined) | null = null;

/** Host-only owner lookup. Re-evaluated on every answer, including after restore. */
export function setAskOwnerResolver(resolver: (ask: AskOwnerBinding) => string | undefined): void {
  askOwnerResolver = resolver;
}

function ownerAnswerer(ask: AskOwnerBinding): string | undefined {
  return allowsTaskOwnerAnswer(ask) ? askOwnerResolver?.(ask) : undefined;
}

/** Wire the canTalk predicate. Called once during daemon bootstrap. */
export function setCanTalkChecker(
  fn: (larkAppId: string, chatId: string, openId: string, chatType?: 'group' | 'p2p', actor?: AskAnswerActor) => boolean,
): void {
  canTalkChecker = fn;
}

/** Who vouches for the person answering an ask, passed explicitly down every
 *  answer path (never held in module state):
 *   - `talk`: an IM card click or text reply. The bot's canTalk gate decides;
 *     `actor` is only supplied by the text-reply path.
 *   - `native_gateway`: a native gateway callback. The gateway has already applied
 *     its own ACL, and nativeGatewayAskDecision has proved the answer targets an
 *     ask of the exact live execution it is shown for, so only the ask's own
 *     responder lock still applies. Only `answerNativeGatewayAsk` passes it. */
type AnswerAuthority =
  | { kind: 'talk'; actor?: AskAnswerActor }
  | { kind: 'native_gateway' };

const TALK_AUTHORITY: AnswerAuthority = { kind: 'talk' };

/** A click is authorized iff the clicker may `canTalk` to the bot in this chat.
 *  `botmux ask` is a talk-level interaction (answering the agent's question),
 *  so it follows the canTalk gate — not the stricter canOperate / allowedUsers.
 *  A native gateway answer skips canTalk (see AnswerAuthority), still enforces
 *  the responder lock, and never uses the Lark task-owner exception. */
function isAuthorizedToAnswer(ask: InternalPending, by: string, authority: AnswerAuthority): boolean {
  if (ask.answererOpenId && ask.answererOpenId !== by
    && (authority.kind === 'native_gateway' || authority.actor?.botSender || ownerAnswerer(ask) !== by)) return false;
  if (authority.kind === 'native_gateway') return true;
  const actor = authority.actor;
  if (ask.deliveryTarget && (ask.deliveryTarget.openId !== by || actor?.botSender)) return false;
  return canTalkChecker?.(ask.larkAppId, ask.chatId, by, ask.deliveryTarget ? 'p2p' : ask.chatType, actor) ?? false;
}

/** A native gateway responder id is a concrete, opaque platform user id. */
function isNativeGatewayResponder(by: string): boolean {
  return by.length > 0 && by.length <= 256 && !/[\s\0]/.test(by);
}

/**
 * Native gateway answer path. Callers (nativeGatewayAskDecision) must first prove
 * the gateway's ACL and that the ask belongs to the exact live execution the
 * gateway acts for. The broker still enforces the nonce, settlement and the
 * ask's responder lock. Never used by Desktop or Lark.
 */
export function answerNativeGatewayAsk(input: {
  askId: string;
  nonce: string;
  by: string;
  action: NativeGatewayAnswerAction;
  questionIndex?: number;
  key?: string;
  text?: string;
  /** `choose`: the whole answer, submitted as it is (never the draft). */
  selections?: ReadonlyArray<ReadonlyArray<string>>;
  confirmEmpty?: boolean;
}): AskClickOutcome {
  if (!isNativeGatewayResponder(input.by)) return 'unauthorized';
  const authority: AnswerAuthority = { kind: 'native_gateway' };
  const { askId, nonce, by } = input;
  const target = pending.get(askId);
  // Native gateways do not carry Lark bot-admin identity and do not persist
  // bots.json autoApprovePermissionRequests; never let them toggle/submit allow_always.
  if (target && isHookPermissionAsk(target)) {
    if (input.action === 'toggle' && input.key === PERMISSION_ALLOW_ALWAYS_KEY) return 'unauthorized';
    if (input.action === 'submit' && target.selections.get(0)?.has(PERMISSION_ALLOW_ALWAYS_KEY)) return 'unauthorized';
    if (input.action === 'choose' && input.selections?.some(keys => keys.includes(PERMISSION_ALLOW_ALWAYS_KEY))) return 'unauthorized';
  }
  if (input.action === 'toggle') {
    return toggleAskWith({ askId, nonce, by, questionIndex: input.questionIndex ?? -1, key: input.key ?? '' }, authority);
  }
  if (input.action === 'submit') {
    return submitAskWith({ askId, nonce, by, confirmEmpty: input.confirmEmpty }, authority);
  }
  if (input.action === 'choose') {
    // Without a whole answer there is nothing to submit: the draft is never a fallback here.
    if (!input.selections) return 'stale';
    return submitAskWith({ askId, nonce, by, selections: input.selections, confirmEmpty: input.confirmEmpty }, authority);
  }
  const ask = pending.get(askId);
  // A text answer carries no nonce of its own downstream; bind it to this ask
  // instance here.
  if (!ask || ask.nonce !== nonce) return 'stale';
  const text = input.text ?? '';
  if (hasAskForm(ask.questions)) {
    let values: unknown;
    try {
      values = JSON.parse(text);
    } catch {
      return 'invalid_form';
    }
    return submitAskFormWith({ askId, nonce, by, values }, authority);
  }
  if (ask.questions.some(question => question.allowCustom === false)) return 'unauthorized';
  return submitCustomReplyWith({ askId, by, text }, authority);
}

function invalidateClosedExplicitAsk(ask: InternalPending | undefined): void {
  if (ask && !ask.settled && ask.originKind === 'host_explicit' && ask.timeoutMs === 0
    && explicitAskSessionChecker && !explicitAskSessionChecker(snapshot(ask))) {
    settle(ask.askId, { kind: 'invalidated', reason: 'explicit Ask session closed or binding changed',
      selected: null, by: null, comment: null, timedOut: false });
  }
}

function expireAskAtDeadline(ask: InternalPending | undefined): void {
  if (ask && !ask.settled && ask.timeoutMs !== 0
    && (!ask.timeoutStartsAfterDelivery || ask.timeoutStartedAt !== undefined)
    && Date.now() >= ask.deadlineAt) {
    settle(ask.askId, timedOutResult(ask));
  }
}

/** The terminal result for a deadline that passed with no answer. With a caller-preset
 *  `timeoutDefaultKey` the result still says `timedOut` (nobody chose it) but carries the
 *  key as `answers` and `defaultApplied: true`, so the caller can proceed on its own preset
 *  instead of reading the timeout as a refusal. A key the question no longer offers (a
 *  hand-edited record) falls back to the plain timeout. */
function timedOutResult(ask: Pick<PendingAsk, 'timeoutDefaultKey' | 'questions'>): AskResult {
  const key = ask.timeoutDefaultKey;
  const [only] = ask.questions;
  if (key !== undefined && ask.questions.length === 1 && !only!.multiSelect
    && Array.isArray(only?.options) && only!.options.some(option => option.key === key)) {
    return { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true, defaultApplied: true, answers: [[key]] };
  }
  return { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
}

function permissionOriginChanged(ask: InternalPending): boolean {
  return isHookPermissionAsk(ask) && ask.permissionOriginIsCurrent?.() === false;
}

function restoredPermissionWithoutFence(ask: InternalPending): boolean {
  return isHookPermissionAsk(ask) && ask.dormant === true && !ask.permissionOriginIsCurrent;
}

/** Card-side preflight for the one permission answer that writes persistent
 *  config. The broker checks again after the async write; a lost race is undone
 *  by preparePermissionAllowAlways's existing epoch-guarded rollback. */
export function isPermissionAskOriginCurrent(askId: string): boolean {
  const ask = pending.get(askId);
  return !!ask && !ask.settled && isHookPermissionAsk(ask)
    && !permissionOriginChanged(ask) && !restoredPermissionWithoutFence(ask);
}

function settlePermissionOriginChanged(ask: InternalPending): void {
  settle(ask.askId, {
    kind: 'invalidated', reason: 'permission origin changed', failureCode: 'permission_origin_changed',
    selected: null, by: null, comment: null, timedOut: false,
  });
}

function invalidateChangedPermissionOrigin(ask: InternalPending | undefined): void {
  if (!ask || ask.settled || !permissionOriginChanged(ask)) return;
  settlePermissionOriginChanged(ask);
}

function gateAskDecision(
  ask: InternalPending | undefined,
  input: { nonce?: string; by: string },
  authority: AnswerAuthority,
): Exclude<AskClickOutcome, 'accepted' | 'toggled' | 'needs_empty_confirm'> | 'ready' {
  invalidateClosedExplicitAsk(ask);
  expireAskAtDeadline(ask);
  invalidateChangedPermissionOrigin(ask);
  const gate = gateHumanDecisionAttempt({
    exists: !!ask,
    nonceMatches: !!ask && (input.nonce === undefined || ask.nonce === input.nonce),
    settled: ask?.settled ?? false,
    authorized: !!ask && isAuthorizedToAnswer(ask, input.by, authority),
  });
  return gate === 'expired' ? 'stale' : gate;
}

/** Window during which a settled ask is still queryable so race-losers get a
 *  precise `already_settled` outcome (and the card click handler can show
 *  "已被 X 答了" instead of a generic "已失效"). After this window expires,
 *  late clicks fall through to `stale` like any forgotten id. */
const SETTLED_RETENTION_MS = 60_000;

/** Wire the IM-side dispatcher. Called once during daemon bootstrap from
 *  daemon.ts after im/lark/ask-card.ts is constructed. */
export function setCardDispatcher(d: AskCardDispatcher): void {
  dispatcher = d;
}

/** Register a new pending ask. Returns a Promise that settles when:
 *   - a valid click arrives (`kind:'answered'`)
 *   - the deadline elapses (`kind:'timedOut'`)
 *   - the broker invalidates the ask (`kind:'invalidated'`)
 *
 *  Side effects:
 *   - generates askId + nonce
 *   - starts the deadline timer
 *   - dispatches the card; if the card send fails, the ask is immediately
 *     invalidated and the Promise settles with `kind:'invalidated'`.
 *
 *  Throws synchronously only if no dispatcher has been wired — that's a
 *  daemon-misconfiguration bug, not a runtime ask failure.
 */
export function registerAsk(input: CreateAskInput, signal?: AbortSignal): Promise<AskResult> {
  return registerAskInternal(input, false, signal);
}

/**
 * Register a restart-safe ask whose reconnecting claimant is the daemon host,
 * not a surviving CLI hook.  Keep this as a separate entry point rather than a
 * caller-controlled flag on CreateAskInput: `/api/asks` must never let an
 * untrusted CLI manufacture an orphanable host-owned record by choosing an
 * origin string.
 */
export function registerHostAsk(input: CreateAskInput): Promise<AskResult> {
  return registerAskInternal(input, true);
}

function registerAskInternal(input: CreateAskInput, hostManaged: boolean, signal?: AbortSignal): Promise<AskResult> {
  if (signal?.aborted) return Promise.resolve(disconnectedResult());
  if (!dispatcher) {
    throw new Error('ask-broker: cardDispatcher not wired — daemon bootstrap bug');
  }

  const originKind = input.originKind ?? 'hook';
  if (input.literalPrompt && (hostManaged || originKind !== 'explicit' || input.requestId !== undefined)) {
    throw new Error('ask-broker: exact-intent confirmation cannot be resumed');
  }
  if (input.timeoutMs === 0 && !(hostManaged && originKind === 'host_explicit' && input.requestId?.trim())) {
    throw new Error('ask-broker: no deadline requires a managed explicit Ask with a stable requestId');
  }
  // CLI-origin resumability is gated by TWO independent facts (codex P1-4):
  //  1. the origin has a reconnecting claimant (only 'hook' re-POSTs after a
  //     restart; an explicit `botmux ask buttons` process exits), AND
  //  2. the issuing session's backend actually SURVIVES a daemon restart —
  //     computed by the daemon from the authenticated session's frozen backend
  //     (tmux/herdr/zellij/zmx), NOT trusted from the client. A PTY-backed hook
  //     dies with the daemon, so persisting it would orphan a record no one can
  //     ever re-claim. Undefined backend signal → false (fail closed).
  // A host-managed ask has a different reconnecting claimant: the daemon
  // recovers its matching durable Session record and re-registers through the
  // non-IPC registerHostAsk entry point. Both kinds require a stable requestId.
  const resumable = input.requestId !== undefined && (
    hostManaged
      ? (originKind.startsWith('host_cross_principal_') || originKind === 'host_explicit')
      : RESUMABLE_ORIGINS.has(originKind) && input.backendSurvivesRestart === true
  );
  // Invocation identity: prefer the caller-supplied requestId (hook generates it
  // once and reuses it across reconnect retries). A caller without one (explicit
  // `botmux ask buttons`) gets a synthesized id and is NOT resumable — it has no
  // reconnecting claimant, so persisting/handing off would orphan (codex P1-4).
  const requestId = input.requestId ?? randomUUID();
  // Identity is SCOPED to the authenticated (larkAppId, sessionId): a requestId
  // is an idempotency id, never a bearer secret — a different session reusing it
  // lands on a different key and can't reclaim this ask (codex P1-3).
  const askKey = askKeyFor(input.larkAppId, input.sessionId, originKind, requestId);

  // Same-key handling — covers ALL states of an existing entry with this key
  // (codex P1-1). The scoped key already pins (app/session/origin/request); here
  // we additionally require the FULL immutable identity (chat/root/questions) to
  // match before joining/replaying/re-attaching.
  const existing = findByKey(askKey);
  if (existing) {
    if (sameIdentity(existing, input)) {
      // active (still awaiting a click): add another waiter → both callers get the
      // one result; no second ask, no second card.
      if (!existing.settled && !existing.dormant) {
        hydrateLegacyCardRoot(existing, input.cardRootMessageId);
        logger.info?.(`ask-broker: active replay joined ask ${existing.askId} (key=${askKey})`);
        return new Promise<AskResult>((resolve) => { attachWaiter(existing, resolve, signal); });
      }
      // recent-terminal (settled, still retained): return the same terminal result.
      if (existing.settled && existing.terminalResult && !existing.dormant) {
        logger.info?.(`ask-broker: replay returned retained terminal result for ${existing.askId}`);
        return Promise.resolve(existing.terminalResult);
      }
      // dormant (restored after restart): re-attach (handoff or fresh waiter).
      if (existing.dormant) {
        return reattachByRequest(existing, signal, input.cardRootMessageId);
      }
    } else if (sameInvocationFromAnotherExecution(existing, input)) {
      // The same native gateway invocation re-asked under a different execution
      // (e.g. its worker generation changed while it was disconnected): the
      // execution it asked from is over. Say so, rather than report tampering.
      logger.info?.(`ask-broker: native gateway ask ${existing.askId} re-asked from another execution — ended (key=${askKey})`);
      return Promise.resolve(nativeGatewayExecutionEndedResult());
    } else {
      // Same key, DIFFERENT immutable identity (crafted / stale-but-mutated
      // re-POST). FAIL CLOSED (codex P1-2): never fall through to a second ask —
      // that would post an ambiguous second card and a click could resolve
      // either. The caller gets a terminal `invalidated` and no card is sent.
      logger.warn?.(
        `ask-broker: identity mismatch on key ${askKey} (existing ask ${existing.askId}) — rejecting re-register`,
      );
      return Promise.resolve<AskResult>({
        kind: 'invalidated',
        reason: 'ask identity mismatch (same key, different question set / chat)',
        selected: null, by: null, comment: null, timedOut: false,
      });
    }
  }

  const askId = randomUUID();
  const nonce = randomUUID().slice(0, 8);
  const createdAt = Date.now();
  const deadlineAt = input.timeoutMs === 0 ? 0 : createdAt + input.timeoutMs;

  return new Promise<AskResult>((resolve) => {
    const selections = new Map<number, Set<string>>();
    for (let i = 0; i < input.questions.length; i++) selections.set(i, new Set(input.questions[i]!.defaultSelectedKeys ?? []));

    const ask: InternalPending = {
      askId,
      askKey,
      requestId,
      originKind,
      resumable,
      ...(input.permissionRequest !== undefined ? { permissionRequest: input.permissionRequest } : {}),
      ...(input.permissionOriginIsCurrent ? { permissionOriginIsCurrent: input.permissionOriginIsCurrent } : {}),
      nonce,
      larkAppId: input.larkAppId,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      cardRootMessageId: normalizeCardRoot(input.cardRootMessageId, input.chatId),
      sessionId: input.sessionId,
      chatType: input.chatType,
      answererOpenId: input.answererOpenId,
      ...(input.answererLabel !== undefined ? { answererLabel: input.answererLabel } : {}),
      ...(input.allowTextReply !== undefined ? { allowTextReply: input.allowTextReply } : {}),
      ...pickAskCardShell(input),
      mentionedOpenId: input.mentionedOpenId,
      deliveryTarget: input.deliveryTarget ? { ...input.deliveryTarget } : undefined,
      literalPrompt: input.literalPrompt,
      questions: input.questions,
      replyCardTarget: input.replyCardTarget,
      ...(input.nativeGatewayOrigin ? { nativeGatewayOrigin: input.nativeGatewayOrigin } : {}),
      createdAt,
      deadlineAt,
      settled: false,
      waiters: [],
      timeoutMs: input.timeoutMs,
      timeoutStartsAfterDelivery: hostManaged,
      selections,
      legacyUnscopedChatText: false,
    };
    if (!hostManaged) armAskTimeout(ask, input.timeoutMs, createdAt);
    pending.set(askId, ask);
    publishPermissionPromptActive(ask);
    attachWaiter(ask, resolve, signal);
    // Persist ONLY durable asks: resumable origins (codex P1-4), never native
    // gateway asks. A restart before the card lands still leaves a resumable record;
    // restore/re-attach re-sends.
    if (isDurable(ask)) {
      persistFromInternal(ask);
      logger.info?.(`ask-broker: registered + persisted ask ${askId} (key=${askKey}, session=${input.sessionId})`);
    }
    if (ask.nativeGatewayOrigin) armNativeGatewayAskSweep();
    void sendCardForAsk(ask);
  });
}

/** A disconnected IPC caller is no longer an answer consumer. Keep other
 * callers alive; only restart-safe hooks may retain an unclaimed answer. */
function disconnectedResult(): AskResult {
  return { kind: 'invalidated', reason: 'ask caller disconnected', selected: null,
    by: null, comment: null, timedOut: false };
}

function attachWaiter(
  ask: InternalPending,
  resolve: (result: AskResult) => void,
  signal?: AbortSignal,
): void {
  const waiter = (result: AskResult) => {
    signal?.removeEventListener('abort', onAbort);
    resolve(result);
  };
  const onAbort = () => {
    const index = ask.waiters.indexOf(waiter);
    if (index < 0) return;
    ask.waiters.splice(index, 1);
    waiter(disconnectedResult());
    if (ask.settled || ask.waiters.length > 0) return;
    if (ask.resumable) {
      // Reuse restart handoff semantics: preserve the original deadline and
      // stash any answer until the same authenticated invocation reconnects.
      // The daemon is up, so a live hook re-POSTs within its backoff; one that
      // died with its CLI never does — the reclaim deadline invalidates it.
      ask.dormant = true;
      persistFromInternal(ask);
      armHookReclaim(ask);
    } else {
      settle(ask.askId, disconnectedResult());
    }
  };
  ask.waiters.push(waiter);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
}

/** Immutable-identity equality: a reattach/replay must match the ORIGINAL ask on
 *  every caller-independent field, not just the (already-scoped) key. Guards
 *  against a stale/crafted requestId landing on a mismatched ask (codex P1-3). */
function sameIdentity(ask: InternalPending, input: CreateAskInput): boolean {
  return (
    ask.larkAppId === input.larkAppId &&
    ask.sessionId === input.sessionId &&
    ask.chatId === input.chatId &&
    ask.rootMessageId === input.rootMessageId &&
    ask.originKind === (input.originKind ?? 'hook') &&
    (ask.timeoutMs === 0) === (input.timeoutMs === 0) &&
    ask.literalPrompt === input.literalPrompt &&
    ask.answererOpenId === input.answererOpenId &&
    ask.answererLabel === input.answererLabel &&
    (ask.allowTextReply !== false) === (input.allowTextReply !== false) &&
    JSON.stringify(pickAskCardShell(ask)) === JSON.stringify(pickAskCardShell(input)) &&
    JSON.stringify(ask.deliveryTarget) === JSON.stringify(input.deliveryTarget) &&
    JSON.stringify(ask.nativeGatewayOrigin) === JSON.stringify(input.nativeGatewayOrigin) &&
    isHookPermissionAsk(ask) === isHookPermissionAsk(input) &&
    questionsShape(ask.questions) === questionsShape(input.questions)
  );
}

/** A native gateway ask and a re-registration that differ only in which execution
 *  they were asked from. */
function sameInvocationFromAnotherExecution(ask: InternalPending, input: CreateAskInput): boolean {
  return !!ask.nativeGatewayOrigin && !!input.nativeGatewayOrigin
    && sameIdentity(ask, { ...input, nativeGatewayOrigin: ask.nativeGatewayOrigin });
}

/** Stable shape string for question-set equality (prompt + multiSelect + each
 *  option's key, label AND description, order-sensitive). Two question sets that
 *  would render a DIFFERENT card to the user — including a relabelled option or
 *  one whose description changed while its key is unchanged — must not
 *  re-attach/replay (codex P1-2). */
function questionsShape(qs: PendingAsk['questions']): string {
  return JSON.stringify(
    qs.map((q) => ({
      p: q.prompt,
      diff: q.diff,
      m: !!q.multiSelect,
      d: q.defaultSelectedKeys,
      input: q.inputMode,
      field: q.input,
      custom: q.allowCustom !== false,
      o: q.options.map((o) => [o.key, o.label, o.description ?? null]),
    })),
  );
}

/** Max card (re-)dispatch attempts on transient failures before giving up and
 *  invalidating. Small: a card send is a single Feishu POST; if a handful of
 *  attempts across a few seconds all fail transiently, the chat is unreachable
 *  and waiting longer won't help. */
const CARD_DISPATCH_MAX_ATTEMPTS = 4;
/** Base backoff between transient re-sends (linear: base × attempt, capped). */
const CARD_DISPATCH_BACKOFF_MS = 500;
const CARD_DISPATCH_BACKOFF_CAP_MS = 4_000;

/** Dispatch (or idempotently re-dispatch) the card and record its messageId. The
 *  dispatcher gets a stable `dispatchUuid` (scoped key + askId) so any
 *  re-send — a bounded transient retry here, or a restart re-attach — returns the
 *  ORIGINAL message_id instead of posting a duplicate (codex P1-1/P1-3).
 *
 *  Retry policy (codex P1-3 partial-success): a `retryable` AskDispatchError
 *  (5xx/429/network) is retried up to CARD_DISPATCH_MAX_ATTEMPTS with linear
 *  backoff, reusing the SAME uuid — so a send that landed server-side before the
 *  socket broke converges to one logical card. A non-retryable error
 *  (deterministic 4xx / withdrawn) — or a plain untyped throw (fail closed) —
 *  invalidates immediately. */
function sendCardForAsk(ask: InternalPending): void {
  ask.dispatchAbort?.abort();
  const dispatchAbort = new AbortController();
  ask.dispatchAbort = dispatchAbort;
  void (async () => {
    for (let attempt = 1; attempt <= CARD_DISPATCH_MAX_ATTEMPTS; attempt++) {
      // Bail if the ask settled out from under us (timeout / invalidate / a click
      // on a restored dormant card) — nothing left to dispatch.
      const live = pending.get(ask.askId);
      if (!live || live.settled || dispatchAbort.signal.aborted) return;
      try {
        // The displayed deadline is a best estimate made immediately before
        // dispatch. Correctness does not depend on it: the broker clock below
        // starts only after the Lark API confirms delivery.
        if (live.timeoutMs !== 0 && live.timeoutStartsAfterDelivery && live.timeoutStartedAt === undefined) {
          live.deadlineAt = Date.now() + live.timeoutMs;
        }
        const { messageId } = await dispatcher!.send(
          snapshot(ask),
          () => pending.get(ask.askId) === live && !live.settled,
          dispatchAbort.signal,
        );
        const cur = pending.get(ask.askId);
        if (cur) {
          cur.cardMessageId = messageId;
          cur.cardDeliveredAt ??= Date.now();
          // The caller can disconnect while send is in flight. The earlier
          // standalone-card notification had no messageId to patch; update it
          // now. Reply-card settlement does not need that id and is idempotent.
          if (cur.settled && cur.terminalResult) {
            notifyOnSettle(cur, cur.terminalResult);
            return;
          }
          if (cur.timeoutStartsAfterDelivery && cur.timeoutStartedAt === undefined) {
            armAskTimeout(cur, cur.timeoutMs, Date.now());
          }
          if (cur.resumable) persistFromInternal(cur);
        }
        return; // sent (or server-deduped to the original) — done
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof AskDispatchError && err.releasedBySettle) {
          // The dispatcher released this send because the ask settled; nothing
          // is waiting on this card, so it is not a delivery failure. If a wire
          // card POST may already have committed before release, re-trigger
          // onSettle so the IM layer can reconcile the same dispatchUuid and
          // PATCH any committed card to its terminal state.
          const cur = pending.get(ask.askId);
          if (err.mayHaveCommitted && cur?.settled && cur.terminalResult && !cur.cardMessageId) {
            notifyOnSettle(cur, cur.terminalResult);
          }
          logger.debug(`ask-broker: ${ask.askId} card dispatch released after the ask settled: ${msg}`);
          return;
        }
        // A reconnecting hook re-attaches to the same ask and replaces this
        // controller via sendCardForAsk. The stale loop's abort (including a
        // gate backoff AbortError) must not invalidate the ask and abort the
        // replacement dispatch; the new loop owns delivery now.
        if (dispatchAbort.signal.aborted && ask.dispatchAbort !== dispatchAbort) {
          logger.debug?.(`ask-broker: ${ask.askId} stale card dispatch superseded by re-attach: ${msg}`);
          return;
        }
        const retryable = err instanceof AskDispatchError && err.retryable;
        if (retryable && attempt < CARD_DISPATCH_MAX_ATTEMPTS) {
          const backoff = Math.min(CARD_DISPATCH_BACKOFF_MS * attempt, CARD_DISPATCH_BACKOFF_CAP_MS);
          logger.warn?.(
            `ask-broker: ${ask.askId} card dispatch attempt ${attempt} failed (transient): ${msg} — retrying in ${backoff}ms`,
          );
          await sleep(backoff, dispatchAbort.signal);
          continue;
        }
        // Deterministic failure, exhausted retries, or an untyped throw (fail
        // closed): invalidate so the blocked CLI unblocks instead of hanging.
        logger.warn?.(
          `ask-broker: ${ask.askId} card dispatch failed (${retryable ? 'transient, retries exhausted' : 'not retryable'}): ${msg}`,
        );
        const dispatchCode = err instanceof AskDispatchError && err.code === 'click_only_card_not_interactive'
          ? 'click_only_card_not_interactive'
          : 'card_delivery_failed';
        settle(ask.askId, {
          kind: 'invalidated', reason: `card dispatch failed: ${msg}`,
          failureCode: dispatchCode,
          selected: null, by: null, comment: null, timedOut: false,
        });
        return;
      }
    }
  })();
}

function armAskTimeout(ask: InternalPending, timeoutMs: number, startedAt: number): void {
  clearTimeout(ask.timeoutHandle);
  if (ask.timeoutMs === 0) return;
  ask.timeoutStartedAt = startedAt;
  ask.deadlineAt = startedAt + timeoutMs;
  ask.timeoutHandle = setTimeout(() => {
    settle(ask.askId, timedOutResult(ask));
  }, timeoutMs);
  ask.timeoutHandle.unref?.();
}

/** Promise-based sleep whose timer never keeps the process alive (unref). */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(h); resolve(); };
    const h = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    h.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Find an entry by its scoped stable key (any state). */
function findByKey(askKey: string): InternalPending | undefined {
  for (const ask of pending.values()) if (ask.askKey === askKey) return ask;
  return undefined;
}

/**
 * Re-attach a reconnecting hook to a restored DORMANT ask. Two cases:
 *  - answer already stashed (click → reattach): deliver the durable-handoff
 *    result immediately, settle, remove the persisted record. No new card/timer.
 *  - still awaiting a click: install a waiter + timeout re-armed to the ORIGINAL
 *    absolute deadline; re-send the card if it was never confirmed sent.
 */
function normalizeCardRoot(value: string | undefined, chatId: string): string | undefined {
  return typeof value === 'string' && value.length > 0 && value !== chatId ? value : undefined;
}

function hydrateLegacyCardRoot(ask: InternalPending, cardRootMessageId?: string): void {
  const normalized = normalizeCardRoot(cardRootMessageId, ask.chatId);
  if (!ask.legacyUnscopedChatText || !normalized) return;
  ask.cardRootMessageId = normalized;
  ask.legacyUnscopedChatText = false;
  persistFromInternal(ask);
}

/** Hydrate a restored pre-upgrade host_explicit ask when a joining caller supplies
 *  the turn's frozen topic root without issuing a duplicate register call. */
export function hydrateLegacyExplicitAskCardRoot(input: CreateAskInput, cardRootMessageId: string): void {
  if (!input.requestId) return;
  const key = askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId);
  const ask = findByKey(key);
  if (!ask || ask.settled || ask.originKind !== 'host_explicit' || !sameIdentity(ask, input)) return;
  hydrateLegacyCardRoot(ask, cardRootMessageId);
}

function reattachByRequest(ask: InternalPending, signal?: AbortSignal, cardRootMessageId?: string): Promise<AskResult> {
  clearTimeout(ask.reclaimHandle); // the hook is back — the CLI is still waiting
  ask.reclaimHandle = undefined;
  if (ask.answeredResult) {
    const result = ask.answeredResult;
    ask.dormant = false;
    ask.settled = true;
    ask.settledAt = Date.now();
    ask.terminalResult = result;
    clearTimeout(ask.timeoutHandle);
    clearTimeout(ask.handoffExpiryHandle); // claimed → cancel the unclaimed-stash reaper
    if (ask.originKind !== 'host_explicit') persistStore?.remove(ask.askKey); // explicit claimant releases after fsync
    gcSettled();
    logger.info?.(`ask-broker: re-attach delivered stashed answer for ask ${ask.askId} (key=${ask.askKey})`);
    return Promise.resolve(result);
  }

  return new Promise<AskResult>((resolve) => {
    ask.dormant = false;
    attachWaiter(ask, resolve, signal);
    hydrateLegacyCardRoot(ask, cardRootMessageId);
    clearTimeout(ask.timeoutHandle);
    const awaitsDelivery = ask.timeoutStartsAfterDelivery && !ask.cardMessageId;
    const remaining = ask.timeoutMs === 0 ? 0 : awaitsDelivery ? ask.timeoutMs : Math.max(0, ask.deadlineAt - Date.now());
    if (!awaitsDelivery) armAskTimeout(ask, remaining, Date.now());
    logger.info?.(
      `ask-broker: re-attached hook to restored ask ${ask.askId} (key=${ask.askKey}, ` +
      `${ask.timeoutMs === 0 ? 'no deadline' : `${Math.round(remaining / 1000)}s left`}, card=${ask.cardMessageId ? 'live' : 'MISSING→resend'})`,
    );
    if (!ask.cardMessageId) sendCardForAsk(ask);
  });
}

/** Whether this ask may be written to the durable store. A native gateway ask never
 *  is: it is bound to one live HTTP turn execution (turn + worker generation),
 *  and neither survives a daemon restart, so a restored copy could never be
 *  shown or answered again. It still reconnects in-process through the
 *  in-memory dormant / re-attach path that `resumable` enables. */
function isDurable(ask: InternalPending): boolean {
  return ask.resumable && !ask.nativeGatewayOrigin;
}

/** Build the persisted projection from a live internal ask and write it. A
 *  no-op unless the ask is durable. */
function persistFromInternal(ask: InternalPending, strict = false): void {
  if (!persistStore || !isDurable(ask)) return;
  // A settled ask with a stashed answer is a durable handoff that must be KEPT
  // until claimed; a settled ask without one has nothing left to resume.
  if (ask.settled && !ask.answeredResult) return;
  const persisted: PersistedAsk = {
    v: askPersistVersionForQuestions(ask.questions, ask),
    askKey: ask.askKey,
    requestId: ask.requestId,
    originKind: ask.originKind,
    ...(ask.permissionRequest !== undefined ? { permissionRequest: ask.permissionRequest } : {}),
    askId: ask.askId,
    nonce: ask.nonce,
    larkAppId: ask.larkAppId,
    chatId: ask.chatId,
    rootMessageId: ask.rootMessageId,
    cardRootMessageId: ask.cardRootMessageId,
    ...(ask.legacyUnscopedChatText ? {} : { topicIsolated: true as const }),
    sessionId: ask.sessionId,
    chatType: ask.chatType,
    answererOpenId: ask.answererOpenId,
    ...(ask.answererLabel !== undefined ? { answererLabel: ask.answererLabel } : {}),
    ...(ask.allowTextReply !== undefined ? { allowTextReply: ask.allowTextReply } : {}),
    ...pickAskCardShell(ask),
    mentionedOpenId: ask.mentionedOpenId,
    deliveryTarget: ask.deliveryTarget,
    questions: ask.questions,
    customAnswers: ask.customAnswers,
    customRevision: ask.customRevision,
    createdAt: ask.createdAt,
    deadlineAt: ask.deadlineAt,
    timeoutMs: ask.timeoutMs,
    timeoutStartsAfterDelivery: ask.timeoutStartsAfterDelivery,
    timeoutStartedAt: ask.timeoutStartedAt,
    cardMessageId: ask.cardMessageId,
    cardDeliveredAt: ask.cardDeliveredAt,
    replyCardTarget: ask.replyCardTarget,
    selections: ask.questions.map((_, i) => [...(ask.selections.get(i) ?? new Set<string>())]),
    ...(ask.answeredResult ? { answeredResult: ask.answeredResult, answeredAt: ask.settledAt ?? Date.now() } : {}),
  };
  persistStore.put(persisted, { strict });
}

/**
 * 勾选/取消勾选某问题的某个选项（累积模式，不 settle）。
 *
 * 校验同 `tryResolveAsk`：askId 存在 / nonce 匹配 / 未 settle / 已授权 /
 * questionIndex 合法 / key 在该问题的 options 中。
 *
 * 对于单选问题（multiSelect:false），翻转时 Set 内只保留该 key（相当于"换选"）。
 * 对于多选问题（multiSelect:true），翻转规则：已在 Set 中则移除，否则添加。
 *
 * 成功返回 `'toggled'`；非法返回对应 AskClickOutcome。
 */
export function toggleAsk(args: {
  askId: string;
  nonce: string;
  questionIndex: number;
  key: string;
  by: string;
}): AskClickOutcome {
  return toggleAskWith(args, TALK_AUTHORITY);
}

function toggleAskWith(
  args: { askId: string; nonce: string; questionIndex: number; key: string; by: string },
  authority: AnswerAuthority,
): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, { nonce: args.nonce, by: args.by }, authority);
  if (gate !== 'ready') return gate;
  if (!ask || hasAskForm(ask.questions) || ask.customRevision !== undefined) return 'stale';

  const question = ask.questions[args.questionIndex];
  if (!question) return 'stale';
  if (!question.options.some((o) => o.key === args.key)) return 'stale';

  const sel = ask.selections.get(args.questionIndex)!;

  if (question.multiSelect) {
    // 多选：有则删、无则加
    if (sel.has(args.key)) {
      sel.delete(args.key);
    } else {
      sel.add(args.key);
    }
  } else {
    // 单选：清空后只保留该 key（等价于"换选"，再次 toggle 同一 key 也保留）
    sel.clear();
    sel.add(args.key);
  }

  // Persist the updated checkbox state so a restart mid-multi-select keeps the
  // boxes the user already ticked (best-effort; never blocks the toggle).
  persistFromInternal(ask);

  return 'toggled';
}

/**
 * 提交答案并 settle。
 *
 * `selections` 显式传入时直接使用（按钮单选 / 一次性表单提交场景）；
 * 否则使用 `toggleAsk` 累积的勾选状态。
 *
 * 对于 `multiSelect:false` 的问题，要求恰好 1 个选中，否则返回 `'stale'`。
 * 校验通过则 settle 并返回 `'accepted'`；非法返回对应 AskClickOutcome。
 */
export function submitAsk(args: {
  askId: string;
  nonce: string;
  by: string;
  selections?: ReadonlyArray<ReadonlyArray<string>>;
  /** 空提交二次确认已通过（用户在 arm 卡片上再点了一次）。仅影响「全多选 + 全空」
   *  这一种可确认的空提交；其它情形不看它。缺省 false。 */
  confirmEmpty?: boolean;
}): AskClickOutcome {
  return submitAskWith(args, TALK_AUTHORITY);
}

function submitAskWith(
  args: {
    askId: string;
    nonce: string;
    by: string;
    selections?: ReadonlyArray<ReadonlyArray<string>>;
    confirmEmpty?: boolean;
  },
  authority: AnswerAuthority,
): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, { nonce: args.nonce, by: args.by }, authority);
  if (gate !== 'ready') return gate;
  if (!ask || hasAskForm(ask.questions) || ask.customRevision !== undefined) return 'stale';

  // 构建最终答案数组（严格按 ask.questions 规范化，长度恒 = questions.length）
  let answers: ReadonlyArray<ReadonlyArray<string>>;

  if (args.selections !== undefined) {
    // 显式传入：拒绝超出真实问题数的输入（form_value 是外部输入，未绑定真实 question
    // 的额外槽既不能影响确认策略、也不能进入结果）；缺失的尾部按空集补齐（兼容旧 form
    // 只回传前 N 问的情形）。随后逐问按 canonical 槽校验单选约束 + key 合法性。
    if (args.selections.length > ask.questions.length) return 'stale';
    const canonical: string[][] = [];
    for (let i = 0; i < ask.questions.length; i++) {
      const q = ask.questions[i]!;
      const sel = args.selections[i] ?? [];
      if (!q.multiSelect && sel.length !== 1) return 'stale';
      for (const key of sel) {
        if (!q.options.some((o) => o.key === key)) return 'stale';
      }
      canonical.push([...sel]);
    }
    answers = canonical;
  } else {
    // 使用累积的勾选状态
    const built: string[][] = [];
    for (let i = 0; i < ask.questions.length; i++) {
      const q = ask.questions[i]!;
      const sel = ask.selections.get(i)!;
      if (!q.multiSelect && sel.size !== 1) return 'stale';
      built.push([...sel]);
    }
    answers = built;
  }

  // A restored permission card has no live execution fence. Preserve ordinary
  // answer handoff + CLI-outcome takeover, but never let its allow_always choice
  // create a persistent approval side effect or a green answered settlement.
  if (restoredPermissionWithoutFence(ask)
    && answers[0]?.includes(PERMISSION_ALLOW_ALWAYS_KEY)) {
    settlePermissionOriginChanged(ask);
    return 'already_settled';
  }

  // 空提交二次确认（防手滑）：鉴权 + nonce + 单选约束都过了，若「每个问题都允许空集
  // （全多选）」且当前所有问题都没选任何 key，第一次提交先不 settle，返回
  // needs_empty_confirm 让卡片 arm 一个确认按钮；带 confirmEmpty 再点才真正落空答案。
  // 只在全多选时触发：只要有一个单选问题，空集在上面的单选约束里已被判 stale，空提交
  // 本就不是有效答案，不进二次确认（否则 arm 后二次点击必然 stale，形成死路）。
  // answers 已按 questions 规范化（长度恒等、无越界槽），故 every() 只看真实问题。
  if (!args.confirmEmpty
      && ask.questions.length > 0
      && ask.questions.every((q) => q.multiSelect)
      && answers.every((keys) => keys.length === 0)) {
    return 'needs_empty_confirm';
  }

  const result: AskResult & { kind: 'answered' } = {
    kind: 'answered',
    answers,
    by: args.by,
    comment: null,
    timedOut: false,
  };
  settle(args.askId, authority === TALK_AUTHORITY ? cardClickAnswer(ask, result) : result);
  return 'accepted';
}

/** Atomic form submission shares identity, nonce, deadline and durable settlement. */
export function submitAskForm(args: { askId: string; nonce: string; by: string; values: unknown }): AskClickOutcome {
  return submitAskFormWith(args, TALK_AUTHORITY);
}

/** A cancelled form uses the same deadline, nonce, and answerer checks as a submit. */
export function cancelAskForm(args: { askId: string; nonce: string; by: string }): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, args, TALK_AUTHORITY);
  if (gate !== 'ready') return gate;
  if (ask?.layout !== 'dropdown') return 'stale';
  settle(args.askId, { kind: 'invalidated', reason: 'user_cancelled', failureCode: 'user_cancelled',
    selected: null, by: null, comment: null, timedOut: false });
  return 'accepted';
}

function submitAskFormWith(
  args: { askId: string; nonce: string; by: string; values: unknown },
  authority: AnswerAuthority,
): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, { nonce: args.nonce, by: args.by }, authority);
  if (gate !== 'ready') return gate;
  if (!ask || !hasAskForm(ask.questions)) return 'stale';
  const values = parseAskFormValues(ask.questions, args.values);
  if (!values) return 'invalid_form';
  const result: AskResult & { kind: 'answered' } = { kind: 'answered', ...values, by: args.by, comment: null, timedOut: false };
  settle(args.askId, authority === TALK_AUTHORITY ? cardClickAnswer(ask, result) : result);
  return 'accepted';
}

/** Validate and persist per-question custom drafts before settling. */
export function applyAskForm(args: {
  askId: string; nonce: string; by: string; revision: number;
  fields: Record<string, unknown>;
  canRenderDraft?: (draft: PendingAsk) => boolean;
  toggle?: { questionIndex: number; key: string; custom?: boolean };
  confirmEmpty?: boolean;
}): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, { nonce: args.nonce, by: args.by }, TALK_AUTHORITY);
  if (gate !== 'ready') return gate;
  if (!ask || !supportsAskCustomInput(ask)) return 'stale';
  if (!Number.isSafeInteger(args.revision) || args.revision !== (ask.customRevision ?? 0)) return 'draft_conflict';
  const custom = parseAskCustomFields(args.fields, ask.questions, ask.customAnswers);
  if (!custom) return 'invalid_custom';
  const selections = ask.questions.map((_, i) => [...(ask.selections.get(i) ?? [])]);
  if (args.toggle) {
    const { questionIndex: i, key } = args.toggle;
    const q = ask.questions[i];
    if (!Number.isInteger(i) || !q) return 'stale';
    if (args.toggle.custom) {
      if (q.allowCustom === false || q.inputMode === 'text') return 'stale';
      selections[i] = [];
      custom[i] = custom[i] ?? '';
    } else {
      if (!q.options.some(o => o.key === key)) return 'stale';
      const selected = new Set(selections[i]);
      if (!q.multiSelect) selected.clear();
      if (q.multiSelect && selected.has(key)) selected.delete(key); else selected.add(key);
      selections[i] = [...selected];
      custom[i] = null; // explicitly picking an option switches this question back
    }
  }
  const answers = selections.map((keys, i) => custom[i] ? [] : keys);
  const candidate = { ...snapshot(ask), selections, customAnswers: custom, customRevision: (ask.customRevision ?? 0) + 1 };
  if (args.canRenderDraft && !args.canRenderDraft(candidate)) return 'invalid_custom';
  const saveDraft = () => {
    const nextSelections = new Map(selections.map((keys, i) => [i, new Set(keys)]));
    const revision = (ask.customRevision ?? 0) + 1;
    persistFromInternal({ ...ask, selections: nextSelections, customAnswers: custom, customRevision: revision }, true);
    ask.selections = nextSelections;
    ask.customAnswers = custom;
    ask.customRevision = revision;
  };
  if (!args.toggle) {
    if (custom.some(text => text === '')) return 'invalid_custom';
    if (ask.questions.some((q, i) => !q.multiSelect && !custom[i] && answers[i].length !== 1)) return 'invalid_custom';
    if (!args.confirmEmpty && answers.every(keys => !keys.length) && custom.every(text => !text)) {
      saveDraft();
      return 'needs_empty_confirm';
    }
    settle(args.askId, cardClickAnswer(ask, {
      kind: 'answered', answers,
      ...(custom.some(Boolean) ? { customAnswers: custom } : {}),
      by: args.by, comment: null, timedOut: false,
    }));
    return 'accepted';
  }
  // One durable projection holds both the option state and text drafts.
  saveDraft();
  return 'toggled';
}

/**
 * One-shot submit of a checker form: every tick and every `custom_<i>` text arrives together,
 * so the server draft never decides the answer. Order: decision gate (nonce, settled,
 * authorization) → shape (unknown option = stale) → text fields → per-question rules
 * (`invalid_choice`, nothing changes) → draft version for custom-input asks → empty-submit
 * confirmation → settle. A question's text with nothing ticked is its own answer
 * (`customAnswers[i]`, as on the v1 form); text next to ticked options is a note on them
 * (`notes[i]`, options kept in `answers[i]`).
 *
 * On `needs_empty_confirm` the submitted (empty) ticks become the draft first, so the armed
 * re-render does not tick pre-selected defaults again and confirm them by accident.
 */
export function submitAskChoices(args: {
  askId: string; nonce: string; by: string;
  /** Ticked option keys per question, aligned with the questions. */
  selections: ReadonlyArray<ReadonlyArray<string>>;
  /** `custom_<i>` text fields from the same form. */
  fields: Record<string, unknown>;
  /** Draft version the card was rendered at (custom-input asks only). */
  revision?: number;
  confirmEmpty?: boolean;
  canRenderDraft?: (draft: PendingAsk) => boolean;
}): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, { nonce: args.nonce, by: args.by }, TALK_AUTHORITY);
  if (gate !== 'ready') return gate;
  if (!ask || hasAskForm(ask.questions) || args.selections.length !== ask.questions.length) return 'stale';
  for (const [i, q] of ask.questions.entries()) {
    const keys = args.selections[i]!;
    if (new Set(keys).size !== keys.length || keys.some(key => !q.options.some(o => o.key === key))) return 'stale';
  }
  const customInput = supportsAskCustomInput(ask);
  // The client form is the whole draft: an empty field means no text, whatever was stored.
  const custom = customInput ? parseAskCustomFields(args.fields, ask.questions)
    : Object.keys(args.fields).length ? null : ask.questions.map(() => null);
  if (!custom) return 'invalid_custom';
  if (askChoiceProblem(ask.questions, args.selections, custom)) return 'invalid_choice';
  if (customInput && (!Number.isSafeInteger(args.revision) || args.revision !== (ask.customRevision ?? 0))) return 'draft_conflict';
  const selections = args.selections.map(keys => [...keys]);
  const revision = customInput ? (ask.customRevision ?? 0) + 1 : undefined;
  const candidate = { ...snapshot(ask), selections, ...(customInput ? { customAnswers: custom, customRevision: revision } : {}) };
  if (args.canRenderDraft && !args.canRenderDraft(candidate)) return 'invalid_custom';
  if (!args.confirmEmpty && selections.every(keys => !keys.length) && custom.every(text => !text)) {
    const nextSelections = new Map(selections.map((keys, i) => [i, new Set(keys)]));
    if (customInput) {
      persistFromInternal({ ...ask, selections: nextSelections, customAnswers: custom, customRevision: revision }, true);
      ask.customAnswers = custom;
      ask.customRevision = revision;
    } else {
      persistFromInternal({ ...ask, selections: nextSelections });
    }
    ask.selections = nextSelections;
    return 'needs_empty_confirm';
  }
  settle(args.askId, cardClickAnswer(ask, {
    kind: 'answered',
    answers: selections,
    ...splitAskTexts(selections, custom),
    by: args.by, comment: null, timedOut: false,
  }));
  return 'accepted';
}

/**
 * 提交一段自定义回复（用户在话题里直接打字作答，替代点按钮）并 settle。
 *
 * 校验：askId 存在 / 未 settle / `by` 可 canTalk / text trim 后非空。
 * settle 为 `kind:'answered'`，各问 `answers` 为空数组、`comment` 携带 trim 后原文
 * （替代语义：没有任何选项被选中，CLI 侧 formatAnswer 用 comment 回落作答）。
 *
 * 不需要 nonce：调用方（daemon 消息路由）用 `findPendingAskByAnchor` 从在线
 * pending 表按话题 anchor 查到 askId，本身就排除了「重启后的陈旧卡片」场景。
 *
 * 没有 hook 连着的 dormant hook ask 不收文字（返回 `'stale'`）：此刻没有 CLI 在等
 * 这个答案，收下只会把一条普通消息存进没人认领的暂存区。调用方据此按普通消息投递。
 * 卡片按钮不受影响——点击仍可暂存，等重连的 hook 认领。
 *
 * `actor`：文字作答路径拿得到完整消息事件，把 bot / union context 传进来，让 talk
 * 判定与 dispatcher 外层闸 / quota 复查同源（bot → evaluateBotTalk，人 → evaluateTalk
 * 的 teamMember union 腿）。不传则退化为纯 open_id 判定（与卡片点击一致）。
 *
 * 成功返回 `'accepted'`；非法返回对应 AskClickOutcome。
 */
export function submitCustomReply(args: {
  askId: string;
  by: string;
  text: string;
  actor?: AskAnswerActor;
}): AskClickOutcome {
  return submitCustomReplyWith(args, { kind: 'talk', actor: args.actor });
}

// A patch may still be uploading or fail to reach the recipient. A message
// in that thread must not count as an answer before the review card arrives.
function canAcceptTextReply(ask: InternalPending): boolean {
  return ask.allowTextReply !== false && (ask.questions[0]?.diff === undefined || ask.cardDeliveredAt !== undefined);
}

function submitCustomReplyWith(
  args: { askId: string; by: string; text: string; actor?: AskAnswerActor },
  authority: AnswerAuthority,
): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  const gate = gateAskDecision(ask, { by: args.by }, authority);
  if (gate !== 'ready') return gate;
  if (!ask || isUnclaimedHookAsk(ask) || !canAcceptTextReply(ask)) return 'stale';
  const text = args.text.trim();
  if (!text) return 'stale';

  const result: AskResult = {
    kind: 'answered',
    answers: ask.questions.map(() => []),
    by: args.by,
    comment: text,
    timedOut: false,
  };
  if (args.actor) answerActors.set(result, { ...args.actor });
  settle(args.askId, result);
  return 'accepted';
}

/**
 * 按话题 anchor 查找一个**未 settle**的 pending ask，供 daemon 判断「这条文字回复
 * 是不是在回答某个 ask」。匹配条件：
 *   - larkAppId 相同（不跨 bot 命中）
 *   - chatId 相同
 *   - 提供原始消息位置时：仅匹配提问的冻结话题；群外层仅匹配群外层
 *   - 旧调用只提供 anchor：话题匹配 rootMessageId，群外层匹配 chatId
 *   - 升级前遗留的无位置标记旧 v2 chat-scope 记录回退旧的群内通配语义，兼容在途提问
 *   - rootless 交叉身份选择卡保留旧版群内候选路径；daemon 只接受严格选择词，
 *     且这些兼容候选始终排在精确话题候选之后
 *
 * 命中多个时返回最先注册的（实践中同一 anchor 同时最多一个 pending ask，因为发起
 * ask 的 CLI 此刻正阻塞等待结果）。返回 snapshot，改它不影响 broker 状态。
 *
 * 跳过没有 hook 连着的 dormant hook ask（见 submitCustomReply）：这条文字应按普通
 * 消息进会话，而不是被当成一张没人在等的问题卡的答案。
 */
export interface AskMessageAnchor {
  larkAppId: string;
  chatId: string;
  anchor: string;
  /** Original IM location, before chat/shared routing folds a topic into the chat. */
  messageRootId?: string | null;
}

export function findPendingAskByAnchor(args: AskMessageAnchor): PendingAsk | undefined {
  for (const ask of pending.values()) {
    if (!exactAnchorMatches(ask, args) || !canAcceptTextReply(ask)) continue;
    if (isUnclaimedHookAsk(ask)) {
      logger.info?.(
        `ask-broker: ask ${ask.askId} has no hook attached (dormant) — text is not taken as its answer`,
      );
      continue;
    }
    return snapshot(ask);
  }
  for (const ask of pending.values()) {
    if (!legacyFallbackMatches(ask, args) || !canAcceptTextReply(ask)) continue;
    if (isUnclaimedHookAsk(ask)) {
      logger.info?.(
        `ask-broker: ask ${ask.askId} has no hook attached (dormant) — text is not taken as its answer`,
      );
      continue;
    }
    return snapshot(ask);
  }
  return undefined;
}

/** List rootless cross-principal choice cards this exact sender may answer.
 * Expiry is adjudicated BEFORE candidates are returned, so an expired older
 * card cannot consume the only retry. Session scoping prevents a restored card
 * from another CLI session winning merely because it was registered first. */
export function listPendingHostChoicesByAnchor(args: AskMessageAnchor & {
  by: string;
  actor?: AskAnswerActor;
  sessionId?: string;
}): PendingAsk[] {
  const matches: PendingAsk[] = [];
  for (const ask of pending.values()) {
    expireAskAtDeadline(ask);
    if (!hostChoiceFallbackMatches(ask, args) || isUnclaimedHookAsk(ask) || !canAcceptTextReply(ask)) continue;
    if (args.sessionId !== undefined && ask.sessionId !== args.sessionId) continue;
    if (!isAuthorizedToAnswer(ask, args.by, { kind: 'talk', actor: args.actor })) continue;
    matches.push(snapshot(ask));
  }
  return matches;
}

/** Snapshot all live candidates, without changing the legacy first-match API.
 *  Exact-location asks take precedence over restored legacy unscoped records so
 *  a pre-upgrade ask never shadows or induces false ambiguity for a newer ask. */
export function listPendingAsksByAnchor(args: AskMessageAnchor): PendingAsk[] {
  const exact: PendingAsk[] = [];
  const fallback: PendingAsk[] = [];
  for (const ask of pending.values()) {
    if (isUnclaimedHookAsk(ask) || !canAcceptTextReply(ask)) continue;
    if (exactAnchorMatches(ask, args)) exact.push(snapshot(ask));
    else if (legacyFallbackMatches(ask, args)) fallback.push(snapshot(ask));
  }
  return exact.length > 0 ? exact : fallback;
}

/** Locate a live ask explicitly quoted by its delivered card ID for a thin
 * native-topic event whose root_id was omitted. This is only a locator: normal
 * answerer locking, canTalk, revision and settlement checks still run in
 * submitCustomReply. Keep the same strict app/chat isolation as anchor lookup,
 * and fail closed if corrupted state ever exposes duplicate card IDs. */
export function findPendingAskByCardForRootlessTopic(args: {
  larkAppId: string;
  chatId: string;
  cardMessageId: string;
}): PendingAsk | undefined {
  let match: PendingAsk | undefined;
  for (const ask of pending.values()) {
    // Adjudicate the deadline first so an expired-but-timer-not-yet-fired ask
    // cannot reroute a thin event and then be rejected at settlement. This keeps
    // the routing locator and submit path on the same liveness verdict.
    expireAskAtDeadline(ask);
    if (isUnclaimedHookAsk(ask)) continue;
    if (ask.settled || ask.larkAppId !== args.larkAppId || ask.chatId !== args.chatId
      || ask.cardMessageId !== args.cardMessageId) continue;
    if (match) return undefined;
    match = snapshot(ask);
  }
  return match;
}

/** Locate a restored legacy or rootless host-choice ask explicitly quoted by
 *  its delivered card message ID. The globally unique card ID is the precise
 *  locator here: unlike an unquoted legacy fallback, an explicit card quote is
 *  valid even when routing gave the reply an independent thread anchor. */
export function findPendingLegacyAskByCard(args: {
  larkAppId: string;
  chatId: string;
  anchor: string;
  cardMessageId: string;
}): PendingAsk | undefined {
  for (const ask of pending.values()) {
    if (isUnclaimedHookAsk(ask) || !canAcceptTextReply(ask)) continue;
    if (ask.settled || ask.larkAppId !== args.larkAppId || ask.chatId !== args.chatId
      || ask.cardMessageId !== args.cardMessageId) continue;
    if (ask.legacyUnscopedChatText === true || isRootlessHostChoiceAsk(ask)) return snapshot(ask);
  }
  return undefined;
}

function exactAnchorMatches(ask: InternalPending, args: AskMessageAnchor): boolean {
  if (ask.settled || ask.legacyUnscopedChatText || isRootlessHostChoiceAsk(ask)
    || ask.larkAppId !== args.larkAppId || ask.chatId !== args.chatId) {
    return false;
  }
  if (args.messageRootId !== undefined) {
    const cardRoot = normalizeCardRoot(ask.cardRootMessageId, ask.chatId);
    const askRoot = cardRoot ?? (ask.rootMessageId === ask.chatId ? null : ask.rootMessageId);
    if (askRoot === args.messageRootId) return true;
    // "Reply in thread" directly on an outer-chat Ask card creates a thread rooted on cardMessageId.
    return askRoot === null
      && typeof ask.cardMessageId === 'string'
      && ask.cardMessageId.length > 0
      && ask.cardMessageId !== ask.chatId
      && args.messageRootId === ask.cardMessageId;
  }
  return ask.rootMessageId === null ? args.anchor === args.chatId : ask.rootMessageId === args.anchor;
}

function legacyFallbackMatches(ask: InternalPending, args: AskMessageAnchor): boolean {
  return !ask.settled
    && ask.legacyUnscopedChatText === true
    && ask.larkAppId === args.larkAppId
    && ask.chatId === args.chatId
    && args.anchor === args.chatId;
}

const CHAT_SCOPE_HOST_CHOICE_ORIGINS = new Set([
  'host_cross_principal_classification',
  'host_cross_principal_wait',
  'host_cross_principal_owner',
]);

/** Rootless cross-principal cards have no frozen reply root to match. Keep
 * their old candidate path only while routing stays folded into the chat-scope
 * session: daemon.ts admits only strict choice vocabulary and lets ordinary
 * work text continue through normal routing. Independent threads need an
 * explicit card quote; a supplied frozen root restores exact topic isolation. */
function isRootlessHostChoiceAsk(ask: InternalPending): boolean {
  return ask.chatType !== 'p2p'
    && ask.rootMessageId === null
    && normalizeCardRoot(ask.cardRootMessageId, ask.chatId) === undefined
    && CHAT_SCOPE_HOST_CHOICE_ORIGINS.has(ask.originKind);
}

/** Compatibility candidates stay BELOW exact-location asks so they cannot
 * shadow a newer topic-isolated Ask in the same chat. */
function hostChoiceFallbackMatches(ask: InternalPending, args: AskMessageAnchor): boolean {
  return !ask.settled
    && isRootlessHostChoiceAsk(ask)
    && ask.larkAppId === args.larkAppId
    && ask.chatId === args.chatId
    && args.anchor === args.chatId;
}

/** A hook ask whose hook connection is gone: no CLI is blocked on it right now.
 *  Its only possible consumer is a hook that re-attaches by the same key.
 *  Host-owned asks are excluded — the daemon itself is their claimant. */
function isUnclaimedHookAsk(ask: InternalPending): boolean {
  return ask.dormant === true && RESUMABLE_ORIGINS.has(ask.originKind);
}

/** A DM answer must quote the exact document card. Never consume unrelated
 * private messages (or guess between simultaneous asks from different docs). */
export function submitDocumentAskReply(args: {
  larkAppId: string;
  chatType: 'group' | 'p2p';
  parentMessageId?: string;
  by: string;
  text: string;
}): boolean {
  if (args.chatType !== 'p2p' || !args.parentMessageId?.startsWith('om_')
    || !args.text.trim() || args.text.trimStart().startsWith('/')) return false;
  for (const ask of pending.values()) {
    if (ask.settled || !ask.deliveryTarget || !canAcceptTextReply(ask) || ask.larkAppId !== args.larkAppId
      || ask.cardMessageId !== args.parentMessageId || ask.deliveryTarget.openId !== args.by) continue;
    return submitCustomReply({ askId: ask.askId, by: args.by, text: args.text }) === 'accepted';
  }
  return false;
}

/** Resolve attempt from a card-button click. Returns one of the §10 outcomes;
 *  caller (card click handler) maps to user-facing toast.
 *
 *  v0.1.8 起退化为单问单选的便捷封装：等价于
 *  `submitAsk({..., selections:[[selected]]})`.
 *  使 `botmux ask buttons` 与其已有测试零回归。
 *
 *  All four "no-op" outcomes (`unauthorized`/`stale`/`already_settled`) leave
 *  the broker state unchanged so the original CLI Promise keeps waiting for
 *  the real winner or the deadline. */
export function tryResolveAsk(args: {
  askId: string;
  nonce: string;
  selected: string;
  by: string;
}): AskClickOutcome {
  return submitAsk({
    askId: args.askId,
    nonce: args.nonce,
    by: args.by,
    selections: [[args.selected]],
  });
}

export function invalidateReplyCardAsks(target: { larkAppId: string; sessionId: string; turnId: string; dispatchAttempt?: number }, reason: string): void {
  for (const ask of pending.values()) {
    if (ask.larkAppId === target.larkAppId && ask.sessionId === target.sessionId
      && ask.replyCardTarget?.turnId === target.turnId && ask.replyCardTarget.dispatchAttempt === target.dispatchAttempt) {
      settle(ask.askId, { kind: 'invalidated', reason, selected: null, by: null, comment: null, timedOut: false });
    }
  }
}

/** How often pending native gateway asks are re-checked against their execution. */
const NATIVE_GATEWAY_ASK_SWEEP_MS = 2_000;

let nativeGatewayAskIsLive: ((ask: PendingAsk) => boolean) | null = null;
let nativeGatewayAskSweepHandle: NodeJS.Timeout | undefined;

/**
 * Wire the native gateway core's liveness test for its asks (daemon
 * bootstrap). While native gateway asks are pending the broker re-checks each one;
 * an ask whose exact execution is no longer live on two consecutive checks —
 * its turn finished, its worker generation was replaced, its dispatch attempt
 * was superseded, or its session closed — is invalidated, so the CLI blocked
 * on it gets a terminal result instead of waiting for a card the gateway can
 * no longer show. Without a checker, native gateway asks are not swept.
 */
export function setNativeGatewayAskLivenessChecker(checker: ((ask: PendingAsk) => boolean) | null): void {
  nativeGatewayAskIsLive = checker;
  if (checker) armNativeGatewayAskSweep();
  else stopNativeGatewayAskSweep();
}

function hasPendingNativeGatewayAsk(): boolean {
  for (const ask of pending.values()) {
    if (ask.nativeGatewayOrigin && !ask.settled) return true;
  }
  return false;
}

function armNativeGatewayAskSweep(): void {
  if (nativeGatewayAskSweepHandle || !nativeGatewayAskIsLive || !hasPendingNativeGatewayAsk()) return;
  nativeGatewayAskSweepHandle = setInterval(sweepNativeGatewayAsks, NATIVE_GATEWAY_ASK_SWEEP_MS);
  nativeGatewayAskSweepHandle.unref?.();
}

function stopNativeGatewayAskSweep(): void {
  clearInterval(nativeGatewayAskSweepHandle);
  nativeGatewayAskSweepHandle = undefined;
}

/** Native gateway asks whose liveness check has thrown; each is logged once. */
const nativeGatewayLivenessFailures = new Set<string>();
/** Native gateway asks found not live by the previous sweep. */
const nativeGatewayAskNotLiveOnce = new Set<string>();

/**
 * An ask ends only when two consecutive sweeps find its execution not live: a
 * same-turn managed-origin revoke followed by its republication (the worker's
 * provisional release) can hide a live execution for an instant. A check that
 * cannot decide keeps the ask: only a proven-ended execution ends it.
 */
function nativeGatewayAskExecutionEnded(ask: InternalPending, isLive: (ask: PendingAsk) => boolean): boolean {
  try {
    const live = isLive(snapshot(ask));
    nativeGatewayLivenessFailures.delete(ask.askId);
    if (live) {
      nativeGatewayAskNotLiveOnce.delete(ask.askId);
      return false;
    }
    if (nativeGatewayAskNotLiveOnce.has(ask.askId)) return true;
    nativeGatewayAskNotLiveOnce.add(ask.askId);
    return false;
  } catch (err) {
    if (!nativeGatewayLivenessFailures.has(ask.askId)) {
      nativeGatewayLivenessFailures.add(ask.askId);
      logger.warn?.(
        `ask-broker: liveness check for native gateway ask ${ask.askId} failed; keeping it: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return false;
  }
}

function sweepNativeGatewayAsks(): void {
  const isLive = nativeGatewayAskIsLive;
  if (!isLive) {
    stopNativeGatewayAskSweep();
    return;
  }
  const ended = [...pending.values()]
    .filter(ask => ask.nativeGatewayOrigin && !ask.settled && nativeGatewayAskExecutionEnded(ask, isLive));
  for (const tracked of [nativeGatewayLivenessFailures, nativeGatewayAskNotLiveOnce]) {
    for (const askId of tracked) {
      const ask = pending.get(askId);
      if (!ask || ask.settled || ended.includes(ask)) tracked.delete(askId);
    }
  }
  for (const ask of ended) {
    logger.info?.(
      `ask-broker: native gateway ask ${ask.askId} invalidated — its turn execution is no longer live (session=${ask.sessionId})`,
    );
    settle(ask.askId, nativeGatewayExecutionEndedResult());
  }
  if (!hasPendingNativeGatewayAsk()) stopNativeGatewayAskSweep();
}

/** Invalidate every pending ask. Intended for daemon shutdown / restart paths
 *  so CLI subprocesses unblock with `kind:'invalidated'` instead of waiting
 *  forever on a dead daemon. Returns the number of asks actually settled
 *  (settled-but-retained entries from the race window are skipped). */
export function invalidateAll(reason: string): number {
  const ids = [...pending.entries()]
    .filter(([, ask]) => !ask.settled)
    .map(([id]) => id);
  for (const id of ids) {
    settle(id, {
      kind: 'invalidated',
      reason,
      selected: null,
      by: null,
      comment: null,
      timedOut: false,
    });
  }
  if (ids.length > 0) {
    logger.info?.(`ask-broker: invalidated ${ids.length} pending ask(s): ${reason}`);
  }
  return ids.length;
}

/**
 * Restore pending asks from disk after a daemon restart. Each becomes a DORMANT
 * entry: its card is still live in Feishu (we do NOT re-post — cardMessageId is
 * preserved), so a click can settle it, but there is no waiter Promise until the
 * surviving CLI hook reconnects and re-registers (findDormantByKey →
 * reattachDormantAsk installs a fresh resolve). Each dormant ask arms a timer to
 * its ORIGINAL absolute deadline so it can't linger forever if the CLI never
 * comes back; hook asks are additionally invalidated if their hook doesn't
 * re-attach within the reclaim grace once startHookAskReclaim runs. Until then a
 * dormant hook ask takes card clicks but not free text (findPendingAskByAnchor).
 * Called once during daemon bootstrap. Returns the count restored.
 *
 * Idempotent-ish: an askKey already present (e.g. re-invoked) is skipped.
 */
export function restorePersistedAsks(now: number = Date.now(), larkAppId?: string): number {
  let restored = 0;
  if (!persistStore) {
    logger.info?.('ask-broker: restore sweep skipped — no persist store wired');
    return 0;
  }
  for (const p of persistStore.list(now)) {
    // One bot per daemon process: only restore asks this daemon can actually
    // serve (its own bot's sessions). Another bot's daemon owns the rest.
    if (larkAppId && p.larkAppId !== larkAppId) continue;
    // Skip if this key is already live (defensive — boot runs once).
    let dup = false;
    for (const a of pending.values()) if (a.askKey === p.askKey && !a.settled) { dup = true; break; }
    if (dup) continue;

    const selections = new Map<number, Set<string>>();
    for (let i = 0; i < p.questions.length; i++) {
      selections.set(i, new Set<string>(p.selections?.[i] ?? []));
    }
    const hasStashedAnswer = p.answeredResult !== undefined;
    // A stashed-answer restore is already terminal (settled), awaiting only the
    // hook's claim — it must NOT arm a deadline timer (there's nothing left to
    // time out). A still-awaiting-click restore arms the ORIGINAL absolute
    // deadline so it can't linger forever if the CLI never returns.
    const awaitsDelivery = p.timeoutStartsAfterDelivery === true && !p.cardMessageId;
    const noDeadline = p.timeoutMs === 0;
    const remaining = noDeadline ? 0 : awaitsDelivery
      ? (p.timeoutMs ?? Math.max(1, p.deadlineAt - p.createdAt))
      : Math.max(0, p.deadlineAt - now);
    const timeoutHandle = hasStashedAnswer || awaitsDelivery || noDeadline
      ? undefined
      : setTimeout(() => {
          settle(p.askId, timedOutResult(p));
        }, remaining);
    timeoutHandle?.unref?.();

    const cardRootMessageId = normalizeCardRoot(p.cardRootMessageId, p.chatId);
    const isChatScopedRoot = p.rootMessageId === null || p.rootMessageId === p.chatId;
    const legacyUnscopedChatText = p.chatType !== 'p2p' && isChatScopedRoot && p.topicIsolated !== true && !cardRootMessageId;

    const ask: InternalPending = {
      askId: p.askId,
      askKey: p.askKey,
      requestId: p.requestId,
      originKind: p.originKind,
      ...(p.permissionRequest !== undefined ? { permissionRequest: p.permissionRequest } : {}),
      resumable: true, // only resumable origins were ever persisted
      nonce: p.nonce,
      larkAppId: p.larkAppId,
      chatId: p.chatId,
      rootMessageId: p.rootMessageId,
      cardRootMessageId,
      sessionId: p.sessionId,
      chatType: p.chatType,
      answererOpenId: p.answererOpenId,
      ...(p.answererLabel !== undefined ? { answererLabel: p.answererLabel } : {}),
      ...(p.allowTextReply !== undefined ? { allowTextReply: p.allowTextReply } : {}),
      ...pickAskCardShell(p),
      mentionedOpenId: p.mentionedOpenId,
      deliveryTarget: p.deliveryTarget,
      questions: p.questions,
      customAnswers: p.customAnswers,
      customRevision: p.customRevision,
      createdAt: p.createdAt,
      deadlineAt: p.deadlineAt,
      timeoutMs: p.timeoutMs ?? Math.max(1, p.deadlineAt - p.createdAt),
      timeoutStartsAfterDelivery: p.timeoutStartsAfterDelivery === true,
      timeoutStartedAt: p.timeoutStartedAt,
      cardMessageId: p.cardMessageId,
      cardDeliveredAt: p.cardDeliveredAt,
      replyCardTarget: p.replyCardTarget,
      // A stashed-answer restore is terminal-but-unclaimed: settled=true so
      // gcSettled/other paths treat it as done, dormant=true so a hook re-POST
      // routes to reattachByRequest to CLAIM it.
      settled: hasStashedAnswer,
      settledAt: hasStashedAnswer ? (p.answeredAt ?? now) : undefined,
      dormant: true,
      waiters: [], // attached when the reconnecting hook re-registers
      // Carry a stashed answer forward (user answered before restart): the
      // reconnecting hook claims it via reattachByRequest.
      ...(p.answeredResult ? { answeredResult: p.answeredResult, terminalResult: p.answeredResult } : {}),
      timeoutHandle,
      selections,
      legacyUnscopedChatText,
    };
    pending.set(p.askId, ask);
    // A reconnecting dashboard may already have cached this session as false.
    // Publish the restored pending edge too; a restored settled stash is not pending now.
    if (!ask.settled) publishPermissionPromptActive(ask);
    // Re-arm the absolute handoff-expiry reaper for a restored stash (codex
    // P1-4): a SECOND restart before the hook claims must still reap memory +
    // disk at the ORIGINAL answeredAt + retention, not restart the clock.
    if (hasStashedAnswer) armHandoffExpiry(ask);
    if (reclaimClockStarted) armHookReclaim(ask);
    restored++;
    logger.info?.(
      `ask-broker: restored pending ask ${p.askId} (key=${p.askKey}, session=${p.sessionId}, ` +
      `dormant${p.answeredResult ? '+answered' : ''}, ${noDeadline ? 'no deadline' : `${Math.round((p.deadlineAt - now) / 1000)}s left`}) — awaiting claimant re-attach`,
    );
  }
  // Always log the boot sweep outcome (even 0) so a live restart test can
  // confirm the restore path ran, not just infer it from behaviour.
  logger.info?.(
    `ask-broker: restore sweep complete — ${restored} pending ask(s) restored` +
    (larkAppId ? ` for ${larkAppId}` : ''),
  );
  return restored;
}

/**
 * Start verifying restored hook asks: each must be re-claimed by its hook within
 * the reclaim grace, or the CLI is no longer waiting and the ask is invalidated
 * (card → expired). Called by the daemon when its IPC server starts serving —
 * before that, a live hook's re-POST is held at the ready gate, so starting the
 * clock at restore time would charge boot time against the hook. Asks restored
 * after this call arm immediately. Returns how many restored asks were armed.
 */
export function startHookAskReclaim(): number {
  reclaimClockStarted = true;
  let armed = 0;
  for (const ask of pending.values()) {
    if (isUnclaimedHookAsk(ask) && !ask.reclaimHandle) {
      armHookReclaim(ask);
      armed++;
    }
  }
  if (armed > 0) {
    logger.info?.(
      `ask-broker: waiting ${Math.round(hookReclaimGraceMs / 1000)}s for ${armed} restored hook ask(s) to re-attach`,
    );
  }
  return armed;
}

/** Arm (or re-arm) the reclaim deadline for a dormant hook ask. No-op for any
 *  other ask — host-owned asks have the daemon as claimant. */
function armHookReclaim(ask: InternalPending): void {
  if (!isUnclaimedHookAsk(ask)) return;
  clearTimeout(ask.reclaimHandle);
  ask.reclaimHandle = setTimeout(() => abandonUnclaimedHookAsk(ask.askId), hookReclaimGraceMs);
  ask.reclaimHandle.unref?.();
}

/**
 * No hook re-attached within the grace: the CLI that asked is no longer waiting
 * (it exited, was restarted, or its turn ended). Invalidate the ask so it can't
 * capture later answers, drop it from memory + disk, and flip the card to
 * expired. A stashed answer (card clicked while dormant) was never delivered —
 * the card says so instead of showing it as accepted.
 *
 * The entry is removed rather than retained as settled: a hook that does show
 * up later then gets a fresh card instead of a terminal `invalidated` replay
 * (which would drop it into the CLI's native picker). The new ask has its own
 * askId, hence its own dispatch uuid, so Feishu doesn't dedupe it onto this
 * expired card.
 */
function abandonUnclaimedHookAsk(askId: string): void {
  const ask = pending.get(askId);
  if (!ask || !isUnclaimedHookAsk(ask)) return;
  const undelivered = ask.answeredResult !== undefined;
  const result: AskResult = {
    kind: 'invalidated',
    reason: undelivered
      ? 'the asking CLI stopped waiting before this answer could be delivered'
      : 'the asking CLI is no longer waiting for an answer',
    failureCode: undelivered ? 'answer_undelivered' : 'claimant_gone',
    selected: null, by: null, comment: null, timedOut: false,
  };
  clearTimeout(ask.timeoutHandle);
  clearTimeout(ask.handoffExpiryHandle);
  clearTimeout(ask.reclaimHandle);
  pending.delete(askId);
  publishPermissionPromptActive(ask);
  persistStore?.remove(ask.askKey);
  logger.info?.(
    `ask-broker: no hook re-attached to dormant ask ${askId} within ${Math.round(hookReclaimGraceMs / 1000)}s — ` +
    `invalidated${undelivered ? ' (stashed answer not delivered)' : ''} (key=${ask.askKey})`,
  );
  notifyOnSettle({
    ...ask, settled: true, settledAt: Date.now(), dormant: false,
    answeredResult: undefined, terminalResult: result,
  }, result);
}

/**
 * The asking CLI ended a hook permission confirmation itself (its built-in
 * timeout, a terminal choice, an interrupt), so nothing is waiting on this card
 * any more: settle it with that outcome now instead of at its own deadline.
 * Only a hook permission ask of this exact session/request matches. An answer
 * stashed while dormant was never delivered, so it yields to the CLI outcome.
 */
export function resolveHookAskFromCli(args: {
  larkAppId: string;
  sessionId: string;
  requestId: string;
  outcome: CliPermissionOutcome;
}): 'settled' | 'already_settled' | 'not_found' {
  const ask = findByKey(askKeyFor(args.larkAppId, args.sessionId, 'hook', args.requestId));
  if (!ask || !isHookPermissionAsk(ask)) return 'not_found';
  const result: AskResult = {
    kind: 'invalidated',
    reason: `the asking CLI ended this permission confirmation itself (${args.outcome})`,
    failureCode: 'cli_resolved',
    cliOutcome: args.outcome,
    selected: null, by: null, comment: null, timedOut: false,
  };
  if (ask.settled) {
    if (!ask.dormant || ask.answeredResult === undefined || ask.waiters.length > 0) return 'already_settled';
    clearTimeout(ask.timeoutHandle);
    clearTimeout(ask.handoffExpiryHandle);
    clearTimeout(ask.reclaimHandle);
    pending.delete(ask.askId);
    persistStore?.remove(ask.askKey);
    notifyOnSettle({
      ...ask, settledAt: Date.now(), dormant: false, answeredResult: undefined, terminalResult: result,
    }, result);
    return 'settled';
  }
  logger.info?.(`ask-broker: ${ask.askId} ended by the asking CLI (${args.outcome}) (key=${ask.askKey})`);
  settle(ask.askId, result);
  return 'settled';
}

/** Internal — settle an ask exactly once and notify the dispatcher's onSettle
 *  hook (best-effort, never blocks broker state transitions). The settled
 *  entry stays in the map for `SETTLED_RETENTION_MS` so late race-losers get
 *  a precise `already_settled` outcome; `gcSettled` reaps it afterward. */
function settle(askId: string, result: AskResult): void {
  const ask = pending.get(askId);
  if (!ask || ask.settled) return;

  // The daemon-owned explicit claimant must receive a durably committed
  // terminal result BEFORE any live promise is resolved or record removed.
  // Its receipt writer will explicitly release this handoff after fsync.
  if (ask.originKind === 'host_explicit') {
    const humanCancelled = result.kind === 'invalidated' && result.failureCode === 'user_cancelled';
    persistFromInternal({ ...ask, answeredResult: result, settledAt: Date.now() }, humanCancelled);
    ask.answeredResult = result;
  }

  // Durable handoff (codex P1-1): a dormant ask (restored after a restart, no
  // waiter yet) that receives an ANSWER must NOT drop it into the void. Stash
  // the terminal result and KEEP the persisted record so the reconnecting hook
  // can claim it (reattachDormantAsk delivers + removes). Only answered results
  // are worth stashing — a dormant ask that timed out / was invalidated has no
  // consumer to hand off to, so it settles+cleans normally. A hook ask's reclaim
  // deadline keeps running across the stash: if the hook never comes back, the
  // stash is reaped and the card says the answer was not delivered.
  if (ask.dormant && ask.waiters.length === 0 && (result.kind === 'answered' || ask.originKind === 'host_explicit')) {
    ask.settled = true;
    ask.settledAt = Date.now();
    ask.answeredResult = result;
    ask.terminalResult = result;
    ask.dispatchAbort?.abort();
    clearTimeout(ask.timeoutHandle);
    publishPermissionPromptActive(ask);
    persistFromInternal(ask); // re-persist WITH answeredResult + answeredAt (kept until claimed)
    // Arm the absolute handoff-expiry timer (codex P1-4): if the reconnecting
    // hook never claims this stash (CLI gone for good), reap memory + disk
    // TOGETHER at answeredAt + HANDOFF_RETENTION_MS — not just on the next boot
    // list() sweep, which a long-running daemon never performs.
    armHandoffExpiry(ask);
    logger.info?.(`ask-broker: stashed answer for dormant ask ${askId} (key=${ask.askKey}) — awaiting hook claim`);
    // Still notify the card layer so the Feishu card flips to its settled view.
    notifyOnSettle(ask, result);
    return;
  }

  ask.settled = true;
  ask.settledAt = Date.now();
  ask.terminalResult = result; // retained for a same-requestId replay in the ambiguous window
  ask.dispatchAbort?.abort();
  // Terminal non-answers must replay directly instead of reattaching a waiter.
  // The answered-stash branch above keeps dormant until its answer is claimed.
  ask.dormant = false;
  publishPermissionPromptActive(ask);
  clearTimeout(ask.timeoutHandle);
  clearTimeout(ask.reclaimHandle);
  // The durable record's job is done the moment the ask leaves the pending
  // state (delivered to live waiters, or a terminal non-answer) — drop it so a
  // later restart doesn't resurrect a settled ask.
  if (ask.originKind !== 'host_explicit') persistStore?.remove(ask.askKey);
  // Reap older settled entries opportunistically — keeps the map bounded
  // without paying for a dedicated GC timer.
  gcSettled();

  // Resolve every waiter (normally one; >1 when a same-requestId active replay
  // joined). A dormant ask has no waiters — the loop simply no-ops.
  const waiters = ask.waiters;
  ask.waiters = [];
  for (const w of waiters) {
    try {
      w(result);
    } catch (err) {
      logger.warn?.(
        `ask-broker: ${askId} waiter threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  notifyOnSettle(ask, result);
}

/** Only the daemon-owned receipt writer calls this after its terminal result
 * is durable. Never remove a live hook's handoff via this API. */
export function hasExplicitAskHandoff(input: CreateAskInput): boolean {
  const key = askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId!);
  return !!findByKey(key) || !!persistStore?.list().some(ask => ask.askKey === key);
}

export function invalidateExplicitAsk(input: CreateAskInput, reason: string): void {
  const key = askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId!);
  const ask = findByKey(key);
  if (ask?.originKind === 'host_explicit' && sameIdentity(ask, input)) {
    settle(ask.askId, { kind: 'invalidated', reason, selected: null, by: null, comment: null, timedOut: false });
  }
}

/** Invalidate an active host-managed ask by its exact scoped identity (e.g., when
 *  the turn it belongs to finishes on its own or is superseded by new input). */
export function invalidateHostAsk(
  target: { larkAppId: string; sessionId: string; originKind: string; requestId: string },
  reason: string,
): boolean {
  if (!target.originKind.startsWith('host_')) return false;
  const key = askKeyFor(target.larkAppId, target.sessionId, target.originKind, target.requestId);
  const ask = findByKey(key);
  if (!ask || ask.settled || ask.originKind !== target.originKind) return false;
  settle(ask.askId, { kind: 'invalidated', reason, selected: null, by: null, comment: null, timedOut: false });
  return true;
}

export function explicitAskSnapshot(input: CreateAskInput): PendingAsk | undefined {
  const key = askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId!);
  const ask = findByKey(key);
  return ask?.originKind === 'host_explicit' && sameIdentity(ask, input) ? snapshot(ask) : undefined;
}

export function retireExplicitAsk(input: CreateAskInput, reason: string): AskResult | undefined {
  const key = askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId!);
  const ask = findByKey(key);
  if (!ask || ask.originKind !== 'host_explicit' || ask.timeoutMs !== 0 || !sameIdentity(ask, input)) return undefined;
  if (ask.terminalResult) return ask.terminalResult;
  if (!persistStore) throw new Error('explicit Ask retirement requires durable storage');
  const result: AskResult = { kind: 'invalidated', reason, selected: null, by: null, comment: null, timedOut: false };
  persistFromInternal({ ...ask, answeredResult: result, settledAt: Date.now() }, true);
  settle(ask.askId, result);
  return ask.terminalResult;
}

export function releaseExplicitAskHandoff(input: CreateAskInput): void {
  const key = askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId!);
  const ask = findByKey(key);
  if (ask?.originKind === 'host_explicit' && ask.settled) {
    persistStore?.remove(key);
    ask.answeredResult = undefined;
  }
}

/** Notify the IM-side dispatcher's onSettle hook (best-effort — never blocks
 *  broker state). Shared by the normal settle path and the dormant-answer stash. */
function notifyOnSettle(ask: InternalPending, result: AskResult): void {
  if (!dispatcher?.onSettle) return;
  try {
    void Promise.resolve(dispatcher.onSettle(snapshot(ask), result)).catch((err) => {
      logger.warn?.(
        `ask-broker: ${ask.askId} onSettle failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  } catch (err) {
    logger.warn?.(
      `ask-broker: ${ask.askId} onSettle threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Strip broker-internal fields before handing a snapshot to the IM-side
 *  dispatcher. Keeps the dispatcher contract narrow (PendingAsk only). */
function snapshot(ask: InternalPending): PendingAsk {
  const {
    // Runtime-only / broker-internal fields excluded from the IM contract:
    waiters: _w, timeoutHandle: _t, settledAt: _sat, selections: _sel,
    handoffExpiryHandle: _he, reclaimHandle: _rh, dispatchAbort: _da,
    timeoutMs: _tm, timeoutStartsAfterDelivery: _td, timeoutStartedAt: _ts,
    askKey: _ak, requestId: _rid, resumable: _rs,
    dormant: _dm, answeredResult: _ar, terminalResult: _tr,
    permissionOriginIsCurrent: _po,
    legacyUnscopedChatText: _lu,
    ...rest
  } = ask;
  return {
    ...rest,
    requestId: ask.requestId,
    ownerAnswererOpenId: ownerAnswerer(ask),
    ...(ask.customAnswers ? { customAnswers: [...ask.customAnswers] } : {}),
    ...(ask.deliveryTarget ? { deliveryTarget: { ...ask.deliveryTarget } } : {}),
    ...(ask.terminalResult ? { result: ask.terminalResult } : {}),
    selections: ask.questions.map((_, i) => [...(ask.selections.get(i) ?? new Set<string>())]),
    // EVERY ask carries a scoped dedupe token (codex P1-1): the broker's bounded
    // retry re-sends the card, and a re-send without a uuid posts a DUPLICATE on
    // the Feishu side. The uuid is this ask's card identity — derived from the
    // scoped askKey + askId (see dispatchUuidForAsk), so it survives a restore
    // and a later ask under the same key gets its own card.
    // `resumable` gates only cross-restart persistence, NOT intra-process
    // dispatch idempotency, so explicit / PTY asks (which also retry) dedupe too.
    dispatchUuid: dispatchUuidForAsk(ask.askKey, ask.askId),
  };
}

/** Drop settled entries that have aged past the retention window. Cheap O(n)
 *  walk — n is tiny in practice (≤ a few dozen pending+recent asks). A dormant
 *  ask holding a stashed answer (durable handoff, awaiting the hook's claim) is
 *  NEVER reaped from memory here — it lives until claimed or its deadline; on
 *  disk it survives regardless, and a restart re-hydrates it. */
function gcSettled(): void {
  const cutoff = Date.now() - SETTLED_RETENTION_MS;
  for (const [id, ask] of pending) {
    if ((ask.dormant || ask.originKind === 'host_explicit') && ask.answeredResult) continue; // unclaimed handoff — keep
    if (ask.settled && ask.settledAt !== undefined && ask.settledAt < cutoff) {
      pending.delete(id);
    }
  }
}

/**
 * Arm an absolute-expiry timer for an unclaimed handoff stash (codex P1-4). A
 * stashed answer is kept until the reconnecting hook claims it — but if the CLI
 * is gone for good, nothing would ever remove it from a long-running daemon's
 * memory (gcSettled deliberately skips unclaimed handoffs) OR from disk (the
 * disk reap only runs in list() at boot). This timer closes both: at
 * `answeredAt + HANDOFF_RETENTION_MS` it deletes the in-memory entry AND the
 * persisted record TOGETHER, so memory and disk never diverge.
 *
 * Idempotent: clears any prior handle first (re-arming on a second restore is
 * fine). The timer is unref'd so it never keeps the process alive.
 */
function armHandoffExpiry(ask: InternalPending): void {
  if (ask.originKind === 'host_explicit') return; // owned receipt fsync releases this handoff
  clearTimeout(ask.handoffExpiryHandle);
  const stashedAt = ask.settledAt ?? Date.now();
  const fireIn = Math.max(0, stashedAt + handoffRetentionMs - Date.now());
  ask.handoffExpiryHandle = setTimeout(() => {
    // Only reap if STILL an unclaimed stash (a claim clears this handle, but
    // guard against a late fire racing a claim).
    const cur = pending.get(ask.askId);
    if (!cur || !cur.dormant || !cur.answeredResult) return;
    pending.delete(cur.askId);
    persistStore?.remove(cur.askKey);
    logger.info?.(
      `ask-broker: handoff stash expired unclaimed for ask ${cur.askId} (key=${cur.askKey}) — reaped memory + disk`,
    );
  }, fireIn);
  ask.handoffExpiryHandle.unref?.();
}

// ---- diagnostics for tests ---------------------------------------------------

/** Count of asks still awaiting a click / timeout — excludes settled entries
 *  retained within the race-loser feedback window. For tests and metrics only. */
export function _pendingCount(): number {
  let n = 0;
  for (const ask of pending.values()) if (!ask.settled) n++;
  return n;
}

/** Read a pending ask by id. Returns a snapshot; mutating it has no effect on
 *  broker state. Used by the card handler to PATCH toggle state. */
export function getAskSnapshot(askId: string): PendingAsk | undefined {
  const a = pending.get(askId);
  return a ? snapshot(a) : undefined;
}

/** List unsettled asks for Desktop / dashboard aggregation (read-only snapshots). */
export function listPendingAsks(): PendingAsk[] {
  gcSettled();
  const out: PendingAsk[] = [];
  for (const ask of pending.values()) {
    if (!ask.settled) out.push(snapshot(ask));
  }
  return out;
}

/**
 * Desktop / trusted-host answer path. Bypasses canTalk (no Feishu openId) —
 * caller must be authenticated as the local dashboard/desktop operator.
 */
export function submitAskFromDesktop(args: {
  askId: string;
  /** Selected option keys per question (same shape as submitAsk selections). */
  selections: ReadonlyArray<ReadonlyArray<string>>;
  by?: string;
}): AskClickOutcome {
  gcSettled();
  const ask = pending.get(args.askId);
  invalidateClosedExplicitAsk(ask);
  expireAskAtDeadline(ask);
  if (!ask) return 'stale';
  if (ask.settled) return 'already_settled';

  // The desktop selections-only UI does not render a diff.
  if (ask.questions[0]?.diff !== undefined || hasAskForm(ask.questions)) return 'invalid_form';
  // A per-question custom form may hold answerer text drafts this selections-only
  // API cannot express. Once such a draft exists, desktop must not settle the ask
  // with options and silently drop the typed answers.
  if (ask.customRevision !== undefined) return 'stale';

  // 同 submitAsk：按 ask.questions 规范化，拒绝超长输入、缺失尾部补空集，越界槽不进结果。
  if (args.selections.length > ask.questions.length) return 'stale';
  const canonical: string[][] = [];
  for (let i = 0; i < ask.questions.length; i++) {
    const q = ask.questions[i]!;
    const sel = args.selections[i] ?? [];
    if (!q.multiSelect && sel.length !== 1) return 'stale';
    for (const key of sel) {
      if (!q.options.some((o) => o.key === key)) return 'stale';
    }
    canonical.push([...sel]);
  }
  const answers = canonical;

  settle(args.askId, {
    kind: 'answered',
    answers,
    by: args.by ?? 'desktop',
    comment: null,
    timedOut: false,
  });
  return 'accepted';
}

/** Read a pending ask by id — for tests only. Returns a snapshot; mutating it
 *  has no effect on broker state. */
export function _getPending(askId: string): PendingAsk | undefined {
  return getAskSnapshot(askId);
}

/** 返回当前 pending map 中所有 askId 列表（含 settled 但仍在 retention 内的条目）。
 *  仅供测试使用。 */
export function _allAskIds(): string[] {
  return [...pending.keys()];
}

/** Reset broker state — for tests only. Does NOT resolve outstanding promises,
 *  so tests must not call this while real CLI processes might be waiting. */
export function _resetForTest(): void {
  for (const ask of pending.values()) {
    ask.dispatchAbort?.abort();
    clearTimeout(ask.timeoutHandle);
    clearTimeout(ask.handoffExpiryHandle);
    clearTimeout(ask.reclaimHandle);
  }
  pending.clear();
  dispatcher = null;
  canTalkChecker = null;
  askOwnerResolver = null;
  explicitAskSessionChecker = null;
  nativeGatewayAskIsLive = null;
  nativeGatewayLivenessFailures.clear();
  nativeGatewayAskNotLiveOnce.clear();
  stopNativeGatewayAskSweep();
  handoffRetentionMs = HANDOFF_RETENTION_MS; // restore default retention
  hookReclaimGraceMs = HOOK_RECLAIM_GRACE_MS;
  reclaimClockStarted = false;
  // Detach the injected store — never delete files here (codex P1-4: a helper
  // reaping a shared dataDir could wipe a LIVE pending ask). Tests own their
  // temp dir's cleanup via their own teardown.
  persistStore = null;
}
