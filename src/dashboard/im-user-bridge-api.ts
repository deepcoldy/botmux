import { Buffer } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Session } from '../types.js';
import { larkTransportEnabled } from '../core/types.js';
import {
  getBot,
  getBotOpenId,
  loadBotConfigsCached,
  type BotConfig,
  type GroupMentionMode,
} from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import { resolveEffectivePluginIds } from '../core/plugins/effective.js';
import { isValidPluginId, normalizePluginIdList } from '../core/plugins/ids.js';
import {
  isValidImUserBridgeEmojiMediaKey,
  isValidImUserBridgePlatform,
  parseImUserBridgeAttachments,
  PLUGIN_IM_USER_BRIDGE_ATTACHMENT_REQUEST_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_MAX_EMOJIS,
  PLUGIN_IM_USER_BRIDGE_MAX_MEMBER_LIMIT,
  PLUGIN_IM_USER_BRIDGE_MAX_MEMBER_QUERY_LENGTH,
  PLUGIN_IM_USER_BRIDGE_MAX_MENTIONS,
  PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH,
  PLUGIN_IM_USER_BRIDGE_MAX_TITLE_LENGTH,
  sanitizeBridgeText,
  type ImUserBridgeAttachment,
  type ImUserBridgeEditorType,
  type ImUserBridgeEmoji,
  type ImUserBridgeMembersRequest,
  type ImUserBridgeMention,
  type ImUserBridgeMentionBot,
  type ImUserBridgeMessageAnchor,
  type ImUserBridgeReactRequest,
  type ImUserBridgeSendRequest,
} from '../core/plugins/im-user-bridge/protocol.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGateway,
  type ImUserBridgeProbeEntry,
} from '../core/plugins/im-user-bridge/gateway.js';
import {
  getCachedChatModeStrict,
  getChatModeStrict,
  getMessageDetail,
  getMessageThreadId,
  getUserProfile,
} from '../im/lark/client.js';
import { parseApiMessage } from '../im/lark/message-parser.js';
import { resolveGroupMentionMode } from '../services/chat-reply-mode-store.js';
import {
  controlRequestOriginState,
  guardControlRequest,
  refererMatchesHost,
  type ControlCsrfTokens,
} from './control-csrf.js';
import type { DashboardRequestIdentity } from './request-identity.js';
import { logger } from '../utils/logger.js';

const DEFAULT_PLATFORM = 'lark';
const MAX_SEND_BODY_BYTES = 32 * 1024;
const MAX_SEND_WITH_ATTACHMENTS_BODY_BYTES = PLUGIN_IM_USER_BRIDGE_ATTACHMENT_REQUEST_MAX_BYTES;
const ROOT_ANCHOR_CACHE_TTL_MS = 5 * 60_000;
const ROOT_ANCHOR_CACHE_MAX_ENTRIES = 256;
const ROOT_ANCHOR_FETCH_TIMEOUT_MS = 2_500;
const REPLY_TARGET_VERIFY_TIMEOUT_MS = 2_500;
const SEND_AS_USER_TOTAL_DEADLINE_MS = 18_000;
const SEND_AS_USER_ATTACHMENTS_TOTAL_DEADLINE_MS = 42_000;
const SEND_AS_USER_PROXY_TIMEOUT_MS = 20_000;
const SEND_AS_USER_ATTACHMENTS_PROXY_TIMEOUT_MS = 45_000;
const REACT_AS_USER_TOTAL_DEADLINE_MS = 13_000;
const REACT_AS_USER_PROXY_TIMEOUT_MS = 15_000;
const MEMBERS_TOTAL_DEADLINE_MS = 13_000;
const MEMBERS_PROXY_TIMEOUT_MS = 15_000;
const STATUS_PROXY_TIMEOUT_MS = 8_000;
const BRIDGE_OPERATION_PROXY_TIMEOUT_MS = 12_000;
const MAX_DAEMON_PROXY_RESPONSE_BYTES = 1024 * 1024;
const MIN_SEND_RESERVE_FOR_ANCHOR_MS = 3_000;
const MIN_USER_PROFILE_BUDGET_MS = 200;
const CHAT_MODE_FETCH_TIMEOUT_MS = 2_000;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_REACTION_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/;
const SAFE_EMOJI_TYPE_RE = /^[A-Za-z0-9_+-]{1,64}$/;

/**
 * Target-routing fields that are strictly host-authoritative. A client body
 * attempting to supply any of them is rejected with 400 so target tampering
 * always fails closed instead of being silently ignored.
 */
const FORBIDDEN_TARGET_OVERRIDE_FIELDS: ReadonlySet<string> = new Set([
  'chatId',
  'scope',
  'rootMessageId',
  'rootMessageAnchor',
  'messageAnchor',
  'sessionId',
  'appId',
  'larkAppId',
  'botOpenId',
  'botName',
  'platform',
]);

export interface ImUserBridgeSessionContext {
  supported: boolean;
  platform: string;
  scope: 'thread' | 'chat';
  chatType?: 'group' | 'p2p';
  chatMode?: 'group' | 'topic' | 'p2p' | 'unknown';
  requireMention: boolean;
  botName?: string;
  canSend: boolean;
  reason?: string;
}

export interface ImUserBridgeStatusApiResponse {
  ok: true;
  available: boolean;
  bridges: ImUserBridgeProbeEntry[];
  sessionContext?: ImUserBridgeSessionContext;
}

export interface ImUserBridgeBotInfo {
  appId: string;
  botName?: string;
  botOpenId?: string;
  apiOnly?: boolean;
  plugins?: string[];
  mentionMode?: GroupMentionMode;
}

