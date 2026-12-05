import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

/**
 * 接收端 Bot↔Bot 互 @ 熔断（兜底防乒乓）：按「接收 Bot × 群 × 话题」统计自上一条可信真人消息以来、
 * 30 分钟窗口内会触发本 Bot 回合的 Bot 消息条数，超过上限（默认 6 条，BOTMUX_BOT_LOOP_LIMIT 可调）就丢弃并记日志，
 * 每个窗口在话题里提示一次。
 * 同一条消息重放（按 message_id）不重复计数；只有真人发的新消息清零（历史回放、转发不清零）；
 * 程序发出的结构化续推/停手通知不计数。状态按 Bot 落盘，重启不丢。
 */
export const BOT_LOOP_LIMIT = 6;
export const BOT_LOOP_WINDOW_MS = 30 * 60_000;
const BOT_LOOP_LIMIT_MAX = 1000;

/** 熔断上限：多 Bot 协作多的部署用 BOTMUX_BOT_LOOP_LIMIT 调高；非 1～1000 的整数回退默认值 */
export function resolveBotLoopLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BOTMUX_BOT_LOOP_LIMIT?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= 1 && value <= BOT_LOOP_LIMIT_MAX ? value : BOT_LOOP_LIMIT;
}
/** 秘书程序发出、带固定标题的结构化消息：续推、停手通知、群任务开工、收编已有话题。仍要求发送方是可确认的秘书。 */
const PROGRAM_TITLES = new Set(['补充要求', '任务已转交', '群任务开工', '收编已有话题']);

interface Bucket { hits: Array<{ id: string; at: number }>; noticeAt?: number }

export function botLoopKey(chatId: string, rootId: string | undefined): string {
  return `${chatId}|${rootId && rootId.startsWith('om_') ? rootId : '-'}`;
}

/** 程序生成、带固定标题的结构化消息（续推、停手通知）：合法流程，不计入熔断。 */
export function isProgramStructuredMessage(msgType: unknown, content: unknown): boolean {
  if (msgType !== 'post' || typeof content !== 'string') return false;
  try {
    const value = JSON.parse(content) as Record<string, unknown>;
    const titles = [value.title, ...Object.values(value).map(locale => (locale as { title?: unknown } | null)?.title)];
    return titles.some(title => typeof title === 'string' && PROGRAM_TITLES.has(title));
  } catch { return false; }
}

export class BotLoopBreaker {
  private constructor(private readonly path: string) {}
  static open(dataDir: string, appId: string): BotLoopBreaker {
    if (!/^[A-Za-z0-9_-]{1,240}$/.test(appId)) throw new Error('invalid_breaker_app');
    return new BotLoopBreaker(join(dataDir, `bot-loop-breaker-${appId}.json`));
  }
  private read(): Record<string, Bucket> {
    if (!existsSync(this.path)) return {};
    try { const value = JSON.parse(readFileSync(this.path, 'utf8')); return value && typeof value === 'object' ? value : {}; }
    catch { return {}; }
  }
  private write(state: Record<string, Bucket>, now: number): void {
    for (const [key, bucket] of Object.entries(state)) {
      bucket.hits = bucket.hits.filter(hit => now - hit.at < BOT_LOOP_WINDOW_MS);
      // 提示冷却没过期时保留空桶，否则计数过期后紧接着的下一轮丢弃会在同一窗口内重复提示。
      if (bucket.noticeAt !== undefined && now - bucket.noticeAt >= BOT_LOOP_WINDOW_MS) delete bucket.noticeAt;
      if (!bucket.hits.length && bucket.noticeAt === undefined) delete state[key];
    }
    atomicWriteFileSync(this.path, JSON.stringify(state), { mode: 0o600 });
  }
  /** 可信真人的新消息：清零这个话题的计数。 */
  humanMessage(key: string, now = Date.now()): void {
    const state = this.read();
    if (!state[key]) return;
    delete state[key];
    this.write(state, now);
  }
  /** 一条会触发本 Bot 回合的 Bot 消息：返回是否放行。 */
  admitBotMessage(key: string, messageId: string, now = Date.now()): boolean {
    const limit = resolveBotLoopLimit();
    const state = this.read();
    const bucket = state[key] ?? { hits: [] };
    bucket.hits = bucket.hits.filter(hit => now - hit.at < BOT_LOOP_WINDOW_MS);
    const existing = bucket.hits.find(hit => hit.id === messageId);
    if (existing) return bucket.hits.indexOf(existing) < limit;
    if (bucket.hits.length >= limit) return false;
    bucket.hits.push({ id: messageId, at: now });
    state[key] = bucket;
    this.write(state, now);
    return true;
  }
  /** 消息被丢弃后调用：这个话题本窗口内还没提示过就记下并返回 true，保证每个窗口最多提示一次。 */
  claimDropNotice(key: string, now = Date.now()): boolean {
    const state = this.read();
    const bucket = state[key];
    if (!bucket || (bucket.noticeAt !== undefined && now - bucket.noticeAt < BOT_LOOP_WINDOW_MS)) return false;
    bucket.noticeAt = now;
    this.write(state, now);
    return true;
  }
}
