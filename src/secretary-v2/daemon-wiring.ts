/**
 * Secretary v2 与 daemon 的接线：把宿主现有能力（飞书客户端、联邦名册、会话群记录、
 * 授权判定）包成 `SecretaryV2HostDeps`，并把当前会话整理成 `SecretaryTurnFacts`。
 * 只读宿主状态，不改 botmux 原有链路的任何行为。
 */

import { listChats, renameChat } from '../services/groups-store.js';
import type { SecretaryOrigin } from './unified.js';
import {
  InvalidSessionHistoryCursorError,
  findCurrentChatUserMembers,
  getChatName,
  getLarkErrorCode,
  getMessageDetail,
  isBotInChat,
  listChatMessages,
  listCurrentChatBotMembers,
  listSessionMessagesPage,
  listThreadMessagesWithContext,
  resolveCurrentChatBotOpenIdsByLarkAppIds,
  replyMessage,
  sendMessage,
} from '../im/lark/client.js';
import { canOperate } from '../im/lark/event-dispatcher.js';
import { mentionAppId, mentionOpenId, parseApiMessage } from '../im/lark/message-parser.js';
import { getBotUnionId } from '../services/bot-union-ids-store.js';
import { effectiveBotDisplayName, getBot, getBotOpenId, loadBotConfigsCached } from '../bot-registry.js';
import { cachedFederationHubRosters } from '../services/federation-hub-roster.js';
import { listAllFederatedDeployments } from '../services/federation-store.js';
import { FEDERATION_STALE_MS } from '../services/federation-roster.js';
import { getSessionGroup } from '../services/session-groups-store.js';
import { secretaryInboundFor, type SecretaryTurnFacts, type SecretaryV2HostDeps } from './host.js';
import { embedCrossPrincipalAsToken } from '../core/cross-principal-choice.js';
import { config } from '../config.js';
import { readGroupContextPolicyFromStore } from './inbox.js';
import { SecretaryV2Error } from './types.js';

