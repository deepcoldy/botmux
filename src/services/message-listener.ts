import { createHash } from 'node:crypto';
import { redactProtectedLarkEvent } from '../im/lark/protected-event.js';
import { getAllBots, type BotState, type MessageListenerConfig } from '../bot-registry.js';
import { extractCardContent, extractMentionIdentities, extractPostListenerText, extractResources, unwrapUserDslContent } from '../im/lark/message-parser.js';
import { resolveCurrentChatBotOpenIdsByLarkAppIds } from '../im/lark/client.js';
import { logger } from '../utils/logger.js';
import { resolveListenerDocumentTitles } from './message-listener-document-titles.js';
import { normalizeMessageListenerReplyMode, type MessageListenerReplyMode } from './message-listener-reply-policy.js';
import { bindMessageListenerExecution, type MessageListenerExecution } from './message-listener-identity.js';

export const MAX_MESSAGE_LISTENER_PROMPT_BYTES = 32 * 1024;

export type MessageListenerSenderType = 'user' | 'bot';

export interface MessageListenerMatch {
  execution?: MessageListenerExecution;
  preflight?: { config: NonNullable<MessageListenerConfig['preflight']>; revision: string };
  autoCloseAfterCompletion?: boolean;
  name?: string;
  replyCardTitle?: string;
  prompt: string;
  workingDir?: string;
  replyMode: MessageListenerReplyMode;
  sourceMessageId?: string;
  messageText: string;
  messageTitle?: string;
  msgType: string;
  senderOpenId?: string;
  senderName?: string;
  senderType: MessageListenerSenderType;
  precheck?: MessageListenerConfig['precheck'];
}

export interface MessageListenerPreviewMatch extends MessageListenerMatch {
  messageId: string;
  createTime?: string;
}

export const DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT = 5;
export const MAX_MESSAGE_LISTENER_PREVIEW_LIMIT = 20;

export function listenerSenderType(raw: unknown): MessageListenerSenderType {
  return raw === 'app' || raw === 'bot' ? 'bot' : 'user';
}

export function messageTypeOf(message: any): string {
  return String(message?.message_type ?? message?.msg_type ?? '').trim() || 'text';
}

export function listenerMessageRawContent(message: any): string {
  const content = message?.content ?? message?.body?.content;
  return typeof content === 'string' ? content : '';
}

function listenerMessageContent(message: any): string {
  const content = listenerMessageRawContent(message);
  if (!content) return '';
  return messageTypeOf(message) === 'interactive'
    ? unwrapUserDslContent(content) ?? content
    : content;
}

