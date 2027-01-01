import { getBot, type BotConfig, type GroupMessageListenerOverride, type MessageListenerConfig } from '../bot-registry.js';
import { rmwBotEntry } from './config-store.js';
import { normalizeListenerContentPolicy } from './message-listener-content-policy.js';
import { listenerPreflightProblem, normalizeListenerPreflight, supportsListenerPreflight } from './message-listener-preflight-config.js';
import { normalizeMessageListenerReplyMode } from './message-listener-reply-policy.js';
import { normalizeMessageListenerPrecheck } from './precheck-runner.js';
import { randomUUID } from 'node:crypto';
import { normalizeMessageListenerCreator, normalizeMessageListenerGroupRevisions, type MessageListenerCreator } from './message-listener-identity.js';

export type MessageListenerUpdate = {
  enabled: boolean;
  autoCloseAfterCompletion?: boolean;
  name?: string;
  replyCardTitle?: string;
  workingDir?: string;
  prompt: string;
  senderPolicy?: MessageListenerConfig['senderPolicy'];
  messagePolicy?: MessageListenerConfig['messagePolicy'];
  contentPolicy?: MessageListenerConfig['contentPolicy'];
  preflight?: MessageListenerConfig['preflight'];
  replyPolicy?: MessageListenerConfig['replyPolicy'];
};

/**
 * Detect whether an untrusted external request (Dashboard / IPC) attempts to
 * set, modify, or clear `precheck`. Executable precheck commands are trusted
 * local-config-only (`bots.json`) so Dashboard managers cannot obtain host
 * command execution.
 */
export function hasUntrustedPrecheckField(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, 'precheck')) return true;
  const nested = obj.listener;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return Object.prototype.hasOwnProperty.call(nested, 'precheck');
  }
  return false;
}

function stringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map(value => typeof value === 'string' ? value.trim() : '')
    .filter(Boolean);
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function senderTypes(raw: unknown): Array<'user' | 'bot'> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map(value => value === 'app' ? 'bot' : value)
    .filter((value): value is 'user' | 'bot' => value === 'user' || value === 'bot');
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function senderKinds(
  raw: unknown,
  excludeSenderOpenIds: string[] | undefined,
): Record<string, 'user' | 'bot'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const allowed = excludeSenderOpenIds ? new Set(excludeSenderOpenIds) : undefined;
  const out: Record<string, 'user' | 'bot'> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || (allowed && !allowed.has(key))) continue;
    if (value === 'user' || value === 'bot') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeMessageListenerUpdate(raw: unknown): MessageListenerUpdate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const enabled = entry.enabled === true;
  const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
  const replyCardTitle = typeof entry.replyCardTitle === 'string' && entry.replyCardTitle.trim()
    ? entry.replyCardTitle.trim()
    : undefined;
  const workingDir = typeof entry.workingDir === 'string' && entry.workingDir.trim() ? entry.workingDir.trim() : undefined;

  const rawSender = entry.senderPolicy && typeof entry.senderPolicy === 'object' && !Array.isArray(entry.senderPolicy)
    ? entry.senderPolicy as Record<string, unknown>
    : {};
  const senderPolicy: MessageListenerConfig['senderPolicy'] = {};
  const mode = rawSender.mode === 'include_only' ? 'include_only' : 'all_except_excluded';
  const includeSenderOpenIds = stringList(rawSender.includeSenderOpenIds);
  const excludeSenderOpenIds = stringList(rawSender.excludeSenderOpenIds);
  const excludeSenderKinds = senderKinds(rawSender.excludeSenderKinds, excludeSenderOpenIds);
  const includeSenderTypes = senderTypes(rawSender.includeSenderTypes);
  const excludeSenderTypes = senderTypes(rawSender.excludeSenderTypes);
  if (mode !== 'all_except_excluded') senderPolicy.mode = mode;
  if (includeSenderOpenIds) senderPolicy.includeSenderOpenIds = includeSenderOpenIds;
  if (excludeSenderOpenIds) senderPolicy.excludeSenderOpenIds = excludeSenderOpenIds;
  if (excludeSenderKinds) senderPolicy.excludeSenderKinds = excludeSenderKinds;
  if (includeSenderTypes) senderPolicy.includeSenderTypes = includeSenderTypes;
  if (excludeSenderTypes) senderPolicy.excludeSenderTypes = excludeSenderTypes;
  if (rawSender.excludeSelf === false) senderPolicy.excludeSelf = false;

  const rawMessage = entry.messagePolicy && typeof entry.messagePolicy === 'object' && !Array.isArray(entry.messagePolicy)
    ? entry.messagePolicy as Record<string, unknown>
    : {};
  const messagePolicy: MessageListenerConfig['messagePolicy'] = { scope: 'top_level' };
  const includeMsgTypes = stringList(rawMessage.includeMsgTypes);
  if (includeMsgTypes) messagePolicy.includeMsgTypes = includeMsgTypes;

  const rawContent = entry.contentPolicy && typeof entry.contentPolicy === 'object' && !Array.isArray(entry.contentPolicy)
    ? entry.contentPolicy as Record<string, unknown>
    : undefined;
  const contentPolicy = normalizeListenerContentPolicy(rawContent);
  const preflight = normalizeListenerPreflight(entry.preflight);
  const rawReply = entry.replyPolicy && typeof entry.replyPolicy === 'object' && !Array.isArray(entry.replyPolicy)
    ? entry.replyPolicy as Record<string, unknown>
    : {};

  return {
    enabled,
    ...(entry.autoCloseAfterCompletion === true ? { autoCloseAfterCompletion: true } : {}),
    ...(name ? { name } : {}),
    ...(replyCardTitle ? { replyCardTitle } : {}),
    ...(workingDir ? { workingDir } : {}),
    prompt,
    ...(Object.keys(senderPolicy).length > 0 ? { senderPolicy } : {}),
    messagePolicy,
    ...(contentPolicy ? { contentPolicy } : {}),
    ...(preflight ? { preflight } : {}),
    replyPolicy: { mode: normalizeMessageListenerReplyMode(rawReply.mode), sessionMode: 'per_message' },
  };
}

