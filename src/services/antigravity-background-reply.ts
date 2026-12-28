import type { CodexBridgeEvent } from './codex-transcript.js';
import type { WorkerToDaemon } from '../types.js';
import { createHash } from 'node:crypto';
import { normaliseForFingerprint } from './bridge-turn-queue.js';
import {
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  attributableBridgeReplyMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  bridgeSendMarkerCoversOwnThread,
  exactDeliveredFinalBridgeSendMarkers,
  hasTrailingBridgeSentinelLine,
  isFinalBridgeSendMarker,
  shouldSuppressBridgeEmit,
  stripTrailingOaiMemoryCitation,
  type BridgeSendMarker,
} from './bridge-fallback-gate.js';
import {
  ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
  hasAntigravityTrailingSilentSentinel,
  stripAntigravityTrailingSilentSentinel,
} from './antigravity-transcript.js';
import { ANTIGRAVITY_PREVIEW_WAIT_MS, readAntigravityBackgroundDelivery } from './antigravity-background-delivery.js';

type BackgroundReply = Extract<WorkerToDaemon, { type: 'absorbed_reply' }>;

/**
 * Whether `text` explicitly ends with a silent-turn sentinel
 * (`BOTMUX_NOTHING_TO_SEND` / `BOTMUX_NO_REPLY`, plain or backtick/fence/bold
 * wrapped, standalone line or delimited trailing marker) after peeling any
 * trailing internal memory-citation envelopes.
 */
export function hasAntigravitySilentSentinel(text: string | undefined): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return hasAntigravityTrailingSilentSentinel(stripTrailingOaiMemoryCitation(text));
}

/**
 * Whether an optional Antigravity background/waiting preview is explicitly
 * marked silent. This predicate must not discard a `preservedFinal`: that last
 * chance carrier is stripped and forwarded by `antigravityBackgroundPostText`
 * unless positive delivery evidence suppresses it.
 * In `adoptMode`, sentinel tokens are ordinary terminal text and are preserved.
 */
export function isAntigravitySilentBackgroundReply(
  text: string | undefined,
  adoptMode = false,
): boolean {
  if (adoptMode) return false;
  return hasAntigravitySilentSentinel(text);
}

/**
 * Render one Antigravity background/preserved candidate without leaking any of
 * the extended sentinel wrappers. The shared final-answer gate intentionally
 * keeps its existing bare-line semantics; this helper is scoped to Antigravity
 * background delivery and peels repeated mixed forms until stable.
 */
function antigravityBackgroundPostText(text: string, adoptMode: boolean): string {
  if (adoptMode) return bridgePostText(text, true);
  let current = text;
  while (hasAntigravitySilentSentinel(current)) {
    const post = bridgePostText(current, false);
    if (!hasAntigravitySilentSentinel(post)) return post;
    const stripped = stripAntigravityTrailingSilentSentinel(stripTrailingOaiMemoryCitation(current));
    // Detector and stripper share the same parser, so this is only a fail-open
    // safeguard for malformed input: never silently discard a non-empty prefix.
    if (stripped === current) return post;
    current = stripped;
  }
  return bridgePostText(current, false);
}

/**
 * A classified `dispatch_report` is a status report, not proof that the turn's
 * final answer was delivered. Well-formed report markers carry a finite content
 * fingerprint so the coverage comparison can still credit a report that actually
 * contained the whole conclusion. A parseable report row whose fingerprint is
 * missing or non-finite (a torn/corrupt journal entry, e.g. JSON `1e400` →
 * `Infinity`) cannot prove coverage: the shared gate's legacy
 * "unstructured marker proves coverage" credit exists only for genuine
 * pre-classification rows (`deliveryKind === undefined`), and an `Infinity`
 * length would otherwise dominate every finite final. Drop only those unprovable
 * rows at the single wrapper used by every preserved-final gate; structured
 * reports are retained so a full-body report still deduplicates (no double post).
 */
function excludeUnprovableDispatchReports(markers: readonly BridgeSendMarker[]): BridgeSendMarker[] {
  return markers.filter(marker =>
    !(marker.deliveryKind === 'dispatch_report'
      && marker.responseKind !== 'final'
      && !Number.isFinite(marker.contentLength)));
}

/** A non-final dispatch report earns sentinel credit only when its complete
 *  content fingerprint covers the visible candidate; a short status report is
 *  not proof that a longer preserved conclusion reached the user (#5304). */
function antigravitySendMarkerCoversCandidate(candidateText: string, marker: BridgeSendMarker): boolean {
  const normalizedCandidate = normaliseForFingerprint(antigravityBackgroundPostText(candidateText, false));
  if (!normalizedCandidate) return false;
  const candidateHash = createHash('sha256').update(normalizedCandidate).digest('hex');
  return marker.contentHash !== undefined
    ? marker.contentHash === candidateHash
    : typeof marker.previewText === 'string'
      && marker.contentLength === normalizedCandidate.length
      // A truncated preview is shorter than contentLength and therefore cannot
      // establish equality with the complete candidate body.
      && normaliseForFingerprint(marker.previewText) === normalizedCandidate;
}

function isNonFinalDispatchReport(marker: BridgeSendMarker): boolean {
  return marker.deliveryKind === 'dispatch_report' && marker.responseKind !== 'final';
}

/** 展示普通进度或后台等待正文；是否完成仍由原有终态证据决定。 */
export class AntigravityBackgroundReplyPreview {
  constructor(private readonly deliveryJournal?: () => string | undefined) {}

  /** Shared post-render identity for delivery journals, dedup and settlement. */
  postText(text: string, adoptMode = false): string {
    return antigravityBackgroundPostText(text, adoptMode);
  }

