/**
 * Feishu message reaction event (`im.message.reaction.created_v1`) parsing,
 * config normalization, target verification, active-session resolution, and
 * dispatch orchestration.
 *
 * Feishu's reaction event payload only contains `message_id`, `reaction_type`,
 * and operator identity — it omits `chat_id`, `root_id`, `thread_id`, and the
 * target message's author. The daemon therefore injects I/O through
 * `ReactionEventRuntime`, verifying:
 *   1. The bot explicitly opted in (`reactionEventTrigger.enabled === true`)
 *      and `emoji_type` matches any configured allowlist;
 *   2. The operator is a human (never `operator_type === 'app'`, never this
 *      bot itself, never a known peer bot);
 *   3. The reacted message still exists (not deleted) and was authored by
 *      this exact bot;
 *   4. The chat mode is known (`p2p` or `group`, fail-closed on `unknown`)
 *      and the operator passes the existing `evaluateTalk` gate;
 *   5. An active session in that same chat owns the target message (never
 *      spawns a new session, never resurrects a closed session, and never
 *      crosses chat boundaries).
 */
import { createHash } from 'node:crypto';

export interface ReactionEventTriggerConfig {
  /** Enable routing `im.message.reaction.created_v1` events into active sessions. Default: false. */
  enabled: boolean;
  /**
   * Optional case-sensitive allowlist of Feishu `emoji_type` codes (e.g.
   * `["OK", "THUMBSUP"]`). Omitted or empty accepts any emoji_type.
   */
  emojis?: string[];
}

export interface ReactionCreatedEvent {
  messageId: string;
  emojiType: string;
  operatorType: string;
  operatorOpenId: string;
  operatorUnionId?: string;
  actionTime?: string;
  eventId?: string;
}

export interface ReactionTargetMessageDetail {
  messageId: string;
  chatId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  msgType?: string;
  deleted?: boolean;
  recalled?: boolean;
  senderType?: string;
  senderIdType?: string;
  senderId?: string;
  bodyContent?: string;
}

export interface ReactionActiveSessionCandidate {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  scope?: 'thread' | 'chat';
  anchor: string;
  rootMessageId?: string;
  runtimeRoutingAnchor?: string;
  larkThreadId?: string;
  status?: string;
  principalLane?: unknown;
  personalSubstituteSessionLane?: unknown;
  readOnlySessionLane?: unknown;
  vcMeetingReceiver?: unknown;
}

export interface ReactionSessionTarget {
  sessionId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  scope: 'thread' | 'chat';
  anchor: string;
  runtimeRoutingAnchor?: string;
  /** Authoritative topic root when a chat-scope session folded a thread reply. */
  replyRootId?: string;
  threadId?: string;
}

export interface ReactionDispatchInput {
  larkAppId: string;
  event: ReactionCreatedEvent;
  target: ReactionSessionTarget;
  turnId: string;
  prompt: string;
  operatorOpenId: string;
  operatorUnionId?: string;
  messagePreview?: string;
}

export interface ReactionEventRuntime {
  larkAppId: string;
  selfBotOpenId?: string;
  config?: ReactionEventTriggerConfig;
  isKnownPeerBot?: (openId: string) => boolean;
  getMessageDetail: (messageId: string) => Promise<unknown>;
  resolveChatType: (chatId: string) => Promise<'group' | 'p2p' | undefined>;
  resolveUnionId?: (openId: string) => Promise<string | undefined>;
  isTalkAllowed: (
    openId: string,
    unionId: string | undefined,
    chatId: string,
    chatType: 'group' | 'p2p',
  ) => boolean | Promise<boolean>;
  resolveSession: (input: {
    chatId: string;
    chatType: 'group' | 'p2p';
    messageId: string;
    rootId?: string;
    parentId?: string;
    threadId?: string;
  }) => ReactionSessionTarget | undefined;
  dispatch: (input: ReactionDispatchInput) => Promise<void>;
  debug?: (message: string) => void;
  warn?: (message: string) => void;
}