export interface ImUserBridgeApiDeps {
  gateway?: ImUserBridgeGateway;
  findSessionRecord?: (sessionId: string) => Session | undefined;
  defaultLarkAppId?: () => string;
  resolveBotInfo?: (larkAppId: string, chatId?: string) => ImUserBridgeBotInfo | undefined;
  resolveEnabledPluginIds?: (larkAppId?: string) => string[];
  resolveChatMode?: (
    larkAppId: string,
    chatId: string,
    options?: { allowNetwork?: boolean },
  ) => Promise<'group' | 'topic' | 'p2p' | 'unknown'>;
  fetchMessageDetail?: (
    larkAppId: string,
    messageId: string,
    options?: { userCardContent?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<any>;
  fetchMessageThreadId?: (
    larkAppId: string,
    messageId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<string | null>;
  fetchRootMessageAnchor?: (
    larkAppId: string,
    rootMessageId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<ImUserBridgeMessageAnchor | undefined>;
  /** End-to-end deadline for send-as-user. Text stays at 18s; attachment sends use a separate bounded budget. */
  sendDeadlineMs?: number;
  /** End-to-end deadline for `POST /api/sessions/:id/react-as-user` (default 13s). */
  reactDeadlineMs?: number;
  readBody?: (req: IncomingMessage, maxBytes: number) => Promise<unknown>;
  forbiddenPorts?: () => ReadonlySet<number>;
  log?: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
  now?: () => number;
}

export interface ParsedSendAsUserInput {
  text: string;
  editorType?: ImUserBridgeEditorType;
  title?: string;
  mentions?: ImUserBridgeMention[];
  emojis?: ImUserBridgeEmoji[];
  attachments?: ImUserBridgeAttachment[];
  mentionBot?: boolean;
  replyToMessageId?: string;
  replyToAnchor?: ImUserBridgeMessageAnchor;
  bridgePluginId?: string;
  clientRequestId?: string;
}

export interface ParsedReactAsUserInput {
  messageId: string;
  emojiType: string;
  action: 'add' | 'remove';
  bridgePluginId?: string;
}

export type ParseSendAsUserInputResult =
  | { ok: true; value: ParsedSendAsUserInput }
  | { ok: false; status: 400; code: string; message: string };

export type ParseReactAsUserInputResult =
  | { ok: true; value: ParsedReactAsUserInput }
  | { ok: false; status: 400; code: string; message: string };

export interface ParsedImUserBridgeMembersInput {
  sessionId: string;
  pluginId?: string;
  q?: string;
  limit?: number;
}

export type ParseImUserBridgeMembersInputResult =
  | { ok: true; value: ParsedImUserBridgeMembersInput }
  | { ok: false; status: 400; code: string; message: string };

interface RootAnchorCacheEntry {
  value: ImUserBridgeMessageAnchor;
  expiresAt: number;
}

const rootAnchorCache = new Map<string, RootAnchorCacheEntry>();

export function clearRootMessageAnchorCacheForTests(): void {
  rootAnchorCache.clear();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  options: { closeConnection?: boolean } = {},
): void {
  if (res.destroyed || res.headersSent || res.writableEnded) return;
  if (options.closeConnection) {
    res.setHeader('connection', 'close');
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

class BodyTooLargeError extends Error {
  constructor() {
    super('body_too_large');
    this.name = 'BodyTooLargeError';
  }
}

class ProxyResponseTooLargeError extends Error {
  constructor() {
    super('daemon_response_too_large');
    this.name = 'ProxyResponseTooLargeError';
  }
}

export async function readBoundedJsonBodyWithSize(
  req: IncomingMessage,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ value: unknown; byteLength: number }> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('aborted', 'AbortError');
  }
  const rawContentLength = req.headers?.['content-length'];
  const contentLength = typeof rawContentLength === 'string' && rawContentLength.trim() !== ''
    ? Number(rawContentLength)
    : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new BodyTooLargeError();
  }
  if (req.aborted || (req.destroyed && !req.readableEnded)) {
    throw new DOMException('client_disconnected', 'AbortError');
  }
  if (req.readableEnded) {
    return { value: {}, byteLength: 0 };
  }

  return new Promise<{ value: unknown; byteLength: number }>((resolve, reject) => {
    let settled = false;
    let chunks: Buffer[] = [];
    let total = 0;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
      signal?.removeEventListener('abort', onSignalAbort);
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks = [];
      reject(err);
    };

    const finishResolve = (result: { value: unknown; byteLength: number }) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks = [];
      resolve(result);
    };

    const onData = (chunk: Buffer | string | Uint8Array) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause?.();
        finishReject(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      try {
        const text = Buffer.concat(chunks, total).toString('utf8').trim();
        if (!text) {
          finishResolve({ value: {}, byteLength: total });
          return;
        }
        finishResolve({ value: JSON.parse(text), byteLength: total });
      } catch (err) {
        finishReject(err);
      }
    };

    const onError = (err: Error) => {
      finishReject(err);
    };

    const onAborted = () => {
      finishReject(new DOMException('client_disconnected', 'AbortError'));
    };

    const onClose = () => {
      if (!req.readableEnded) {
        finishReject(new DOMException('client_disconnected', 'AbortError'));
      }
    };

    const onSignalAbort = () => {
      req.pause?.();
      finishReject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
    signal?.addEventListener('abort', onSignalAbort, { once: true });
  });
}

async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  return (await readBoundedJsonBodyWithSize(req, maxBytes, signal)).value;
}

function parseOptionalMessageAnchor(raw: unknown): ImUserBridgeMessageAnchor | null {
  if (!isPlainObject(raw)) return null;
  const anchor: ImUserBridgeMessageAnchor = {};
  if (raw.createTimeMs !== undefined) {
    if (
      typeof raw.createTimeMs !== 'number'
      || !Number.isFinite(raw.createTimeMs)
      || raw.createTimeMs < 0
    ) {
      return null;
    }
    anchor.createTimeMs = Math.floor(raw.createTimeMs);
  }
  if (raw.senderName !== undefined) {
    if (typeof raw.senderName !== 'string') return null;
    const senderName = sanitizeBridgeText(raw.senderName, 128);
    if (senderName) anchor.senderName = senderName;
  }
  if (raw.textSnippet !== undefined) {
    if (typeof raw.textSnippet !== 'string') return null;
    const textSnippet = sanitizeBridgeText(raw.textSnippet, 300);
    if (textSnippet) anchor.textSnippet = textSnippet;
  }
  return anchor;
}

function attachmentValidationMessage(code: string): string {
  switch (code) {
    case 'too_many_attachments': return '附件数量超过上限（最多 5 个，且不得超过插件声明的上限）';
    case 'attachment_too_large': return '附件超过单张图片或单个文件的大小上限';
    case 'attachments_total_too_large': return '附件解码后的总大小不能超过 25 MiB';
    case 'invalid_attachment_name': return '附件文件名不能为空，且不能包含路径、控制字符或超过 255 个字符';
    case 'invalid_attachment_mime_type': return '附件 MIME 类型无效，图片附件必须使用 image/* 类型';
    case 'invalid_attachment_base64': return '附件内容必须为不含 data: 前缀的标准 base64';
    case 'invalid_attachment_size': return '附件 size 必须与实际解码字节数一致';
    case 'invalid_attachment_dimensions': return '图片尺寸必须为合理的正整数';
    case 'attachment_image_unsupported': return '该桥接插件未声明发图片能力';
    case 'attachment_file_unsupported': return '该桥接插件未声明传文件能力';
    case 'invalid_attachment_inline_id': return 'inlineId 仅可用于图片，且必须是标准 RFC-4122 UUID（36 位，形如 123e4567-e89b-42d3-a456-426614174000）';
    case 'attachment_inline_image_unsupported': return '该桥接插件未声明支持内联图片';
    default: return '附件格式无效';
  }
}

export function parseSendAsUserClientBody(raw: unknown): ParseSendAsUserInputResult {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, code: 'invalid_body', message: '请求体必须为 JSON 对象' };
  }

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_TARGET_OVERRIDE_FIELDS.has(key) && raw[key] !== undefined) {
      return {
        ok: false,
        status: 400,
        code: 'forbidden_target_override',
        message: '不允许客户端覆盖发送目标字段',
      };
    }
  }

  const parsedAttachments = parseImUserBridgeAttachments(raw.attachments);
  if (!parsedAttachments.ok) {
    return {
      ok: false,
      status: 400,
      code: parsedAttachments.code,
      message: attachmentValidationMessage(parsedAttachments.code),
    };
  }
  const attachments = parsedAttachments.value;
  const hasAttachments = (attachments?.length ?? 0) > 0;

  if (typeof raw.text !== 'string') {
    return { ok: false, status: 400, code: 'empty_text', message: '消息内容不能为空' };
  }
  if (raw.text.includes('\u0000')) {
    return { ok: false, status: 400, code: 'invalid_text', message: '消息内容包含非法控制字符' };
  }
  const trimmed = raw.text.trim();
  if (!trimmed && !hasAttachments) {
    return { ok: false, status: 400, code: 'empty_text', message: '消息内容不能为空' };
  }
  if (Array.from(trimmed).length > PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: 'text_too_long',
      message: `消息内容超过最大长度限制（${PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH} 字符）`,
    };
  }

  let editorType: ImUserBridgeEditorType | undefined;
  if (raw.editorType !== undefined) {
    if (raw.editorType !== 'simple' && raw.editorType !== 'rich' && raw.editorType !== 'markdown' && raw.editorType !== 'post') {
      return { ok: false, status: 400, code: 'invalid_editor_type', message: 'editorType 格式非法' };
    }
    editorType = raw.editorType;
  }

  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') {
      return { ok: false, status: 400, code: 'invalid_title', message: 'title 必须为字符串' };
    }
    title = raw.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (Array.from(title).length > PLUGIN_IM_USER_BRIDGE_MAX_TITLE_LENGTH) {
      return { ok: false, status: 400, code: 'title_too_long', message: 'title 不能超过 256 个字符' };
    }
  }

  const cleanComposerString = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!cleaned || Array.from(cleaned).length > 128) return undefined;
    return cleaned;
  };

  let mentions: ImUserBridgeMention[] | undefined;
  if (raw.mentions !== undefined) {
    if (!Array.isArray(raw.mentions) || raw.mentions.length > PLUGIN_IM_USER_BRIDGE_MAX_MENTIONS) {
      return { ok: false, status: 400, code: 'invalid_mentions', message: 'mentions 最多支持 50 项' };
    }
    mentions = [];
    for (const entry of raw.mentions) {
      if (!isPlainObject(entry)) {
        return { ok: false, status: 400, code: 'invalid_mention', message: 'mention 格式非法' };
      }
      const id = cleanComposerString(entry.id);
      const name = cleanComposerString(entry.name);
      if (!id || !name || (entry.isAll !== undefined && typeof entry.isAll !== 'boolean')) {
        return { ok: false, status: 400, code: 'invalid_mention', message: 'mention 格式非法' };
      }
      mentions.push({ id, name, ...(entry.isAll !== undefined ? { isAll: entry.isAll } : {}) });
    }
  }

  let emojis: ImUserBridgeEmoji[] | undefined;
  if (raw.emojis !== undefined) {
    if (!Array.isArray(raw.emojis) || raw.emojis.length > PLUGIN_IM_USER_BRIDGE_MAX_EMOJIS) {
      return { ok: false, status: 400, code: 'invalid_emojis', message: 'emojis 最多支持 100 项' };
    }
    emojis = [];
    for (const entry of raw.emojis) {
      if (!isPlainObject(entry)) {
        return { ok: false, status: 400, code: 'invalid_emoji', message: 'emoji 格式非法' };
      }
      const key = cleanComposerString(entry.key);
      const label = cleanComposerString(entry.label);
      if (!key || !label) {
        return { ok: false, status: 400, code: 'invalid_emoji', message: 'emoji 格式非法' };
      }
      emojis.push({ key, label });
    }
  }

  let mentionBot: boolean | undefined;
  if (raw.mentionBot !== undefined) {
    if (typeof raw.mentionBot !== 'boolean') {
      return { ok: false, status: 400, code: 'invalid_mention_bot', message: 'mentionBot 必须为布尔值' };
    }
    mentionBot = raw.mentionBot;
  }

  let replyToMessageId: string | undefined;
  if (raw.replyToMessageId !== undefined) {
    if (typeof raw.replyToMessageId !== 'string' || !SAFE_ID_RE.test(raw.replyToMessageId.trim())) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_reply_to_message_id',
        message: 'replyToMessageId 格式非法',
      };
    }
    replyToMessageId = raw.replyToMessageId.trim();
  }

  let replyToAnchor: ImUserBridgeMessageAnchor | undefined;
  if (raw.replyToAnchor !== undefined) {
    const parsed = parseOptionalMessageAnchor(raw.replyToAnchor);
    if (!parsed) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_reply_to_anchor',
        message: 'replyToAnchor 格式非法',
      };
    }
    replyToAnchor = parsed;
  }

  let bridgePluginId: string | undefined;
  if (raw.bridgePluginId !== undefined) {
    if (typeof raw.bridgePluginId !== 'string' || !isValidPluginId(raw.bridgePluginId.trim())) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_bridge_plugin_id',
        message: 'bridgePluginId 格式非法',
      };
    }
    bridgePluginId = raw.bridgePluginId.trim();
  }

  let clientRequestId: string | undefined;
  if (raw.clientRequestId !== undefined) {
    if (typeof raw.clientRequestId !== 'string' || !SAFE_ID_RE.test(raw.clientRequestId.trim())) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_client_request_id',
        message: 'clientRequestId 格式非法',
      };
    }
    clientRequestId = raw.clientRequestId.trim();
  }

  return {
    ok: true,
    value: {
      text: trimmed,
      ...(editorType !== undefined ? { editorType } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(mentions !== undefined ? { mentions } : {}),
      ...(emojis !== undefined ? { emojis } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(mentionBot !== undefined ? { mentionBot } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(replyToAnchor ? { replyToAnchor } : {}),
      ...(bridgePluginId ? { bridgePluginId } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
    },
  };
}

export function parseReactAsUserClientBody(raw: unknown): ParseReactAsUserInputResult {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, code: 'invalid_body', message: '请求体必须为 JSON 对象' };
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_TARGET_OVERRIDE_FIELDS.has(key) && raw[key] !== undefined) {
      return {
        ok: false,
        status: 400,
        code: 'forbidden_target_override',
        message: '不允许客户端覆盖回应目标字段',
      };
    }
  }
  if (typeof raw.messageId !== 'string') {
    return { ok: false, status: 400, code: 'invalid_message_id', message: 'messageId 格式非法' };
  }
  const messageId = raw.messageId.trim();
  if (!messageId.startsWith('om_') || !SAFE_ID_RE.test(messageId)) {
    return { ok: false, status: 400, code: 'invalid_message_id', message: 'messageId 格式非法' };
  }
  const invalidEmojiMessage = 'emojiType 格式非法：请传入区分大小写的飞书表情编码（如 THUMBSUP、ThumbsDown、Fire、Hundred）';
  if (typeof raw.emojiType !== 'string') {
    return { ok: false, status: 400, code: 'invalid_emoji_type', message: invalidEmojiMessage };
  }
  const emojiType = raw.emojiType.trim();
  if (!SAFE_EMOJI_TYPE_RE.test(emojiType)) {
    return { ok: false, status: 400, code: 'invalid_emoji_type', message: invalidEmojiMessage };
  }
  const action = raw.action ?? 'add';
  if (action !== 'add' && action !== 'remove') {
    return { ok: false, status: 400, code: 'invalid_react_action', message: 'action 仅支持 add 或 remove' };
  }
  let bridgePluginId: string | undefined;
  if (raw.bridgePluginId !== undefined) {
    if (typeof raw.bridgePluginId !== 'string' || !isValidPluginId(raw.bridgePluginId.trim())) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_bridge_plugin_id',
        message: 'bridgePluginId 格式非法',
      };
    }
    bridgePluginId = raw.bridgePluginId.trim();
  }
  return {
    ok: true,
    value: {
      messageId,
      emojiType,
      action,
      ...(bridgePluginId ? { bridgePluginId } : {}),
    },
  };
}