  /** Extended pure silence still needs the same terminal disposition as a bare
   *  sentinel; a non-empty prefix never qualifies merely because it has a tail. */
  isPureSilent(text: string, adoptMode = false): boolean {
    return !adoptMode && hasAntigravitySilentSentinel(text) && this.postText(text, false).trim().length === 0;
  }

  private ownerKey: string | undefined;
  private seen = new Set<string>();
  private skipped = new Set<string>();
  /** Per-owner `preservedFinal` candidates deferred in explicit `send` mode
   *  (`followUpReply` off) until turn settlement (`emitReadyCodexTurns`) or a
   *  live `followUpReply=true` switch decides whether `botmux send` covered
   *  the turn. Keyed by `${turnId}:${dispatchAttempt ?? 0}`. */
  private deferredPreserved = new Map<string, CodexBridgeEvent[]>();
  /** In-flight (unacknowledged) deliveries by uuid, with last send timestamp
   *  and post-render visible text so cross-uuid replays stay throttled only
   *  inside the 5s retry window while preserving recovery if delivery fails. */
  private pending = new Map<string, { at: number; firstAt: number; text: string }>();
  /**
   * Per-owner fingerprints of visible texts whose delivery has been
   * ACKNOWLEDGED (`absorbed_reply_delivered`), keyed by the post-render text.
   * Transcript event uuids are path-qualified (`<log path>:<lineStart>`): an
   * authoritative rebind that replays the same live interval from the
   * corrected path (or a compact→full log upgrade) re-emits the same held
   * answer under a NEW uuid, which the uuid `seen` / `pending` maps cannot
   * recognize and which also defeats the daemon's uuid-based Lark idempotency
   * (the derived uuid includes replyUuid). Coalesce that cross-uuid replay
   * for the same owner within the 1h Lark dedup window ONLY after delivery is
   * confirmed; unacknowledged attempts remain retryable after 5s even under a
   * new path-qualified uuid.
   */
  private acknowledgedTextAt = new Map<string, number>();
  private static readonly RETRY_THROTTLE_MS = 5_000;
  private static readonly ACKNOWLEDGED_TEXT_TTL_MS = 60 * 60_000;
  private static readonly MAX_DEFERRED_OWNERS = 64;
  private static readonly MAX_DEFERRED_PER_OWNER = 32;