export type ReactionHandleResult =
  | { handled: true; turnId: string; target: ReactionSessionTarget }
  | {
    handled: false;
    reason:
      | 'disabled'
      | 'emoji_filtered'
      | 'non_human_operator'
      | 'self_or_peer_bot'
      | 'readback_failed'
      | 'message_not_found'
      | 'message_deleted'
      | 'not_bot_message'
      | 'chat_type_unknown'
      | 'unauthorized'
      | 'no_active_session';
  };

/**
 * Normalize per-bot `reactionEventTrigger` config from `bots.json`.
 * Supports `true` (enable all emojis) or `{ enabled: true, emojis?: string[] }`.
 * Missing, `false`, `{ enabled: false }`, or invalid values normalize to `undefined` (off).
 */
export function normalizeReactionEventTriggerConfig(raw: unknown): ReactionEventTriggerConfig | undefined {
  if (raw === true) return { enabled: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.enabled !== true) return undefined;
  if (record.emojis === undefined) return { enabled: true };
  if (!Array.isArray(record.emojis)) return undefined;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of record.emojis) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
  }
  // An explicitly supplied list must contain at least one valid code. An
  // empty array is the documented "all emojis" shorthand; malformed entries
  // must not silently broaden a restrictive configuration.
  if (deduped.length > 0 || record.emojis.length === 0) {
    return deduped.length > 0 ? { enabled: true, emojis: deduped } : { enabled: true };
  }
  return undefined;
}

/**
 * Check whether an `emoji_type` is allowed by the bot's `reactionEventTrigger` config.
 * Feishu emoji codes are case-sensitive (e.g. `OK`, `THUMBSUP`, `DONE`), so matching is exact.
 */
export function matchesReactionEventEmoji(
  config: ReactionEventTriggerConfig | undefined,
  emojiType: string,
): boolean {
  if (!config?.enabled) return false;
  if (!emojiType) return false;
  if (!config.emojis || config.emojis.length === 0) return true;
  return config.emojis.includes(emojiType);
}

/**
 * Parse a Feishu `im.message.reaction.created_v1` event payload (either the flat
 * object delivered by `@larksuiteoapi/node-sdk` or a nested V2 `{ header, event }`
 * envelope). Only human reactions with a valid `open_id` are accepted; malformed
 * payloads or `operator_type !== 'user'` events return `undefined`.
 */
export function parseReactionCreatedEvent(data: unknown): ReactionCreatedEvent | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const root = data as Record<string, any>;
  const event = root.event && typeof root.event === 'object' ? root.event : root;

  const messageId = typeof event.message_id === 'string' ? event.message_id.trim() : '';
  if (!messageId) return undefined;

  const emojiTypeRaw = event.reaction_type?.emoji_type;
  const emojiType = typeof emojiTypeRaw === 'string' ? emojiTypeRaw.trim() : '';
  if (!emojiType) return undefined;

  const operatorTypeRaw = event.operator_type;
  const operatorType = typeof operatorTypeRaw === 'string' ? operatorTypeRaw.trim() : '';
  // Strictly ignore app/bot/missing operator identities, including this bot's
  // own status reactions. Fail closed instead of treating an omitted field as human.
  if (operatorType !== 'user') return undefined;

  const userId = event.user_id;
  const operatorOpenId = typeof userId?.open_id === 'string' ? userId.open_id.trim() : '';
  if (!operatorOpenId) return undefined;

  const operatorUnionIdRaw = userId?.union_id;
  const operatorUnionId = typeof operatorUnionIdRaw === 'string' && operatorUnionIdRaw.trim()
    ? operatorUnionIdRaw.trim()
    : undefined;

  const actionTimeRaw = event.action_time;
  const actionTime = typeof actionTimeRaw === 'string' && actionTimeRaw.trim()
    ? actionTimeRaw.trim()
    : typeof actionTimeRaw === 'number' && Number.isFinite(actionTimeRaw)
      ? String(Math.trunc(actionTimeRaw))
      : undefined;

  const eventIdRaw = event.event_id ?? root.event_id ?? root.uuid ?? root.header?.event_id;
  const eventId = typeof eventIdRaw === 'string' && eventIdRaw.trim() ? eventIdRaw.trim() : undefined;

  return {
    messageId,
    emojiType,
    operatorType,
    operatorOpenId,
    ...(operatorUnionId ? { operatorUnionId } : {}),
    ...(actionTime ? { actionTime } : {}),
    ...(eventId ? { eventId } : {}),
  };
}