export function validateMessageListenerUpdate(update: MessageListenerUpdate | undefined): { ok: true } | { ok: false; reason: string } {
  if (!update) return { ok: false, reason: 'invalid_listener' };
  const preflightProblem = listenerPreflightProblem(update.preflight);
  if (preflightProblem) return { ok: false, reason: preflightProblem };
  if (!update.enabled) return { ok: true };
  if (!update.prompt.trim()) return { ok: false, reason: 'prompt_required' };
  if (update.contentPolicy?.includeMentionedOpenIds !== undefined && update.contentPolicy.includeMentionedOpenIds.length === 0) {
    return { ok: false, reason: 'keyword_identity_required' };
  }
  const mode = update.senderPolicy?.mode === 'include_only' ? 'include_only' : 'all_except_excluded';
  if (mode === 'include_only' && (update.senderPolicy?.includeSenderOpenIds?.length ?? 0) === 0) {
    return { ok: false, reason: 'sender_required' };
  }
  return { ok: true };
}

export function getMessageListenerConfig(larkAppId: string, chatId: string): MessageListenerConfig | null {
  try {
    const override = getBot(larkAppId).config.groupMessageListenerOverrides?.[chatId];
    return override?.mode === 'custom' ? override.listener : null;
  } catch {
    return null;
  }
}

/** Project a custom listener from a request-scoped Bot snapshot. */
export function getMessageListenerConfigFromConfig(
  config: Pick<BotConfig, 'groupMessageListenerOverrides'> | undefined,
  chatId: string,
): MessageListenerConfig | null {
  try {
    const override = config?.groupMessageListenerOverrides?.[chatId];
    return override?.mode === 'custom' ? override.listener : null;
  } catch {
    return null;
  }
}

export type GroupMessageListenerMode = 'inherit' | 'disabled' | 'custom';

export function getGlobalMessageListenerConfig(larkAppId: string): MessageListenerConfig | null {
  try { return getBot(larkAppId).config.globalMessageListener ?? null; } catch { return null; }
}

export function getGroupMessageListenerOverride(larkAppId: string, chatId: string): GroupMessageListenerOverride | null {
  try { return getBot(larkAppId).config.groupMessageListenerOverrides?.[chatId] ?? null; } catch { return null; }
}