  take(owner: { turnId: string; dispatchAttempt?: number; isLocal?: boolean; markTimeMs?: number;
    supersededTurns?: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }> }, candidate: CodexBridgeEvent,
    delivery: { sessionId?: string; chatId?: string; rootMessageId?: string; adoptMode?: boolean;
      replyDelivery?: 'send' | 'transcript'; markers?: readonly BridgeSendMarker[]; nextBoundaryMs?: number;
      /** Turn-settlement only: recover an expired last-chance carrier without
       * weakening delivered/final-send suppression or changing its provider key. */
      recoverExpiredPreservedFinal?: boolean } = {},
  ): BackgroundReply | undefined {
    if (owner.isLocal) return;
    const adoptMode = delivery.adoptMode === true;
    const preservedFinal = candidate.antigravityBackgroundProgress === true;
    // Whole-body silence applies only to optional previews. A preservation
    // event is the last lossless carrier: retain its raw text until the normal
    // delivery gates, then strip the sentinel and forward any non-empty prefix.
    if (!preservedFinal && isAntigravitySilentBackgroundReply(candidate.text, adoptMode)) return;
    const receipt = readAntigravityBackgroundDelivery(this.deliveryJournal?.(), {
      ...owner, ...delivery, text: antigravityBackgroundPostText(candidate.text, adoptMode),
    });
    // A speculative preview may have been skipped after a live policy flip.
    // Only the transcript's last-chance preservation event may reopen that
    // skipped receipt; an ordinary preview remains durably suppressed.
    const recoverExpiredPreservedFinal = preservedFinal && delivery.recoverExpiredPreservedFinal === true;
    const retrySkippedPreservedFinal = preservedFinal
      && (receipt?.status === 'skipped' || this.skipped.has(candidate.uuid));
    if (receipt && receipt.status !== 'pending' && !retrySkippedPreservedFinal) return;
    if (!recoverExpiredPreservedFinal
      && receipt?.status === 'pending' && Date.now() - receipt.at >= ANTIGRAVITY_PREVIEW_WAIT_MS) return;
    // A rebind may change the transcript UUID. An unconfirmed POST must retry
    // the original provider key instead of creating a second visible card.
    if (receipt) candidate = { ...candidate, uuid: receipt.replyUuid };
    const key = `${owner.turnId}:${owner.dispatchAttempt ?? 0}`;
    if (key !== this.ownerKey) {
      this.ownerKey = key;
      this.seen.clear();
      this.skipped.clear();
      this.pending.clear();
      this.acknowledgedTextAt.clear();
    }
    if (retrySkippedPreservedFinal) {
      this.seen.delete(candidate.uuid);
      this.skipped.delete(candidate.uuid);
      this.pending.delete(candidate.uuid);
    }
    if (this.seen.has(candidate.uuid)) return;
    if (antigravityPreviewSuppressedByFinalSend({
      ...owner, ...delivery, text: candidate.text, markers: delivery.markers ?? [],
    })) {
      this.pending.delete(candidate.uuid);
      this.seen.add(candidate.uuid);
      return;
    }
    const text = antigravityBackgroundPostText(candidate.text, adoptMode);
    if (!text.trim()) return;
    const now = Date.now();
    // If an identical visible text was already acknowledged for this owner
    // within the idempotency window, suppress both cross-uuid rebind replays
    // and any stale pre-rebind pending uuid carrying that same text.
    if (!retrySkippedPreservedFinal && this.acknowledgedTextHas(text, now)) {
      this.pending.delete(candidate.uuid);
      this.seen.add(candidate.uuid);
      return;
    }
    let previous = this.pending.get(candidate.uuid);
    if (recoverExpiredPreservedFinal && previous === undefined) {
      // A path-qualified rebind may give the same text a fresh transcript UUID.
      // Continue the existing in-flight carrier instead of letting its 5s
      // duplicate throttle consume the only scheduled settlement opportunity.
      const pendingCarrier = [...this.pending].find(([, entry]) => entry.text === text);
      if (pendingCarrier) {
        candidate = { ...candidate, uuid: pendingCarrier[0] };
        previous = pendingCarrier[1];
      }
    }
    // The same-uuid retry throttle exists for optional previews. A last-chance
    // preserved final must still reach the daemon while that exact preview is
    // pending; the shared UUID/journal/provider key deduplicates the POST.
    if (!preservedFinal && previous !== undefined && now - previous.at < AntigravityBackgroundReplyPreview.RETRY_THROTTLE_MS) return;
    // Another uuid is currently in flight for the exact same visible text:
    // throttle during the 5s in-flight window to avoid racing a concurrent
    // duplicate card on immediate rebind, but allow recovery under the new
    // uuid once the 5s unacked retry window elapses without an ack.
    if (previous === undefined && this.hasFreshPendingText(text, now)) return;
    const firstAt = previous?.firstAt ?? [...this.pending.values()].find(entry => entry.text === text)?.firstAt ?? now;
    // The age budget belongs to optional speculative previews. A deferred
    // preservedFinal is the last loss-prevention carrier, so settlement may
    // recover it after expiry while retaining the original UUID/provider key.
    if (!recoverExpiredPreservedFinal && now - firstAt >= ANTIGRAVITY_PREVIEW_WAIT_MS) return;
    this.pending.set(candidate.uuid, { at: now, firstAt, text });
    return {
      type: 'absorbed_reply', turnId: owner.turnId,
      ...(owner.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}),
      answer: text, replyUuid: candidate.uuid, source: 'text',
      progress: true,
      ...(candidate.antigravityProgress ? { antigravityProgress: true } : { backgroundProgress: true }),
    };
  }

  /** Whether this exact visible text was already acknowledged for the current
   *  owner within the cross-uuid replay window; expired entries drop lazily. */
  private acknowledgedTextHas(text: string, now: number): boolean {
    const at = this.acknowledgedTextAt.get(text);
    if (at === undefined) return false;
    if (now - at > AntigravityBackgroundReplyPreview.ACKNOWLEDGED_TEXT_TTL_MS) {
      this.acknowledgedTextAt.delete(text);
      return false;
    }
    return true;
  }

  /** Whether any unacknowledged delivery for this owner is still inside the 5s
   *  in-flight window for the exact same post-render text. */
  private hasFreshPendingText(text: string, now: number): boolean {
    for (const entry of this.pending.values()) {
      if (entry.text === text && now - entry.at < AntigravityBackgroundReplyPreview.RETRY_THROTTLE_MS) {
        return true;
      }
    }
    return false;
  }

  acknowledge(turnId: string, dispatchAttempt: number | undefined, uuid: string): void {
    if (`${turnId}:${dispatchAttempt ?? 0}` !== this.ownerKey) return;
    const entry = this.pending.get(uuid);
    if (!entry) return;
    this.pending.delete(uuid);
    this.seen.add(uuid);
    this.skipped.delete(uuid);
    this.acknowledgedTextAt.set(entry.text, Date.now());
    // Retire any sibling unacked uuid carrying the exact same text (e.g. an
    // older pre-rebind uuid whose retry was superseded by this acked uuid).
    for (const [otherUuid, other] of this.pending) {
      if (other.text === entry.text) {
        this.pending.delete(otherUuid);
        this.seen.add(otherUuid);
        this.skipped.delete(otherUuid);
      }
    }
  }

  skip(turnId: string, dispatchAttempt: number | undefined, uuid: string): void {
    if (`${turnId}:${dispatchAttempt ?? 0}` !== this.ownerKey) return;
    this.pending.delete(uuid);
    this.seen.add(uuid);
    this.skipped.add(uuid);
  }

  /** A quiet-final must not race an unacknowledged preview of the same body.
   * Hold only within the original preview budget. Afterward the authoritative
   * output pipeline resumes the same carriers via recoveryUuid, without
   * treating the unknown preview POST as successful. */
  hasUnacknowledgedText(
    owner: { turnId: string; dispatchAttempt?: number },
    text: string,
    adoptMode = false,
    scope: { chatId?: string; rootMessageId?: string } = {},
  ): boolean {
    const receipt = readAntigravityBackgroundDelivery(this.deliveryJournal?.(), {
      ...owner, ...scope, text: antigravityBackgroundPostText(text, adoptMode),
    });
    if (receipt) return receipt.status === 'pending' && Date.now() - receipt.at < ANTIGRAVITY_PREVIEW_WAIT_MS;
    if (`${owner.turnId}:${owner.dispatchAttempt ?? 0}` !== this.ownerKey) return false;
    const visible = antigravityBackgroundPostText(text, adoptMode);
    return [...this.pending.values()].some(entry => entry.text === visible && Date.now() - entry.firstAt < ANTIGRAVITY_PREVIEW_WAIT_MS);
  }

  /** Continue the original carriers through the authoritative output pipeline;
   * expiration must never mint a new provider key for an unknown POST. */
  recoveryUuid(owner: { turnId: string; dispatchAttempt?: number }, text: string,
    scope: { chatId?: string; rootMessageId?: string } = {}): string | undefined {
    const receipt = readAntigravityBackgroundDelivery(this.deliveryJournal?.(), { ...owner, ...scope, text });
    // A daemon may commit delivered between the final's dedup read and this
    // lookup. Retain its key so that race reuses the receipt instead of bf_.
    if (receipt) return receipt.status !== 'skipped' ? receipt.replyUuid : undefined;
    if (`${owner.turnId}:${owner.dispatchAttempt ?? 0}` !== this.ownerKey) return;
    return [...this.pending].find(([, entry]) => entry.text === text)?.[0];
  }

  /**
   * Whether the exact visible text was already delivered as an acknowledged
   * background preview for this same turn attempt (within the ack TTL). The
   * wakeup preservation path can post the held conclusion as a progress card;
   * when the post-wakeup planner step restates that conclusion verbatim it
   * becomes a fresh `assistant_final`, and the final emission must not post the
   * identical text a second time. Text is compared post-render (same
   * normalization as `take`); a different wording or another turn attempt misses.
   */
  hasAcknowledgedText(
    owner: { turnId: string; dispatchAttempt?: number },
    text: string,
    now: number = Date.now(),
    scope: { chatId?: string; rootMessageId?: string } = {},
  ): boolean {
    const receipt = readAntigravityBackgroundDelivery(this.deliveryJournal?.(), { ...owner, ...scope, text });
    if (receipt) return receipt.status === 'delivered';
    if (`${owner.turnId}:${owner.dispatchAttempt ?? 0}` !== this.ownerKey) return false;
    return this.acknowledgedTextHas(text, now);
  }

  /** The daemon has transferred this exact text's original carrier into the
   * authoritative final pipeline. That is a positive handoff, not a pending
   * speculative preview, and lets turn settlement retire its deferred copy. */
  hasFinalHandoffText(
    owner: { turnId: string; dispatchAttempt?: number },
    text: string,
    scope: { chatId?: string; rootMessageId?: string } = {},
  ): boolean {
    const receipt = readAntigravityBackgroundDelivery(this.deliveryJournal?.(), { ...owner, ...scope, text });
    return receipt?.status === 'final';
  }

  /** Hold a wakeup/fold `preservedFinal` candidate until turn settlement in
   *  explicit `send` mode (`followUpReply` off). */
  deferPreservedFinal(
    owner: { turnId: string; dispatchAttempt?: number; isLocal?: boolean },
    candidate: CodexBridgeEvent,
  ): void {
    // Preserve the raw candidate whenever its rendered prefix is non-empty.
    // Visible-empty sentinels must not consume the bounded queue or evict the
    // only substantive carrier; only positive delivery evidence may suppress a
    // visible candidate at settlement.
    if (owner.isLocal || !this.postText(candidate.text, false).trim()) return;
    const key = `${owner.turnId}:${owner.dispatchAttempt ?? 0}`;
    let list = this.deferredPreserved.get(key);
    if (!list) {
      while (this.deferredPreserved.size >= AntigravityBackgroundReplyPreview.MAX_DEFERRED_OWNERS) {
        const oldest = this.deferredPreserved.keys().next().value;
        if (oldest === undefined) break;
        this.deferredPreserved.delete(oldest);
      }
      list = [];
      this.deferredPreserved.set(key, list);
    }
    if (list.some(existing => existing.uuid === candidate.uuid)) return;
    if (list.length >= AntigravityBackgroundReplyPreview.MAX_DEFERRED_PER_OWNER) {
      list.shift();
    }
    list.push({ ...candidate, antigravityBackgroundProgress: true });
  }

  peekDeferredPreservedFinals(
    owner: { turnId: string; dispatchAttempt?: number },
  ): readonly CodexBridgeEvent[] {
    return this.deferredPreserved.get(`${owner.turnId}:${owner.dispatchAttempt ?? 0}`) ?? [];
  }

  clearDeferredPreservedFinal(
    owner: { turnId: string; dispatchAttempt?: number },
    candidateUuid: string,
  ): void {
    const key = `${owner.turnId}:${owner.dispatchAttempt ?? 0}`;
    const list = this.deferredPreserved.get(key);
    if (!list) return;
    const index = list.findIndex(candidate => candidate.uuid === candidateUuid);
    if (index < 0) return;
    list.splice(index, 1);
    if (list.length === 0) this.deferredPreserved.delete(key);
  }

  clearDeferredPreservedFinals(
    owner: { turnId: string; dispatchAttempt?: number },
  ): void {
    this.deferredPreserved.delete(`${owner.turnId}:${owner.dispatchAttempt ?? 0}`);
  }

  clearAllDeferredPreservedFinals(): void {
    this.deferredPreserved.clear();
  }
}

