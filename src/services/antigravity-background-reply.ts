import type { CodexBridgeEvent } from './codex-transcript.js';
import type { WorkerToDaemon } from '../types.js';
import {
  bridgeGateInputForTurn,
  bridgePostText,
  shouldSuppressBridgeEmit,
  type BridgeSendMarker,
} from './bridge-fallback-gate.js';

type BackgroundReply = Extract<WorkerToDaemon, { type: 'absorbed_reply' }>;

export interface AntigravityPreviewOwner {
  turnId: string;
  dispatchAttempt?: number;
  isLocal?: boolean;
}

export interface AntigravityPreviewTakeOptions {
  /** Adopt sessions keep the transcript channel's sentinel convention. */
  adoptMode?: boolean;
}

/** 已生成的正文可以展示；后台任务是否完成仍由原有终态证据决定。 */
export class AntigravityBackgroundReplyPreview {
  private ownerKey: string | undefined;
  private seen = new Set<string>();
  private pending = new Map<string, number>();

  take(
    owner: AntigravityPreviewOwner,
    candidate: CodexBridgeEvent,
    options: AntigravityPreviewTakeOptions = {},
  ): BackgroundReply | undefined {
    if (owner.isLocal || !candidate.text.trim() || candidate.text.trim() === 'BOTMUX_NOTHING_TO_SEND') return;
    const key = `${owner.turnId}:${owner.dispatchAttempt ?? 0}`;
    if (key !== this.ownerKey) {
      this.ownerKey = key;
      this.seen.clear();
      this.pending.clear();
    }
    if (this.seen.has(candidate.uuid)) return;
    const now = Date.now();
    const previous = this.pending.get(candidate.uuid);
    if (previous !== undefined && now - previous < 5_000) return;
    // 复用正常 final 的可见正文规则：剥掉尾部/重复的 BOTMUX_NOTHING_TO_SEND
    // 与旧 BOTMUX_NO_REPLY 标记（adopt 模式按既有协议保留原文），避免内部
    // 协议 token 随预览卡片发给用户；归一化后无可见正文则不发预览。
    const answer = bridgePostText(candidate.text, options.adoptMode === true);
    if (!answer.trim()) return;
    this.pending.set(candidate.uuid, now);
    return {
      type: 'absorbed_reply', turnId: owner.turnId,
      ...(owner.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}),
      answer, replyUuid: candidate.uuid, source: 'text',
      progress: true, backgroundProgress: true,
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
    { turnId: input.turnId, dispatchAttempt: input.dispatchAttempt },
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
    undefined,
    input.markers,
    false,
    input.replyDelivery ?? 'send',
  );
}

/** 此自动交付仅适用于 Antigravity 的后台等待正文，不改变其它 CLI 的 opt-in。 */
export function isAntigravityBackgroundReply(cliId: string | undefined, msg: BackgroundReply): boolean {
  return cliId === 'antigravity' && msg.backgroundProgress === true
    && msg.progress === true && msg.source === 'text' && msg.turnReply !== true;
}
