/**
 * 多副本补收要扫的群：优先扫描最近使用过机器人的群，而非机器人所在的全部群。
 *
 * 切换副本后补收需要对候选群拉取近期历史；在机器人加入大量休眠群的场景下，
 * 只扫：
 * - 共享会话表里本机器人活跃中、或最近 N 天内关闭过会话的群；
 * - daemon 额外指定的群（如定时任务、消息监听、授权群）。
 */
import type { ChatBrief } from './groups-store.js';
import type { DurableCoordinationStore } from './durable-coordination.js';
import { listDurableSessionPages } from './durable-session-list.js';
import { parseDurablePrimarySessionRecord } from './durable-session-primary.js';
import { logger } from '../utils/logger.js';

const PAGE_LIMIT = 500;
const MEMBERSHIP_CHECK_CONCURRENCY = 4;

/** 最近多少天用过机器人的群算进补收范围。 */
export const PRIMARY_RECOVERY_ACTIVE_DAYS = Math.min(90, Math.max(
  1,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_ACTIVE_DAYS) || 14,
));

export interface RecoveryChatHint {
  chatId: string;
  chatType?: 'group' | 'p2p';
}

export async function collectRecentRecoveryChats(input: {
  larkAppId: string;
  store: Pick<DurableCoordinationStore, 'listSessions'>;
  activeDays: number;
  now?: number;
  /** 其他点名的群（定时任务、消息监听、授权群）。 */
  extraChats?: () => Iterable<RecoveryChatHint>;
  /**
   * 点名的群、以及只剩已关闭会话的群，先确认机器人还在里面：机器人被移出或群已解散后，
   * 读历史会持续返回确定性错误（230002 / 232009）。只有明确答「不在」（false）才去掉，
   * 拿不准（undefined）照旧扫。
   */
  botInChat?: (chatId: string) => Promise<boolean | undefined>;
}): Promise<ChatBrief[]> {
  if (!input.store.listSessions) {
    throw new Error('durable session store cannot list sessions for ingress recovery');
  }
  const now = input.now ?? Date.now();
  const since = now - input.activeDays * 86_400_000;
  const chats = new Map<string, ChatBrief>();
  /** 有活跃会话的群；其余从会话表来的群只剩已关闭会话。 */
  const activeChats = new Set<string>();
  const add = (chatId: unknown, chatType?: string) => {
    if (typeof chatId !== 'string' || !chatId.startsWith('oc_') || chats.has(chatId)) return;
    chats.set(chatId, { chatId, chatMode: chatType === 'p2p' ? 'p2p' : 'group' });
  };
  for await (const records of listDurableSessionPages(input.store, {
    limit: PAGE_LIMIT,
    larkAppId: input.larkAppId,
    omitHistory: true,
    closedSince: new Date(since).toISOString(),
  })) {
    for (const record of records) {
      let session;
      try {
        session = parseDurablePrimarySessionRecord(record).session;
      } catch {
        continue;
      }
      if (session.larkAppId !== input.larkAppId) continue;
      const closedAt = session.closedAt ? Date.parse(session.closedAt) : Number.NaN;
      if (session.status !== 'active' && !(closedAt >= since)) continue;
      add(session.chatId, session.chatType);
      if (session.status === 'active' && typeof session.chatId === 'string') activeChats.add(session.chatId);
    }
  }
  const extras = new Map<string, RecoveryChatHint>();
  for (const hint of input.extraChats?.() ?? []) {
    if (typeof hint.chatId === 'string' && !chats.has(hint.chatId) && !extras.has(hint.chatId)) {
      extras.set(hint.chatId, hint);
    }
  }
  const absent = new Set<string>();
  if (input.botInChat) {
    // p2p 会话不会「被移出群」，不查。
    const closedOnly = [...chats.values()]
      .filter(chat => chat.chatMode !== 'p2p' && !activeChats.has(chat.chatId))
      .map(chat => chat.chatId);
    const pending = [...closedOnly, ...extras.keys()];
    const check = async () => {
      for (let chatId = pending.shift(); chatId; chatId = pending.shift()) {
        if (await input.botInChat!(chatId) === false) absent.add(chatId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MEMBERSHIP_CHECK_CONCURRENCY, pending.length) }, check));
    const absentConfigured = [...absent].filter(chatId => extras.has(chatId));
    const absentClosed = [...absent].filter(chatId => !extras.has(chatId));
    if (absentConfigured.length > 0) {
      logger.warn(
        `[primary-recovery:${input.larkAppId}] ${absentConfigured.length} configured chat(s) no longer have the bot; `
        + `not recovering them: ${absentConfigured.map(chatId => chatId.substring(0, 12)).join(', ')}`,
      );
    }
    if (absentClosed.length > 0) {
      logger.info(
        `[primary-recovery:${input.larkAppId}] ${absentClosed.length} chat(s) with only closed sessions `
        + `no longer have the bot; not recovering them: `
        + absentClosed.map(chatId => chatId.substring(0, 12)).join(', '),
      );
    }
    for (const chatId of absentClosed) chats.delete(chatId);
  }
  for (const hint of extras.values()) {
    if (!absent.has(hint.chatId)) add(hint.chatId, hint.chatType);
  }
  return [...chats.values()];
}