/**
 * 预览是轮次正文的提前展示。若该 exact turn 已经通过 `botmux send` 成功
 * 交付过 responseKind='final'（同一 session/thread），自动预览不得再发同文
 * 卡片。复用 structured final 的 send-marker 归因/去重，而不是另写一套判定；
 * adopt 会话不走 botmux send 标记，直接不抑制。
 */
export function antigravityPreviewSuppressedByFinalSend(input: {
  turnId: string;
  dispatchAttempt?: number;
  markTimeMs?: number;
  supersededTurns?: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }>;
  nextBoundaryMs?: number;
  isLocal?: boolean;
  text: string;
  markers: readonly BridgeSendMarker[];
  adoptMode?: boolean;
  replyDelivery?: 'send' | 'transcript';
  sessionId?: string;
  chatId?: string;
  rootMessageId?: string;
}): boolean {
  if (input.adoptMode) return false;
  // Single chokepoint for every preserved-final/preview gate (worker defer
  // entry, recovery closure, take(), settlement): never let an unprovable
  // classified dispatch_report stand in for the turn's final delivery.
  const markers = excludeUnprovableDispatchReports(input.markers);
  const gateInput = bridgeGateInputForTurn(
    input.sessionId,
    { turnId: input.turnId, dispatchAttempt: input.dispatchAttempt, supersededTurns: input.supersededTurns },
    {
      markTimeMs: input.markTimeMs,
      isLocal: input.isLocal === true,
      finalText: input.text,
    },
    input.chatId,
    input.rootMessageId,
  );
  let gateMarkers = markers;
  if (hasAntigravitySilentSentinel(input.text)) {
    const reports = markers.filter(isNonFinalDispatchReport);
    const attributableReports = attributableBridgeReplyMarkers(gateInput, input.nextBoundaryMs, reports)
      .filter(marker => bridgeSendMarkerCoversOwnThread(gateInput, marker)
        && (marker.replyCardResponseKind === undefined || marker.replyCardResponseKind === 'final'));
    // The shared gate's trailing-sentinel shortcut otherwise accepts ANY
    // in-window marker before comparing content. A report must first pass the
    // same attribution/own-thread checks, then prove complete visible coverage.
    if (attributableReports.some(marker => antigravitySendMarkerCoversCandidate(input.text, marker))) return true;
    if (reports.length > 0) gateMarkers = markers.filter(marker => !isNonFinalDispatchReport(marker));
  }
  return shouldSuppressBridgeEmit(
    gateInput,
    input.nextBoundaryMs,
    gateMarkers,
    false,
    input.replyDelivery ?? 'send',
  );
}

