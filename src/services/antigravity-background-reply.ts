import type { CodexBridgeEvent } from './codex-transcript.js';
import type { WorkerToDaemon } from '../types.js';
import { bridgeGateInputForTurn, bridgePostText, shouldSuppressBridgeEmit, type BridgeSendMarker } from './bridge-fallback-gate.js';

type BackgroundReply = Extract<WorkerToDaemon, { type: 'absorbed_reply' }>;

/** 展示普通进度或后台等待正文；是否完成仍由原有终态证据决定。 */
export class AntigravityBackgroundReplyPreview {
  private ownerKey: string | undefined;
  private seen = new Set<string>();
  private pending = new Map<string, number>();
  /**
   * Per-owner fingerprints of visible texts already handed to delivery, keyed
   * by the post-render text. Transcript event uuids are path-qualified
   * (`<log path>:<lineStart>`): an authoritative rebind that replays the same
   * live interval from the corrected path (or a compact→full log upgrade)
   * re-emits the same held answer under a NEW uuid, which the uuid `seen` /
   * `pending` maps cannot recognize and which also defeats the daemon's
   * uuid-based Lark idempotency (the derived uuid includes replyUuid). Coalesce
   * that cross-uuid replay for the same owner within the same window Lark
   * deduplicates message uuids. Same-uuid unacked retries keep the existing
   * 5s re-delivery contract and bypass this guard (they have a `pending` entry).
   */
  private recentTextAt = new Map<string, number>();
  private static readonly RECENT_TEXT_TTL_MS = 60 * 60_000;

  take(owner: { turnId: string; dispatchAttempt?: number; isLocal?: boolean; markTimeMs?: number;
    supersededTurns?: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }> }, candidate: CodexBridgeEvent,
    delivery: { sessionId?: string; chatId?: string; rootMessageId?: string; adoptMode?: boolean;
      replyDelivery?: 'send' | 'transcript'; markers?: readonly BridgeSendMarker[]; nextBoundaryMs?: number } = {},
  ): BackgroundReply | undefined {
    if (owner.isLocal) return;
    const key = `${owner.turnId}:${owner.dispatchAttempt ?? 0}`;
    if (key !== this.ownerKey) {
      this.ownerKey = key;
      this.seen.clear();
      this.pending.clear();
      this.recentTextAt.clear();
    }
    if (this.seen.has(candidate.uuid)) return;
    const adoptMode = delivery.adoptMode === true;
    if (antigravityPreviewSuppressedByFinalSend({
      ...owner, ...delivery, text: candidate.text, markers: delivery.markers ?? [],
    })) {
      this.pending.delete(candidate.uuid);
      this.seen.add(candidate.uuid);
      return;
    }
    const text = bridgePostText(candidate.text, adoptMode);
    if (!text.trim()) return;
    const now = Date.now();
    const previous = this.pending.get(candidate.uuid);
    if (previous !== undefined && now - previous < 5_000) return;
    // A uuid never taken before means this is a cross-uuid re-emission (rebind
    // path switch / log upgrade / a second record carrying the same answer).
    // Suppress it when the identical visible text was already emitted for this
    // owner inside the idempotency window.
    if (previous === undefined && this.recentTextHas(text, now)) return;
    this.pending.set(candidate.uuid, now);
    this.recentTextAt.set(text, now);
    return {
      type: 'absorbed_reply', turnId: owner.turnId,
      ...(owner.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}),
      answer: text, replyUuid: candidate.uuid, source: 'text',
      progress: true,
      ...(candidate.antigravityProgress ? { antigravityProgress: true } : { backgroundProgress: true }),
    };
  }

  /** Whether this exact visible text was already emitted for the current owner
   *  within the cross-uuid replay window; expired entries are dropped lazily. */
  private recentTextHas(text: string, now: number): boolean {
    const at = this.recentTextAt.get(text);
    if (at === undefined) return false;
    if (now - at > AntigravityBackgroundReplyPreview.RECENT_TEXT_TTL_MS) {
      this.recentTextAt.delete(text);
      return false;
    }
    return true;
  }

  acknowledge(turnId: string, dispatchAttempt: number | undefined, uuid: string): void {
    if (`${turnId}:${dispatchAttempt ?? 0}` !== this.ownerKey || !this.pending.has(uuid)) return;
    this.pending.delete(uuid);
    this.seen.add(uuid);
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
  return shouldSuppressBridgeEmit(
    gateInput,
    input.nextBoundaryMs,
    input.markers,
    false,
    input.replyDelivery ?? 'send',
  );
}

/** Antigravity 后台任务/子代理等待正文：始终自动交付，不依赖 followUpReply 开关。 */
export function isAntigravityBackgroundReply(cliId: string | undefined, msg: BackgroundReply): boolean {
  return cliId === 'antigravity' && msg.backgroundProgress === true
    && msg.progress === true && msg.source === 'text' && msg.turnReply !== true;
}

/** Antigravity 普通工具调用前播报：归入 bot 的 followUpReply 开关控制。 */
export function isAntigravityOrdinaryProgress(cliId: string | undefined, msg: BackgroundReply): boolean {
  return cliId === 'antigravity' && msg.antigravityProgress === true
    && msg.progress === true && msg.source === 'text' && msg.turnReply !== true;
}