export function parseImUserBridgeMembersClientBody(raw: unknown): ParseImUserBridgeMembersInputResult {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, code: 'invalid_body', message: '请求体必须为 JSON 对象' };
  }
  const allowedFields = new Set(['sessionId', 'pluginId', 'q', 'limit']);
  if (Object.keys(raw).some(key => !allowedFields.has(key))) {
    return {
      ok: false,
      status: 400,
      code: 'forbidden_target_override',
      message: '成员查询目标只能由所属会话确定，且请求体不能包含未知字段',
    };
  }
  if (typeof raw.sessionId !== 'string') {
    return { ok: false, status: 400, code: 'invalid_session_id', message: 'sessionId 格式非法' };
  }
  const sessionId = raw.sessionId.trim();
  if (!sessionId || sessionId.length > 256 || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    return { ok: false, status: 400, code: 'invalid_session_id', message: 'sessionId 格式非法' };
  }
  let pluginId: string | undefined;
  if (raw.pluginId !== undefined) {
    if (typeof raw.pluginId !== 'string' || !isValidPluginId(raw.pluginId.trim())) {
      return { ok: false, status: 400, code: 'invalid_bridge_plugin_id', message: 'pluginId 格式非法' };
    }
    pluginId = raw.pluginId.trim();
  }
  let q: string | undefined;
  if (raw.q !== undefined) {
    if (typeof raw.q !== 'string') {
      return { ok: false, status: 400, code: 'invalid_member_query', message: 'q 必须为字符串' };
    }
    q = sanitizeBridgeText(raw.q, PLUGIN_IM_USER_BRIDGE_MAX_MEMBER_QUERY_LENGTH);
  }
  let limit: number | undefined;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit)) {
      return { ok: false, status: 400, code: 'invalid_member_limit', message: 'limit 必须为有限数字' };
    }
    limit = Math.min(PLUGIN_IM_USER_BRIDGE_MAX_MEMBER_LIMIT, Math.max(1, Math.floor(raw.limit)));
  }
  return {
    ok: true,
    value: {
      sessionId,
      ...(pluginId ? { pluginId } : {}),
      ...(q ? { q } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  };
}

function loadBotConfigsSafe(): readonly BotConfig[] {
  try {
    return loadBotConfigsCached();
  } catch {
    return [];
  }
}

function defaultResolveBotInfo(larkAppId: string, chatId?: string): ImUserBridgeBotInfo | undefined {
  if (!larkAppId) return undefined;
  try {
    const state = getBot(larkAppId);
    return {
      appId: larkAppId,
      botName: state.botName?.trim() || state.config.name?.trim() || undefined,
      botOpenId: getBotOpenId(larkAppId),
      apiOnly: state.config.apiOnly === true,
      plugins: state.config.plugins,
      mentionMode: resolveGroupMentionMode(larkAppId, chatId),
    };
  } catch {
    const configured = loadBotConfigsSafe().find(bot => bot.larkAppId === larkAppId);
    if (!configured) return undefined;
    const perChat = chatId ? configured.chatMentionModes?.[chatId] : undefined;
    const mentionMode: GroupMentionMode = perChat
      ?? (configured.regularGroupMentionMode === 'topic'
        || configured.regularGroupMentionMode === 'never'
        || configured.regularGroupMentionMode === 'ambient'
        ? configured.regularGroupMentionMode
        : 'always');
    return {
      appId: larkAppId,
      botName: configured.name?.trim() || undefined,
      apiOnly: configured.apiOnly === true,
      plugins: configured.plugins,
      mentionMode,
    };
  }
}

export function defaultResolveEnabledBridgePluginIds(larkAppId?: string): string[] {
  let globalPlugins: string[] = [];
  try {
    globalPlugins = normalizePluginIdList(readGlobalConfig().plugins) ?? [];
  } catch {
    globalPlugins = [];
  }
  if (larkAppId) {
    // Prefer fresh bots.json (cached by content) over the daemon's start-time
    // BotState snapshot so live per-bot enable/disable takes effect immediately.
    const configured = loadBotConfigsSafe().find(b => b.larkAppId === larkAppId);
    if (configured) {
      return resolveEffectivePluginIds({ plugins: configured.plugins }, { plugins: globalPlugins });
    }
    const bot = defaultResolveBotInfo(larkAppId);
    if (bot) {
      return resolveEffectivePluginIds({ plugins: bot.plugins }, { plugins: globalPlugins });
    }
    return globalPlugins;
  }
  const combined = new Set<string>(globalPlugins);
  for (const bot of loadBotConfigsSafe()) {
    for (const id of normalizePluginIdList(bot.plugins) ?? []) {
      combined.add(id);
    }
  }
  return [...combined];
}

async function defaultResolveChatMode(
  larkAppId: string,
  chatId: string,
  options?: { allowNetwork?: boolean },
): Promise<'group' | 'topic' | 'p2p' | 'unknown'> {
  const cached = getCachedChatModeStrict(larkAppId, chatId);
  if (cached) return cached;
  if (!options?.allowNetwork) return 'unknown';
  try {
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<'unknown'>((resolve) => {
      timer = setTimeout(() => resolve('unknown'), CHAT_MODE_FETCH_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        getChatModeStrict(larkAppId, chatId).catch(() => 'unknown' as const),
        timeoutPromise,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return 'unknown';
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function createSubDeadlineController(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new DOMException('aborted', 'AbortError'));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
      return { controller, cleanup: () => {} };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('timeout', 'AbortError'));
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function extractThreadIdFromDetail(detail: any): string | null {
  const candidates = [
    detail?.items?.[0]?.thread_id,
    detail?.thread_id,
    detail?.message?.thread_id,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function extractMessageAnchorFromDetail(detail: any): ImUserBridgeMessageAnchor | undefined {
  const item = detail?.items?.[0];
  if (!item) return undefined;
  try {
    const parsed = parseApiMessage(item);
    const createTimeMsRaw = Number(parsed.createTime ?? item.create_time);
    const createTimeMs = Number.isFinite(createTimeMsRaw) && createTimeMsRaw > 0
      ? Math.floor(createTimeMsRaw)
      : undefined;
    const senderName = sanitizeBridgeText(parsed.senderName, 128);
    const collapsed = typeof parsed.content === 'string'
      ? parsed.content.replace(/\s+/g, ' ').trim()
      : '';
    const textSnippet = sanitizeBridgeText(collapsed, 200);
    const anchor: ImUserBridgeMessageAnchor = {
      ...(createTimeMs !== undefined ? { createTimeMs } : {}),
      ...(senderName ? { senderName } : {}),
      ...(textSnippet ? { textSnippet } : {}),
    };
    return Object.keys(anchor).length > 0 ? anchor : undefined;
  } catch {
    return undefined;
  }
}

async function verifyReplyTargetInSession(params: {
  appId: string;
  replyToMessageId: string;
  chatId: string;
  scope: 'thread' | 'chat';
  rootMessageId?: string;
  timeoutMs: number;
  parentDeadlineAt: number;
  parentSignal: AbortSignal;
  now: () => number;
  fetchMessageDetail: NonNullable<ImUserBridgeApiDeps['fetchMessageDetail']>;
  fetchMessageThreadId: NonNullable<ImUserBridgeApiDeps['fetchMessageThreadId']>;
}): Promise<
  | { ok: true; anchor?: ImUserBridgeMessageAnchor }
  | { ok: false; kind: 'not_in_session' | 'deadline' }
> {
  const isParentDeadlineExpired = () =>
    params.parentSignal.aborted || params.now() >= params.parentDeadlineAt;

  if (isParentDeadlineExpired() || params.timeoutMs <= 0) {
    return { ok: false, kind: 'deadline' };
  }
  if (!params.replyToMessageId.startsWith('om_')) {
    return { ok: false, kind: 'not_in_session' };
  }

  const verifyDeadlineAt = Math.min(params.now() + params.timeoutMs, params.parentDeadlineAt);
  const remainingVerifyMs = () => Math.max(0, verifyDeadlineAt - params.now());
  // Arm the sub-deadline with the *truncated* remaining window rather than the
  // caller's budget: the caller computed timeoutMs before the body/target
  // resolution awaits, so passing it verbatim can schedule the sub-timer a
  // millisecond past the effective verify deadline.
  const verifyBudgetMs = remainingVerifyMs();
  if (verifyBudgetMs <= 0 || isParentDeadlineExpired()) {
    return { ok: false, kind: 'deadline' };
  }
  const { controller, cleanup } = createSubDeadlineController(verifyBudgetMs, params.parentSignal);
  try {
    const detail = await raceWithSignal(
      params.fetchMessageDetail(params.appId, params.replyToMessageId, {
        userCardContent: false,
        timeoutMs: params.timeoutMs,
        signal: controller.signal,
      }),
      controller.signal,
    );
    if (isParentDeadlineExpired()) return { ok: false, kind: 'deadline' };

    const item = detail?.items?.[0] as {
      message_id?: unknown;
      chat_id?: unknown;
      root_id?: unknown;
      thread_id?: unknown;
      deleted?: unknown;
    } | undefined;
    if (!item || item.deleted === true) {
      return { ok: false, kind: 'not_in_session' };
    }
    if (typeof item.message_id === 'string' && item.message_id !== params.replyToMessageId) {
      return { ok: false, kind: 'not_in_session' };
    }
    if (typeof item.chat_id !== 'string' || item.chat_id !== params.chatId) {
      return { ok: false, kind: 'not_in_session' };
    }
    const anchor = extractMessageAnchorFromDetail(detail);
    if (params.scope === 'thread') {
      if (!params.rootMessageId) {
        return { ok: false, kind: 'not_in_session' };
      }
      const rootId = typeof item.root_id === 'string' && item.root_id.trim() ? item.root_id.trim() : undefined;
      if (params.replyToMessageId === params.rootMessageId) {
        // Replying directly to the session's root message itself is valid (a brand-new
        // topic root may not have an `omt_` thread_id yet until the first reply lands).
        if (rootId && rootId !== params.rootMessageId) {
          return { ok: false, kind: 'not_in_session' };
        }
        return { ok: true, ...(anchor ? { anchor } : {}) };
      }

      // Authoritative Lark thread membership signal is `thread_id` (`omt_...`).
      // A quote bubble in a regular chat carries `root_id` without `thread_id`,
      // while a reply after root withdrawal carries `thread_id` without `root_id`.
      const targetThreadId = typeof item.thread_id === 'string' && item.thread_id.trim()
        ? item.thread_id.trim()
        : null;
      if (!targetThreadId || !targetThreadId.startsWith('omt_')) {
        return { ok: false, kind: 'not_in_session' };
      }

      if (isParentDeadlineExpired()) return { ok: false, kind: 'deadline' };
      const rootResolveBudgetMs = remainingVerifyMs();
      if (rootResolveBudgetMs <= 0) {
        // The verify window is exhausted before the root-thread lookup starts.
        // Whether the cap is the verify sub-budget itself or the parent
        // deadline, this is a deadline expiry, not evidence that the target
        // is outside the session (#4309 review R2).
        return { ok: false, kind: 'deadline' };
      }

      const rootThreadId = await raceWithSignal(
        params.fetchMessageThreadId(params.appId, params.rootMessageId, {
          timeoutMs: rootResolveBudgetMs,
          signal: controller.signal,
        }),
        controller.signal,
      );
      if (isParentDeadlineExpired()) return { ok: false, kind: 'deadline' };
      if (!rootThreadId || !rootThreadId.startsWith('omt_') || targetThreadId !== rootThreadId) {
        return { ok: false, kind: 'not_in_session' };
      }
    }
    return { ok: true, ...(anchor ? { anchor } : {}) };
  } catch {
    // The verification controller aborts only from its own budget timer or from
    // the parent deadline signal; both are end-to-end deadline expiries. Its
    // timer can fire a moment before the parent's wall-clock predicate flips
    // (integer-ms clock rounding / timer ordering under load), so checking only
    // isParentDeadlineExpired() would misclassify that timeout as
    // not_in_session and answer 400 instead of 504 (#4309).
    if (isParentDeadlineExpired() || controller.signal.aborted) {
      return { ok: false, kind: 'deadline' };
    }
    return { ok: false, kind: 'not_in_session' };
  } finally {
    cleanup();
  }
}

async function defaultFetchRootMessageAnchor(
  larkAppId: string,
  rootMessageId: string,
  nowFn: () => number,
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    fetchMessageDetail?: NonNullable<ImUserBridgeApiDeps['fetchMessageDetail']>;
  },
): Promise<ImUserBridgeMessageAnchor | undefined> {
  if (!larkAppId || !rootMessageId || !rootMessageId.startsWith('om_')) return undefined;
  const cacheKey = `${larkAppId}:${rootMessageId}`;
  const now = nowFn();
  const cached = rootAnchorCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  if (cached) rootAnchorCache.delete(cacheKey);
  if (options.signal?.aborted || options.timeoutMs <= 0) return undefined;

  const anchorDeadlineAt = now + options.timeoutMs;
  const fetchDetail = options.fetchMessageDetail ?? getMessageDetail;

  try {
    const detail = await raceWithSignal(
      fetchDetail(larkAppId, rootMessageId, {
        userCardContent: false,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      }),
      options.signal,
    );
    if (options.signal?.aborted) return undefined;
    const item = detail?.items?.[0];
    if (!item) return undefined;
    const parsed = parseApiMessage(item);
    const createTimeMsRaw = Number(parsed.createTime ?? item.create_time);
    const createTimeMs = Number.isFinite(createTimeMsRaw) && createTimeMsRaw > 0
      ? Math.floor(createTimeMsRaw)
      : undefined;
    let senderName = sanitizeBridgeText(parsed.senderName, 128);
    if (!senderName && parsed.senderType === 'user' && parsed.senderId) {
      const profileBudgetMs = Math.max(0, anchorDeadlineAt - nowFn());
      if (!options.signal?.aborted && profileBudgetMs >= MIN_USER_PROFILE_BUDGET_MS) {
        const profile = await raceWithSignal(
          getUserProfile(larkAppId, parsed.senderId, 'open_id', {
            timeoutMs: profileBudgetMs,
            signal: options.signal,
          }),
          options.signal,
        ).catch(() => null);
        senderName = sanitizeBridgeText(profile?.name, 128);
      }
    }
    const collapsed = typeof parsed.content === 'string'
      ? parsed.content.replace(/\s+/g, ' ').trim()
      : '';
    const textSnippet = sanitizeBridgeText(collapsed, 200);
    const anchor: ImUserBridgeMessageAnchor = {
      ...(createTimeMs !== undefined ? { createTimeMs } : {}),
      ...(senderName ? { senderName } : {}),
      ...(textSnippet ? { textSnippet } : {}),
    };
    if (Object.keys(anchor).length === 0) return undefined;
    if (rootAnchorCache.size >= ROOT_ANCHOR_CACHE_MAX_ENTRIES) {
      const oldestKey = rootAnchorCache.keys().next().value;
      if (oldestKey !== undefined) rootAnchorCache.delete(oldestKey);
    }
    rootAnchorCache.set(cacheKey, { value: anchor, expiresAt: nowFn() + ROOT_ANCHOR_CACHE_TTL_MS });
    return anchor;
  } catch {
    return undefined;
  }
}

export function computeRequireMention(params: {
  scope: 'thread' | 'chat';
  chatType?: 'group' | 'p2p';
  chatMode?: 'group' | 'topic' | 'p2p' | 'unknown';
  mentionMode: GroupMentionMode;
}): boolean {
  if (params.chatType === 'p2p' || params.chatMode === 'p2p') return false;
  if (params.chatMode === 'topic') return false;
  if (params.mentionMode === 'never' || params.mentionMode === 'ambient') return false;
  if (params.scope === 'thread') {
    return params.chatMode === 'group' && params.mentionMode === 'always';
  }
  return true;
}

interface ResolvedSessionTarget {
  supported: boolean;
  platform: string;
  scope: 'thread' | 'chat';
  chatType?: 'group' | 'p2p';
  chatMode?: 'group' | 'topic' | 'p2p' | 'unknown';
  requireMention: boolean;
  appId?: string;
  botName?: string;
  botOpenId?: string;
  chatId?: string;
  rootMessageId?: string;
  reason?: string;
}

async function resolveSessionTarget(
  sessionId: string,
  platform: string,
  deps: ImUserBridgeApiDeps,
  options: { allowChatModeNetwork: boolean },
): Promise<ResolvedSessionTarget> {
  const session = deps.findSessionRecord?.(sessionId);
  if (!session) {
    return {
      supported: false,
      platform,
      scope: 'thread',
      requireMention: false,
      reason: 'session_not_found',
    };
  }

  const scope: 'thread' | 'chat' = session.scope === 'chat' ? 'chat' : 'thread';
  const appId = session.larkAppId || deps.defaultLarkAppId?.() || '';
  const botInfo = appId
    ? (deps.resolveBotInfo ? deps.resolveBotInfo(appId, session.chatId) : defaultResolveBotInfo(appId, session.chatId))
    : undefined;
  const botName = botInfo?.botName;

  if (platform !== DEFAULT_PLATFORM) {
    return {
      supported: false,
      platform,
      scope,
      ...(session.chatType ? { chatType: session.chatType } : {}),
      requireMention: false,
      ...(botName ? { botName } : {}),
      reason: 'unsupported_platform',
    };
  }

  if (!appId) {
    return {
      supported: false,
      platform,
      scope,
      ...(session.chatType ? { chatType: session.chatType } : {}),
      requireMention: false,
      reason: 'no_lark_app',
    };
  }

  if (!botInfo) {
    // Fail closed when the owning bot configuration cannot be verified (e.g.
    // removed bot or cross-bot lookup where apiOnly cannot be ruled out).
    return {
      supported: false,
      platform,
      scope,
      ...(session.chatType ? { chatType: session.chatType } : {}),
      requireMention: false,
      reason: 'bot_not_configured',
    };
  }

  if (!larkTransportEnabled({ chatId: session.chatId, apiOnly: botInfo.apiOnly === true })) {
    return {
      supported: false,
      platform,
      scope,
      ...(session.chatType ? { chatType: session.chatType } : {}),
      requireMention: false,
      ...(botName ? { botName } : {}),
      reason: 'no_feishu_transport',
    };
  }

  if (typeof session.chatId !== 'string' || !session.chatId.startsWith('oc_')) {
    return {
      supported: false,
      platform,
      scope,
      ...(session.chatType ? { chatType: session.chatType } : {}),
      requireMention: false,
      ...(botName ? { botName } : {}),
      reason: 'unsupported_chat',
    };
  }

  if (scope === 'thread' && (typeof session.rootMessageId !== 'string' || !session.rootMessageId.startsWith('om_'))) {
    return {
      supported: false,
      platform,
      scope,
      ...(session.chatType ? { chatType: session.chatType } : {}),
      requireMention: false,
      ...(botName ? { botName } : {}),
      reason: 'missing_root_message',
    };
  }

  const resolveChatMode = deps.resolveChatMode ?? defaultResolveChatMode;
  const chatMode = session.chatType === 'p2p'
    ? 'p2p'
    : await resolveChatMode(appId, session.chatId, { allowNetwork: options.allowChatModeNetwork });
  const effectiveChatType: 'group' | 'p2p' | undefined = session.chatType
    ?? (chatMode === 'p2p' ? 'p2p' : chatMode === 'group' || chatMode === 'topic' ? 'group' : undefined);
  const mentionMode: GroupMentionMode = botInfo?.mentionMode ?? 'always';
  const requireMention = computeRequireMention({
    scope,
    chatType: effectiveChatType,
    chatMode,
    mentionMode,
  });

  return {
    supported: true,
    platform,
    scope,
    ...(effectiveChatType ? { chatType: effectiveChatType } : {}),
    chatMode,
    requireMention,
    appId,
    ...(botName ? { botName } : {}),
    ...(botInfo?.botOpenId ? { botOpenId: botInfo.botOpenId } : {}),
    chatId: session.chatId,
    ...(scope === 'thread' ? { rootMessageId: session.rootMessageId } : {}),
  };
}

function messageVerificationFetchers(deps: ImUserBridgeApiDeps): {
  fetchMessageDetail: NonNullable<ImUserBridgeApiDeps['fetchMessageDetail']>;
  fetchMessageThreadId: NonNullable<ImUserBridgeApiDeps['fetchMessageThreadId']>;
} {
  const fetchMessageDetail = deps.fetchMessageDetail ?? getMessageDetail;
  const fetchMessageThreadId: NonNullable<ImUserBridgeApiDeps['fetchMessageThreadId']> =
    deps.fetchMessageThreadId
    ?? (deps.fetchMessageDetail
      ? async (a, id, opts) => {
          try {
            const detail = await deps.fetchMessageDetail!(a, id, {
              userCardContent: false,
              ...opts,
            });
            return extractThreadIdFromDetail(detail);
          } catch (err) {
            if (opts?.signal?.aborted) throw err;
            return null;
          }
        }
      : getMessageThreadId);
  return { fetchMessageDetail, fetchMessageThreadId };
}

function getGateway(deps: ImUserBridgeApiDeps): ImUserBridgeGateway {
  return deps.gateway ?? createImUserBridgeGateway({
    forbiddenPorts: deps.forbiddenPorts,
    log: deps.log,
    now: deps.now,
  });
}

function deriveReactionOpenIds(
  bridges: readonly ImUserBridgeProbeEntry[],
  sessionAppId: string | undefined,
): ImUserBridgeProbeEntry[] {
  return bridges.map(bridge => {
    const source = bridge.user;
    if (!source) return bridge;
    const reactionOpenId = sessionAppId
      && source.openIdAppId === sessionAppId
      && SAFE_REACTION_OPEN_ID_RE.test(source.id)
      ? source.id
      : undefined;
    return {
      ...bridge,
      user: {
        id: source.id,
        name: source.name,
        ...(source.avatarUrl ? { avatarUrl: source.avatarUrl } : {}),
        ...(reactionOpenId ? { reactionOpenId } : {}),
      },
    };
  });
}

export async function handleImUserBridgeStatusRequest(
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ImUserBridgeApiDeps = {},
): Promise<void> {
  const rawPlatform = url.searchParams.get('platform')?.trim() || DEFAULT_PLATFORM;
  if (!isValidImUserBridgePlatform(rawPlatform)) {
    writeJson(res, 400, {
      ok: false,
      code: 'invalid_platform',
      error: 'invalid_platform',
      message: '无效的平台标识',
    });
    return;
  }
  const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
  const requestedAppId = url.searchParams.get('appId')?.trim() || undefined;
  if (requestedAppId !== undefined && !/^cli_[a-z0-9]+$/.test(requestedAppId)) {
    writeJson(res, 400, { ok: false, code: 'invalid_app_id', error: 'invalid_app_id', message: 'appId 格式非法' });
    return;
  }
  const session = sessionId ? deps.findSessionRecord?.(sessionId) : undefined;
  const sessionAppId = session ? (session.larkAppId || deps.defaultLarkAppId?.() || undefined) : undefined;
  if (sessionAppId && requestedAppId && sessionAppId !== requestedAppId) {
    writeJson(res, 400, { ok: false, code: 'app_id_mismatch', error: 'app_id_mismatch', message: 'appId 与会话不匹配' });
    return;
  }

  const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
  const enabledPluginIds = resolveEnabled(sessionAppId ?? requestedAppId);
  const gateway = getGateway(deps);
  const snapshot = await gateway.probeStatus(rawPlatform, enabledPluginIds);
  const hasReadyBridge = snapshot.bridges.some(
    bridge => bridge.ready && bridge.authenticated && bridge.capabilities.includes('send'),
  );

  let sessionContext: ImUserBridgeSessionContext | undefined;
  if (sessionId) {
    const resolved = await resolveSessionTarget(sessionId, rawPlatform, deps, {
      allowChatModeNetwork: snapshot.available,
    });
    sessionContext = {
      supported: resolved.supported,
      platform: resolved.platform,
      scope: resolved.scope,
      ...(resolved.chatType ? { chatType: resolved.chatType } : {}),
      ...(resolved.chatMode ? { chatMode: resolved.chatMode } : {}),
      requireMention: resolved.requireMention,
      ...(resolved.botName ? { botName: resolved.botName } : {}),
      canSend: resolved.supported && hasReadyBridge,
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
  }

  const responseBody: ImUserBridgeStatusApiResponse = {
    ok: true,
    available: snapshot.available,
    bridges: deriveReactionOpenIds(snapshot.bridges, sessionAppId),
    ...(sessionContext ? { sessionContext } : {}),
  };
  writeJson(res, 200, responseBody);
}

export async function handleSendAsUserRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  deps: ImUserBridgeApiDeps = {},
): Promise<void> {
  const log = deps.log ?? logger;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const requestedDeadlineMs = typeof deps.sendDeadlineMs === 'number'
    && Number.isFinite(deps.sendDeadlineMs)
    && deps.sendDeadlineMs > 0
    ? Math.floor(deps.sendDeadlineMs)
    : undefined;
  let totalDeadlineMs = Math.min(
    SEND_AS_USER_ATTACHMENTS_TOTAL_DEADLINE_MS,
    requestedDeadlineMs ?? SEND_AS_USER_ATTACHMENTS_TOTAL_DEADLINE_MS,
  );
  let deadlineAt = startedAt + totalDeadlineMs;
  const remainingBudgetMs = () => Math.max(0, deadlineAt - now());

  const deadlineController = new AbortController();
  let deadlineTimer: NodeJS.Timeout | undefined;
  let deadlineTimedOut = false;
  let clientDisconnected = false;

  const clearDeadlineTimer = () => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
  };

  const armDeadlineTimer = (ms: number) => {
    clearDeadlineTimer();
    if (deadlineController.signal.aborted) return;
    if (ms <= 0) {
      deadlineTimedOut = true;
      deadlineController.abort(new DOMException('send_as_user_deadline_exceeded', 'AbortError'));
      return;
    }
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      if (!deadlineController.signal.aborted) {
        deadlineTimedOut = true;
        deadlineController.abort(new DOMException('send_as_user_deadline_exceeded', 'AbortError'));
      }
    }, ms);
    deadlineTimer.unref?.();
  };

  const onClientDisconnect = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      deadlineController.abort(new DOMException('client_disconnected', 'AbortError'));
    }
  };
  res.on('close', onClientDisconnect);
  if (res.destroyed || res.writableEnded) onClientDisconnect();
  armDeadlineTimer(totalDeadlineMs);

  try {
    let rawBody: unknown;
    let rawBodyBytes = 0;
    try {
      if (deps.readBody) {
        rawBody = await raceWithSignal(
          deps.readBody(req, MAX_SEND_WITH_ATTACHMENTS_BODY_BYTES),
          deadlineController.signal,
        );
        rawBodyBytes = Buffer.byteLength(JSON.stringify(rawBody) ?? '');
      } else {
        const read = await readBoundedJsonBodyWithSize(
          req,
          MAX_SEND_WITH_ATTACHMENTS_BODY_BYTES,
          deadlineController.signal,
        );
        rawBody = read.value;
        rawBodyBytes = read.byteLength;
      }
    } catch (error) {
      if (clientDisconnected || res.destroyed || res.writableEnded) return;
      if (deadlineTimedOut || deadlineController.signal.aborted) {
        const durationMs = Math.max(0, now() - startedAt);
        log.warn(
          `[im-user-bridge] action=send-as-user status=error sessionId=${sessionId} `
          + `code=plugin_im_user_bridge_timeout httpStatus=504 durationMs=${durationMs}`,
        );
        writeJson(res, 504, {
          ok: false,
          code: 'plugin_im_user_bridge_timeout',
          error: 'plugin_im_user_bridge_timeout',
          message: '发送超时，已中止本次请求',
        }, { closeConnection: true });
        return;
      }
      if (error instanceof BodyTooLargeError || (error instanceof Error && error.message === 'body_too_large')) {
        writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '请求体过大' }, { closeConnection: true });
        return;
      }
      writeJson(res, 400, { ok: false, code: 'bad_json', error: 'bad_json', message: '请求体 JSON 格式无效' }, { closeConnection: true });
      return;
    }

    const parsedInput = parseSendAsUserClientBody(rawBody);
    if (!parsedInput.ok) {
      writeJson(res, parsedInput.status, {
        ok: false,
        code: parsedInput.code,
        error: parsedInput.code,
        message: parsedInput.message,
      });
      return;
    }
    const hasAttachments = (parsedInput.value.attachments?.length ?? 0) > 0;
    if (!hasAttachments && rawBodyBytes > MAX_SEND_BODY_BYTES) {
      writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '纯文本请求体过大' });
      return;
    }
    totalDeadlineMs = Math.min(
      hasAttachments ? SEND_AS_USER_ATTACHMENTS_TOTAL_DEADLINE_MS : SEND_AS_USER_TOTAL_DEADLINE_MS,
      requestedDeadlineMs ?? (hasAttachments
        ? SEND_AS_USER_ATTACHMENTS_TOTAL_DEADLINE_MS
        : SEND_AS_USER_TOTAL_DEADLINE_MS),
    );
    deadlineAt = startedAt + totalDeadlineMs;
    armDeadlineTimer(remainingBudgetMs());
    if (clientDisconnected || res.destroyed || res.writableEnded) return;
    if (deadlineTimedOut || deadlineController.signal.aborted || remainingBudgetMs() <= 0) {
      const durationMs = Math.max(0, now() - startedAt);
      log.warn(
        `[im-user-bridge] action=send-as-user status=error sessionId=${sessionId} `
        + `code=plugin_im_user_bridge_timeout httpStatus=504 durationMs=${durationMs}`,
      );
      writeJson(res, 504, {
        ok: false,
        code: 'plugin_im_user_bridge_timeout',
        error: 'plugin_im_user_bridge_timeout',
        message: '发送超时，已中止本次请求',
      });
      return;
    }

    const target = await resolveSessionTarget(sessionId, DEFAULT_PLATFORM, deps, {
      allowChatModeNetwork: false,
    });
    if (!target.supported) {
      const status = target.reason === 'session_not_found' ? 404 : 422;
      const code = target.reason ?? 'session_not_supported';
      writeJson(res, status, {
        ok: false,
        code,
        error: code,
        message: status === 404 ? '会话不存在' : '当前会话不支持以真人身份发送飞书消息',
      });
      return;
    }

    const appId = target.appId!;
    const chatId = target.chatId!;
    const scope = target.scope;
    const rootMessageId = target.rootMessageId;
    const textLength = Array.from(parsedInput.value.text).length;
    const { fetchMessageDetail, fetchMessageThreadId } = messageVerificationFetchers(deps);

    const failDeadline = (pluginId?: string) => {
      if (clientDisconnected || res.destroyed || res.writableEnded || res.headersSent) return;
      const durationMs = Math.max(0, now() - startedAt);
      log.warn(
        `[im-user-bridge] action=send-as-user status=error sessionId=${sessionId} appId=${appId} `
        + `chatId=${chatId} scope=${scope} pluginId=${pluginId ?? '-'} mentionBot=${parsedInput.value.mentionBot === true} `
        + `textLength=${textLength} code=plugin_im_user_bridge_timeout httpStatus=504 durationMs=${durationMs}`,
      );
      writeJson(res, 504, {
        ok: false,
        code: 'plugin_im_user_bridge_timeout',
        error: 'plugin_im_user_bridge_timeout',
        message: '发送超时，已中止本次请求',
      });
    };

    if (deadlineController.signal.aborted || remainingBudgetMs() <= 0) {
      failDeadline();
      return;
    }

    let verifiedReplyAnchor: ImUserBridgeMessageAnchor | undefined;
    if (parsedInput.value.replyToMessageId) {
      const verifyBudgetMs = Math.min(REPLY_TARGET_VERIFY_TIMEOUT_MS, remainingBudgetMs());
      const verified = await verifyReplyTargetInSession({
        appId,
        replyToMessageId: parsedInput.value.replyToMessageId,
        chatId,
        scope,
        rootMessageId,
        timeoutMs: verifyBudgetMs,
        parentDeadlineAt: deadlineAt,
        parentSignal: deadlineController.signal,
        now,
        fetchMessageDetail,
        fetchMessageThreadId,
      });
      if (!verified.ok) {
        if (verified.kind === 'deadline') {
          failDeadline();
          return;
        }
        writeJson(res, 400, {
          ok: false,
          code: 'reply_target_not_in_session',
          error: 'reply_target_not_in_session',
          message: '指定的回复目标消息不属于当前会话或无法校验',
        });
        return;
      }
      verifiedReplyAnchor = verified.anchor;
    }

    if (deadlineController.signal.aborted || remainingBudgetMs() <= 0) {
      failDeadline();
      return;
    }

    // Best-effort rootMessageAnchor enrichment: skip when remaining budget is tight
    // so decorative anchor resolution never starves the actual plugin send call.
    let rootMessageAnchor: ImUserBridgeMessageAnchor | undefined;
    const remainingBeforeAnchor = remainingBudgetMs();
    if (scope === 'thread' && rootMessageId && remainingBeforeAnchor > MIN_SEND_RESERVE_FOR_ANCHOR_MS) {
      const anchorBudgetMs = Math.min(
        ROOT_ANCHOR_FETCH_TIMEOUT_MS,
        remainingBeforeAnchor - MIN_SEND_RESERVE_FOR_ANCHOR_MS,
      );
      const { controller: anchorController, cleanup: cleanupAnchor } = createSubDeadlineController(
        anchorBudgetMs,
        deadlineController.signal,
      );
      try {
        const fetchAnchor = deps.fetchRootMessageAnchor
          ?? ((a, id, opts) => defaultFetchRootMessageAnchor(a, id, now, {
            timeoutMs: opts?.timeoutMs ?? anchorBudgetMs,
            signal: opts?.signal,
            fetchMessageDetail,
          }));
        rootMessageAnchor = await raceWithSignal(
          fetchAnchor(appId, rootMessageId, {
            timeoutMs: anchorBudgetMs,
            signal: anchorController.signal,
          }),
          anchorController.signal,
        ).catch(() => undefined);
      } finally {
        cleanupAnchor();
      }
    }

    const sendBudgetMs = remainingBudgetMs();
    if (deadlineController.signal.aborted || sendBudgetMs <= 0) {
      failDeadline();
      return;
    }

    const mentionBot: ImUserBridgeMentionBot = {
      enabled: parsedInput.value.mentionBot === true,
      ...(target.botName ? { botName: target.botName } : {}),
      ...(target.botOpenId ? { botOpenId: target.botOpenId } : {}),
      appId,
    };

    const replyToAnchor = verifiedReplyAnchor || parsedInput.value.replyToAnchor
      ? { ...parsedInput.value.replyToAnchor, ...verifiedReplyAnchor }
      : undefined;
    const sendPayload: ImUserBridgeSendRequest = {
      platform: DEFAULT_PLATFORM,
      sessionId,
      chatId,
      scope,
      ...(scope === 'thread' && rootMessageId ? { rootMessageId } : {}),
      ...(rootMessageAnchor ? { rootMessageAnchor } : {}),
      ...(parsedInput.value.replyToMessageId ? { replyToMessageId: parsedInput.value.replyToMessageId } : {}),
      ...(replyToAnchor ? { replyToAnchor } : {}),
      text: parsedInput.value.text,
      ...(parsedInput.value.editorType !== undefined ? { editorType: parsedInput.value.editorType } : {}),
      ...(parsedInput.value.title !== undefined ? { title: parsedInput.value.title } : {}),
      ...(parsedInput.value.mentions !== undefined ? { mentions: parsedInput.value.mentions } : {}),
      ...(parsedInput.value.emojis !== undefined ? { emojis: parsedInput.value.emojis } : {}),
      ...(parsedInput.value.attachments ? { attachments: parsedInput.value.attachments } : {}),
      mentionBot,
      ...(parsedInput.value.clientRequestId ? { clientRequestId: parsedInput.value.clientRequestId } : {}),
    };

    const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
    const enabledPluginIds = resolveEnabled(appId);
    const gateway = getGateway(deps);
    const outcome = await gateway.send(DEFAULT_PLATFORM, sendPayload, {
      enabledPluginIds,
      bridgePluginId: parsedInput.value.bridgePluginId,
      signal: deadlineController.signal,
      timeoutMs: sendBudgetMs,
    });

    if (deadlineController.signal.aborted) {
      failDeadline(outcome.pluginId);
      return;
    }

    const durationMs = Math.max(0, now() - startedAt);
    // Audit log intentionally omits message text and every credential/token.
    if (outcome.ok) {
      log.info(
        `[im-user-bridge] action=send-as-user status=ok sessionId=${sessionId} appId=${appId} `
        + `chatId=${chatId} scope=${scope} pluginId=${outcome.pluginId} mentionBot=${mentionBot.enabled} `
        + `textLength=${textLength} messageId=${outcome.result.messageId} durationMs=${durationMs}`,
      );
      writeJson(res, 200, {
        ok: true,
        pluginId: outcome.pluginId,
        platform: outcome.result.platform,
        messageId: outcome.result.messageId,
        ...(outcome.result.openMessageId ? { openMessageId: outcome.result.openMessageId } : {}),
        ...(outcome.result.senderName ? { senderName: outcome.result.senderName } : {}),
        ...(outcome.result.sentAt !== undefined ? { sentAt: outcome.result.sentAt } : {}),
      });
      return;
    }

    log.warn(
      `[im-user-bridge] action=send-as-user status=error sessionId=${sessionId} appId=${appId} `
      + `chatId=${chatId} scope=${scope} pluginId=${outcome.pluginId ?? '-'} mentionBot=${mentionBot.enabled} `
      + `textLength=${textLength} code=${outcome.code} httpStatus=${outcome.status} durationMs=${durationMs}`,
    );
    writeJson(res, outcome.status, {
      ok: false,
      code: outcome.code,
      error: outcome.code,
      message: outcome.message,
      ...(outcome.candidates ? { candidates: outcome.candidates } : {}),
    });
  } finally {
    clearDeadlineTimer();
    res.off('close', onClientDisconnect);
  }
}