export interface AntigravityFoldedSettlementTurn {
  turnId: string;
  dispatchAttempt?: number;
  markTimeMs?: number;
  isLocal?: boolean;
  started?: boolean;
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
  terminalErrorCode?: string;
  /** Queue-proven Antigravity fold lineage. Never inferred from array position. */
  antigravityFoldedChainId?: string;
}

function isAntigravitySupersededHostTurn(turn: AntigravityFoldedSettlementTurn): boolean {
  return !turn.isLocal
    && turn.terminalStatus === 'ambiguous'
    && turn.terminalErrorCode === ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE;
}

function isConfirmedOwnThreadSendActivity(
  scope: { sessionId?: string; chatId?: string; rootMessageId?: string },
  marker: BridgeSendMarker,
): boolean {
  return marker.terminalIndependent !== true
    && (!scope.sessionId || !marker.sessionId || marker.sessionId === scope.sessionId)
    && (marker.deliveryKind !== 'dispatch_report' || isFinalBridgeSendMarker(marker))
    && typeof marker.messageId === 'string' && marker.messageId.trim().length > 0
    && bridgeSendMarkerCoversOwnThread(scope, marker);
}

/**
 * 显式 `send` 模式下，解析同一折叠链后继轮的已交付 final。
 *
 * 这里的结果只有两个用途：① 与候选正文做逐候选、完整内容比对；② 将仍无投递
 * 证据的多条候选无损合并，避免结算时并发逐条补发。它本身绝不是清空整轮
 * `deferredPreserved` 的证据。
 *
 * 全量 fail-closed：只认队列经 transcript abort→user 链接保存的同一
 * `antigravityFoldedChainId`；当前非宿主轮及同链前序中间轮有真实错误、后继未正常
 * 完成、跨 session/topic、无 messageId、无窗口内 activity 时均不返回结果。
 */
export interface AntigravityFoldedSuccessorFinalDelivery {
  finalMarkers: readonly BridgeSendMarker[];
  latestFinalSentAtMs: number;
}

