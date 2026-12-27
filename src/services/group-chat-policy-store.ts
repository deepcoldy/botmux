/**
 * Persistent hot-reload store for per-bot `groupChatPolicy` and per-chat
 * `chatGroupChatPolicies[chatId]`. Uses the shared `rmwBotEntry` file lock on
 * `bots.json` and immediately updates the in-memory bot registry so changes
 * take effect without restarting the daemon.
 */
import { getBot } from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import { resolveBotLoopBreaker, type ResolvedBotLoopBreaker } from '../core/bot-loop-breaker-config.js';
import {
  applyBotGroupChatPolicyPatch,
  applyChatGroupChatPolicyPatch,
  hasConfiguredGroupFreeTalk,
  isValidGroupChatPolicyChatId,
  normalizeChatGroupChatPolicyMap,
  normalizeGroupChatPolicyConfig,
  resolveGroupChatPolicy,
  type GroupChatPolicyConfig,
  type GroupChatPolicyOverride,
  type ResolvedGroupChatPolicy,
} from '../core/group-chat-policy.js';
import { hasOwnerEntry } from '../setup/bot-config-editor.js';
import { dashboardEventBus } from '../core/dashboard-events.js';
import { logger } from '../utils/logger.js';
import { rmwBotEntry } from './config-store.js';
import { getOncallStatus } from './oncall-store.js';
import { isSessionGroup } from './session-groups-store.js';

export interface ChatGroupChatPolicyState {
  chatId: string;
  override: GroupChatPolicyOverride | null;
  botDefault: GroupChatPolicyConfig | null;
  resolved: ResolvedGroupChatPolicy;
  isSessionGroup: boolean;
  legacyWholeChatGranted: boolean;
  isOncallChat: boolean;
  botLoopBreaker: ResolvedBotLoopBreaker;
}

export function getBotGroupChatPolicy(larkAppId: string): GroupChatPolicyConfig | null {
  try {
    return normalizeGroupChatPolicyConfig(getBot(larkAppId).config.groupChatPolicy) ?? null;
  } catch {
    return null;
  }
}

export interface GetChatGroupChatPolicyStateOptions {
  /**
   * Pre-resolved session-group flag from a caller that already probed the
   * session-group registry (for example, `GET /api/groups`'s per-request
   * circuit breaker). Avoids duplicating or re-probing a failed registry read.
   */
  isSessionGroup?: boolean;
}

function probeSessionGroupForDisplay(chatId: string, preResolved?: boolean): boolean {
  if (preResolved !== undefined) return preResolved;
  try {
    return isSessionGroup(chatId);
  } catch {
    return false;
  }
}

export function getChatGroupChatPolicyState(
  larkAppId: string,
  chatId: string,
  opts?: GetChatGroupChatPolicyStateOptions,
): ChatGroupChatPolicyState {
  let globalBreaker: ReturnType<typeof readGlobalConfig>['botLoopBreaker'];
  try {
    globalBreaker = readGlobalConfig().botLoopBreaker;
  } catch {
    globalBreaker = undefined;
  }
  const sessionGroup = probeSessionGroupForDisplay(chatId, opts?.isSessionGroup);
  try {
    const bot = getBot(larkAppId);
    const botDefault = normalizeGroupChatPolicyConfig(bot.config.groupChatPolicy) ?? null;
    const chatMap = normalizeChatGroupChatPolicyMap(bot.config.chatGroupChatPolicies);
    const override = chatMap?.[chatId] ?? null;
    const resolved = resolveGroupChatPolicy(bot.config, chatId);
    const legacyWholeChatGranted = Boolean(bot.config.allowedChatGroups?.includes(chatId));
    const isOncallChat = !sessionGroup && Boolean(getOncallStatus(larkAppId, chatId));
    const botLoopBreaker = resolveBotLoopBreaker({
      global: globalBreaker,
      bot: bot.config.botLoopBreaker,
    });
    return {
      chatId,
      override,
      botDefault,
      resolved,
      isSessionGroup: sessionGroup,
      legacyWholeChatGranted,
      isOncallChat,
      botLoopBreaker,
    };
  } catch {
    return {
      chatId,
      override: null,
      botDefault: null,
      resolved: resolveGroupChatPolicy(undefined, chatId),
      isSessionGroup: sessionGroup,
      legacyWholeChatGranted: false,
      isOncallChat: false,
      botLoopBreaker: resolveBotLoopBreaker({ global: globalBreaker }),
    };
  }
}

/** Update per-bot default `groupChatPolicy` (hot-applied, no restart needed). */
export async function updateBotGroupChatPolicy(
  larkAppId: string,
  rawPatch: unknown,
): Promise<
  | { ok: true; groupChatPolicy: GroupChatPolicyConfig | null; resolved: ResolvedGroupChatPolicy }
  | { ok: false; reason: string; status?: number }