export async function handleReactAsUserRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  deps: ImUserBridgeApiDeps = {},
): Promise<void> {
  const log = deps.log ?? logger;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const requestedDeadlineMs = typeof deps.reactDeadlineMs === 'number'
    && Number.isFinite(deps.reactDeadlineMs)
    && deps.reactDeadlineMs > 0
    ? Math.floor(deps.reactDeadlineMs)
    : REACT_AS_USER_TOTAL_DEADLINE_MS;
  const totalDeadlineMs = Math.min(REACT_AS_USER_TOTAL_DEADLINE_MS, requestedDeadlineMs);
  const deadlineAt = startedAt + totalDeadlineMs;
  const remainingBudgetMs = () => Math.max(0, deadlineAt - now());
  const deadlineController = new AbortController();
  let deadlineTimedOut = false;
  let clientDisconnected = false;
  const deadlineTimer = setTimeout(() => {
    if (!deadlineController.signal.aborted) {
      deadlineTimedOut = true;
      deadlineController.abort(new DOMException('react_as_user_deadline_exceeded', 'AbortError'));
    }
  }, totalDeadlineMs);
  deadlineTimer.unref?.();
  const onClientDisconnect = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      deadlineController.abort(new DOMException('client_disconnected', 'AbortError'));
    }
  };
  res.on('close', onClientDisconnect);
  if (res.destroyed || res.writableEnded) onClientDisconnect();

  try {
    let rawBody: unknown;
    try {
      rawBody = deps.readBody
        ? await raceWithSignal(deps.readBody(req, MAX_SEND_BODY_BYTES), deadlineController.signal)
        : await readBoundedJsonBody(req, MAX_SEND_BODY_BYTES, deadlineController.signal);
    } catch (error) {
      if (clientDisconnected || res.destroyed || res.writableEnded) return;
      if (deadlineTimedOut || deadlineController.signal.aborted) {
        log.warn(
          `[im-user-bridge] action=react-as-user status=error sessionId=${sessionId} `
          + 'code=plugin_im_user_bridge_timeout httpStatus=504',
        );
        writeJson(res, 504, {
          ok: false,
          code: 'plugin_im_user_bridge_timeout',
          error: 'plugin_im_user_bridge_timeout',
          message: '表情回应超时，已中止本次请求',
        }, { closeConnection: true });
        return;
      }
      if (error instanceof BodyTooLargeError || (error instanceof Error && error.message === 'body_too_large')) {
        writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '请求体过大' }, { closeConnection: true });
        return;
      }
      writeJson(res, 400, { ok: false, code: 'bad_json', error: 'bad_json', message: '请求体 JSON 格式无效' }, { closeConnection: true });
      return;
    }
    const parsedInput = parseReactAsUserClientBody(rawBody);
    if (!parsedInput.ok) {
      writeJson(res, parsedInput.status, {
        ok: false,
        code: parsedInput.code,
        error: parsedInput.code,
        message: parsedInput.message,
      });
      return;
    }

    const target = await resolveSessionTarget(sessionId, DEFAULT_PLATFORM, deps, {
      allowChatModeNetwork: false,
    });
    if (!target.supported) {
      const status = target.reason === 'session_not_found' ? 404 : 422;
      const code = target.reason ?? 'session_not_supported';
      writeJson(res, status, {
        ok: false,
        code,
        error: code,
        message: status === 404 ? '会话不存在' : '当前会话不支持以真人身份添加表情回应',
      });
      return;
    }
    const appId = target.appId!;
    const chatId = target.chatId!;
    const scope = target.scope;
    const rootMessageId = target.rootMessageId;
    const failDeadline = (pluginId?: string) => {
      if (clientDisconnected || res.destroyed || res.writableEnded || res.headersSent) return;
      log.warn(
        `[im-user-bridge] action=react-as-user status=error sessionId=${sessionId} appId=${appId} `
        + `chatId=${chatId} pluginId=${pluginId ?? '-'} reactAction=${parsedInput.value.action} `
        + `code=plugin_im_user_bridge_timeout httpStatus=504`,
      );
      writeJson(res, 504, {
        ok: false,
        code: 'plugin_im_user_bridge_timeout',
        error: 'plugin_im_user_bridge_timeout',
        message: '表情回应超时，已中止本次请求',
      });
    };
    if (deadlineController.signal.aborted || remainingBudgetMs() <= 0) {
      failDeadline();
      return;
    }

    const { fetchMessageDetail, fetchMessageThreadId } = messageVerificationFetchers(deps);
    const verified = await verifyReplyTargetInSession({
      appId,
      replyToMessageId: parsedInput.value.messageId,
      chatId,
      scope,
      rootMessageId,
      timeoutMs: Math.min(REPLY_TARGET_VERIFY_TIMEOUT_MS, remainingBudgetMs()),
      parentDeadlineAt: deadlineAt,
      parentSignal: deadlineController.signal,
      now,
      fetchMessageDetail,
      fetchMessageThreadId,
    });
    if (!verified.ok) {
      if (verified.kind === 'deadline') {
        failDeadline();
        return;
      }
      writeJson(res, 400, {
        ok: false,
        code: 'react_target_not_in_session',
        error: 'react_target_not_in_session',
        message: '指定的表情回应目标消息不属于当前会话或无法校验',
      });
      return;
    }
    const reactBudgetMs = remainingBudgetMs();
    if (deadlineController.signal.aborted || reactBudgetMs <= 0) {
      failDeadline();
      return;
    }

    const payload: ImUserBridgeReactRequest = {
      platform: DEFAULT_PLATFORM,
      chatId,
      messageId: parsedInput.value.messageId,
      ...(verified.anchor ? { messageAnchor: verified.anchor } : {}),
      emojiType: parsedInput.value.emojiType,
      action: parsedInput.value.action,
    };
    const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
    const outcome = await getGateway(deps).react(DEFAULT_PLATFORM, payload, {
      enabledPluginIds: resolveEnabled(appId),
      bridgePluginId: parsedInput.value.bridgePluginId,
      signal: deadlineController.signal,
      timeoutMs: reactBudgetMs,
    });
    if (deadlineController.signal.aborted) {
      failDeadline(outcome.pluginId);
      return;
    }
    if (outcome.ok) {
      log.info(
        `[im-user-bridge] action=react-as-user status=ok sessionId=${sessionId} appId=${appId} `
        + `chatId=${chatId} pluginId=${outcome.pluginId} reactAction=${parsedInput.value.action} `
        + `messageId=${parsedInput.value.messageId}`,
      );
      writeJson(res, 200, { ok: true, pluginId: outcome.pluginId });
      return;
    }
    log.warn(
      `[im-user-bridge] action=react-as-user status=error sessionId=${sessionId} appId=${appId} `
      + `chatId=${chatId} pluginId=${outcome.pluginId ?? '-'} reactAction=${parsedInput.value.action} `
      + `code=${outcome.code} httpStatus=${outcome.status}`,
    );
    writeJson(res, outcome.status, {
      ok: false,
      code: outcome.code,
      error: outcome.code,
      message: outcome.message,
      ...(outcome.candidates ? { candidates: outcome.candidates } : {}),
    });
  } finally {
    clearTimeout(deadlineTimer);
    res.off('close', onClientDisconnect);
  }
}

export async function handleImUserBridgeMembersRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ImUserBridgeApiDeps = {},
): Promise<void> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const deadlineController = new AbortController();
  let deadlineTimedOut = false;
  let clientDisconnected = false;
  const deadlineTimer = setTimeout(() => {
    if (!deadlineController.signal.aborted) {
      deadlineTimedOut = true;
      deadlineController.abort(new DOMException('members_deadline_exceeded', 'AbortError'));
    }
  }, MEMBERS_TOTAL_DEADLINE_MS);
  deadlineTimer.unref?.();
  const onClientDisconnect = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      deadlineController.abort(new DOMException('client_disconnected', 'AbortError'));
    }
  };
  res.on('close', onClientDisconnect);
  if (res.destroyed || res.writableEnded) onClientDisconnect();
  try {
    let rawBody: unknown;
    try {
      rawBody = deps.readBody
        ? await raceWithSignal(deps.readBody(req, MAX_SEND_BODY_BYTES), deadlineController.signal)
        : await readBoundedJsonBody(req, MAX_SEND_BODY_BYTES, deadlineController.signal);
    } catch (error) {
      if (clientDisconnected || res.destroyed || res.writableEnded) return;
      if (deadlineTimedOut || deadlineController.signal.aborted) {
        writeJson(res, 504, {
          ok: false,
          code: 'plugin_im_user_bridge_timeout',
          error: 'plugin_im_user_bridge_timeout',
          message: '成员查询超时',
        }, { closeConnection: true });
        return;
      }
      if (error instanceof BodyTooLargeError || (error instanceof Error && error.message === 'body_too_large')) {
        writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '请求体过大' }, { closeConnection: true });
      } else {
        writeJson(res, 400, { ok: false, code: 'bad_json', error: 'bad_json', message: '请求体 JSON 格式无效' }, { closeConnection: true });
      }
      return;
    }
    const parsed = parseImUserBridgeMembersClientBody(rawBody);
    if (!parsed.ok) {
      writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.code, message: parsed.message });
      return;
    }
    const target = await resolveSessionTarget(parsed.value.sessionId, DEFAULT_PLATFORM, deps, {
      allowChatModeNetwork: true,
    });
    if (!target.supported) {
      const status = target.reason === 'session_not_found' ? 404 : 422;
      const code = target.reason ?? 'session_not_supported';
      writeJson(res, status, {
        ok: false,
        code,
        error: code,
        message: status === 404 ? '会话不存在' : '当前会话不支持查询成员',
      });
      return;
    }
    if (!target.chatType) {
      writeJson(res, 422, {
        ok: false,
        code: 'chat_type_unavailable',
        error: 'chat_type_unavailable',
        message: '无法权威确定会话类型',
      });
      return;
    }
    const appId = target.appId!;
    const payload: ImUserBridgeMembersRequest = {
      platform: DEFAULT_PLATFORM,
      sessionId: parsed.value.sessionId,
      chatId: target.chatId!,
      scope: target.scope,
      chatType: target.chatType,
      ...(parsed.value.q ? { q: parsed.value.q } : {}),
      ...(parsed.value.limit !== undefined ? { limit: parsed.value.limit } : {}),
    };
    const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
    const outcome = await getGateway(deps).members(DEFAULT_PLATFORM, payload, {
      enabledPluginIds: resolveEnabled(appId),
      bridgePluginId: parsed.value.pluginId,
      signal: deadlineController.signal,
      timeoutMs: Math.max(0, MEMBERS_TOTAL_DEADLINE_MS - (now() - startedAt)),
    });
    if (clientDisconnected || res.destroyed || res.writableEnded) return;
    if (deadlineController.signal.aborted) {
      writeJson(res, 504, {
        ok: false,
        code: 'plugin_im_user_bridge_timeout',
        error: 'plugin_im_user_bridge_timeout',
        message: '成员查询超时',
      });
      return;
    }
    if (outcome.ok) {
      writeJson(res, 200, outcome.result);
      return;
    }
    writeJson(res, outcome.status, {
      ok: false,
      code: outcome.code,
      error: outcome.code,
      message: outcome.message,
      ...(outcome.candidates ? { candidates: outcome.candidates } : {}),
    });
  } finally {
    clearTimeout(deadlineTimer);
    res.off('close', onClientDisconnect);
  }
}