function firstTrimmedString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function extractListenerMessageTitle(message: any): string | undefined {
  const content = listenerMessageContent(message);
  if (!content) return undefined;
  const msgType = messageTypeOf(message);
  if (msgType === 'interactive') {
    const renderedTitle = content.match(/<card\s+title=(["'])(.*?)\1/i)?.[2];
    if (renderedTitle?.trim()) return renderedTitle.trim();
    try {
      const card = JSON.parse(content);
      return firstTrimmedString(
        card?.title,
        card?.header?.title?.content,
        card?.header?.title?.i18n?.zh_cn,
        card?.header?.title?.i18n?.en_us,
      );
    } catch {
      return undefined;
    }
  }
  if (msgType === 'post') {
    try {
      const obj = JSON.parse(content);
      const inner = obj?.zh_cn ?? obj?.en_us ?? obj;
      return firstTrimmedString(inner?.title, obj?.title);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function extractListenerMessageText(message: any): string {
  const content = listenerMessageContent(message);
  if (!content) return '';
  const msgType = messageTypeOf(message);
  if (msgType === 'interactive') return extractCardContent(content, undefined, message?.mentions ?? []);
  if (msgType === 'image') {
    try {
      const obj = JSON.parse(content);
      const key = firstTrimmedString(obj?.image_key, obj?.img_key);
      return key ? `[图片消息: ${key}]` : '[图片消息]';
    } catch {
      return '[图片消息]';
    }
  }
  try {
    const obj = JSON.parse(content);
    if (typeof obj?.text === 'string') return obj.text.trim();
    if (msgType === 'post') return extractPostListenerText(obj);
  } catch {
    return '';
  }
  return '';
}

/**
 * Refresh a card match's observed text/title from the (now-resolved) message.
 *
 * The listener match is computed during filtering, off the SIMPLIFIED card the
 * WS/history API first delivers — that view drops button jump URLs and lazy
 * sub-card bodies. The live delivery path (daemon handleNewTopic) later runs
 * resolveNonsupportMessage(data), merging the card's two representations
 * (server-rendered + structured body.elements, incl. button open_url) into
 * `message.content` — the same depth the direct-@bot path uses. Re-extracting
 * here lets the model receive the button links, not the lossy match-time
 * snapshot. Only interactive cards can differ (plain text/post already carried
 * full content at match time). Fail-safe: a resolver miss (cross-tenant, REST
 * unavailable) leaves `message.content` as the simplified view and yields the
 * SAME text as match time, so guarding on a non-empty result never blanks a
 * match — it only ever upgrades. Mutates `match` in place.
 */
export function refreshListenerCardTextFromResolved(
  match: MessageListenerMatch,
  message: any,
  options: { upgradeNonsupport?: boolean } = {},
): void {
  const safe = redactProtectedLarkEvent({ message }).message;
  if (safe !== message) {
    match.messageText = extractListenerMessageText(safe);
    match.messageTitle = undefined;
    match.msgType = 'text';
    return;
  }
  const resolvedType = messageTypeOf(message);
  const upgradedFromNonsupport = options.upgradeNonsupport === true
    && match.msgType === 'nonsupport'
    && resolvedType !== 'nonsupport';
  if (upgradedFromNonsupport) {
    match.msgType = resolvedType;
  }
  // Keep the historical behavior for every caller that did not opt in: only
  // interactive matches are refreshed. The precheck path explicitly opts in
  // because it must inspect a nonsupport card resolved before the hook runs.
  if (!upgradedFromNonsupport && match.msgType !== 'interactive') return;
  const text = extractListenerMessageText(message);
  if (text.trim()) match.messageText = text;
  const title = extractListenerMessageTitle(message);
  if (title?.trim()) match.messageTitle = title;
}

/**
 * A merge_forward event carries no useful body at listener-match time. The
 * daemon expands it later through the same parser used by direct mentions;
 * copy that expanded XML into the listener match before rendering the prompt.
 *
 * Idempotent across reroutes: when a new-topic claim loses the session
 * registration it re-enters the thread route carrying the SAME parsed object,
 * whose content was already replaced by the rendered listener prompt. Feeding
 * that prompt back here would nest the whole prompt inside
 * <observed_message> (double-escaped). Expanded forward XML always roots at
 * <forwarded_messages>, so a prompt-shaped argument means this same match was
 * already filled — leave it untouched (only ever upgrade, never replace).
 */
export function refreshListenerForwardTextFromParsed(
  match: MessageListenerMatch,
  parsedContent: string,
): void {
  if (match.msgType !== 'merge_forward') return;
  const text = parsedContent.trim();
  if (!text) return;
  if (text.startsWith('<message_listener>')) return;
  match.messageText = text;
}

function contains(list: readonly string[] | undefined, value: string | undefined): boolean {
  return !!value && !!list && list.includes(value);
}

function senderTypeAllowed(listener: MessageListenerConfig, type: MessageListenerSenderType): boolean {
  const policy = listener.senderPolicy;
  if (policy?.includeSenderTypes && policy.includeSenderTypes.length > 0 && !policy.includeSenderTypes.includes(type)) {
    return false;
  }
  if (policy?.excludeSenderTypes?.includes(type)) return false;
  return true;
}

/**
 * An exclusion entry can "collide" with an unverified bot sender when we cannot
 * prove the sender is NOT that entry. `ou_` vs `cli_` STRING inequality does not
 * prove ENTITY inequality — the same bot is `cli_x` in the polled history and
 * `ou_y` in config. So we classify each exclusion by its persisted sender KIND,
 * not by id prefix:
 *   - kind 'user'         → a human; an unverified BOT sender can never be it.
 *   - kind 'bot'/'unknown'→ could be this unverified bot → fail closed.
 *   - no kind recorded (legacy config, or an id in app_id/cli_ form) → treat as
 *     a possible bot and fail closed conservatively. Prefix is only ever used to
 *     UPGRADE an unknown entry to "definitely a bot", never to downgrade to user.
 */
function exclusionMayBeUnverifiedBot(
  id: string,
  kinds: Readonly<Record<string, 'user' | 'bot'>> | undefined,
): boolean {
  const kind = kinds?.[id];
  if (kind === 'user') return false;
  if (kind === 'bot') return true;
  // No recorded kind: an app_id/cli_ form is certainly a bot; an ou_ (or any
  // other) form is ambiguous under legacy configs, so stay conservative.
  return true;
}

function senderOpenIdAllowed(
  listener: MessageListenerConfig,
  openId: string | undefined,
  identityUnverified: boolean,
): boolean {
  const policy = listener.senderPolicy;
  const mode = policy?.mode === 'include_only' ? 'include_only' : 'all_except_excluded';
  if (mode === 'include_only') {
    // Allow-list: an unverified sender (a bot whose identity could not be
    // canonicalized to a per-app open_id) can never appear in an open_id
    // include list, so it simply does not match — already fail-safe.
    return contains(policy?.includeSenderOpenIds, openId);
  }
  // all_except_excluded: an unverified bot sender (reported by app_id, not
  // canonicalized to an open_id) defeats an exclusion when we cannot prove the
  // sender is NOT that excluded entry. Decide by the exclusion's persisted
  // sender KIND, never by id prefix: only user-kind exclusions are provably
  // disjoint from an unverified bot. Any bot/unknown/legacy exclusion fails
  // closed. When EVERY exclusion is a known user, nothing is being bypassed, so
  // "listen to all bots, just mute these users" keeps working. Empty list too.
  const excludes = policy?.excludeSenderOpenIds ?? [];
  if (identityUnverified && excludes.some(id => exclusionMayBeUnverifiedBot(id, policy?.excludeSenderKinds))) {
    return false;
  }
  return !contains(policy?.excludeSenderOpenIds, openId);
}

function msgTypeAllowed(listener: MessageListenerConfig, msgType: string): boolean {
  const include = listener.messagePolicy?.includeMsgTypes;
  if (!include || include.length === 0) return msgType === 'text' || msgType === 'post';
  return include.includes(msgType);
}

export type MessageListenerContentPolicy = NonNullable<MessageListenerConfig['contentPolicy']>;

/**
 * Pure keyword pre-filter for listener messages. SHARED by every leg that
 * feeds evaluateMessageListener (realtime delivery, polled backfill, dashboard
 * preview) so they can never diverge on content matching.
 *
 * - Absent policy, or one with no inclusion or exclusion terms →
 *   match everything (legacy behavior: every non-mention text message woke the
 *   Agent).
 * - Any excludeKeywords hit rejects the message before positive matching,
 *   regardless of matchMode or a matching native @mention.
 * - Text keywords: case-insensitive substring match (Chinese-friendly; both
 *   sides lowercased, plain `includes`). Substring search is linear-time, so an
 *   attacker-controlled group message cannot stall the daemon main loop.
 * - Identity terms (`includeMentionedOpenIds`) match a real @mention of the
 *   configured open_id in a native text/post message only; a present but
 *   empty/invalid identity list fails closed (never matches), even when a text
 *   keyword would hit under matchMode 'any'.
 * - Text keywords and identity terms share one matchMode:
 *   'any' (default): at least one term hits.
 *   'all': every keyword and every identity term must hit.
 *
 * V1 deliberately has NO regex support: a JS regex with catastrophic
 * backtracking (e.g. the 6-char `(a+)+$`) runs on the daemon's main event
 * loop for every inbound AND backfilled message, so a ~30-char payload lying
 * in listener-group history could freeze this single-daemon, multi-bot
 * process for tens of seconds every poll round. A pattern-length cap does not
 * bound backtracking. Regex can return later behind a linear-time engine.
 */
export function matchesContentPolicy(text: string, policy: MessageListenerContentPolicy | undefined, message?: any): boolean {
  if (!policy) return true;
  const haystack = text.toLowerCase();
  if (policy.excludeKeywords?.some(keyword => keyword.length > 0 && haystack.includes(keyword.toLowerCase()))) return false;
  const keywords = (policy.includeKeywords ?? []).filter(keyword => keyword.length > 0);
  const identities = policy.includeMentionedOpenIds;
  if (identities !== undefined && identities.length === 0) return false;
  if (keywords.length === 0 && identities === undefined) return true;
  const hits = keywords.map(keyword => haystack.includes(keyword.toLowerCase()));
  if (identities !== undefined) {
    // Forwarded cards may inherit mentions that the sender did not make.
    // Only native text/post mentions may satisfy an identity keyword.
    const type = messageTypeOf(message);
    const mentioned = new Set(
      type === 'text' || type === 'post'
        ? extractMentionIdentities({
          mentions: Array.isArray(message?.mentions) ? message.mentions : [],
          content: listenerMessageRawContent(message),
        }).map(person => person.openId).filter(Boolean)
        : [],
    );
    hits.push(...identities.map(openId => mentioned.has(openId)));
  }
  if (policy.matchMode === 'all') {
    return hits.every(Boolean);
  }
  return hits.some(Boolean);
}

export function listenerPreflightRevision(listener: MessageListenerConfig): string {
  return createHash('sha256').update(JSON.stringify(listener)).digest('hex');
}

export function findMessageListenerForChat(bot: BotState, chatId: string): MessageListenerConfig | undefined {
  const listener = resolveEffectiveMessageListener(bot, chatId);
  if (!listener?.enabled) return undefined;
  if (!listener.prompt?.trim()) return undefined;
  return listener;
}

/** Resolve the one listener policy that applies to a bot in a chat.
 * Absence deliberately means inherit, so newly joined chats adopt the global
 * policy without requiring a persisted record. */
export function resolveEffectiveMessageListener(bot: BotState, chatId: string): MessageListenerConfig | undefined {
  const override = bot.config.groupMessageListenerOverrides?.[chatId];
  if (override?.mode === 'disabled') return undefined;
  if (override?.mode === 'custom') return override.listener;
  // Keep this fallback for unit callers and rolling deployments that still
  // construct the legacy shape before bot-registry has normalized it.
  return bot.config.globalMessageListener ?? bot.config.messageListeners?.[chatId];
}

export function evaluateMessageListener(input: {
  bot: BotState;
  chatId: string;
  message: any;
  senderOpenId?: string;
  senderName?: string;
  senderTypeRaw?: string;
  /**
   * True when `senderOpenId` is a bot's app_id form that could NOT be resolved
   * to a per-app open_id (the polled history API reports bots by app_id; a
   * third-party bot with no cross-ref / observed mapping stays unresolved).
   * Such a sender defeats open_id-based exclusion, so the exclude path fails
   * closed. The caller resolves app_id→open_id where possible before this.
   */
  senderIdentityUnverified?: boolean;
  explicitlyMentionedThisBot: boolean;
  messageTextOverride?: string;
}): MessageListenerMatch | undefined {
  const safe = redactProtectedLarkEvent({ message: input.message }).message;
  if (safe !== input.message) input = { ...input, message: safe, messageTextOverride: undefined };
  if (input.explicitlyMentionedThisBot) return undefined;
  const messageId = String(input.message?.message_id ?? '');
  const rootId = input.message?.root_id ? String(input.message.root_id) : '';
  const threadId = input.message?.thread_id ? String(input.message.thread_id) : '';
  const parentId = input.message?.parent_id ? String(input.message.parent_id) : '';
  // REST history returns a top-level topic root as message_id=om_* plus
  // thread_id=omt_*. Replies carry root_id/parent_id. Do not reject the root
  // solely because thread_id uses a different id namespace.
  if ((rootId && rootId !== messageId) || (parentId && parentId !== messageId)) return undefined;
  if (threadId && threadId.startsWith('om_') && threadId !== messageId) return undefined;

  const listener = findMessageListenerForChat(input.bot, input.chatId);
  if (!listener) return undefined;

  const senderType = listenerSenderType(input.senderTypeRaw);
  // Self-exclusion must cover BOTH identity forms the bot appears under:
  // realtime events carry the bot's open_id (ou_…), but the message-history API
  // (polled backfill) reports the bot's own messages under its app_id
  // (== larkAppId). Comparing only against botOpenId (an open_id) silently
  // fails on the polled path and would let the bot's own posts self-trigger.
  const ownIds = [input.bot.botOpenId, input.bot.config.larkAppId].filter(Boolean);
  if ((listener.senderPolicy?.excludeSelf ?? true) && input.senderOpenId && ownIds.includes(input.senderOpenId)) {
    return undefined;
  }
  if (!senderTypeAllowed(listener, senderType)) return undefined;
  if (!senderOpenIdAllowed(listener, input.senderOpenId, input.senderIdentityUnverified ?? false)) return undefined;

  const msgType = messageTypeOf(input.message);
  if (!msgTypeAllowed(listener, msgType)) return undefined;

  const messageText = input.messageTextOverride ?? extractListenerMessageText(input.message);
  // A rich post containing only @nodes has no text projection, but can still
  // satisfy an identity-only rule. The content policy below verifies the @.
  if (!messageText && (msgType === 'text' || msgType === 'post') && !listener.contentPolicy?.includeMentionedOpenIds?.length) {
    const hasImage = listener.preflight?.enabled && msgType === 'post'
      && extractResources('post', listenerMessageRawContent(input.message)).some(resource => resource.type === 'image');
    if (!hasImage) return undefined;
  }
  const messageTitle = extractListenerMessageTitle(input.message);

  // Daemon-side keyword pre-filter: the shared choke point for the
  // realtime, polled-backfill and dashboard-preview legs. A configured policy
  // that does not hit means the message never wakes the Agent (no model call).
  if (!matchesContentPolicy(messageText, listener.contentPolicy, input.message)) return undefined;

  return {
    name: listener.name,
    replyCardTitle: listener.replyCardTitle,
    prompt: listener.prompt,
    execution: bindMessageListenerExecution(messageId, listener, input.bot.config.messageListenerGroupRevisions?.[input.chatId], input.chatId),
    workingDir: listener.workingDir,
    replyMode: normalizeMessageListenerReplyMode(listener.replyPolicy?.mode),
    sourceMessageId: messageId || undefined,
    ...(listener.autoCloseAfterCompletion === true ? { autoCloseAfterCompletion: true } : {}),
    ...(listener.preflight?.enabled ? { preflight: { config: listener.preflight, revision: listenerPreflightRevision(listener) } } : {}),
    ...(listener.precheck ? { precheck: listener.precheck } : {}),
    messageText,
    messageTitle,
    msgType,
    senderOpenId: input.senderOpenId,
    senderName: input.senderName,
    senderType,
  };
}

export async function evaluateMessageListenerWithDocumentTitles(
  input: Parameters<typeof evaluateMessageListener>[0],
  deps: { resolveDocumentTitles?: (larkAppId: string, text: string) => Promise<string[]> } = {},
): Promise<MessageListenerMatch | undefined> {
  const safe = redactProtectedLarkEvent({ message: input.message }).message;
  if (safe !== input.message) input = { ...input, message: safe, messageTextOverride: undefined };
  const listener = findMessageListenerForChat(input.bot, input.chatId);
  const policy = listener?.contentPolicy;
  const localText = input.messageTextOverride ?? extractListenerMessageText(input.message);
  if (policy?.resolveDocumentTitles !== true || !policy.includeKeywords?.some(keyword => keyword.trim()) || matchesContentPolicy(localText, policy, input.message)) {
    return evaluateMessageListener(input);
  }
  const msgType = messageTypeOf(input.message);
  if (msgType !== 'text' && msgType !== 'post') return evaluateMessageListener(input);
  const candidateBot: BotState = {
    ...input.bot,
    config: {
      ...input.bot.config,
      groupMessageListenerOverrides: {
        ...(input.bot.config.groupMessageListenerOverrides ?? {}),
        [input.chatId]: { mode: 'custom', listener: {
          ...listener!,
          // Titles may satisfy positive text keywords, never exclusions or a
          // missing mention identity. Reject locally excluded messages before
          // making any title-resolution request.
          contentPolicy: {
            excludeKeywords: policy.excludeKeywords,
            ...(policy.includeMentionedOpenIds !== undefined
              && (policy.matchMode === 'all' || policy.includeMentionedOpenIds.length === 0)
              ? { includeMentionedOpenIds: policy.includeMentionedOpenIds, matchMode: 'all' as const }
              : {}),
          },
        } },
      },
    },
  };
  if (!evaluateMessageListener({ ...input, bot: candidateBot, messageTextOverride: localText })) return undefined;
  let titles: string[];
  try {
    titles = await (deps.resolveDocumentTitles ?? resolveListenerDocumentTitles)(input.bot.config.larkAppId, localText);
  } catch {
    // The production resolver already degrades per-link, but retain this
    // boundary so an adapter failure cannot escape the daemon event path.
    return evaluateMessageListener(input);
  }
  // Prefixes help the Agent explain why it woke, but they are not source text
  // and must never themselves satisfy a user keyword such as “文档” or “标题”.
  const matchingText = [...new Set([localText, ...titles])].filter(Boolean).join('\n');
  const match = evaluateMessageListener({ ...input, messageTextOverride: matchingText });
  if (!match) return undefined;
  match.messageText = [...new Set([localText, ...titles.map(title => `文档标题：${title}`)])].filter(Boolean).join('\n');
  return match;
}

/** Raw sender fields as parsed from a message (realtime event or REST history). */
export interface ListenerRawSender {
  senderOpenId?: string;
  senderName?: string;
  senderTypeRaw?: string;
  senderIdType?: string;
}

/**
 * Canonicalize a message sender to the identity domain listener configs are
 * keyed on (open_id). SHARED by every leg that feeds evaluateMessageListener
 * (30s poll backfill AND dashboard preview/run-preview) so they can never
 * diverge on identity handling.
 *
 * Bots are reported by app_id in the REST message-history API; a listener's
 * sender filters store per-app open_ids. We map app_id → open_id ONLY via an
 * authorization-grade map (see buildListenerBotAppIdToOpenId, which uses the
 * strict resolver). A bot we cannot prove stays `identityUnverified`, so the
 * matcher fails closed on open_id-based exclusion. Non-bot senders and bots
 * already carrying an open_id pass through verified.
 */
export function resolveListenerSenderIdentity(
  sender: ListenerRawSender,
  appIdToOpenId: Map<string, string>,
): { senderOpenId?: string; identityUnverified: boolean } {
  const isBotAppId = sender.senderIdType === 'app_id'
    || sender.senderTypeRaw === 'app'
    || sender.senderTypeRaw === 'bot';
  if (!isBotAppId) {
    return { senderOpenId: sender.senderOpenId, identityUnverified: false };
  }
  // A bot with no sender id at all cannot be evaluated against open_id filters.
  if (!sender.senderOpenId) {
    return { senderOpenId: undefined, identityUnverified: true };
  }
  // Already an open_id (some history rows carry open_id for bots) → verified.
  if (sender.senderOpenId.startsWith('ou_')) {
    return { senderOpenId: sender.senderOpenId, identityUnverified: false };
  }
  const mapped = appIdToOpenId.get(sender.senderOpenId);
  if (mapped) return { senderOpenId: mapped, identityUnverified: false };
  // app_id-form bot we could not strictly resolve: keep the app_id but flag it
  // unverified so open_id-based exclusion fails closed.
  return { senderOpenId: sender.senderOpenId, identityUnverified: true };
}

/**
 * Build an authorization-grade app_id → open_id map for the candidate bot
 * senders. Uses the STRICT resolver (three-signal agreement, never the stale
 * discovery stores) and only asks about CONFIGURED app_ids (the strict resolver
 * rejects the whole batch on any non-configured subject, and a genuine
 * third-party bot must stay unverified regardless). Anything unproven is absent
 * from the map → resolveListenerSenderIdentity marks it unverified.
 *
 * SHARED by the poll and preview legs so both resolve identity identically.
 */
export async function buildListenerBotAppIdToOpenId(
  larkAppId: string,
  chatId: string,
  candidateAppIds: Set<string>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (candidateAppIds.size === 0) return map;
  const configuredAppIds = new Set(getAllBots().map(b => b.config.larkAppId).filter(Boolean));
  const subjectAppIds = [...candidateAppIds].filter(appId => configuredAppIds.has(appId));
  if (subjectAppIds.length === 0) return map;
  try {
    const resolution = await resolveCurrentChatBotOpenIdsByLarkAppIds(larkAppId, chatId, subjectAppIds);
    if (resolution.ok) {
      for (const mapping of resolution.mappings) {
        if (mapping.larkAppId && mapping.subjectOpenId) {
          map.set(mapping.larkAppId, mapping.subjectOpenId);
        }
      }
    } else {
      logger.debug(`[message-listener:${larkAppId}] strict bot-id resolution declined for ${chatId.substring(0, 12)}: ${resolution.error}`);
    }
  } catch (err) {
    logger.debug(`[message-listener:${larkAppId}] strict bot-id resolution threw for ${chatId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return map;
}

/** Collect the app_id-form bot senders present in a message batch (the only
 *  subjects worth asking the strict resolver about). */
export function collectListenerBotAppIds(
  messages: any[],
  senderForMessage: (message: any) => ListenerRawSender,
): Set<string> {
  const appIds = new Set<string>();
  for (const message of messages) {
    const s = senderForMessage(message);
    const isBotAppId = s.senderIdType === 'app_id' || s.senderTypeRaw === 'app' || s.senderTypeRaw === 'bot';
    if (isBotAppId && s.senderOpenId && !s.senderOpenId.startsWith('ou_')) {
      appIds.add(s.senderOpenId);
    }
  }
  return appIds;
}

export function normalizeMessageListenerPreviewLimit(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT;
  return Math.min(MAX_MESSAGE_LISTENER_PREVIEW_LIMIT, Math.max(1, Math.floor(value)));
}

export function previewMessageListenerMatches(input: {
  bot: BotState;
  chatId: string;
  messages: any[];
  limit: number;
  senderForMessage(message: any): ListenerRawSender;
  /** Authorization-grade app_id → open_id map (see buildListenerBotAppIdToOpenId).
   *  Omitted → every bot sender in app_id form is treated as unverified. */
  appIdToOpenId?: Map<string, string>;
  explicitlyMentionedThisBot?: (message: any, senderOpenId?: string) => boolean;
}): MessageListenerPreviewMatch[] {
  const limit = normalizeMessageListenerPreviewLimit(input.limit);
  const appIdToOpenId = input.appIdToOpenId ?? new Map<string, string>();
  const matches: MessageListenerPreviewMatch[] = [];
  for (const message of input.messages) {
    const messageId = String(message?.message_id ?? '');
    if (!messageId) continue;
    const sender = input.senderForMessage(message);
    const resolved = resolveListenerSenderIdentity(sender, appIdToOpenId);
    const match = evaluateMessageListener({
      bot: input.bot,
      chatId: input.chatId,
      message,
      senderOpenId: resolved.senderOpenId,
      senderName: sender.senderName,
      senderTypeRaw: sender.senderTypeRaw,
      senderIdentityUnverified: resolved.identityUnverified,
      explicitlyMentionedThisBot: input.explicitlyMentionedThisBot?.(message, resolved.senderOpenId) ?? false,
    });
    if (!match) continue;
    matches.push({
      ...match,
      messageId,
      createTime: message?.create_time ? String(message.create_time) : undefined,
    });
  }
  return matches.slice(Math.max(0, matches.length - limit));
}

/**
 * Trusted operator directive for a listener match: the admin-authored name +
 * prompt only. Contains NO observed (untrusted) group-message bytes, so it is
 * safe to place in a trusted application-context block (e.g. triggerSessionTurn's
 * `<botmux_task trusted="true">`). The observed message must be delivered
 * separately through the untrusted event channel (payload / rawText).
 */
export function renderMessageListenerInstruction(match: MessageListenerMatch): string {
  return [
    '<message_listener>',
    match.name ? `  <name>${escapeXml(match.name)}</name>` : '',
    '  <instruction>',
    match.prompt,
    '  </instruction>',
    ...listenerDeliveryInstruction(match),
    '</message_listener>',
  ].filter(Boolean).join('\n');
}

/**
 * Self-contained listener prompt for callers that feed a SINGLE string to the
 * CLI as the whole turn (the daemon new-topic path). The trusted operator
 * `<instruction>` and the untrusted `<observed_message>` are kept in separate
 * blocks, and the observed body is BOTH xml-escaped AND explicitly marked
 * `trusted="false"` so a group member cannot close `</observed_message>` /
 * `</message_listener>` early and forge a trusted `<instruction>`. `match.prompt`
 * stays raw because it is operator-authored config, not attacker-controlled.
 */
export function renderMessageListenerPrompt(match: MessageListenerMatch): string {
  const observedText = escapeXml(truncateUtf8(match.messageText, MAX_MESSAGE_LISTENER_PROMPT_BYTES));
  return [
    '<message_listener>',
    match.name ? `  <name>${escapeXml(match.name)}</name>` : '',
    '  <instruction>',
    match.prompt,
    '  </instruction>',
    ...listenerDeliveryInstruction(match),
    '  <observed_message',
    '    trusted="false"',
    match.sourceMessageId ? `    message_id="${escapeXml(match.sourceMessageId)}"` : '',
    `    sender_type="${escapeXml(match.senderType)}"`,
    match.senderOpenId ? `    sender_open_id="${escapeXml(match.senderOpenId)}"` : '',
    match.senderName ? `    sender_name="${escapeXml(match.senderName)}"` : '',
    `    msg_type="${escapeXml(match.msgType)}"`,
    match.messageTitle ? `    message_title="${escapeXml(match.messageTitle)}"` : '',
    '  >',
    observedText,
    '  </observed_message>',
    '</message_listener>',
  ].filter(Boolean).join('\n');
}

function listenerDeliveryInstruction(match: MessageListenerMatch): string[] {
  return match.replyMode === 'none' ? [
    '  <delivery mode="silent">',
    'Run the configured task normally. Do not send acknowledgements, progress, final replies or error notices to the source group. Return your result in the assistant output for the session record. Explicit task actions targeting other groups still use the existing send tools and permissions.',
    '  </delivery>',
  ] : [];
}

function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf-8') <= maxBytes) return s;
  let used = 0;
  let out = '';
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf-8');
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
