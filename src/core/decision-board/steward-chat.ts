import { getOwnerOpenId } from '../../bot-registry.js';
import { readBotSessionsStrict } from '../../services/session-store.js';
import type { Session } from '../../types.js';
import { logger } from '../../utils/logger.js';
import type { StewardConfig } from './model.js';

/** Resolve only the owner DM proven by this bot's existing session records. */
export function resolveStewardChat(
  appId: string,
  steward: StewardConfig | undefined,
  deps: { owner(appId: string): string | undefined; sessions(appId: string): readonly Session[] } = {
    owner: getOwnerOpenId,
    sessions: readBotSessionsStrict,
  },
): StewardConfig | undefined {
  if (!steward?.enabled || steward.chatId || steward.taskBoardCard !== true) return steward;
  const owner = deps.owner(appId);
  if (!owner) return steward;
  try {
    // ownerOpenId 是每条入站消息经认证的发送者身份，足以证明这条 p2p 私聊属于
    // owner。creatorOpenId 是遗留的展示/配额字段：预建命令路径（首条是 /status
    // 等预建型命令，见 daemon.ts 预建会话分支）和历史记录可能缺失；缺失时按
    // owner 匹配接受，只有它明确指向另一个人时才拒绝（fail-closed）。
    const session = deps.sessions(appId).find(s => s.chatType === 'p2p'
      && (!s.larkAppId || s.larkAppId === appId)
      && s.ownerOpenId === owner
      && (!s.creatorOpenId || s.creatorOpenId === owner)
      && /^oc_[A-Za-z0-9_-]{1,128}$/.test(s.chatId));
    return session ? { ...steward, chatId: session.chatId } : steward;
  } catch (error) {
    logger.warn(`[decision-board] failed to resolve steward chat for ${appId}: ${error instanceof Error ? error.message : String(error)}`);
    return steward;
  }
}