export function resolveAntigravityFoldedSuccessorFinalDelivery(input: {
  turn: AntigravityFoldedSettlementTurn;
  precedingTurns: readonly AntigravityFoldedSettlementTurn[];
  followingTurns: readonly AntigravityFoldedSettlementTurn[];
  markers: readonly BridgeSendMarker[];
  endedWithError?: boolean;
  adoptMode?: boolean;
  zeroPrompt?: boolean;
  replyDelivery?: 'send' | 'transcript';
  sessionId?: string;
  chatId?: string;
  rootMessageId?: string;
}): AntigravityFoldedSuccessorFinalDelivery | undefined {
  if (input.adoptMode || input.zeroPrompt || (input.replyDelivery ?? 'send') !== 'send') return undefined;
  if (input.endedWithError === true) return undefined;
  const { turn } = input;
  const chainId = turn.antigravityFoldedChainId;
  if (turn.isLocal || !turn.turnId || !chainId
    || turn.markTimeMs === undefined || !Number.isFinite(turn.markTimeMs)) {
    return undefined;
  }
  const isSupersededHost = isAntigravitySupersededHostTurn(turn);
  if (!isSupersededHost
    && ((turn.terminalStatus !== undefined && turn.terminalStatus !== 'completed')
      || turn.terminalErrorCode !== undefined)) {
    return undefined;
  }
  const sameChain = (candidate: AntigravityFoldedSettlementTurn) =>
    candidate.antigravityFoldedChainId === chainId;
  const precedingTurns = input.precedingTurns.filter(sameChain);
  const followingTurns = input.followingTurns.filter(sameChain);
  // A clean successor cannot retrospectively erase an earlier failed/aborted
  // link. Superseded hosts are the only ambiguous members allowed in the chain.
  if (precedingTurns.some(candidate => !isAntigravitySupersededHostTurn(candidate)
    && (candidate.terminalStatus === 'failed' || candidate.terminalStatus === 'ambiguous'
      || candidate.terminalErrorCode !== undefined))) {
    return undefined;
  }
  const precedingSupersededHosts = precedingTurns.filter(isAntigravitySupersededHostTurn);
  if (!isSupersededHost && precedingSupersededHosts.length === 0) return undefined;

  const finalMarkers: BridgeSendMarker[] = [];
  let latestSuccessorFinalSentAtMs: number | undefined;
  for (const successor of followingTurns) {
    if (successor.isLocal || !successor.started || !successor.turnId) continue;
    if ((successor.terminalStatus !== undefined && successor.terminalStatus !== 'completed')
      || successor.terminalErrorCode !== undefined) continue;
    const successorGateInput = bridgeGateInputForTurn(
      input.sessionId,
      { turnId: successor.turnId, dispatchAttempt: successor.dispatchAttempt },
      { markTimeMs: successor.markTimeMs, isLocal: false },
      input.chatId,
      input.rootMessageId,
    );
    const deliveredFinals = exactDeliveredFinalBridgeSendMarkers(successorGateInput, input.markers);
    for (const marker of deliveredFinals) {
      if (marker.sentAtMs < turn.markTimeMs) continue;
      if (!finalMarkers.includes(marker)) finalMarkers.push(marker);
      if (latestSuccessorFinalSentAtMs === undefined || marker.sentAtMs > latestSuccessorFinalSentAtMs) {
        latestSuccessorFinalSentAtMs = marker.sentAtMs;
      }
    }
  }
  const latestFinalSentAtMs = latestSuccessorFinalSentAtMs;
  if (latestFinalSentAtMs === undefined) return undefined;

  const scope = { sessionId: input.sessionId, chatId: input.chatId, rootMessageId: input.rootMessageId };
  const allowedActivityOwners: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }> = [
    { turnId: turn.turnId, dispatchAttempt: turn.dispatchAttempt },
    ...precedingSupersededHosts.map(host => ({ turnId: host.turnId, dispatchAttempt: host.dispatchAttempt })),
  ];

  const hasConfirmedActivity = input.markers.some(marker =>
    Number.isFinite(marker.sentAtMs)
    && marker.sentAtMs >= turn.markTimeMs!
    && marker.sentAtMs <= latestFinalSentAtMs
    && isConfirmedOwnThreadSendActivity(scope, marker)
    && allowedActivityOwners.some(owner =>
      marker.turnId === owner.turnId && marker.dispatchAttempt === owner.dispatchAttempt),
  );
  return hasConfirmedActivity ? { finalMarkers, latestFinalSentAtMs } : undefined;
}

/** Only a complete visible-body match is positive delivery evidence. A merged
 * final that merely omits a waiting sentence, a bounded/truncated preview, or a
 * length ratio never proves coverage. */
export function antigravityFoldedSuccessorFinalCoversCandidate(
  candidateText: string,
  delivery: AntigravityFoldedSuccessorFinalDelivery | undefined,
): boolean {
  if (!delivery) return false;
  return delivery.finalMarkers.some(marker => antigravitySendMarkerCoversCandidate(candidateText, marker));
}

/**
 * Build one lossless last-chance carrier for candidates that survived every
 * positive suppression gate. The daemon's existing background-delivery path
 * retains oversized full text in its reply.md attachment. A content-derived id
 * makes IPC retry stable; an authoritative path rebind with fresh source UUIDs
 * still recovers an in-flight carrier through take()'s same-text lookup.
 */
export function buildAntigravityDeferredPreservedBatch(
  candidates: readonly CodexBridgeEvent[],
): CodexBridgeEvent | undefined {
  if (candidates.length < 2) return undefined;
  const first = candidates[0]!;
  const last = candidates[candidates.length - 1]!;
  // This batch is only used outside adopt mode. Preserve every raw source until
  // the positive coverage gates have run, then clean EACH source before joining
  // so no trailing metadata leaks into the middle of the visible batch. Pure
  // sentinel/citation sources have no visible text and need no carrier.
  const visibleCandidates = candidates
    .map(candidate => ({
      uuid: candidate.uuid,
      text: antigravityBackgroundPostText(candidate.text, false),
    }))
    .filter(candidate => candidate.text.trim().length > 0);
  if (visibleCandidates.length === 0) return undefined;
  const text = visibleCandidates.map(candidate => candidate.text).join('\n\n');
  const digest = createHash('sha256')
    .update(JSON.stringify(visibleCandidates))
    .digest('hex');
  return {
    ...first,
    uuid: `antigravity-folded-settlement:${digest}`,
    timestampMs: last.timestampMs,
    kind: 'cot',
    text,
    assistantMessage: text,
    antigravityBackgroundProgress: true,
  };
}

/**
 * 显式 `send` 模式下（`followUpReply` 关闭、非接管、非零注入），唤醒或折叠前暂存的
 * `preservedFinal` 候选在轮末结算时是否已被 `botmux send` 覆盖：
 * - 已收到本轮或被折叠前序/宿主的显式 `responseKind === 'final'` 回执，
 *   或单条发送已覆盖该候选 → 抑制；同链后继 final 另由
 *   {@link antigravityFoldedSuccessorFinalCoversCandidate} 逐候选要求完整正文证据；
 * - 模型已执行至少一次非 progress/auxiliary 的 `botmux send` 并以 `BOTMUX_NOTHING_TO_SEND`
 *   哨兵显式结束本轮 → 抑制（兼容未带 `--response-kind final` 的短回复）；
 * - 未执行 `botmux send`（含零标记下仅输出哨兵或唤醒后仅写短附言）或仅发过 `progress`/`auxiliary`
 *   → 不抑制，保留轮末防吞补发。
 */