export function getGroupMessageListenerMode(larkAppId: string, chatId: string): GroupMessageListenerMode {
  return getGroupMessageListenerOverride(larkAppId, chatId)?.mode ?? 'inherit';
}

/**
 * Build the persisted config for a listener update.
 *
 * A DISABLED listener is a valid *draft*: it is persisted with `enabled:false`
 * so the operator can turn it on later without retyping. Runtime is unaffected:
 * findMessageListenerForChat and enabledMessageListenerChatIds both require
 * `enabled===true` and a prompt, so an off draft never matches messages.
 */
export function buildMessageListenerConfig(patch: MessageListenerUpdate): MessageListenerConfig {
  return {
    enabled: patch.enabled,
    ...(patch.autoCloseAfterCompletion === true ? { autoCloseAfterCompletion: true } : {}),
    ...(patch.name ? { name: patch.name } : {}),
    ...(patch.replyCardTitle ? { replyCardTitle: patch.replyCardTitle } : {}),
    ...(patch.workingDir ? { workingDir: patch.workingDir } : {}),
    prompt: patch.prompt,
    ...(patch.senderPolicy && Object.keys(patch.senderPolicy).length > 0 ? { senderPolicy: patch.senderPolicy } : {}),
    ...(patch.messagePolicy ? { messagePolicy: { ...patch.messagePolicy, scope: 'top_level' } } : { messagePolicy: { scope: 'top_level' } }),
    ...(patch.contentPolicy ? { contentPolicy: patch.contentPolicy } : {}),
    ...(patch.preflight ? { preflight: patch.preflight } : {}),
    replyPolicy: { mode: normalizeMessageListenerReplyMode(patch.replyPolicy?.mode), sessionMode: 'per_message' },
  };
}

/**
 * Like buildMessageListenerConfig, but `null` (→ delete the entry) for a
 * disabled update with a BLANK prompt. The legacy per-chat endpoints
 * (`PUT`/`DELETE /api/message-listeners/:chatId`) carry no mode, so that update
 * is how they clear a group's rule; DELETE sends exactly `{enabled:false,
 * prompt:''}`. Enabled updates always carry a prompt
 * (validateMessageListenerUpdate guarantees it), so they always build a config.
 */
export function messageListenerConfigFromUpdate(patch: MessageListenerUpdate): MessageListenerConfig | null {
  return patch.prompt.trim() ? buildMessageListenerConfig(patch) : null;
}

/** Legacy per-chat save: a disabled update with a blank prompt clears the rule. */
export async function updateMessageListenerConfig(
  larkAppId: string,
  chatId: string,
  patch: MessageListenerUpdate,
  creator?: MessageListenerCreator,
): Promise<{ ok: true; listener: MessageListenerConfig | null } | { ok: false; reason: string }> {
  const validation = validateMessageListenerUpdate(patch);
  if (!validation.ok) return { ok: false, reason: validation.reason };
  return writeCustomGroupMessageListener(larkAppId, chatId, messageListenerConfigFromUpdate(patch), creator);
}

/**
 * Save a group's custom rule from the group page, where the mode is explicit
 * (`mode:'inherit'` is the clear). The rule is always kept, even switched off
 * with no prompt yet: that is how a group stops following the global rule.
 */
export async function saveCustomGroupMessageListener(
  larkAppId: string,
  chatId: string,
  patch: MessageListenerUpdate,
  creator?: MessageListenerCreator,
): Promise<{ ok: true; listener: MessageListenerConfig | null } | { ok: false; reason: string }> {
  const validation = validateMessageListenerUpdate(patch);
  if (!validation.ok) return { ok: false, reason: validation.reason };
  return writeCustomGroupMessageListener(larkAppId, chatId, buildMessageListenerConfig(patch), creator);
}

/** The original creator survives edits; inherited rules become a new custom task. */
function stampListenerIdentity(larkAppId: string, listener: MessageListenerConfig | null,
  previous: unknown, creatingPerson?: MessageListenerCreator): MessageListenerConfig | null {
  if (!listener) return null;
  const original = normalizeMessageListenerCreator((previous as MessageListenerConfig | undefined)?.creator);
  const candidate = original ?? normalizeMessageListenerCreator(creatingPerson);
  const creator = candidate?.larkAppId === larkAppId ? candidate : undefined;
  return { ...listener, executionRevision: randomUUID(), ...(creator ? { creator } : {}) };
}

