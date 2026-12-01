import type { CodexBridgeEvent } from './codex-transcript.js';
import type { WorkerToDaemon } from '../types.js';

type BackgroundReply = Extract<WorkerToDaemon, { type: 'absorbed_reply' }>;

/** 已生成的正文可以展示；后台任务是否完成仍由原有终态证据决定。 */
export class AntigravityBackgroundReplyPreview {
  private ownerKey: string | undefined;
  private seen = new Set<string>();
  private pending = new Map<string, number>();

  take(owner: { turnId: string; dispatchAttempt?: number; isLocal?: boolean }, candidate: CodexBridgeEvent): BackgroundReply | undefined {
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
    this.pending.set(candidate.uuid, now);
    return {
      type: 'absorbed_reply', turnId: owner.turnId,
      ...(owner.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}),
      answer: candidate.text, replyUuid: candidate.uuid, source: 'text',
      progress: true, backgroundProgress: true,
    };
  }

  acknowledge(turnId: string, dispatchAttempt: number | undefined, uuid: string): void {
    if (`${turnId}:${dispatchAttempt ?? 0}` !== this.ownerKey || !this.pending.has(uuid)) return;
    this.pending.delete(uuid);
    this.seen.add(uuid);
  }
}

/** 此自动交付仅适用于 Antigravity 的后台等待正文，不改变其它 CLI 的 opt-in。 */
export function isAntigravityBackgroundReply(cliId: string | undefined, msg: BackgroundReply): boolean {
  return cliId === 'antigravity' && msg.backgroundProgress === true
    && msg.progress === true && msg.source === 'text' && msg.turnReply !== true;
}