export function createSecretaryV2Deps(larkAppId: string, dataDir: string): SecretaryV2HostDeps {
  return {
    dataDir,
    appId: larkAppId,
    isBotInChat: chatId => isBotInChat(larkAppId, chatId),
    isUserInChat: async (chatId, openId) => (await findCurrentChatUserMembers(larkAppId, chatId, [openId])).has(openId),
    quotedMessage: messageId => getMessageDetail(larkAppId, messageId, { userCardContent: false, timeoutMs: 5000 }),
    topicRoot: async messageId => {
      const item = (await getMessageDetail(larkAppId, messageId, { userCardContent: false }))?.items?.[0];
      if (!item || typeof item.chat_id !== 'string') return null;
      return {
        chatId: item.chat_id,
        ...(typeof item.thread_id === 'string' && item.thread_id ? { threadId: item.thread_id } : {}),
        ...(typeof item.root_id === 'string' && item.root_id ? { rootId: item.root_id } : {}),
      };
    },
    listTopicMessages: async (chatId, topicId, limit) => {
      const result = await listThreadMessagesWithContext(larkAppId, chatId, topicId, limit);
      return { messages: result.messages, verifiedThread: result.verifiedThread };
    },
    listGroupMessages: (chatId, limit) => listChatMessages(larkAppId, chatId, limit),
    listAuthorizedCandidateChats: async (signal) => (await listChats(larkAppId, signal)).map(chat => ({
      chatId: chat.chatId,
      ...(chat.name ? { name: chat.name } : {}),
      ...(chat.chatMode ? { chatMode: chat.chatMode } : {}),
    })),
    listMessagesPage: async ({ chatId, topicId, limit, pageToken }) => {
      try {
        const page = await listSessionMessagesPage(larkAppId, {
          scope: topicId ? 'thread' : 'chat',
          chatId,
          ...(topicId ? { rootMessageId: topicId } : {}),
          limit,
          ...(pageToken ? { pageToken } : {}),
        });
        return {
          messages: page.messages,
          hasMore: page.hasMore,
          ...(page.pageToken ? { pageToken: page.pageToken } : {}),
          ...(topicId ? { verifiedThread: Boolean(page.threadId) } : {}),
        };
      } catch (error) {
        if (error instanceof InvalidSessionHistoryCursorError) {
          throw new SecretaryV2Error('secretary_invalid_status', 'invalid or expired --page-token');
        }
        throw error;
      }
    },
    groupContextReadState: chatId => readGroupContextPolicyFromStore(larkAppId, chatId, dataDir),
    send: ({ chatId, topicId, text, uuid, beforeWrite, requireExactText, crossPrincipalAs }) => {
      const outboundText = crossPrincipalAs && config.crossPrincipalInterruption
        ? embedCrossPrincipalAsToken(text, crossPrincipalAs)
        : text;
      // 话题里回复进线程；不带 groupContextAuthorOrigin，消息照常进群时间线、不算下级已读。
      return topicId
        ? replyMessage(larkAppId, topicId, outboundText, 'text', true, uuid, { chatId }, { singleAttempt: true, beforeWrite, requireExactText })
        : sendMessage(larkAppId, chatId, outboundText, 'text', uuid, undefined, { singleAttempt: true, beforeWrite, requireExactText });
    },
    larkErrorCode: error => getLarkErrorCode(error),
    botAppIdForUnionId: unionId => uniqueBotAppIdForUnionId(unionId, {
      // 本机全部候选（不先压成一个值），与联邦候选合并后再判唯一。
      local: loadBotConfigsCached()
        .filter(cfg => cfg.larkAppId && cfg.larkAppId !== larkAppId && cfg.apiOnly !== true
          && getBotUnionId(dataDir, cfg.larkAppId) === unionId)
        .map(cfg => cfg.larkAppId),
      rosters: [
        ...cachedFederationHubRosters(dataDir, { maxAgeMs: FEDERATION_HUB_ROSTER_MAX_AGE_MS, staleIfExpired: true }),
        ...hostedFederationRosters(dataDir, { excludeAppId: larkAppId }),
      ],
    }),
    botNameForAppId: appId => {
      try { return effectiveBotDisplayName(getBot(appId)); } catch { /* 不是本 daemon 的 Bot */ }
      const local = loadBotConfigsCached().find(cfg => cfg.larkAppId === appId);
      if (local?.displayName) return local.displayName;
      for (const hub of [
        ...cachedFederationHubRosters(dataDir, { maxAgeMs: FEDERATION_HUB_ROSTER_MAX_AGE_MS }),
        ...hostedFederationRosters(dataDir, { excludeAppId: larkAppId }),
      ]) {
        const bot = hub.bots.find(b => b.appId === appId && b.name);
        if (bot?.name) return bot.name;
      }
      return undefined;
    },
    selfOpenId: () => getBotOpenId(larkAppId),
    chatBotMembers: chatId => listCurrentChatBotMembers(larkAppId, chatId),
    chatBotOpenIds: async chatId => new Set((await listCurrentChatBotMembers(larkAppId, chatId)).map(bot => bot.openId)),
    localBotOpenIdInChat: async (chatId, appId) => {
      if (!loadBotConfigsCached().some(cfg => cfg.larkAppId === appId)) return { local: false };
      try {
        const resolved = await resolveCurrentChatBotOpenIdsByLarkAppIds(larkAppId, chatId, [appId]);
        const matches = resolved.ok ? resolved.mappings.filter(m => m.larkAppId === appId) : [];
        return matches.length === 1 ? { local: true, openId: matches[0]!.subjectOpenId } : { local: true };
      } catch {
        return { local: true };
      }
    },
    sessionGroupOrigin: chatId => getSessionGroup(chatId)?.originChatId,
    chatName: chatId => getChatName(larkAppId, chatId),
    renameChat: async (chatId, newName, expectedOldName) => {
      const result = await renameChat(larkAppId, chatId, newName, { expectedOldName });
      return result.ok ? { ok: true as const } : { ok: false as const, error: result.error };
    },
    get assistantMode() { return getBot(larkAppId).config.assistantMode === true; },
    canOperate: (openId, unionId) => canOperate(larkAppId, undefined, openId, unionId),
    messageText: message => {
      try { return parseApiMessage(message).content.trim(); } catch { return ''; }
    },
  };
}

/**
 * 执行者 Bot 的 appId：本机兄弟与联邦名册的候选合并后必须恰好一个 App；
 * 不同 App 撞同一个 union_id（歧义）或都不认识时返回 undefined（失败关闭）。
 */
/** 本机加入的 hub 名单最多信多久：刷新失败时旧名单过期即不再参与执行者识别（与 federated-bot-trust 一致）。 */
const FEDERATION_HUB_ROSTER_MAX_AGE_MS = 90_000;