export function antigravityDeferredPreservedFinalSuppressed(input: {
  turnId: string;
  dispatchAttempt?: number;
  markTimeMs?: number;
  supersededTurns?: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }>;
  nextBoundaryMs?: number;
  isLocal?: boolean;
  candidateText: string;
  turnFinalText?: string;
  foldedHostFinalDelivered?: boolean;
  supersededFinalDelivered?: boolean;
  oneShotScheduleWait?: boolean;
  markers: readonly BridgeSendMarker[];
  adoptMode?: boolean;
  replyDelivery?: 'send' | 'transcript';
  sessionId?: string;
  chatId?: string;
  rootMessageId?: string;
}): boolean {
  if (input.adoptMode) return false;
  if (input.foldedHostFinalDelivered || input.supersededFinalDelivered) return true;
  if (input.oneShotScheduleWait && isAntigravityOneShotScheduleWaitPlaceholder(input.candidateText)) return true;
  if (antigravityPreviewSuppressedByFinalSend({
    ...input,
    text: input.candidateText,
  })) {
    return true;
  }
  if ((input.replyDelivery ?? 'send') !== 'transcript'
    && input.turnFinalText !== undefined
    && (hasTrailingBridgeSentinelLine(stripTrailingOaiMemoryCitation(input.turnFinalText))
      || hasAntigravitySilentSentinel(input.turnFinalText))) {
    const completedMarkers = input.markers.filter(marker =>
      (marker.deliveryKind !== 'dispatch_report' || marker.responseKind === 'final')
      && marker.responseKind !== 'progress' && marker.responseKind !== 'auxiliary'
      && marker.replyCardResponseKind !== 'progress' && marker.replyCardResponseKind !== 'auxiliary');
    if (completedMarkers.length > 0 && antigravityPreviewSuppressedByFinalSend({
      ...input,
      text: `${input.candidateText}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`,
      markers: completedMarkers,
    })) {
      return true;
    }
  }
  return false;
}

/**
 * 显式 `botmux send` 模式且 `followUpReply` 关闭时，transcript 在唤醒或新输入清除
 * held `provisionalFinal` 前产生的 `preservedFinal` 是否应暂存到轮末结算：
 * 唤醒发生时模型尚未进入唤醒后的 `botmux send --response-kind final` 步骤，若在唤醒点
 * 立即投递会把每次后台命令的 `Waiting for ... (task-N)` 占位卡全部发到 IM。暂存至
 * `emitReadyCodexTurns` 后：有显式发送回执则静默丢弃，无显式发送回执则原样补发（不丢正文）。
 */
export function shouldDeferAntigravityPreservedFinal(opts: {
  adoptMode?: boolean;
  zeroPrompt?: boolean;
  replyDelivery?: 'send' | 'transcript';
  followUpReply?: boolean;
  preservedFinal?: boolean;
}): boolean {
  return opts.preservedFinal === true
    && !opts.adoptMode
    && !opts.zeroPrompt
    && (opts.replyDelivery ?? 'send') === 'send'
    && opts.followUpReply !== true;
}

/**
 * Antigravity 后台任务/子代理等待正文是否自动发往 IM：
 * - 转写直发（`replyDelivery === 'transcript'`）、零注入（`zeroPrompt`）或接管
 *   （`adoptMode`）模式下，终端正文就是主投递通道，始终自动送达、不依赖
 *   `followUpReply`，避免长任务完成前的完整结论在唤醒后被覆盖丢失（PR #4862/#5026）。
 * - 显式 `botmux send` 模式（`replyDelivery === 'send'`，非接管、非零注入）下，
 *   quiet-tick 产生的运行中等待预览归入 `followUpReply` 开关控制，默认关闭不再
 *   高频发送 `Waiting for ... (task-N)` 占位卡。
 * - 防吞事件（`preservedFinal`）在自动模式下即时投递；在显式 `send` 且 `followUpReply`
 *   关闭时由 worker 暂存至轮末结算（见 {@link shouldDeferAntigravityPreservedFinal}），
 *   仅在本轮未通过 `botmux send` 交付最终答复时才发往 daemon 补发，daemon 侧对该
 *   防吞载体保持放行。该事件与 quiet-tick 预览共用 uuid、投递回执和同文去重，同一份正文至多交付一次。
 */
export function shouldEmitAntigravityBackgroundReply(opts: {
  adoptMode?: boolean;
  zeroPrompt?: boolean;
  replyDelivery?: 'send' | 'transcript';
  followUpReply?: boolean;
  preservedFinal?: boolean;
}): boolean {
  if (opts.preservedFinal || opts.adoptMode || opts.zeroPrompt || opts.replyDelivery === 'transcript') return true;
  return opts.followUpReply === true;
}

/** Antigravity 后台任务/子代理等待正文消息类型判定。 */
export function isAntigravityBackgroundReply(cliId: string | undefined, msg: BackgroundReply): boolean {
  return cliId === 'antigravity' && msg.backgroundProgress === true
    && msg.progress === true && msg.source === 'text' && msg.turnReply !== true;
}

const ONE_SHOT_WAIT_PLACEHOLDER_MAX_CHARS = 240;
/** Any question, error/failure report, or user-facing confirmation/promise
 *  fails open so a real answer or reminder ack is never mistaken for internal
 *  timer-yield narration. */
