/**
 * Feishu bot custom-menu event (`application.bot.menu_v6`) parsing and click
 * dispatch. Feishu does not include a chat_id in this event, so the daemon
 * resolves the operator's private chat/session first and injects the I/O
 * boundary through `BotMenuRuntime`. Permission checks reuse the same
 * `evaluateTalk` / `humanCanRunDaemonCommand` predicates as typed commands.
 */
import { commandCliIdMatches } from '../../core/command-schema.js';
import {
  privateChatMenuEventKey,
  resolvePrivateChatMenuCommand,
} from '../../core/private-chat-menu.js';
import { t, type Locale } from '../../i18n/index.js';

export interface BotMenuClickEvent {
  eventKey: string;
  operatorOpenId: string;
  operatorUnionId?: string;
  eventId?: string;
  timestamp?: number;
}

export interface BotMenuPrivateChat {
  chatId?: string;
  /** Reply anchor (chatId for chat-scope p2p, rootMessageId for thread-scope). */
  anchor?: string;
  /** Present only when an active session owns this private chat. */
  activeSessionId?: string;
  scope?: 'chat' | 'thread';
}

export interface BotMenuExecutionInput {
  command: string;
  openId: string;
  unionId?: string;
  chat: BotMenuPrivateChat | undefined;
  context: 'thread' | 'new-topic';
  event: BotMenuClickEvent;
}

export interface BotMenuRuntime {
  locale: Locale;
  resolveUnionId?: (openId: string) => Promise<string | undefined>;
  isTalkAllowed: (
    openId: string,
    unionId: string | undefined,
    chatId: string | undefined,
  ) => boolean | Promise<boolean>;
  resolvePrivateChat: (openId: string) => Promise<BotMenuPrivateChat | undefined>;
  effectiveCliId: (chat: BotMenuPrivateChat | undefined) => string | undefined;
  /**
   * `/btw` capability of the active session's frozen launch/transport/backend.
   * Return true when no active session exists so the normal session-policy
   * guidance still applies. Busy/starting/restarting states do not belong here.
   */
  btwSessionSupported?: (chat: BotMenuPrivateChat | undefined) => boolean;
  cliDisplayName: (cliId: string | undefined) => string;
  canRunCommand: (
    command: string,
    openId: string,
    unionId: string | undefined,
    chat: BotMenuPrivateChat | undefined,
  ) => boolean;
  /**
   * True when the daemon runs `BOTMUX_COORDINATION_MODE=primary`. Bare
   * `/close` must then be queued through the durable session-control admission
   * path, which menu events do not enter; the click keeps the typed-command
   * guide until the menu can enqueue that control itself.
   */
  coordinationPrimary?: boolean;
  reply: (input: {
    openId: string;
    chat: BotMenuPrivateChat | undefined;
    content: string;
    msgType?: 'text' | 'interactive';
  }) => Promise<void>;
  execute: (input: BotMenuExecutionInput) => Promise<void>;
  warn?: (message: string) => void;
}

export interface BotMenuActiveSessionCandidate {
  larkAppId: string;
  chatId?: string;
  chatType?: string;
  scope?: string;
  lastMessageAt?: number;
  anchor: string;
  activeSessionId: string;
  ownerOpenId?: string;
  creatorOpenId?: string;
  lastCallerOpenId?: string;
  status?: string;
}

export interface BotMenuStoredSessionCandidate {
  larkAppId?: string;
  chatId?: string;
  chatType?: string;
  scope?: string;
  rootMessageId?: string;
  ownerOpenId?: string;
  creatorOpenId?: string;
  lastCallerOpenId?: string;
  lastMessageAt?: string;
  createdAt?: string;
}

function ownsPrivateChatTarget(
  fields: Pick<BotMenuStoredSessionCandidate, 'ownerOpenId' | 'creatorOpenId' | 'lastCallerOpenId'>,
  openId: string,
): boolean {
  if (fields.ownerOpenId === openId || fields.creatorOpenId === openId) return true;
  return !fields.ownerOpenId && !fields.creatorOpenId && fields.lastCallerOpenId === openId;
}

function sessionActivityMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Pick the operator's private chat for a menu click. Feishu's menu event has no
 * chat_id, so an active p2p session is preferred (prefer flat chat-scope, then
 * most recent), falling back to any persisted p2p row owned by that operator.
 * Rows from another owner/app/chat type are never used.
 */