function parseBridgeOperationQuery(url: URL): { platform: string; pluginId?: string } | { error: string } {
  const platform = url.searchParams.get('platform')?.trim() || DEFAULT_PLATFORM;
  if (!isValidImUserBridgePlatform(platform)) return { error: 'invalid_platform' };
  const rawPluginId = url.searchParams.get('pluginId')?.trim();
  if (rawPluginId && !isValidPluginId(rawPluginId)) return { error: 'invalid_bridge_plugin_id' };
  return { platform, ...(rawPluginId ? { pluginId: rawPluginId } : {}) };
}

function createLocalBridgeOperationDeadline(res: ServerResponse): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('bridge_operation_deadline_exceeded', 'AbortError'));
  }, BRIDGE_OPERATION_PROXY_TIMEOUT_MS);
  timer.unref?.();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new DOMException('client_disconnected', 'AbortError'));
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      res.off('close', onClose);
    },
  };
}

export async function handleImUserBridgeEmojisRequest(
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ImUserBridgeApiDeps = {},
): Promise<void> {
  const query = parseBridgeOperationQuery(url);
  if ('error' in query) {
    writeJson(res, 400, { ok: false, code: query.error, error: query.error, message: '查询参数格式非法' });
    return;
  }
  const deadline = createLocalBridgeOperationDeadline(res);
  try {
    const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
    const outcome = await getGateway(deps).emojis(query.platform, {
      enabledPluginIds: resolveEnabled(),
      bridgePluginId: query.pluginId,
      signal: deadline.signal,
      timeoutMs: BRIDGE_OPERATION_PROXY_TIMEOUT_MS,
    });
    if (outcome.ok) {
      writeJson(res, 200, outcome.result);
      return;
    }
    writeJson(res, outcome.status, {
      ok: false,
      code: outcome.code,
      error: outcome.code,
      message: outcome.message,
      ...(outcome.candidates ? { candidates: outcome.candidates } : {}),
    });
  } finally {
    deadline.cleanup();
  }
}

