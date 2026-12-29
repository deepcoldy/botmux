/**
 * Persistent hot-reload store for per-bot `groupChatPolicy` and per-chat
 * `chatGroupChatPolicies[chatId]`. Uses the shared `rmwBotEntry` file lock on
 * `bots.json` and immediately updates the in-memory bot registry so changes
 * take effect without restarting the daemon.
 */
import { getBot, type BotConfig, type OncallChat } from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import { botHasConfiguredAllowlist } from '../core/bot-allowlist.js';
import { resolveBotLoopBreaker, type ResolvedBotLoopBreaker } from '../core/bot-loop-breaker-config.js';
import {
  applyBotGroupChatPolicyPatch,
  applyChatGroupChatPolicyPatch,
  hasConfiguredGroupFreeTalk,
  isValidGroupChatPolicyChatId,
  normalizeChatGroupChatPolicyMap,
  normalizeGroupChatPolicyConfig,
  resolveGroupChatPolicy,
  strictNormalizeBotGroupChatPolicy,
  type GroupChatPolicyConfig,
  type GroupChatPolicyOverride,
  type ResolvedGroupChatPolicy,
} from '../core/group-chat-policy.js';
import { hasOwnerEntry } from '../setup/bot-config-editor.js';
import { dashboardEventBus } from '../core/dashboard-events.js';
import { logger } from '../utils/logger.js';
import { mutateBotEntryAndGrantState } from './grant-state-store.js';
import { getOncallStatus } from './oncall-store.js';
import { isSessionGroup } from './session-groups-store.js';

/**
 * Guard against removing the last restriction anchor on a bot: if the bot was
 * previously restricted (`botHasConfiguredAllowlist === true`, e.g. because a
 * group free-talk rule was the sole anchor with no `allowedUsers`, `ownerOpenId`,
 * `allowedChatGroups`, `globalGrants`, or `p2pOpen`), clearing/reverting that
 * rule MUST NOT drop the bot back into legacy all-open (`canOperate === true`
 * for everyone). Checks BOTH the locked disk+grant-store snapshot and the live
 * in-memory snapshot (mirroring `removeGlobalGrantTx` in `grant-store.ts`).
 */
function wouldOpenRestrictedBot(
  liveConfig: BotConfig,
  diskEntry: Record<string, unknown>,
  diskGlobalGrants: string[],
  nextGroupChatPolicy: GroupChatPolicyConfig | undefined,
  nextChatGroupChatPolicies: Record<string, GroupChatPolicyOverride> | undefined,
): boolean {
  const beforeDisk: BotConfig = {
    ...liveConfig,
    allowedUsers: Array.isArray(diskEntry.allowedUsers) ? diskEntry.allowedUsers as string[] : undefined,
    allowedChatGroups: Array.isArray(diskEntry.allowedChatGroups) ? diskEntry.allowedChatGroups as string[] : undefined,
    ownerOpenId: typeof diskEntry.ownerOpenId === 'string' ? diskEntry.ownerOpenId : undefined,
    p2pOpen: diskEntry.p2pOpen === true,
    groupChatPolicy: normalizeGroupChatPolicyConfig(diskEntry.groupChatPolicy),
    chatGroupChatPolicies: normalizeChatGroupChatPolicyMap(diskEntry.chatGroupChatPolicies),
    globalGrants: diskGlobalGrants,
  };
  const wasRestricted = botHasConfiguredAllowlist({ config: beforeDisk })
    || botHasConfiguredAllowlist({ config: liveConfig });
  if (!wasRestricted) return false;
  const afterDisk: BotConfig = {
    ...beforeDisk,
    groupChatPolicy: nextGroupChatPolicy,
    chatGroupChatPolicies: nextChatGroupChatPolicies,
  };
  const afterLive: BotConfig = {
    ...liveConfig,
    groupChatPolicy: nextGroupChatPolicy,
    chatGroupChatPolicies: nextChatGroupChatPolicies,
  };
  return !botHasConfiguredAllowlist({ config: afterDisk })
    || !botHasConfiguredAllowlist({ config: afterLive });
}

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

export interface ChatGroupChatPolicyStateContext {
  globalBreaker: ReturnType<typeof readGlobalConfig>['botLoopBreaker'];
  botConfig?: BotConfig;
  botDefault: GroupChatPolicyConfig | null;
  chatMap: Record<string, GroupChatPolicyOverride> | undefined;
  botLoopBreaker: ResolvedBotLoopBreaker;
  fallbackBotLoopBreaker: ResolvedBotLoopBreaker;
}

/**
 * Prepare the bot/global half of the display projection once per request.
 * Passing `{ botConfig }` (including an explicit undefined) reuses the caller's
 * registry lookup; omitting the property preserves the standalone lookup path.
 */