export function selectPrivateChatMenuTarget(input: {
  larkAppId: string;
  openId: string;
  activeSessions: Iterable<BotMenuActiveSessionCandidate>;
  storedSessions?: Iterable<BotMenuStoredSessionCandidate>;
}): BotMenuPrivateChat | undefined {
  const active: BotMenuActiveSessionCandidate[] = [];
  for (const candidate of input.activeSessions) {
    if (candidate.larkAppId !== input.larkAppId || candidate.chatType !== 'p2p') continue;
    if (!candidate.chatId?.startsWith('oc_') || candidate.status !== 'active') continue;
    if (!candidate.anchor || !candidate.activeSessionId) continue;
    if (!ownsPrivateChatTarget(candidate, input.openId)) continue;
    active.push(candidate);
  }
  active.sort((a, b) => {
    const aChatScope = a.scope === 'chat' ? 1 : 0;
    const bChatScope = b.scope === 'chat' ? 1 : 0;
    if (aChatScope !== bChatScope) return bChatScope - aChatScope;
    return sessionActivityMs(b.lastMessageAt) - sessionActivityMs(a.lastMessageAt);
  });
  const activeTarget = active[0];
  if (activeTarget?.chatId) {
    return {
      chatId: activeTarget.chatId,
      anchor: activeTarget.anchor,
      activeSessionId: activeTarget.activeSessionId,
      scope: activeTarget.scope === 'thread' ? 'thread' : 'chat',
    };
  }

  if (input.storedSessions) {
    const stored = [...input.storedSessions].filter(session =>
      session.larkAppId === input.larkAppId
      && session.chatType === 'p2p'
      && typeof session.chatId === 'string'
      && session.chatId.startsWith('oc_')
      && ownsPrivateChatTarget(session, input.openId));
    stored.sort((a, b) =>
      sessionActivityMs(b.lastMessageAt ?? b.createdAt)
      - sessionActivityMs(a.lastMessageAt ?? a.createdAt));
    const row = stored[0];
    if (row?.chatId) {
      const anchor = row.scope === 'chat'
        ? row.chatId
        : (row.rootMessageId || row.chatId);
      return {
        chatId: row.chatId,
        anchor,
        scope: row.scope === 'chat' ? 'chat' : 'thread',
      };
    }
  }
  return undefined;
}

/**
 * Parse both the flat payload delivered by the Lark SDK and a raw V2 envelope
 * (`{ header, event }`). Event keys and operator IDs are required; missing
 * fields make the event unusable and are ignored rather than guessed.
 */