/** Stable dedupe suffix for the dispatcher's ACK-safe event claim. */
export function reactionEventDedupeKey(event: ReactionCreatedEvent): string {
  if (event.eventId) return `id:${event.eventId}`;
  if (event.actionTime) {
    return `ts:${event.actionTime}:${event.messageId}:${event.emojiType}:${event.operatorOpenId}`;
  }
  return '';
}

/**
 * Deterministic synthetic turn id for a reaction-triggered turn.
 * Prefixed with `reaction_` so downstream guards never pass it to Feishu APIs
 * expecting a native `om_*` message id (e.g. turn reactions or quote targets).
 */
export function reactionEventTurnId(event: ReactionCreatedEvent): string {
  const seed = reactionEventDedupeKey(event)
    || `${event.messageId}:${event.emojiType}:${event.operatorOpenId}:${Date.now()}`;
  const digest = createHash('sha256').update(seed).digest('hex').slice(0, 24);
  return `reaction_${digest}`;
}

/** Extract the exact requested message item from `getMessageDetail` output. */
export function selectExactReactionTargetMessage(
  readback: unknown,
  messageId: string,
): ReactionTargetMessageDetail | undefined {
  if (!readback || typeof readback !== 'object') return undefined;
  const obj = readback as Record<string, any>;
  let item: any;
  if (Array.isArray(obj.items)) {
    item = obj.items.find((row: any) => row?.message_id === messageId);
  } else if (obj.message?.message_id === messageId) {
    item = obj.message;
  }
  if (!item || typeof item !== 'object') return undefined;

  const chatId = typeof item.chat_id === 'string' ? item.chat_id.trim() : '';
  if (!chatId) return undefined;

  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;

  return {
    messageId,
    chatId,
    rootId: str(item.root_id),
    parentId: str(item.parent_id),
    threadId: str(item.thread_id),
    msgType: str(item.msg_type ?? item.message_type),
    deleted: item.deleted === true,
    recalled: item.is_recalled === true || item.recalled === true,
    senderType: str(item.sender?.sender_type),
    senderIdType: str(item.sender?.id_type ?? item.sender?.sender_id_type),
    senderId: str(item.sender?.id),
    bodyContent: typeof item.body?.content === 'string' ? item.body.content : undefined,
  };
}

/**
 * Verify that the reacted message was authored by this exact bot.
 * Fails closed whenever sender metadata is missing or belongs to a user/other app.
 */
export function isMessageAuthoredByThisBot(
  detail: ReactionTargetMessageDetail,
  larkAppId: string,
  botOpenId?: string,
): boolean {
  if (detail.senderType !== 'app' && detail.senderType !== 'bot') return false;
  if (!detail.senderId) return false;
  if (detail.senderIdType === 'app_id') return detail.senderId === larkAppId;
  if (detail.senderIdType === 'open_id' && botOpenId) return detail.senderId === botOpenId;
  // Some REST payloads omit id_type while carrying app_id directly in sender.id.
  if (!detail.senderIdType) {
    return detail.senderId === larkAppId || (!!botOpenId && detail.senderId === botOpenId);
  }
  return false;
}