/**
 * 本机作为 hub 托管的团队成员（别的部署加入本机团队时登记的 bot）。秘书所在机器是 hub 时，
 * 跨机执行者只出现在这里，不在"本机加入的 hub"名单里；两边一起参与 union_id → appId 判唯一。
 */
export function hostedFederationRosters(
  dataDir: string,
  opts: { excludeAppId?: string; now?: number } = {},
): Array<{ bots: Array<{ appId: string; unionId?: string; name?: string; stale: boolean }> }> {
  const now = opts.now ?? Date.now();
  try {
    return listAllFederatedDeployments(dataDir).map(({ deployment }) => {
      // 与 hub 侧花名册同一口径：超过 FEDERATION_STALE_MS 没同步的成员部署算过期，不再放行。
      const stale = !Number.isFinite(deployment.lastSeenAt) || now - deployment.lastSeenAt > FEDERATION_STALE_MS;
      return {
        bots: (deployment.bots ?? [])
          .filter(bot => bot.larkAppId && bot.larkAppId !== opts.excludeAppId && bot.larkTransportEnabled !== false)
          .map(bot => ({
            appId: bot.larkAppId,
            ...(bot.botUnionId ? { unionId: bot.botUnionId } : {}),
            ...(bot.botName ? { name: bot.botName } : {}),
            stale,
          })),
      };
    });
  } catch {
    return [];
  }
}

export function uniqueBotAppIdForUnionId(
  unionId: string,
  sources: { local?: string[]; rosters: Array<{ bots: Array<{ appId: string; unionId?: string; stale?: boolean }> }> },
): string | undefined {
  if (!unionId) return undefined;
  const fresh = new Set<string>(sources.local ?? []);
  const known = new Set<string>(fresh);
  for (const hub of sources.rosters) {
    for (const bot of hub.bots) if (bot.unionId === unionId) {
      // stale 只撤销放行，不抹掉冲突证据：否则某部署过期后，另一个 appId 会错误继承其身份。
      known.add(bot.appId);
      if (!bot.stale) fresh.add(bot.appId);
    }
  }
  if (known.size !== 1 || fresh.size !== 1) return undefined;
  const [candidate] = [...fresh];
  return known.has(candidate) ? candidate : undefined;
}

/**
 * 入站时的回合事实。话题严格按折叠前的原始飞书事件判定（与路由 scope 无关）：
 * - 私聊一律没有话题（根 DM）；
 * - 群消息只有带 `thread_id` 才是话题消息，话题根取 `root_id`，话题群新根帖 `root_id` 为空时取自身 `message_id`；
 * - 群顶层消息（含 new-topic 模式的首条、尚未成线程）与普通引用回复都归群主时间线。
 */
export function secretaryFactsForInbound(input: {
  data: any;
  source?: SecretaryOrigin;
  chatId: string;
  scope: 'chat' | 'thread';
  anchor: string;
  /** 宿主按 cross-ref 等权威信号归一化的「外 Bot」判定。飞书偶尔把已知 peer bot 盖成 sender_type=user，
   *  原始字段不能作为唯一依据，否则未授权 Bot 回合拿不到角色提示。 */
  senderIsBot?: boolean;
}): SecretaryTurnFacts {
  const message = input.data?.message ?? {};
  const sender = input.data?.sender ?? {};
  const isOm = (v: unknown): v is string => typeof v === 'string' && v.startsWith('om_');
  const topicId = message.chat_type === 'p2p' || !message.thread_id
    ? undefined
    : isOm(message.root_id) ? message.root_id : isOm(message.message_id) ? message.message_id : undefined;
  const mentionedBots = (Array.isArray(message.mentions) ? message.mentions : [])
    .map((m: any) => ({ appId: mentionAppId(m), openId: mentionOpenId(m) }))
    .filter((m: { appId?: string; openId?: string }): m is { appId: string; openId: string } => !!m.appId && !!m.openId);
  const rawSenderType = sender.sender_type === 'user' ? 'user'
    : sender.sender_type === 'app' || sender.sender_type === 'bot' ? 'bot' : undefined;
  const senderType = input.senderIsBot === true ? 'bot' : rawSenderType;
  // cross-ref 只证明 open_id 属于已知 peer。平台同时盖成 user/未知时，原始 app/union
  // 不得借这次分类修正升级为 executor 授权凭据；只有平台明确盖 app|bot 才保留。
  const stripCrossRefOnlyCredentials = input.senderIsBot === true && rawSenderType !== 'bot';
  return {
    sessionId: '',
    turnId: String(message.message_id ?? ''),
    workerGeneration: 0,
    // 以飞书事件里消息真正所在的会话为准：跨会话回流（如私聊会话发进群的话题根被回复）时，
    // 路由给的是会话所在 chat，但范围必须按消息实际来源的群/话题判定。
    chatId: typeof message.chat_id === 'string' && message.chat_id ? message.chat_id : input.chatId,
    ...(input.source?.deliveryIntent && input.source.chatId === input.chatId && input.source.messageId === message.message_id
      && message.chat_type === 'p2p' && message.chat_id === input.chatId ? { deliveryIntent: input.source.deliveryIntent } : {}),
    ...(topicId ? { topicId } : {}),
    ...(message.chat_type === 'group' && /^secretary_[a-f0-9]{24}$/.test(message.message_id)
      && isOm(message.secretaryQuotedMessageId) && /^om_[\w-]{1,97}$/.test(message.secretaryQuotedMessageId)
      ? { quote: { messageId: message.secretaryQuotedMessageId, threadId: message.thread_id } } : {}),
    ...(mentionedBots.length ? { mentionedBots } : {}),
    caller: {
      ...(senderType ? { senderType } : {}),
      ...(typeof sender.sender_id?.union_id === 'string' && !stripCrossRefOnlyCredentials ? { unionId: sender.sender_id.union_id } : {}),
      ...(typeof sender.sender_id?.open_id === 'string' ? { openId: sender.sender_id.open_id } : {}),
      ...(typeof sender.sender_id?.app_id === 'string' && sender.sender_id.app_id && !stripCrossRefOnlyCredentials
        ? { appId: sender.sender_id.app_id } : {}),
    },
  };
}