export function parseBotMenuEvent(data: any): BotMenuClickEvent | undefined {
  const event = data?.event && typeof data.event === 'object' ? data.event : data;
  const eventKeyRaw = event?.event_key ?? data?.event_key;
  const eventKey = typeof eventKeyRaw === 'string' ? eventKeyRaw.trim() : '';
  if (!eventKey) return undefined;

  const operator = event?.operator ?? data?.operator;
  const operatorId = operator?.operator_id ?? operator?.operatorId;
  // Permission checks and Lark APIs require the app-scoped open_id. A user_id
  // is not interchangeable, so an event without open_id must be ignored.
  const openIdRaw = operatorId?.open_id;
  const operatorOpenId = typeof openIdRaw === 'string' ? openIdRaw.trim() : '';
  if (!operatorOpenId) return undefined;
  const unionIdRaw = operatorId?.union_id;
  const operatorUnionId = typeof unionIdRaw === 'string' && unionIdRaw.trim() ? unionIdRaw.trim() : undefined;

  const eventIdRaw = event?.event_id ?? data?.event_id ?? data?.uuid ?? data?.header?.event_id;
  const eventId = typeof eventIdRaw === 'string' && eventIdRaw.trim() ? eventIdRaw.trim() : undefined;
  const timestampRaw = event?.timestamp ?? data?.timestamp;
  const timestamp = typeof timestampRaw === 'number' && Number.isFinite(timestampRaw)
    ? timestampRaw
    : undefined;

  return {
    eventKey,
    operatorOpenId,
    ...(operatorUnionId ? { operatorUnionId } : {}),
    ...(eventId ? { eventId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

/** Stable dedupe suffix for the dispatcher's ACK-safe event claim. */
export function botMenuEventDedupeKey(event: BotMenuClickEvent): string {
  if (event.eventId) return `id:${event.eventId}`;
  if (event.timestamp !== undefined) {
    return `ts:${event.timestamp}:${event.eventKey}:${event.operatorOpenId}`;
  }
  return '';
}

export async function handleBotMenuClick(event: BotMenuClickEvent, runtime: BotMenuRuntime): Promise<void> {
  const locale = runtime.locale;
  let unionId = event.operatorUnionId;
  if (!unionId && runtime.resolveUnionId) {
    try {
      unionId = (await runtime.resolveUnionId(event.operatorOpenId)) ?? undefined;
    } catch {
      unionId = undefined;
    }
  }

  let chat: BotMenuPrivateChat | undefined;
  try {
    chat = await runtime.resolvePrivateChat(event.operatorOpenId);
  } catch (err) {
    runtime.warn?.(`[bot-menu] private chat lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Typed p2p messages from users outside the talk policy are silently ignored;
  // a menu click must not become a new reply/privilege path for them.
  const talkAllowed = await runtime.isTalkAllowed(event.operatorOpenId, unionId, chat?.chatId);
  if (!talkAllowed) {
    runtime.warn?.(`[bot-menu] ignored click from unauthorized operator ${event.operatorOpenId.substring(0, 12)} key=${event.eventKey}`);
    return;
  }

  let resolved = resolvePrivateChatMenuCommand(event.eventKey);
  if (!resolved) {
    runtime.warn?.(`[bot-menu] unknown event_key ${event.eventKey}; falling back to /help`);
    resolved = resolvePrivateChatMenuCommand(privateChatMenuEventKey('/help'));
  }
  if (!resolved) return;
  const { command, item, spec } = resolved;

  const reply = (content: string) => runtime.reply({ openId: event.operatorOpenId, chat, content });

  const cliId = runtime.effectiveCliId(chat);
  const supportedCliIds = item.supportedCliIds ?? spec.cliId;
  const replyCliUnsupported = () => reply(t('private_chat_menu.cli_unsupported', {
    cli: runtime.cliDisplayName(cliId),
    cmd: command,
  }, locale));
  if (supportedCliIds !== undefined && !commandCliIdMatches(supportedCliIds, cliId)) {
    await replyCliUnsupported();
    return;
  }
  if (command === '/btw' && runtime.btwSessionSupported?.(chat) === false) {
    await replyCliUnsupported();
    return;
  }

  // /card, /cot and /term run through their own operator gates in the command
  // handler (the same route as the typed special handlers). Every other
  // daemon command goes through the shared operate/talk command gate.
  if (!spec.special && !runtime.canRunCommand(command, event.operatorOpenId, unionId, chat)) {
    await reply(t('daemon.cmd_allowed_users_only', { cmd: command }, locale));
    return;
  }

  const hasActiveSession = !!chat?.activeSessionId;
  const needsSession = spec.sessionPolicy === 'existingOnly'
    || (spec.sessionPolicy === 'default' && item.withoutSession !== true);
  if (needsSession && !hasActiveSession) {
    await reply(t('daemon.cmd_requires_session', { cmd: command }, locale));
    return;
  }

  // Durable-primary close control is enqueued only by the message admission
  // layer (handleThreadReplyAdmitted); menu clicks call handleCommand directly
  // and would hit its local-close refusal. Preserve the typed-command guide for
  // /close in that topology until menu events enqueue the same control.
  const primaryCloseGuideKey = runtime.coordinationPrimary && command === '/close'
    ? 'private_chat_menu.confirm_in_chat'
    : undefined;
  const guideKey = item.guideKey ?? primaryCloseGuideKey;
  if (guideKey) {
    await reply(t(guideKey, { cmd: command }, locale));
    return;
  }
  if (hasActiveSession && item.activeSessionGuideKey) {
    await reply(t(item.activeSessionGuideKey, { cmd: command }, locale));
    return;
  }

  await runtime.execute({
    command,
    openId: event.operatorOpenId,
    unionId,
    chat,
    context: hasActiveSession ? 'thread' : 'new-topic',
    event,
  });
}
