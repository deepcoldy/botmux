import { createHash } from 'node:crypto';
import type { TakeoverResource } from './takeover-attachments.js';

export interface TakeoverInput {
  appId: string;
  sessionKey: string;
  messageId: string;
  chatId: string;
  senderId: string;
  replyInThread: boolean;
  receivedAtMs: number;
  text: string;
  original: unknown;
  resources: TakeoverResource[];
}
export interface TakeoverQueuePort {
  enqueue(input: TakeoverInput): { kind: 'queued' | 'duplicate' | 'full' | 'expired'; expiresAtMs?: number };
  snapshot(appId: string, sessionKey: string): { depth: number; oldestReceivedAtMs: number | null };
}
export interface TakeoverProgress {
  /** Only a receiver-authorized, exact-session read may supply a snapshot. */
  observedAtMs: number;
  running: number;
  completed: number;
  failed: number;
}
export interface TakeoverAdmissionDeps {
  enabled(appId: string): boolean;
  queue(): TakeoverQueuePort;
  authorize(input: TakeoverInput): boolean;
  acknowledge(input: TakeoverInput, text: string, uuid: string): Promise<void>;
  receipt(input: TakeoverInput, firstAttempt: boolean): Promise<void>;
  retain(input: TakeoverInput, expiresAtMs: number): void;
  progress?(input: TakeoverInput): TakeoverProgress | undefined;
  now?: () => number;
}

export function takeoverNoticeId(input: Pick<TakeoverInput, 'appId' | 'sessionKey' | 'messageId'>, kind: string): string {
  return createHash('sha256').update(JSON.stringify([input.appId, input.sessionKey, input.messageId, kind])).digest('hex').slice(0, 32);
}

export function takeoverReceipt(kind: 'queued' | 'duplicate' | 'full' | 'expired', at: number): string {
  const prefix = `[${new Date(at).toISOString()}] 值班模式（仅记录，不自动执行）。`;
  if (kind === 'full') return `${prefix}队列已满，本条未入队。请稍后重新提交新消息。`;
  if (kind === 'expired') return `${prefix}原请求已到期，不会自动补跑。需要执行请重新提交新消息。`;
  return `${prefix}外部模型暂不可用，原始请求已记录并挂起，保留72小时；附件保留状态待核对。恢复后仍需逐条受理。`;
}

/** No model, transcript, Session mutation or dispatch port exists in this lane.
 * Returning undefined while off preserves the ordinary caller's first await. */
export class TakeoverAdmission {
  private readonly now: () => number;
  constructor(private readonly deps: TakeoverAdmissionDeps) { this.now = deps.now ?? Date.now; }

  tryHandle(appId: string, readInput: () => TakeoverInput): Promise<void> | undefined {
    if (!this.deps.enabled(appId)) return undefined;
    const input = readInput();
    if (input.appId !== appId || !this.deps.authorize(input)) return Promise.resolve();
    const queue = this.deps.queue();
    // Exact literal only: arguments, casing, leading/trailing whitespace and
    // /queue are queued requests, not commands and never ordinary fallthrough.
    if (input.text === '/status') {
      const snapshot = queue.snapshot(input.appId, input.sessionKey);
      const now = this.now();
      const progress = this.deps.progress?.(input);
      const valid = progress && Number.isFinite(progress.observedAtMs)
        && progress.observedAtMs <= now && now - progress.observedAtMs <= 60_000
        && [progress.running, progress.completed, progress.failed].every(n => Number.isSafeInteger(n) && n >= 0);
      const oldest = snapshot.oldestReceivedAtMs === null ? 0 : Math.max(0, Math.floor((now - snapshot.oldestReceivedAtMs) / 1000));
      const text = `[${new Date(now).toISOString()}] 模式：值班（不自动执行）\n队列深度：${snapshot.depth}\n最老等待：${oldest}秒\n已授权后台任务进展：${valid
        ? `运行${progress.running}，完成${progress.completed}，失败${progress.failed}；观测于${new Date(progress.observedAtMs).toISOString()}`
        : '未知（无可核对的新鲜状态）'}`;
      return this.deps.acknowledge(input, text, takeoverNoticeId(input, 'status'));
    }
    // Persistence precedes every accepted receipt; attachment/network work is
    // after that commit and is not on the receipt's critical path.
    const outcome = queue.enqueue(input);
    const receipt = this.deps.receipt(input, outcome.kind !== 'duplicate');
    if ((outcome.kind === 'queued' || outcome.kind === 'duplicate') && outcome.expiresAtMs !== undefined) {
      this.deps.retain(input, outcome.expiresAtMs);
    }
    return receipt;
  }
}