> {
  let bot;
  try {
    bot = getBot(larkAppId);
  } catch {
    return { ok: false, reason: 'bot_not_registered', status: 404 };
  }

  // Validate before acquiring the file lock so malformed inputs fail fast with 400.
  try {
    applyBotGroupChatPolicyPatch(bot.config.groupChatPolicy, rawPatch);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err), status: 400 };
  }

  let committed: GroupChatPolicyConfig | undefined;
  const r = await rmwBotEntry<GroupChatPolicyConfig | undefined>(larkAppId, (entry) => {
    const current = normalizeGroupChatPolicyConfig(entry.groupChatPolicy);
    const next = applyBotGroupChatPolicyPatch(current, rawPatch);
    if (next) entry.groupChatPolicy = next;
    else delete entry.groupChatPolicy;
    committed = next;
    return { write: true, result: next };
  }, {
    onCommitted: () => {
      bot.config.groupChatPolicy = committed;
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason, status: 500 };

  bot.config.groupChatPolicy = r.result;
  dashboardEventBus.publish({ type: 'groups.reply-policy.changed', body: {} });

  if (hasConfiguredGroupFreeTalk(bot.config) && !hasOwnerEntry(bot.config.allowedUsers)) {
    logger.warn(
      `[group-chat-policy:${larkAppId}] 已开启群聊自由对话但 allowedUsers 无 owner：`
      + '群内对话不受影响，但 /restart、/close、/grant 等管理操作将对所有人关闭。请在 allowedUsers 配置至少一个管理员。',
    );
  }
  logger.info(`[group-chat-policy:${larkAppId}] bot default updated: ${JSON.stringify(r.result ?? null)}`);
  return {
    ok: true,
    groupChatPolicy: r.result ?? null,
    resolved: resolveGroupChatPolicy(bot.config),
  };
}

/**
 * Update (or clear) per-chat override `chatGroupChatPolicies[chatId]` on a bot.
 * Refuses writes to session groups (`p2pMode='group'`), except clearing a
 * stale override if one somehow existed on disk.
 */
export async function updateChatGroupChatPolicy(
  larkAppId: string,
  chatId: string,
  rawPatch: unknown,
): Promise<
  | { ok: true; state: ChatGroupChatPolicyState }
  | { ok: false; reason: string; status?: number }
> {
  if (!isValidGroupChatPolicyChatId(chatId)) {
    return { ok: false, reason: 'invalid_chat_id', status: 400 };
  }
  let bot;
  try {
    bot = getBot(larkAppId);
  } catch {
    return { ok: false, reason: 'bot_not_registered', status: 404 };
  }

  let previewNext: GroupChatPolicyOverride | undefined;
  try {
    previewNext = applyChatGroupChatPolicyPatch(bot.config.chatGroupChatPolicies?.[chatId], rawPatch);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err), status: 400 };
  }

  // Reject creating or keeping any override on a session group (`p2pMode='group'`).
  // Fail closed if the session-group registry cannot be read so an unknown chat
  // is never opened by mistake. Clearing back to undefined is still allowed so
  // stale disk entries can be cleaned up.
  if (previewNext !== undefined) {
    let sessionGroup = true;
    try {
      sessionGroup = isSessionGroup(chatId);
    } catch {
      return { ok: false, reason: 'session_group_state_unavailable', status: 503 };
    }
    if (sessionGroup) {
      return { ok: false, reason: 'session_group_not_configurable', status: 409 };
    }
  }

  let committedMap: Record<string, GroupChatPolicyOverride> | undefined;
  let rejectedSessionGroup = false;
  let sessionGroupUnavailable = false;
  const r = await rmwBotEntry<Record<string, GroupChatPolicyOverride> | undefined>(larkAppId, (entry) => {
    const existingMap = normalizeChatGroupChatPolicyMap(entry.chatGroupChatPolicies) ?? {};
    const nextEntry = applyChatGroupChatPolicyPatch(existingMap[chatId], rawPatch);
    // Re-check inside the file lock to prevent TOCTOU if session-group state changed concurrently.
    if (nextEntry !== undefined) {
      let sessionGroup = true;
      try {
        sessionGroup = isSessionGroup(chatId);
      } catch {
        sessionGroupUnavailable = true;
        return { write: false, result: undefined };
      }
      if (sessionGroup) {
        rejectedSessionGroup = true;
        return { write: false, result: undefined };
      }
    }
    if (nextEntry) {
      existingMap[chatId] = nextEntry;
    } else {
      delete existingMap[chatId];
    }
    const nextMap = Object.keys(existingMap).length > 0 ? existingMap : undefined;
    if (nextMap) entry.chatGroupChatPolicies = nextMap;
    else delete entry.chatGroupChatPolicies;
    committedMap = nextMap;
    return { write: true, result: nextMap };
  }, {
    onCommitted: () => {
      bot.config.chatGroupChatPolicies = committedMap;
    },
  });
  if (sessionGroupUnavailable) {
    return { ok: false, reason: 'session_group_state_unavailable', status: 503 };
  }
  if (rejectedSessionGroup) {
    return { ok: false, reason: 'session_group_not_configurable', status: 409 };
  }
  if (!r.ok) return { ok: false, reason: r.reason, status: 500 };

  bot.config.chatGroupChatPolicies = r.result;
  dashboardEventBus.publish({ type: 'groups.reply-policy.changed', body: { chatId } });
  if (hasConfiguredGroupFreeTalk(bot.config) && !hasOwnerEntry(bot.config.allowedUsers)) {
    logger.warn(
      `[group-chat-policy:${larkAppId}] 已对群 ${chatId} 开启自由对话但 allowedUsers 无 owner：`
      + '群内对话不受影响，但管理操作将对所有人关闭。请在 allowedUsers 配置至少一个管理员。',
    );
  }
  const state = getChatGroupChatPolicyState(larkAppId, chatId);
  logger.info(
    `[group-chat-policy:${larkAppId}] chat=${chatId} updated override=${JSON.stringify(r.result?.[chatId] ?? null)}`,
  );
  return { ok: true, state };
}