function sanitizePreviewText(raw: string, maxChars: number): string | undefined {
  // Collapse control characters and whitespace into single spaces.
  const collapsed = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractPostText(parsed: any): string {
  const parts: string[] = [];
  const collect = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.title === 'string' && node.title.trim()) parts.push(node.title.trim());
    const rows = Array.isArray(node.content) ? node.content : undefined;
    if (rows) {
      for (const line of rows) {
        if (!Array.isArray(line)) continue;
        for (const el of line) {
          if (typeof el?.text === 'string' && el.text.trim()) parts.push(el.text.trim());
        }
      }
    }
  };
  if (parsed.zh_cn || parsed.en_us) {
    collect(parsed.zh_cn ?? parsed.en_us);
  } else {
    collect(parsed);
  }
  return parts.join(' ');
}

function extractCardPreview(parsed: any): string {
  const parts: string[] = [];
  const title = parsed?.header?.title?.content ?? parsed?.title;
  if (typeof title === 'string' && title.trim()) parts.push(title.trim());
  const elements = Array.isArray(parsed?.body?.elements)
    ? parsed.body.elements
    : Array.isArray(parsed?.elements)
      ? parsed.elements
      : [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (typeof el.content === 'string' && el.content.trim()) {
      parts.push(el.content.trim());
      break;
    }
    if (typeof el.text?.content === 'string' && el.text.content.trim()) {
      parts.push(el.text.content.trim());
      break;
    }
    if (Array.isArray(el)) {
      const text = el.map((seg: any) => (typeof seg?.text === 'string' ? seg.text : '')).join('').trim();
      if (text) {
        parts.push(text);
        break;
      }
    }
  }
  return parts.join(' — ');
}