export async function handleImUserBridgeEmojiMediaRequest(
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ImUserBridgeApiDeps = {},
): Promise<void> {
  const query = parseBridgeOperationQuery(url);
  if ('error' in query) {
    writeJson(res, 400, { ok: false, code: query.error, error: query.error, message: '查询参数格式非法' });
    return;
  }
  const key = url.searchParams.get('key');
  if (!isValidImUserBridgeEmojiMediaKey(key)) {
    writeJson(res, 400, {
      ok: false,
      code: 'invalid_emoji_media_key',
      error: 'invalid_emoji_media_key',
      message: '表情媒体 key 格式非法',
    });
    return;
  }
  const deadline = createLocalBridgeOperationDeadline(res);
  try {
    const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
    const outcome = await getGateway(deps).emojiMedia(query.platform, key, {
      enabledPluginIds: resolveEnabled(),
      bridgePluginId: query.pluginId,
      signal: deadline.signal,
      timeoutMs: BRIDGE_OPERATION_PROXY_TIMEOUT_MS,
    });
    if (outcome.ok) {
      res.writeHead(200, {
        'content-type': outcome.result.contentType,
        'content-length': String(outcome.result.bytes.byteLength),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
      });
      res.end(outcome.result.bytes);
      return;
    }
    writeJson(res, outcome.status, {
      ok: false,
      code: outcome.code,
      error: outcome.code,
      message: outcome.message,
      ...(outcome.candidates ? { candidates: outcome.candidates } : {}),
    });
  } finally {
    deadline.cleanup();
  }
}

export interface DashboardImUserBridgeHttpDeps {
  identity: DashboardRequestIdentity | null;
  csrfTokens: ControlCsrfTokens;
  ownerOf: (sessionId: string) => string | undefined;
  proxyToDaemon: (larkAppId: string, path: string, init: RequestInit) => Promise<Response>;
  statusDeps?: ImUserBridgeApiDeps;
  proxyTimeoutMs?: number;
  maxProxyResponseBytes?: number;
}

export interface ForwardDaemonProxyResponseParams {
  res: ServerResponse;
  owner: string;
  path: string;
  init: Omit<RequestInit, 'signal'>;
  timeoutMs: number;
  timeoutReason: string;
  timeoutMessage: string;
  unreachableMessage: string;
  proxyToDaemon: DashboardImUserBridgeHttpDeps['proxyToDaemon'];
  maxResponseBytes?: number;
}

function resolveProxyTimeoutMs(defaultMs: number, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.min(defaultMs, Math.floor(overrideMs));
  }
  return defaultMs;
}

function resolveMaxProxyResponseBytes(overrideBytes?: number): number {
  if (typeof overrideBytes === 'number' && Number.isFinite(overrideBytes) && overrideBytes > 0) {
    return Math.floor(overrideBytes);
  }
  return MAX_DAEMON_PROXY_RESPONSE_BYTES;
}

async function readBoundedResponseText(
  upstream: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    void upstream.body?.cancel?.(signal.reason).catch(() => {});
    throw signal.reason ?? new DOMException('aborted', 'AbortError');
  }
  const rawContentLength = upstream.headers?.get?.('content-length');
  const contentLength = rawContentLength !== null && rawContentLength !== undefined && rawContentLength.trim() !== ''
    ? Number(rawContentLength)
    : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void upstream.body?.cancel?.().catch(() => {});
    throw new ProxyResponseTooLargeError();
  }

  const hasCustomText = Object.prototype.hasOwnProperty.call(upstream, 'text');
  if (!hasCustomText && upstream.body && typeof upstream.body.getReader === 'function') {
    const reader = upstream.body.getReader();
    const onAbort = () => {
      void reader.cancel(signal.reason).catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const readPromise = reader.read();
        const { done, value } = await raceWithSignal(readPromise, signal);
        if (done) break;
        if (value) {
          const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
          if (buf.byteLength > 0) {
            total += buf.byteLength;
            if (total > maxBytes) {
              void reader.cancel().catch(() => {});
              throw new ProxyResponseTooLargeError();
            }
            chunks.push(buf);
          }
        }
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } finally {
      signal.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be cancelled/released.
      }
    }
  }

  const text = await raceWithSignal(upstream.text(), signal);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ProxyResponseTooLargeError();
  }
  return text;
}

async function readDashboardJsonBodyWithSize(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  timeoutMs: number,
): Promise<
  | { ok: true; value: unknown; byteLength: number }
  | { ok: false }
> {
  if (res.destroyed || res.writableEnded || res.headersSent) {
    return { ok: false };
  }
  const controller = new AbortController();
  let timedOut = false;
  let clientDisconnected = false;
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      timedOut = true;
      controller.abort(new DOMException('request_body_timeout', 'TimeoutError'));
    }
  }, timeoutMs);
  timer.unref?.();
  const onClientClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      controller.abort(new DOMException('client_disconnected', 'AbortError'));
    }
  };
  res.on('close', onClientClose);
  if (res.destroyed || res.writableEnded) onClientClose();
  try {
    const read = await readBoundedJsonBodyWithSize(req, maxBytes, controller.signal);
    return { ok: true, value: read.value, byteLength: read.byteLength };
  } catch (error) {
    if (clientDisconnected || res.destroyed || res.writableEnded || res.headersSent) {
      return { ok: false };
    }
    if (timedOut || controller.signal.aborted) {
      writeJson(res, 408, {
        ok: false,
        code: 'request_timeout',
        error: 'request_timeout',
        message: '读取请求体超时',
      }, { closeConnection: true });
      return { ok: false };
    }
    if (error instanceof BodyTooLargeError) {
      writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '请求体过大' }, { closeConnection: true });
      return { ok: false };
    }
    writeJson(res, 400, { ok: false, code: 'bad_json', error: 'bad_json', message: '请求体 JSON 格式无效' }, { closeConnection: true });
    return { ok: false };
  } finally {
    clearTimeout(timer);
    res.off('close', onClientClose);
  }
}