/** Persist `normalized` as the group's custom rule, or delete the group's entry when `null`. */
async function writeCustomGroupMessageListener(
  larkAppId: string,
  chatId: string,
  normalized: MessageListenerConfig | null,
  creator?: MessageListenerCreator,
): Promise<{ ok: true; listener: MessageListenerConfig | null } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }

  if (normalized?.preflight?.enabled && !supportsListenerPreflight(bot.config)) {
    return { ok: false, reason: 'preflight_codex_required' };
  }

  const groupRevision = randomUUID();

  const result = await rmwBotEntry<MessageListenerConfig | null>(larkAppId, (entry) => {
    entry.messageListenerGroupRevisions = { ...normalizeMessageListenerGroupRevisions(entry.messageListenerGroupRevisions),
      [chatId]: groupRevision };
    if (!entry.groupMessageListenerOverrides || typeof entry.groupMessageListenerOverrides !== 'object' || Array.isArray(entry.groupMessageListenerOverrides)) {
      entry.groupMessageListenerOverrides = {};
    }
    const existingOverride = entry.groupMessageListenerOverrides[chatId];
    const legacyListener = entry.messageListeners && typeof entry.messageListeners === 'object' && !Array.isArray(entry.messageListeners)
      ? entry.messageListeners[chatId]
      : undefined;
    const existingCustomPrecheck = existingOverride && typeof existingOverride === 'object' && existingOverride.mode === 'custom'
      ? existingOverride.listener?.precheck
      : legacyListener?.precheck;
    // A group that previously inherited the global rule has no chat-specific
    // source. Switching it to custom seeds the editor from that global rule, so
    // carry the local-only hook over once. Existing custom rules and disabled
    // overrides keep their own absence/presence semantics.
    const inheritedGlobalPrecheck = !existingOverride && !legacyListener
      ? entry.globalMessageListener?.precheck
      : undefined;
    const existingPrecheck = normalizeMessageListenerPrecheck(
      existingCustomPrecheck ?? inheritedGlobalPrecheck,
    );
    const configured = normalized
      ? (existingPrecheck ? { ...normalized, precheck: existingPrecheck } : normalized)
      : null;
    const previous = existingOverride?.mode === 'custom' ? existingOverride.listener : legacyListener;
    const effective = stampListenerIdentity(larkAppId, configured, previous, creator);

    if (effective) entry.groupMessageListenerOverrides[chatId] = { mode: 'custom', listener: effective };
    else delete entry.groupMessageListenerOverrides[chatId];
    if (Object.keys(entry.groupMessageListenerOverrides).length === 0) delete entry.groupMessageListenerOverrides;
    // Compatibility shadow for the legacy Roles-page endpoint and downgrade
    // readers. New runtime resolution always prefers group overrides.
    if (effective) {
      if (!entry.messageListeners || typeof entry.messageListeners !== 'object' || Array.isArray(entry.messageListeners)) entry.messageListeners = {};
      entry.messageListeners[chatId] = effective;
    } else if (entry.messageListeners && typeof entry.messageListeners === 'object') {
      delete entry.messageListeners[chatId];
      if (Object.keys(entry.messageListeners).length === 0) delete entry.messageListeners;
    }
    return { write: true, result: effective };
  });
  if (!result.ok) return { ok: false, reason: result.reason };

  const persisted = result.result;
  bot.config.messageListenerGroupRevisions = { ...bot.config.messageListenerGroupRevisions, [chatId]: groupRevision };
  if (!bot.config.groupMessageListenerOverrides) bot.config.groupMessageListenerOverrides = {};
  if (persisted) bot.config.groupMessageListenerOverrides[chatId] = { mode: 'custom', listener: persisted };
  else delete bot.config.groupMessageListenerOverrides[chatId];
  if (Object.keys(bot.config.groupMessageListenerOverrides).length === 0) bot.config.groupMessageListenerOverrides = undefined;
  // The poller and the no-override fallback read the shadow in memory, so it
  // must change with the rule rather than at the next restart.
  if (persisted) {
    if (!bot.config.messageListeners) bot.config.messageListeners = {};
    bot.config.messageListeners[chatId] = persisted;
  } else if (bot.config.messageListeners) {
    delete bot.config.messageListeners[chatId];
    if (Object.keys(bot.config.messageListeners).length === 0) bot.config.messageListeners = undefined;
  }

  return { ok: true, listener: persisted };
}