/** Extract a concise, single-line preview of the bot's message that received a reaction. */
export function extractReactedMessagePreview(
  detail: ReactionTargetMessageDetail,
  maxChars = 200,
): string | undefined {
  if (!detail.bodyContent) return undefined;
  try {
    const parsed = JSON.parse(detail.bodyContent);
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (detail.msgType === 'text' && typeof parsed.text === 'string') {
      return sanitizePreviewText(parsed.text, maxChars);
    }
    if (detail.msgType === 'post') {
      return sanitizePreviewText(extractPostText(parsed), maxChars);
    }
    if (detail.msgType === 'interactive') {
      return sanitizePreviewText(extractCardPreview(parsed), maxChars);
    }
    if (typeof parsed.text === 'string') {
      return sanitizePreviewText(parsed.text, maxChars);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isEligibleReactionSession(
  candidate: ReactionActiveSessionCandidate,
  larkAppId: string,
  chatId: string,
): boolean {
  if (candidate.larkAppId !== larkAppId) return false;
  if (candidate.chatId !== chatId) return false;
  if (candidate.status !== 'active') return false;
  if (candidate.personalSubstituteSessionLane || candidate.readOnlySessionLane) return false;
  // Principal lanes are caller-specific workspaces. Reaction events carry no
  // lane identity, so v1 must not guess which lane owns the reacted message.
  if (candidate.principalLane) return false;
  if (candidate.vcMeetingReceiver !== undefined) return false;
  if (!candidate.anchor || !candidate.sessionId) return false;
  return true;
}

function toTarget(
  candidate: ReactionActiveSessionCandidate,
  fallbackChatType: 'group' | 'p2p',
): ReactionSessionTarget {
  return {
    sessionId: candidate.sessionId,
    chatId: candidate.chatId,
    chatType: candidate.chatType ?? fallbackChatType,
    scope: candidate.scope === 'chat' ? 'chat' : 'thread',
    anchor: candidate.anchor,
    ...(candidate.runtimeRoutingAnchor ? { runtimeRoutingAnchor: candidate.runtimeRoutingAnchor } : {}),
  };
}

function pickUniqueReactionCandidate(
  matches: ReactionActiveSessionCandidate[],
): { candidate?: ReactionActiveSessionCandidate; ambiguous: boolean } {
  if (matches.length === 0) return { ambiguous: false };
  const sessionIds = new Set(matches.map(s => s.sessionId));
  if (sessionIds.size > 1) return { ambiguous: true };
  // One session can have multiple principal-lane runtime wrappers. An
  // unanchored source wrapper plus one anchored lane is a single ownership
  // choice; two distinct anchored lanes are not resolvable from a reaction.
  const runtimeAnchors = new Set(
    matches.map(s => s.runtimeRoutingAnchor).filter((anchor): anchor is string => !!anchor),
  );
  if (runtimeAnchors.size > 1) return { ambiguous: true };
  return { candidate: matches.find(s => !!s.runtimeRoutingAnchor) ?? matches[0], ambiguous: false };
}

/**
 * Resolve the active session that owns the reacted bot message inside the same
 * `(larkAppId, chatId)`. Never spawns a new session, never resurrects a closed
 * session, and never crosses chat boundaries.
 */
export function selectReactionSessionTarget(input: {
  larkAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  messageId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  activeSessions: Iterable<ReactionActiveSessionCandidate>;
  resolveRootlessTopic?: (topic: { threadId: string; parentMessageId?: string }) => {
    scope: 'thread' | 'chat';
    anchor: string;
    runtimeRoutingAnchor?: string;
  } | null;
  resolveChatReplyAlias?: (rootId: string) => {
    chatId: string;
    sessionId: string;
    anchor?: string;
  } | null;
}): ReactionSessionTarget | undefined {
  const eligible: ReactionActiveSessionCandidate[] = [];
  for (const candidate of input.activeSessions) {
    if (isEligibleReactionSession(candidate, input.larkAppId, input.chatId)) {
      eligible.push(candidate);
    }
  }
  if (eligible.length === 0) return undefined;

  const candidateRoots: string[] = [];
  for (const id of [input.rootId, input.messageId, input.parentId]) {
    if (id && !candidateRoots.includes(id)) candidateRoots.push(id);
  }

  // 1. Exact thread-scope session match by rootId / messageId / parentId.
  for (const rootCandidate of candidateRoots) {
    const matches = eligible.filter(
      s => s.scope !== 'chat' && (s.anchor === rootCandidate || s.rootMessageId === rootCandidate),
    );
    const picked = pickUniqueReactionCandidate(matches);
    if (picked.ambiguous) return undefined;
    if (picked.candidate) {
      const target = toTarget(picked.candidate, input.chatType);
      return input.threadId ? { ...target, threadId: input.threadId } : target;
    }
  }

  // 2. Native topic match via larkThreadId (covers rootless replies).
  if (input.threadId) {
    const byThread = eligible.filter(s => s.scope !== 'chat' && s.larkThreadId === input.threadId);
    const picked = pickUniqueReactionCandidate(byThread);
    if (picked.ambiguous) return undefined;
    if (picked.candidate) {
      return { ...toTarget(picked.candidate, input.chatType), threadId: input.threadId };
    }

    const rootless = input.resolveRootlessTopic?.({
      threadId: input.threadId,
      parentMessageId: input.parentId,
    });
    if (rootless) {
      const matches = eligible.filter(
        s => s.anchor === rootless.anchor
          || (rootless.runtimeRoutingAnchor && s.runtimeRoutingAnchor === rootless.runtimeRoutingAnchor),
      );
      const rootlessPicked = pickUniqueReactionCandidate(matches);
      if (rootlessPicked.ambiguous) return undefined;
      if (rootlessPicked.candidate) {
        return { ...toTarget(rootlessPicked.candidate, input.chatType), threadId: input.threadId };
      }
    }
  }

  // 3. Chat-scope session that answered inside a thread via replyThreadAlias.
  if (input.resolveChatReplyAlias) {
    for (const rootCandidate of candidateRoots) {
      const alias = input.resolveChatReplyAlias(rootCandidate);
      if (!alias || alias.chatId !== input.chatId) continue;
      const matches = eligible.filter(s => s.sessionId === alias.sessionId && s.scope === 'chat');
      const picked = pickUniqueReactionCandidate(matches);
      if (picked.ambiguous) return undefined;
      if (picked.candidate) {
        const target = toTarget(picked.candidate, input.chatType);
        return {
          ...target,
          replyRootId: rootCandidate,
          ...(input.threadId ? { threadId: input.threadId } : {}),
        };
      }
    }
  }

  // 4. Direct chat-scope session for flat messages in this chat. A native topic
  //    has already had its exact/rootless/alias lookup above; never fold an
  //    unrelated topic into a chat-scope session and post outside that topic.
  if (!input.threadId) {
    const chatSessions = eligible.filter(s => s.scope === 'chat' && s.anchor === input.chatId);
    const picked = pickUniqueReactionCandidate(chatSessions);
    if (picked.ambiguous) return undefined;
    if (picked.candidate) return toTarget(picked.candidate, input.chatType);
  }

  return undefined;
}

/** Format the structured prompt delivered into the target session. */
export function formatReactionCreatedPrompt(input: {
  messageId: string;
  emojiType: string;
  messagePreview?: string;
}): string {
  const header = `[飞书表情回复] 对消息 ${input.messageId} 回复了表情 ${input.emojiType}`;
  const preview = input.messagePreview?.trim();
  return preview ? `${header}\n原消息摘要: ${preview}` : header;
}

/** Root message that should carry the bot's reply for a reaction turn. */
export function reactionReplyRootId(target: ReactionSessionTarget): string | undefined {
  return target.scope === 'thread' ? target.anchor : target.replyRootId;
}

/** Build the synthetic inbound Lark message consumed by `handleThreadReply`. */
export function buildReactionSyntheticMessage(input: ReactionDispatchInput): {
  sender: {
    sender_id: { open_id: string; union_id?: string };
    sender_type: 'user';
  };
  message: {
    message_id: string;
    root_id?: string;
    thread_id?: string;
    chat_id: string;
    chat_type: 'group' | 'p2p';
    message_type: 'text';
    content: string;
    create_time: string;
  };
} {
  const rootId = reactionReplyRootId(input.target);
  return {
    sender: {
      sender_id: {
        open_id: input.operatorOpenId,
        ...(input.operatorUnionId ? { union_id: input.operatorUnionId } : {}),
      },
      sender_type: 'user',
    },
    message: {
      message_id: input.turnId,
      ...(rootId ? { root_id: rootId } : {}),
      ...(input.target.threadId ? { thread_id: input.target.threadId } : {}),
      chat_id: input.target.chatId,
      chat_type: input.target.chatType,
      message_type: 'text',
      content: JSON.stringify({ text: input.prompt }),
      create_time: input.event.actionTime ?? String(Date.now()),
    },
  };
}

/** Build the routing fields shared by the daemon's `RoutingContext`. */
export function buildReactionRoutingContext(input: ReactionDispatchInput): {
  larkAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  messageId: string;
  scope: 'thread' | 'chat';
  anchor: string;
  runtimeRoutingAnchor?: string;
  replyRootId?: string;
  reactionEventTrigger: { targetMessageId: string; emojiType: string };
  ingressAdmission: { admitted: false };
} {
  const replyRootId = reactionReplyRootId(input.target);
  return {
    larkAppId: input.larkAppId,
    chatId: input.target.chatId,
    chatType: input.target.chatType,
    messageId: input.turnId,
    scope: input.target.scope,
    anchor: input.target.anchor,
    ...(input.target.runtimeRoutingAnchor
      ? { runtimeRoutingAnchor: input.target.runtimeRoutingAnchor }
      : {}),
    ...(replyRootId ? { replyRootId } : {}),
    reactionEventTrigger: {
      targetMessageId: input.event.messageId,
      emojiType: input.event.emojiType,
    },
    ingressAdmission: { admitted: false },
  };
}

/**
 * End-to-end handler for a parsed `im.message.reaction.created_v1` event.
 * Keeps all authorization, target-ownership, and session-resolution invariants
 * testable without mocking the Lark WebSocket transport.
 */
export async function handleReactionCreated(
  event: ReactionCreatedEvent,
  runtime: ReactionEventRuntime,
): Promise<ReactionHandleResult> {
  if (!runtime.config?.enabled) {
    return { handled: false, reason: 'disabled' };
  }
  if (!matchesReactionEventEmoji(runtime.config, event.emojiType)) {
    return { handled: false, reason: 'emoji_filtered' };
  }
  if (event.operatorType !== 'user' || !event.operatorOpenId) {
    return { handled: false, reason: 'non_human_operator' };
  }
  if (
    (runtime.selfBotOpenId && event.operatorOpenId === runtime.selfBotOpenId)
    || runtime.isKnownPeerBot?.(event.operatorOpenId) === true
  ) {
    return { handled: false, reason: 'self_or_peer_bot' };
  }

  let readback: unknown;
  try {
    readback = await runtime.getMessageDetail(event.messageId);
  } catch (err) {
    runtime.warn?.(
      `[reaction-event:${runtime.larkAppId}] readback failed for msg=${event.messageId.substring(0, 12)}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return { handled: false, reason: 'readback_failed' };
  }

  const detail = selectExactReactionTargetMessage(readback, event.messageId);
  if (!detail) {
    runtime.debug?.(`[reaction-event:${runtime.larkAppId}] target message not found msg=${event.messageId.substring(0, 12)}`);
    return { handled: false, reason: 'message_not_found' };
  }
  if (detail.deleted || detail.recalled) {
    runtime.debug?.(`[reaction-event:${runtime.larkAppId}] ignoring reaction on deleted/recalled message msg=${event.messageId.substring(0, 12)}`);
    return { handled: false, reason: 'message_deleted' };
  }
  if (!isMessageAuthoredByThisBot(detail, runtime.larkAppId, runtime.selfBotOpenId)) {
    return { handled: false, reason: 'not_bot_message' };
  }

  let chatType: 'group' | 'p2p' | undefined;
  try {
    chatType = await runtime.resolveChatType(detail.chatId);
  } catch (err) {
    runtime.warn?.(
      `[reaction-event:${runtime.larkAppId}] chat mode lookup failed chat=${detail.chatId.substring(0, 12)}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return { handled: false, reason: 'chat_type_unknown' };
  }
  if (!chatType) {
    runtime.debug?.(`[reaction-event:${runtime.larkAppId}] unknown chat mode for chat=${detail.chatId.substring(0, 12)}, ignoring`);
    return { handled: false, reason: 'chat_type_unknown' };
  }

  let unionId = event.operatorUnionId;
  if (!unionId && runtime.resolveUnionId) {
    try {
      unionId = (await runtime.resolveUnionId(event.operatorOpenId)) ?? undefined;
    } catch {
      unionId = undefined;
    }
  }

  const allowed = await runtime.isTalkAllowed(event.operatorOpenId, unionId, detail.chatId, chatType);
  if (!allowed) {
    runtime.debug?.(
      `[reaction-event:${runtime.larkAppId}] ignored reaction from unauthorized operator `
      + `${event.operatorOpenId.substring(0, 12)} chat=${detail.chatId.substring(0, 12)} emoji=${event.emojiType}`,
    );
    return { handled: false, reason: 'unauthorized' };
  }

  const target = runtime.resolveSession({
    chatId: detail.chatId,
    chatType,
    messageId: detail.messageId,
    rootId: detail.rootId,
    parentId: detail.parentId,
    threadId: detail.threadId,
  });
  if (!target) {
    runtime.debug?.(
      `[reaction-event:${runtime.larkAppId}] no active session owns msg=${event.messageId.substring(0, 12)} `
      + `chat=${detail.chatId.substring(0, 12)}`,
    );
    return { handled: false, reason: 'no_active_session' };
  }

  const messagePreview = extractReactedMessagePreview(detail);
  const turnId = reactionEventTurnId(event);
  const prompt = formatReactionCreatedPrompt({
    messageId: detail.messageId,
    emojiType: event.emojiType,
    messagePreview,
  });

  await runtime.dispatch({
    larkAppId: runtime.larkAppId,
    event,
    target,
    turnId,
    prompt,
    operatorOpenId: event.operatorOpenId,
    operatorUnionId: unionId,
    messagePreview,
  });

  return { handled: true, turnId, target };
}