export async function forwardDaemonProxyResponse(
  params: ForwardDaemonProxyResponseParams,
): Promise<true> {
  const {
    res,
    owner,
    path,
    init,
    timeoutMs,
    timeoutReason,
    timeoutMessage,
    unreachableMessage,
    proxyToDaemon,
  } = params;
  const canWriteResponse = () => !res.destroyed && !res.writableEnded && !res.headersSent;
  if (!canWriteResponse()) return true;

  const maxResponseBytes = resolveMaxProxyResponseBytes(params.maxResponseBytes);
  const controller = new AbortController();
  let timedOut = false;
  let clientDisconnected = false;

  const proxyTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      timedOut = true;
      controller.abort(new DOMException(timeoutReason, 'TimeoutError'));
    }
  }, timeoutMs);
  proxyTimer.unref?.();

  const onClientClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      controller.abort(new DOMException('client_disconnected', 'AbortError'));
    }
  };
  res.on('close', onClientClose);
  if (res.destroyed || res.writableEnded) onClientClose();

  const writeTimeoutIfOpen = () => {
    if (!clientDisconnected && canWriteResponse()) {
      writeJson(res, 504, {
        ok: false,
        code: 'daemon_timeout',
        error: 'daemon_timeout',
        message: timeoutMessage,
      });
    }
  };

  try {
    if (controller.signal.aborted) {
      if (timedOut) writeTimeoutIfOpen();
      return true;
    }

    const upstreamPromise = proxyToDaemon(owner, path, {
      ...init,
      signal: controller.signal,
    });
    upstreamPromise.then(
      lateResponse => {
        if (controller.signal.aborted) {
          void lateResponse?.body?.cancel?.(controller.signal.reason).catch(() => {});
        }
      },
      () => {},
    );
    const upstream = await raceWithSignal(upstreamPromise, controller.signal);
    if (controller.signal.aborted) {
      void upstream.body?.cancel?.(controller.signal.reason).catch(() => {});
      writeTimeoutIfOpen();
      return true;
    }
    if (clientDisconnected || !canWriteResponse()) {
      void upstream.body?.cancel?.().catch(() => {});
      return true;
    }

    const text = await readBoundedResponseText(upstream, maxResponseBytes, controller.signal);
    if (controller.signal.aborted) {
      writeTimeoutIfOpen();
      return true;
    }
    if (clientDisconnected || !canWriteResponse()) return true;

    const payload = Buffer.from(text, 'utf8');
    res.writeHead(upstream.status, {
      'content-type': 'application/json; charset=utf-8',
      ...(upstream.status !== 204 && upstream.status !== 304
        ? { 'content-length': String(payload.byteLength) }
        : {}),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(payload);
    return true;
  } catch (err: any) {
    if (clientDisconnected || !canWriteResponse()) return true;
    if (err instanceof ProxyResponseTooLargeError) {
      writeJson(res, 502, {
        ok: false,
        code: 'daemon_response_too_large',
        error: 'daemon_response_too_large',
        message: unreachableMessage,
      });
      return true;
    }
    const isTimeout = timedOut
      || err?.name === 'TimeoutError'
      || err?.name === 'AbortError';
    writeJson(res, isTimeout ? 504 : 502, {
      ok: false,
      code: isTimeout ? 'daemon_timeout' : 'daemon_unreachable',
      error: isTimeout ? 'daemon_timeout' : 'daemon_unreachable',
      message: isTimeout ? timeoutMessage : unreachableMessage,
    });
    return true;
  } finally {
    clearTimeout(proxyTimer);
    res.off('close', onClientClose);
  }
}

/**
 * Dashboard HTTP server gateway for bridge status/runtime operations and
 * session-scoped send/react actions. Enforces admin authority and control
 * CSRF/Origin checks; session-scoped member queries are proxied to the owning
 * daemon IPC server while emoji catalog/media queries use local plugin access.
 */
export async function handleDashboardImUserBridgeHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DashboardImUserBridgeHttpDeps,
): Promise<boolean> {
  if (url.pathname === '/api/im-user-bridge/emojis' || url.pathname === '/api/im-user-bridge/emoji-media') {
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      writeJson(res, 405, {
        ok: false,
        code: 'method_not_allowed',
        error: 'method_not_allowed',
        message: '仅支持 GET 请求',
      });
      return true;
    }
    if (!deps.identity || !deps.identity.canManageHost) {
      writeJson(res, 403, {
        ok: false,
        code: 'admin_required',
        error: 'admin_required',
        message: '仅管理员可查询用户身份桥接表情',
      });
      return true;
    }
    const originState = controlRequestOriginState(req.headers);
    if (
      originState === 'foreign'
      || (originState === 'unknown' && req.headers.referer && !refererMatchesHost(req.headers))
    ) {
      writeJson(res, 403, {
        ok: false,
        code: 'control_origin_forbidden',
        error: 'control_origin_forbidden',
        message: '拒绝跨站来源请求',
      });
      return true;
    }
    if (url.pathname.endsWith('/emoji-media')) {
      await handleImUserBridgeEmojiMediaRequest(req, res, url, deps.statusDeps);
    } else {
      await handleImUserBridgeEmojisRequest(req, res, url, deps.statusDeps);
    }
    return true;
  }

  if (url.pathname === '/api/im-user-bridge/members') {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      writeJson(res, 405, {
        ok: false,
        code: 'method_not_allowed',
        error: 'method_not_allowed',
        message: '仅支持 POST 请求',
      });
      return true;
    }
    if (!deps.identity || !deps.identity.canManageHost) {
      writeJson(res, 403, {
        ok: false,
        code: 'admin_required',
        error: 'admin_required',
        message: '仅管理员可查询会话成员',
      });
      return true;
    }
    const csrfVerdict = guardControlRequest({
      headers: req.headers,
      authSessionId: deps.identity.authSessionId,
      tokens: deps.csrfTokens,
    });
    if (!csrfVerdict.ok) {
      writeJson(res, csrfVerdict.status, {
        ok: false,
        code: csrfVerdict.error,
        error: csrfVerdict.error,
        message: '跨站或 CSRF 校验失败，请刷新页面后重试',
      });
      return true;
    }
    const membersTimeoutMs = resolveProxyTimeoutMs(MEMBERS_PROXY_TIMEOUT_MS, deps.proxyTimeoutMs);
    const bodyRead = await readDashboardJsonBodyWithSize(req, res, MAX_SEND_BODY_BYTES, membersTimeoutMs);
    if (!bodyRead.ok) return true;
    const rawBody = bodyRead.value;
    const parsed = parseImUserBridgeMembersClientBody(rawBody);
    if (!parsed.ok) {
      writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.code, message: parsed.message });
      return true;
    }
    const owner = deps.ownerOf(parsed.value.sessionId);
    if (!owner) {
      writeJson(res, 404, {
        ok: false,
        code: 'unknown_session',
        error: 'unknown_session',
        message: '会话不存在',
      });
      return true;
    }
    return forwardDaemonProxyResponse({
      res,
      owner,
      path: '/api/im-user-bridge/members',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsed.value),
      },
      timeoutMs: membersTimeoutMs,
      timeoutReason: 'daemon_members_timeout',
      timeoutMessage: '查询会话成员失败',
      unreachableMessage: '查询会话成员失败',
      proxyToDaemon: deps.proxyToDaemon,
      maxResponseBytes: deps.maxProxyResponseBytes,
    });
  }

  if (url.pathname === '/api/im-user-bridge/status') {
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      writeJson(res, 405, {
        ok: false,
        code: 'method_not_allowed',
        error: 'method_not_allowed',
        message: '仅支持 GET 请求',
      });
      return true;
    }
    if (!deps.identity || !deps.identity.canManageHost) {
      writeJson(res, 403, {
        ok: false,
        code: 'admin_required',
        error: 'admin_required',
        message: '仅管理员可查询用户身份桥接状态',
      });
      return true;
    }
    const originState = controlRequestOriginState(req.headers);
    if (
      originState === 'foreign'
      || (originState === 'unknown' && req.headers.referer && !refererMatchesHost(req.headers))
    ) {
      writeJson(res, 403, {
        ok: false,
        code: 'control_origin_forbidden',
        error: 'control_origin_forbidden',
        message: '拒绝跨站来源请求',
      });
      return true;
    }
    const sessionId = url.searchParams.get('sessionId')?.trim();
    if (sessionId) {
      const owner = deps.ownerOf(sessionId);
      if (owner) {
        return forwardDaemonProxyResponse({
          res,
          owner,
          path: `/api/im-user-bridge/status${url.search}`,
          init: { method: 'GET' },
          timeoutMs: resolveProxyTimeoutMs(STATUS_PROXY_TIMEOUT_MS, deps.proxyTimeoutMs),
          timeoutReason: 'daemon_status_timeout',
          timeoutMessage: '查询桥接状态失败',
          unreachableMessage: '查询桥接状态失败',
          proxyToDaemon: deps.proxyToDaemon,
          maxResponseBytes: deps.maxProxyResponseBytes,
        });
      }
    }
    await handleImUserBridgeStatusRequest(req, res, url, deps.statusDeps);
    return true;
  }

  const actionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(send-as-user|react-as-user)$/);
  if (actionMatch) {
    const actionKind = actionMatch[2] as 'send-as-user' | 'react-as-user';
    if (req.method !== 'POST') {
      writeJson(res, 405, {
        ok: false,
        code: 'method_not_allowed',
        error: 'method_not_allowed',
        message: '仅支持 POST 请求',
      });
      return true;
    }
    if (!deps.identity || !deps.identity.canManageHost) {
      writeJson(res, 403, {
        ok: false,
        code: 'admin_required',
        error: 'admin_required',
        message: actionKind === 'send-as-user' ? '仅管理员可使用真人身份发送消息' : '仅管理员可使用真人身份添加表情回应',
      });
      return true;
    }
    const csrfVerdict = guardControlRequest({
      headers: req.headers,
      authSessionId: deps.identity.authSessionId,
      tokens: deps.csrfTokens,
    });
    if (!csrfVerdict.ok) {
      writeJson(res, csrfVerdict.status, {
        ok: false,
        code: csrfVerdict.error,
        error: csrfVerdict.error,
        message: '跨站或 CSRF 校验失败，请刷新页面后重试',
      });
      return true;
    }

    let sid: string;
    try {
      sid = decodeURIComponent(actionMatch[1]);
    } catch {
      writeJson(res, 400, {
        ok: false,
        code: 'invalid_session_id',
        error: 'invalid_session_id',
        message: '无效的会话 ID',
      });
      return true;
    }

    const bodyReadTimeoutMs = resolveProxyTimeoutMs(
      actionKind === 'send-as-user' ? SEND_AS_USER_ATTACHMENTS_PROXY_TIMEOUT_MS : REACT_AS_USER_PROXY_TIMEOUT_MS,
      deps.proxyTimeoutMs,
    );
    const bodyRead = await readDashboardJsonBodyWithSize(
      req,
      res,
      actionKind === 'send-as-user' ? MAX_SEND_WITH_ATTACHMENTS_BODY_BYTES : MAX_SEND_BODY_BYTES,
      bodyReadTimeoutMs,
    );
    if (!bodyRead.ok) return true;
    const rawBody = bodyRead.value;
    const rawBodyBytes = bodyRead.byteLength;

    // Fail fast at the Dashboard edge on target tampering and malformed input
    // before touching any daemon. Text-only sends retain their original cap.
    let parsedBody: ParsedSendAsUserInput | ParsedReactAsUserInput;
    let hasAttachments = false;
    if (actionKind === 'send-as-user') {
      const parsedInput = parseSendAsUserClientBody(rawBody);
      if (!parsedInput.ok) {
        writeJson(res, parsedInput.status, {
          ok: false,
          code: parsedInput.code,
          error: parsedInput.code,
          message: parsedInput.message,
        });
        return true;
      }
      parsedBody = parsedInput.value;
      hasAttachments = (parsedInput.value.attachments?.length ?? 0) > 0;
      if (!hasAttachments && rawBodyBytes > MAX_SEND_BODY_BYTES) {
        writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '纯文本请求体过大' });
        return true;
      }
    } else {
      const parsedInput = parseReactAsUserClientBody(rawBody);
      if (!parsedInput.ok) {
        writeJson(res, parsedInput.status, {
          ok: false,
          code: parsedInput.code,
          error: parsedInput.code,
          message: parsedInput.message,
        });
        return true;
      }
      parsedBody = parsedInput.value;
    }

    const owner = deps.ownerOf(sid);
    if (!owner) {
      writeJson(res, 404, {
        ok: false,
        code: 'unknown_session',
        error: 'unknown_session',
        message: '会话不存在',
      });
      return true;
    }

    const proxyTimeoutMs = resolveProxyTimeoutMs(
      actionKind === 'react-as-user'
        ? REACT_AS_USER_PROXY_TIMEOUT_MS
        : hasAttachments
          ? SEND_AS_USER_ATTACHMENTS_PROXY_TIMEOUT_MS
          : SEND_AS_USER_PROXY_TIMEOUT_MS,
      deps.proxyTimeoutMs,
    );
    return forwardDaemonProxyResponse({
      res,
      owner,
      path: `/api/sessions/${encodeURIComponent(sid)}/${actionKind}`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsedBody),
      },
      timeoutMs: proxyTimeoutMs,
      timeoutReason: 'daemon_send_timeout',
      timeoutMessage: actionKind === 'send-as-user'
        ? '发送超时，请检查飞书或插件状态'
        : '表情回应超时，请检查插件状态',
      unreachableMessage: '无法连接到所属 Bot 进程',
      proxyToDaemon: deps.proxyToDaemon,
      maxResponseBytes: deps.maxProxyResponseBytes,
    });
  }

  return false;
}