/** CLI 命令到达时的回合事实：只认当前活体回合；话题与发送者取入站登记，来源取宿主回合身份。 */
export function secretaryFactsForLiveTurn(input: {
  larkAppId: string;
  sessionId: string;
  chatId: string;
  workerGeneration: number;
  origin?: {
    turnId?: string;
    identityTurnId?: string;
    trustedCaller?: { source?: string; senderType?: 'user' | 'bot'; requestUserUnionId?: string; requestUserOpenId?: string } | null;
  };
  scheduled?: (turnId: string) => { verified: boolean; liveFire: boolean; creatorUnionId?: string };
  /** 当前绑定的根私聊 chat。根私聊会话管着整棵树，下级群/话题的回复被路由回它时，按入站来源放行。 */
  rootDmChatId?: string;
  /** 宿主为该回合记下的跨群回流来源（crossChatOrigin.followedChatId）；只有真实回流回合才放行。 */
  crossChatFollowedChatId?: (turnId: string) => string | undefined;
}): SecretaryTurnFacts | null {
  const turnId = input.origin?.identityTurnId ?? input.origin?.turnId;
  if (!turnId) return null;
  const caller = input.origin?.trustedCaller ?? undefined;
  const base = { sessionId: input.sessionId, turnId, workerGeneration: input.workerGeneration };
  if (caller?.source === 'schedule_creator') {
    return {
      ...base,
      chatId: input.chatId,
      caller: { senderType: 'user', source: 'schedule_creator' },
      scheduled: input.scheduled?.(turnId) ?? { verified: false, liveFire: false },
    };
  }
  const record = secretaryInboundFor(input.larkAppId, turnId);
  if (!record) return null;
  const routedIntoRoot = !!input.rootDmChatId && input.chatId === input.rootDmChatId
    && input.crossChatFollowedChatId?.(turnId) === record.chatId;
  if (record.chatId !== input.chatId && !routedIntoRoot) return null;
  return {
    ...base,
    chatId: record.chatId,
    ...(record.deliveryIntent && input.origin?.turnId === turnId ? { deliveryIntent: record.deliveryIntent } : {}),
    ...(record.topicId ? { topicId: record.topicId } : {}),
    ...(record.quote ? { quote: record.quote } : {}),
    caller: {
      ...(record.senderType ? { senderType: record.senderType } : {}),
      ...(record.unionId ? { unionId: record.unionId } : {}),
      ...(record.openId ? { openId: record.openId } : {}),
      ...(record.appId ? { appId: record.appId } : {}),
      // 宿主回合身份里的来源（例如失败回合自动恢复）优先：那不是一次新的真人动作。
      ...(caller?.source ? { source: caller.source } : {}),
    },
  };
}
