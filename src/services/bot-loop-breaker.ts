import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export {
  BOT_LOOP_BREAKER_DEFAULT_ENABLED,
  BOT_LOOP_BREAKER_DEFAULT_LIMIT,
  BOT_LOOP_BREAKER_LIMIT_MAX,
  BOT_LOOP_BREAKER_LIMIT_MIN,
  coerceBotLoopLimit,
  parseBotLoopLimitEnv,
  resolveBotLoopBreaker,
  resolveBotLoopLimit,
} from '../core/bot-loop-breaker-config.js';
export type { BotLoopBreakerConfig, ResolvedBotLoopBreaker } from '../core/bot-loop-breaker-config.js';

/**
 * 接收端 Bot↔Bot 互 @ 熔断（高阈值兜底防乒乓）的持久化计数。
 *
 * 计数维度是「发送方身份 × 接收 Bot（状态文件按 appId 隔离）× 群 × 话题」：
 * 每个协作 Bot 各用各的额度，互不挤占；同一话题自上一条可信真人消息以来、
 * 30 分钟窗口内点名本 Bot 的同一发送方消息超过生效上限（默认 100）后丢弃。
 * 同一条消息重放（按 message_id）不重复计数；只有真人发的新消息按话题清零
 * （历史回放、合并转发不清零）。话题级丢弃提示每个窗口最多一次，与发送方计数分开。
 *
 * 状态使用**独立的 v2 文件名**，绝不覆盖旧版扁平 `bot-loop-breaker-<appId>.json`：
 * 这样升级到 v2 后若回滚旧版本，旧实现仍能正常读写它自己的文件，不会因读到
 * v2 信封在 `bucket.hits.filter` 处抛错而被 dispatcher fail-open 成全放行。
 * 配置解析见 core/bot-loop-breaker-config.ts。
 */
export const BOT_LOOP_WINDOW_MS = 30 * 60_000;
/** v2（按发送方）状态文件名前缀；旧版扁平文件保持原名、不再被本实现触碰。 */
export const BOT_LOOP_STATE_FILE_PREFIX = 'bot-loop-breaker-v2-';

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;

function token(raw: string | undefined | null, fallback = '-'): string {
  const value = (raw ?? '').trim();
  return value && SAFE_TOKEN.test(value) ? value : fallback;
}

/** 话题前缀：`chatId|rootId`（root 非 om_ 形态时用 '-'，与历史键一致）。 */
export function botLoopTopicKey(chatId: string, rootId: string | undefined): string {
  const root = rootId && rootId.startsWith('om_') ? rootId : '-';
  return `${token(chatId)}|${token(root)}`;
}

/** 完整计数键：话题 + 发送方身份。 */
export function botLoopKey(chatId: string, rootId: string | undefined, senderId?: string): string {
  return `${botLoopTopicKey(chatId, rootId)}|${token(senderId)}`;
}

interface Hit { id: string; at: number }
interface SenderBucket { hits: Hit[] }
interface BreakerState {
  version: 2;
  /** 完整发送方键 -> 该发送方的计数桶。 */
  senders: Record<string, SenderBucket>;
  /** 话题键 -> 上次提示时间（话题级冷却）。 */
  notices: Record<string, number>;
}

function emptyState(): BreakerState {
  return { version: 2, senders: {}, notices: {} };
}

export class BotLoopBreaker {
  private constructor(private readonly path: string) {}

  static open(dataDir: string, appId: string): BotLoopBreaker {
    if (!/^[A-Za-z0-9_-]{1,240}$/.test(appId)) throw new Error('invalid_breaker_app');
    return new BotLoopBreaker(join(dataDir, `${BOT_LOOP_STATE_FILE_PREFIX}${appId}.json`));
  }

  private read(): BreakerState {
    if (!existsSync(this.path)) return emptyState();
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<BreakerState> | null;
      // 仅接受 v2 结构；旧版扁平 {key:{hits,noticeAt}} 无法按发送方还原，按空状态处理
      // （计数最多在升级后一个窗口内偏松，是安全方向）。
      if (value && value.version === 2 && value.senders && typeof value.senders === 'object') {
        return {
          version: 2,
          senders: value.senders as Record<string, SenderBucket>,
          notices: value.notices && typeof value.notices === 'object' ? value.notices as Record<string, number> : {},
        };
      }
      return emptyState();
    } catch {
      return emptyState();
    }
  }

  private write(state: BreakerState, now: number): void {
    for (const [key, bucket] of Object.entries(state.senders)) {
      bucket.hits = bucket.hits.filter(hit => now - hit.at < BOT_LOOP_WINDOW_MS);
      if (!bucket.hits.length) delete state.senders[key];
    }
    for (const [topic, at] of Object.entries(state.notices)) {
      if (now - at >= BOT_LOOP_WINDOW_MS) delete state.notices[topic];
    }
    atomicWriteFileSync(this.path, JSON.stringify(state), { mode: 0o600 });
  }

  /** 可信真人的新消息：清零该话题下所有发送方计数与提示冷却。 */
  humanMessage(chatId: string, rootId: string | undefined, now = Date.now()): void {
    const topic = botLoopTopicKey(chatId, rootId);
    const state = this.read();
    let changed = false;
    const prefix = `${topic}|`;
    for (const key of Object.keys(state.senders)) {
      if (key.startsWith(prefix)) { delete state.senders[key]; changed = true; }
    }
    if (state.notices[topic] !== undefined) { delete state.notices[topic]; changed = true; }
    if (changed) this.write(state, now);
  }

  /** 一条会触发本 Bot 回合的 Bot 消息（按发送方键计数）：返回是否放行。 */
  admitBotMessage(key: string, messageId: string, limit: number, now = Date.now()): boolean {
    const state = this.read();
    const bucket = state.senders[key] ?? { hits: [] };
    bucket.hits = bucket.hits.filter(hit => now - hit.at < BOT_LOOP_WINDOW_MS);
    const existingIndex = bucket.hits.findIndex(hit => hit.id === messageId);
    if (existingIndex >= 0) return existingIndex < limit;
    if (bucket.hits.length >= limit) return false;
    bucket.hits.push({ id: messageId, at: now });
    state.senders[key] = bucket;
    this.write(state, now);
    return true;
  }

  /** 消息被丢弃后调用：话题本窗口内还没提示过就记下并返回 true，保证每窗口最多一次。 */
  claimDropNotice(topicKey: string, now = Date.now()): boolean {
    const state = this.read();
    const at = state.notices[topicKey];
    if (at !== undefined && now - at < BOT_LOOP_WINDOW_MS) return false;
    state.notices[topicKey] = now;
    this.write(state, now);
    return true;
  }
}