const ONE_SHOT_WAIT_FAIL_OPEN = new RegExp([
  '[?？]',
  '[;；]',
  '\\b(?:fail(?:ed|s|ure)?|error(?:s|ed)?|blocked|denied|rejected|exception|unable|cannot|can\'t)\\b',
  '\\b(?:passed|healthy|succeeded|successful|success|completed|green|done)\\b',
  '\\b(?:i|we)\\s+(?:will|shall|have|am|are|scheduled|set|created|armed)\\b',
  '\\b(?:i\'ll|i\'ve|i\'m|we\'ll|we\'ve|we\'re|you\'ll|you\'re)\\b',
  '\\b(?:will|shall)\\s+(?:report|send|reply|post|share|update|notify|remind|alert|ping|message|tell|deliver|follow\\s+up|get\\s+back|check\\s+back|let\\s+you\\s+know)\\b',
  '\\b(?:remind|notify|alert)\\s+you\\b|\\blet\\s+you\\s+know\\b|\\bfor\\s+you\\b|\\bback\\s+to\\s+you\\b',
  '失败|报错|出错|异常|阻塞|被拒|拒绝|无法|需要你|请你|请确认|请授权|提醒|发给你|通知你|告诉你|已为你|已帮你|结果如下|结论|全部通过|已成功|我会|我将|稍后汇报|稍后通知|稍后回复|稍后告知|到点会|完成后会|结束后会|再回复|再通知|再告诉|再告知|再汇报|汇报给|发给|给你|为你|帮你',
].join('|'), 'i');
const ONE_SHOT_WAIT_EN_VERB = /\b(?:waiting\s+for|awaiting|checking|polling|monitoring|standing\s+by|sleeping|paused\s+for)\b/i;
const ONE_SHOT_WAIT_EN_CUE = /\b(?:timer|schedule[d]?|task-\d+|wakeup|wake-up|checks?|complete|finish|build|pipeline|ci|deploy(?:ment)?s?|\d+\s*(?:s|sec|seconds?|m|min|minutes?|h))\b/i;
const ONE_SHOT_WAIT_EN_ARMED = /^(?:a\s+)?(?:\d+\s*(?:s|sec|seconds?|m|min|minutes?)\s+)?timer\s+(?:scheduled|armed|set|active)[.。!]?$/i;
const ONE_SHOT_WAIT_ZH_VERB = /(?:等待|正在等待|静待|轮询|挂起等待)/;
const ONE_SHOT_WAIT_ZH_CUE = /(?:定时器|定时检查|定时唤醒|定时轮询|timer|task-\d+|\d+\s*[秒分sm]|完成后|继续检查)/i;

/**
 * Positive evidence that `text` is an internal waiting/polling placeholder
 * emitted when an Antigravity turn yields to a one-shot `schedule(DurationSeconds)`
 * timer (e.g. `Waiting for MR !23882 CI checks to complete (45s timer scheduled).`
 * or `Checking CI (task-1)...`), OR an empty / pure silent-sentinel yield.
 *
 * Strictly fail-open: multi-paragraph/structured replies, user-facing reminder
 * confirmations (`已设置 45 秒提醒，到点会把 CI 结论发给你。`), questions, and
 * failure/blocker notices always return `false` so real answers are never
 * swallowed even when a one-shot timer is active in the same turn.
 */
export function isAntigravityOneShotScheduleWaitPlaceholder(text: string | undefined): boolean {
  if (text === undefined) return true;
  const raw = antigravityBackgroundPostText(text, false).trim();
  if (raw.length === 0) return true;
  if (raw.includes('\n\n') || /(?:^|\n)\s*(?:#{1,6}\s|```|[-*+]\s|\d+\.\s|\|)/.test(raw)) {
    return false;
  }
  const visible = normaliseForFingerprint(raw);
  if (visible.length === 0) return true;
  if (visible.length > ONE_SHOT_WAIT_PLACEHOLDER_MAX_CHARS) return false;
  if (ONE_SHOT_WAIT_FAIL_OPEN.test(visible)) return false;
  if (ONE_SHOT_WAIT_EN_ARMED.test(visible)) return true;
  if (ONE_SHOT_WAIT_EN_VERB.test(visible) && ONE_SHOT_WAIT_EN_CUE.test(visible)) return true;
  if (ONE_SHOT_WAIT_ZH_VERB.test(visible) && ONE_SHOT_WAIT_ZH_CUE.test(visible)) return true;
  return false;
}

/**
 * 显式 `botmux send` 模式且 `followUpReply` 关闭（非接管、非零注入、非 `apiOnly`）时，
 * 若 Antigravity 回合在本轮内创建了尚未退休的一次性 `schedule(DurationSeconds)` 定时器，
 * 且终端尾部文本正向命中内部等待占位（或为空 / 纯静默哨兵），抑制将其当作终态
 * `final_output` 兜底转发到 IM；真实结论或提醒确认（如「已设置 45 秒提醒，到点会发给你」）
 * 保持 fail-open 放行。
 */
export function shouldSuppressAntigravityOneShotScheduleFallback(opts: {
  cliId?: string;
  adoptMode?: boolean;
  zeroPrompt?: boolean;
  apiOnly?: boolean;
  replyDelivery?: 'send' | 'transcript';
  followUpReply?: boolean;
  fallbackKind?: string;
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
  createdOneShotScheduleTaskIds?: readonly string[];
  finalText?: string;
}): boolean {
  return opts.cliId === 'antigravity'
    && opts.adoptMode !== true
    && opts.zeroPrompt !== true
    && opts.apiOnly !== true
    && opts.replyDelivery === 'send'
    && opts.followUpReply !== true
    && opts.fallbackKind !== 'failed'
    && (opts.terminalStatus === undefined || opts.terminalStatus === 'completed')
    && (opts.createdOneShotScheduleTaskIds?.length ?? 0) > 0
    && isAntigravityOneShotScheduleWaitPlaceholder(opts.finalText);
}

/** Antigravity 普通工具调用前播报：归入 bot 的 followUpReply 开关控制。 */
export function isAntigravityOrdinaryProgress(cliId: string | undefined, msg: BackgroundReply): boolean {
  return cliId === 'antigravity' && msg.antigravityProgress === true
    && msg.progress === true && msg.source === 'text' && msg.turnReply !== true;
}