export function createChatGroupChatPolicyStateContext(
  larkAppId: string,
  options: { botConfig?: BotConfig | null } = {},
): ChatGroupChatPolicyStateContext {
  let globalBreaker: ReturnType<typeof readGlobalConfig>['botLoopBreaker'];
  try {
    globalBreaker = readGlobalConfig().botLoopBreaker;
  } catch {
    globalBreaker = undefined;
  }
  const fallbackBotLoopBreaker = resolveBotLoopBreaker({ global: globalBreaker });
  try {
    const botConfig = Object.prototype.hasOwnProperty.call(options, 'botConfig')
      ? options.botConfig ?? undefined
      : getBot(larkAppId).config;
    if (!botConfig) throw new Error('bot_not_registered');
    return {
      globalBreaker,
      botConfig,
      botDefault: normalizeGroupChatPolicyConfig(botConfig.groupChatPolicy) ?? null,
      chatMap: normalizeChatGroupChatPolicyMap(botConfig.chatGroupChatPolicies),
      botLoopBreaker: resolveBotLoopBreaker({ global: globalBreaker, bot: botConfig.botLoopBreaker }),
      fallbackBotLoopBreaker,
    };
  } catch {
    return {
      globalBreaker,
      botDefault: null,
      chatMap: undefined,
      botLoopBreaker: fallbackBotLoopBreaker,
      fallbackBotLoopBreaker,
    };
  }
}