export async function updateGlobalMessageListenerConfig(
  larkAppId: string,
  patch: MessageListenerUpdate,
  creator?: MessageListenerCreator,
): Promise<{ ok: true; listener: MessageListenerConfig | null } | { ok: false; reason: string }> {
  if (patch.preflight) return { ok: false, reason: 'preflight_group_only' };
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const validation = validateMessageListenerUpdate(patch);
  if (!validation.ok) return { ok: false, reason: validation.reason };
  const normalized = messageListenerConfigFromUpdate(patch);
  const result = await rmwBotEntry<MessageListenerConfig | null>(larkAppId, (entry) => {
    const existingPrecheck = normalizeMessageListenerPrecheck(entry.globalMessageListener?.precheck);
    const configured = normalized
      ? (existingPrecheck ? { ...normalized, precheck: existingPrecheck } : normalized)
      : (existingPrecheck
          ? { ...buildMessageListenerConfig({ ...patch, enabled: false }), precheck: existingPrecheck }
          : null);
    const effective = stampListenerIdentity(larkAppId, configured, entry.globalMessageListener, creator);
    if (effective) entry.globalMessageListener = effective;
    else delete entry.globalMessageListener;
    return { write: true, result: effective };
  });
  if (!result.ok) return { ok: false, reason: result.reason };
  bot.config.globalMessageListener = result.result ?? undefined;
  return { ok: true, listener: result.result };
}

export async function updateGroupMessageListenerMode(
  larkAppId: string,
  chatId: string,
  mode: Exclude<GroupMessageListenerMode, 'custom'>,
): Promise<{ ok: true; mode: GroupMessageListenerMode } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const groupRevision = randomUUID();
  const result = await rmwBotEntry<GroupMessageListenerMode>(larkAppId, (entry) => {
    entry.messageListenerGroupRevisions = { ...normalizeMessageListenerGroupRevisions(entry.messageListenerGroupRevisions),
      [chatId]: groupRevision };
    if (!entry.groupMessageListenerOverrides || typeof entry.groupMessageListenerOverrides !== 'object' || Array.isArray(entry.groupMessageListenerOverrides)) entry.groupMessageListenerOverrides = {};
    if (mode === 'disabled') entry.groupMessageListenerOverrides[chatId] = { mode: 'disabled' };
    else delete entry.groupMessageListenerOverrides[chatId];
    if (Object.keys(entry.groupMessageListenerOverrides).length === 0) delete entry.groupMessageListenerOverrides;
    // The legacy field is only a downgrade/old-endpoint shadow. Leaving an old
    // row behind when the user chooses inherit would recreate a custom override
    // on the next config load, defeating the mode change after restart.
    if (entry.messageListeners && typeof entry.messageListeners === 'object' && !Array.isArray(entry.messageListeners)) {
      delete entry.messageListeners[chatId];
      if (Object.keys(entry.messageListeners).length === 0) delete entry.messageListeners;
    }
    return { write: true, result: mode };
  });
  if (!result.ok) return { ok: false, reason: result.reason };
  bot.config.messageListenerGroupRevisions = { ...bot.config.messageListenerGroupRevisions, [chatId]: groupRevision };
  if (!bot.config.groupMessageListenerOverrides) bot.config.groupMessageListenerOverrides = {};
  if (mode === 'disabled') bot.config.groupMessageListenerOverrides[chatId] = { mode: 'disabled' };
  else delete bot.config.groupMessageListenerOverrides[chatId];
  if (Object.keys(bot.config.groupMessageListenerOverrides).length === 0) bot.config.groupMessageListenerOverrides = undefined;
  if (bot.config.messageListeners) {
    delete bot.config.messageListeners[chatId];
    if (Object.keys(bot.config.messageListeners).length === 0) bot.config.messageListeners = undefined;
  }
  return { ok: true, mode: result.result };
}
