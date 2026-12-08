import type { CodexBridgeEvent } from './codex-transcript.js';
import type { WorkerToDaemon } from '../types.js';
import { bridgeGateInputForTurn, bridgePostText, shouldSuppressBridgeEmit, type BridgeSendMarker } from './bridge-fallback-gate.js';

type BackgroundReply = Extract<WorkerToDaemon, { type: 'absorbed_reply' }>;

/** 展示普通进度或后台等待正文；是否完成仍由原有终态证据决定。 */
export class AntigravityBackgroundReplyPreview {
  private ownerKey: string | undefined;
  private seen = new Set<string>();
  private pending = new Map<string, number>();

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
    this.pending.set(candidate.uuid, now);
    return {
      type: 'absorbed_reply', turnId: owner.turnId,
      ...(owner.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}),
      answer: text, replyUuid: candidate.uuid, source: 'text',
      progress: true,
      ...(candidate.antigravityProgress ? { antigravityProgress: true } : { backgroundProgress: true }),
    };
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