export interface GetChatGroupChatPolicyStateOptions {
  /**
   * Pre-resolved session-group flag from a caller that already probed the
   * session-group registry (for example, `GET /api/groups`'s per-request
   * circuit breaker). Avoids duplicating or re-probing a failed registry read.
   */
  isSessionGroup?: boolean;
  /** Request-scoped output of createChatGroupChatPolicyStateContext. */
  context?: ChatGroupChatPolicyStateContext;
  /** Known oncall binding; null explicitly suppresses another registry lookup. */
  oncall?: OncallChat | null;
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
  const context = opts?.context ?? createChatGroupChatPolicyStateContext(larkAppId);
  const sessionGroup = probeSessionGroupForDisplay(chatId, opts?.isSessionGroup);
  try {
    const botConfig = context.botConfig;
    if (!botConfig) throw new Error('bot_not_registered');
    const override = context.chatMap?.[chatId] ?? null;
    const resolved = resolveGroupChatPolicy(botConfig, chatId);
    const legacyWholeChatGranted = Boolean(botConfig.allowedChatGroups?.includes(chatId));
    const isOncallChat = !sessionGroup && (opts?.oncall !== undefined
      ? Boolean(opts.oncall)
      : Boolean(getOncallStatus(larkAppId, chatId)));
    return {
      chatId,
      override,
      botDefault: context.botDefault,
      resolved,
      isSessionGroup: sessionGroup,
      legacyWholeChatGranted,
      isOncallChat,
      botLoopBreaker: context.botLoopBreaker,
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
      botLoopBreaker: context.fallbackBotLoopBreaker,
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

  type BotPolicyMutation =
    | { guard: 'would_open_bot' }
    | { guard: null; value: GroupChatPolicyConfig | undefined };
  const r = await mutateBotEntryAndGrantState<BotPolicyMutation>(larkAppId, (entry, tx) => {
    const current = normalizeGroupChatPolicyConfig(entry.groupChatPolicy);
    const next = applyBotGroupChatPolicyPatch(current, rawPatch);
    const currentChats = normalizeChatGroupChatPolicyMap(entry.chatGroupChatPolicies);
    if (wouldOpenRestrictedBot(bot.config, entry, tx.globalList(), next, currentChats)) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' } };
    }
    if (next) entry.groupChatPolicy = next;
    else delete entry.groupChatPolicy;
    return { entryChanged: true, grantsChanged: false, result: { guard: null, value: next } };
  });
  if (!r.ok) return { ok: false, reason: r.reason, status: 500 };
  if (r.result.guard === 'would_open_bot') {
    return { ok: false, reason: 'would_open_bot', status: 409 };
  }

  bot.config.groupChatPolicy = r.result.value;
  dashboardEventBus.publish({ type: 'groups.reply-policy.changed', body: {} });

  if (hasConfiguredGroupFreeTalk(bot.config) && !hasOwnerEntry(bot.config.allowedUsers)) {
    logger.warn(
      `[group-chat-policy:${larkAppId}] 已开启群聊自由对话但 allowedUsers 无 owner：`
      + '群内对话不受影响，但 /restart、/close、/grant 等管理操作将对所有人关闭。请在 allowedUsers 配置至少一个管理员。',
    );
  }
  logger.info(`[group-chat-policy:${larkAppId}] bot default updated: ${JSON.stringify(r.result.value ?? null)}`);
  return {
    ok: true,
    groupChatPolicy: r.result.value ?? null,
    resolved: resolveGroupChatPolicy(bot.config),
  };
}

/**
 * Full-replacement write path for `/config groupChatPolicy` (`value = null`
 * clears the field; non-null replaces the entire bot default object). Shares
 * the exact same transactional `would_open_bot` guard as `updateBotGroupChatPolicy`.
 */
export async function replaceBotGroupChatPolicy(
  larkAppId: string,
  rawValue: unknown,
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
  let normalized: GroupChatPolicyConfig | undefined;
  if (rawValue !== null && rawValue !== undefined) {
    try {
      normalized = strictNormalizeBotGroupChatPolicy(rawValue);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err), status: 400 };
    }
  }
  type BotPolicyMutation =
    | { guard: 'would_open_bot' }
    | { guard: null; value: GroupChatPolicyConfig | undefined };
  const r = await mutateBotEntryAndGrantState<BotPolicyMutation>(larkAppId, (entry, tx) => {
    const currentChats = normalizeChatGroupChatPolicyMap(entry.chatGroupChatPolicies);
    if (wouldOpenRestrictedBot(bot.config, entry, tx.globalList(), normalized, currentChats)) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' } };
    }
    if (normalized) entry.groupChatPolicy = normalized;
    else delete entry.groupChatPolicy;
    return { entryChanged: true, grantsChanged: false, result: { guard: null, value: normalized } };
  });
  if (!r.ok) return { ok: false, reason: r.reason, status: 500 };
  if (r.result.guard === 'would_open_bot') {
    return { ok: false, reason: 'would_open_bot', status: 409 };
  }
  bot.config.groupChatPolicy = r.result.value;
  dashboardEventBus.publish({ type: 'groups.reply-policy.changed', body: {} });
  if (hasConfiguredGroupFreeTalk(bot.config) && !hasOwnerEntry(bot.config.allowedUsers)) {
    logger.warn(
      `[group-chat-policy:${larkAppId}] 已开启群聊自由对话但 allowedUsers 无 owner：`
      + '群内对话不受影响，但 /restart、/close、/grant 等管理操作将对所有人关闭。请在 allowedUsers 配置至少一个管理员。',
    );
  }
  logger.info(`[group-chat-policy:${larkAppId}] bot default replaced: ${JSON.stringify(r.result.value ?? null)}`);
  return {
    ok: true,
    groupChatPolicy: r.result.value ?? null,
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

  type ChatPolicyMutation =
    | { guard: 'session_group_state_unavailable' | 'session_group_not_configurable' | 'would_open_bot' }
    | { guard: null; value: Record<string, GroupChatPolicyOverride> | undefined };
  const r = await mutateBotEntryAndGrantState<ChatPolicyMutation>(larkAppId, (entry, tx) => {
    const existingMap = normalizeChatGroupChatPolicyMap(entry.chatGroupChatPolicies) ?? {};
    const nextEntry = applyChatGroupChatPolicyPatch(existingMap[chatId], rawPatch);
    // Re-check inside the file lock to prevent TOCTOU if session-group state changed concurrently.
    if (nextEntry !== undefined) {
      let sessionGroup = true;
      try {
        sessionGroup = isSessionGroup(chatId);
      } catch {
        return { entryChanged: false, grantsChanged: false, result: { guard: 'session_group_state_unavailable' } };
      }
      if (sessionGroup) {
        return { entryChanged: false, grantsChanged: false, result: { guard: 'session_group_not_configurable' } };
      }
    }
    if (nextEntry) {
      existingMap[chatId] = nextEntry;
    } else {
      delete existingMap[chatId];
    }
    const nextMap = Object.keys(existingMap).length > 0 ? existingMap : undefined;
    const currentBotPolicy = normalizeGroupChatPolicyConfig(entry.groupChatPolicy);
    if (wouldOpenRestrictedBot(bot.config, entry, tx.globalList(), currentBotPolicy, nextMap)) {
      return { entryChanged: false, grantsChanged: false, result: { guard: 'would_open_bot' } };
    }
    if (nextMap) entry.chatGroupChatPolicies = nextMap;
    else delete entry.chatGroupChatPolicies;
    return { entryChanged: true, grantsChanged: false, result: { guard: null, value: nextMap } };
  });
  if (!r.ok) return { ok: false, reason: r.reason, status: 500 };
  const mutation = r.result;
  if (mutation.guard !== null) {
    const status = mutation.guard === 'session_group_state_unavailable' ? 503 : 409;
    return { ok: false, reason: mutation.guard, status };
  }

  bot.config.chatGroupChatPolicies = mutation.value;
  dashboardEventBus.publish({ type: 'groups.reply-policy.changed', body: { chatId } });
  if (hasConfiguredGroupFreeTalk(bot.config) && !hasOwnerEntry(bot.config.allowedUsers)) {
    logger.warn(
      `[group-chat-policy:${larkAppId}] 已对群 ${chatId} 开启自由对话但 allowedUsers 无 owner：`
      + '群内对话不受影响，但管理操作将对所有人关闭。请在 allowedUsers 配置至少一个管理员。',
    );
  }
  const state = getChatGroupChatPolicyState(larkAppId, chatId);
  logger.info(
    `[group-chat-policy:${larkAppId}] chat=${chatId} updated override=${JSON.stringify(mutation.value?.[chatId] ?? null)}`,
  );
  return { ok: true, state };
}
