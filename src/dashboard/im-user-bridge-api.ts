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
  isValidImUserBridgePlatform,
  PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH,
  sanitizeBridgeText,
  type ImUserBridgeMentionBot,
  type ImUserBridgeMessageAnchor,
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
const ROOT_ANCHOR_CACHE_TTL_MS = 5 * 60_000;
const ROOT_ANCHOR_CACHE_MAX_ENTRIES = 256;
const ROOT_ANCHOR_FETCH_TIMEOUT_MS = 2_500;
const REPLY_TARGET_VERIFY_TIMEOUT_MS = 2_500;
const SEND_AS_USER_TOTAL_DEADLINE_MS = 18_000;
const MIN_SEND_RESERVE_FOR_ANCHOR_MS = 3_000;
const MIN_USER_PROFILE_BUDGET_MS = 200;
const CHAT_MODE_FETCH_TIMEOUT_MS = 2_000;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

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
  /** End-to-end deadline for `POST /api/sessions/:id/send-as-user` (default 18s, below Dashboard's 20s proxy timeout). */
  sendDeadlineMs?: number;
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
  mentionBot?: boolean;
  replyToMessageId?: string;
  replyToAnchor?: ImUserBridgeMessageAnchor;
  bridgePluginId?: string;
  clientRequestId?: string;
}

export type ParseSendAsUserInputResult =
  | { ok: true; value: ParsedSendAsUserInput }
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

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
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

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new BodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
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

  if (typeof raw.text !== 'string') {
    return { ok: false, status: 400, code: 'empty_text', message: '消息内容不能为空' };
  }
  if (raw.text.includes('\u0000')) {
    return { ok: false, status: 400, code: 'invalid_text', message: '消息内容包含非法控制字符' };
  }
  const trimmed = raw.text.trim();
  if (!trimmed) {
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
      ...(mentionBot !== undefined ? { mentionBot } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(replyToAnchor ? { replyToAnchor } : {}),
      ...(bridgePluginId ? { bridgePluginId } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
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
}): Promise<{ ok: true } | { ok: false; kind: 'not_in_session' | 'deadline' }> {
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
        return { ok: true };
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
    return { ok: true };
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

function getGateway(deps: ImUserBridgeApiDeps): ImUserBridgeGateway {
  return deps.gateway ?? createImUserBridgeGateway({
    forbiddenPorts: deps.forbiddenPorts,
    log: deps.log,
    now: deps.now,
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
  const session = sessionId ? deps.findSessionRecord?.(sessionId) : undefined;
  const sessionAppId = session ? (session.larkAppId || deps.defaultLarkAppId?.() || undefined) : undefined;

  const resolveEnabled = deps.resolveEnabledPluginIds ?? defaultResolveEnabledBridgePluginIds;
  const enabledPluginIds = resolveEnabled(sessionAppId);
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
    bridges: snapshot.bridges,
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
  const totalDeadlineMs = typeof deps.sendDeadlineMs === 'number'
    && Number.isFinite(deps.sendDeadlineMs)
    && deps.sendDeadlineMs > 0
    ? Math.min(SEND_AS_USER_TOTAL_DEADLINE_MS, Math.floor(deps.sendDeadlineMs))
    : SEND_AS_USER_TOTAL_DEADLINE_MS;
  const deadlineAt = startedAt + totalDeadlineMs;
  const remainingBudgetMs = () => Math.max(0, deadlineAt - now());

  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(new DOMException('send_as_user_deadline_exceeded', 'AbortError'));
  }, totalDeadlineMs);
  deadlineTimer.unref?.();
  const onClientDisconnect = () => {
    if (!res.writableEnded) {
      deadlineController.abort(new DOMException('client_disconnected', 'AbortError'));
    }
  };
  res.on('close', onClientDisconnect);

  try {
    let rawBody: unknown;
    try {
      const readBody = deps.readBody ?? readBoundedJsonBody;
      rawBody = await readBody(req, MAX_SEND_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError || (error instanceof Error && error.message === 'body_too_large')) {
        writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '请求体过大' });
        return;
      }
      writeJson(res, 400, { ok: false, code: 'bad_json', error: 'bad_json', message: '请求体 JSON 格式无效' });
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

    const failDeadline = (pluginId?: string) => {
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

    const sendPayload: ImUserBridgeSendRequest = {
      platform: DEFAULT_PLATFORM,
      sessionId,
      chatId,
      scope,
      ...(scope === 'thread' && rootMessageId ? { rootMessageId } : {}),
      ...(rootMessageAnchor ? { rootMessageAnchor } : {}),
      ...(parsedInput.value.replyToMessageId ? { replyToMessageId: parsedInput.value.replyToMessageId } : {}),
      ...(parsedInput.value.replyToAnchor ? { replyToAnchor: parsedInput.value.replyToAnchor } : {}),
      text: parsedInput.value.text,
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
    clearTimeout(deadlineTimer);
    res.off('close', onClientDisconnect);
  }
}

export interface DashboardImUserBridgeHttpDeps {
  identity: DashboardRequestIdentity | null;
  csrfTokens: ControlCsrfTokens;
  ownerOf: (sessionId: string) => string | undefined;
  proxyToDaemon: (larkAppId: string, path: string, init: RequestInit) => Promise<Response>;
  statusDeps?: ImUserBridgeApiDeps;
}

/**
 * Dashboard HTTP server gateway for `GET /api/im-user-bridge/status` and
 * `POST /api/sessions/:sessionId/send-as-user`. Enforces admin authority and
 * control CSRF/Origin checks before proxying session-scoped calls to the owning
 * daemon IPC server.
 */
export async function handleDashboardImUserBridgeHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DashboardImUserBridgeHttpDeps,
): Promise<boolean> {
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
        const statusProxyController = new AbortController();
        const statusProxyTimer = setTimeout(() => {
          statusProxyController.abort(new DOMException('daemon_status_timeout', 'TimeoutError'));
        }, 8_000);
        statusProxyTimer.unref?.();
        const onStatusClientClose = () => {
          if (!res.writableEnded) {
            statusProxyController.abort(new DOMException('client_disconnected', 'AbortError'));
          }
        };
        res.on('close', onStatusClientClose);
        if (res.destroyed || res.writableEnded) onStatusClientClose();
        try {
          const upstream = await deps.proxyToDaemon(owner, `/api/im-user-bridge/status${url.search}`, {
            method: 'GET',
            signal: statusProxyController.signal,
          });
          if (statusProxyController.signal.aborted || res.destroyed || res.writableEnded) return true;
          const text = await upstream.text();
          if (statusProxyController.signal.aborted || res.destroyed || res.writableEnded) return true;
          res.writeHead(upstream.status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(text);
          return true;
        } catch (err: any) {
          if (res.destroyed || res.writableEnded) return true;
          const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
          writeJson(res, timedOut ? 504 : 502, {
            ok: false,
            code: timedOut ? 'daemon_timeout' : 'daemon_unreachable',
            error: timedOut ? 'daemon_timeout' : 'daemon_unreachable',
            message: '查询桥接状态失败',
          });
          return true;
        } finally {
          clearTimeout(statusProxyTimer);
          res.off('close', onStatusClientClose);
        }
      }
    }
    await handleImUserBridgeStatusRequest(req, res, url, deps.statusDeps);
    return true;
  }

  const sendMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
  if (sendMatch) {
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
        message: '仅管理员可使用真人身份发送消息',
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
      sid = decodeURIComponent(sendMatch[1]);
    } catch {
      writeJson(res, 400, {
        ok: false,
        code: 'invalid_session_id',
        error: 'invalid_session_id',
        message: '无效的会话 ID',
      });
      return true;
    }

    let rawBody: unknown;
    try {
      rawBody = await readBoundedJsonBody(req, MAX_SEND_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        writeJson(res, 413, { ok: false, code: 'body_too_large', error: 'body_too_large', message: '请求体过大' });
        return true;
      }
      writeJson(res, 400, { ok: false, code: 'bad_json', error: 'bad_json', message: '请求体 JSON 格式无效' });
      return true;
    }

    // Fail fast at the Dashboard edge on target tampering / empty text before touching any daemon.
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

    const sendProxyController = new AbortController();
    const sendProxyTimer = setTimeout(() => {
      sendProxyController.abort(new DOMException('daemon_send_timeout', 'TimeoutError'));
    }, 20_000);
    sendProxyTimer.unref?.();
    const onSendClientClose = () => {
      if (!res.writableEnded) {
        sendProxyController.abort(new DOMException('client_disconnected', 'AbortError'));
      }
    };
    res.on('close', onSendClientClose);
    if (res.destroyed || res.writableEnded) onSendClientClose();

    try {
      const upstream = await deps.proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/send-as-user`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsedInput.value),
        signal: sendProxyController.signal,
      });
      if (sendProxyController.signal.aborted || res.destroyed || res.writableEnded) return true;
      const text = await upstream.text();
      if (sendProxyController.signal.aborted || res.destroyed || res.writableEnded) return true;
      res.writeHead(upstream.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(text);
    } catch (err: any) {
      if (res.destroyed || res.writableEnded) return true;
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      writeJson(res, timedOut ? 504 : 502, {
        ok: false,
        code: timedOut ? 'daemon_timeout' : 'daemon_unreachable',
        error: timedOut ? 'daemon_timeout' : 'daemon_unreachable',
        message: timedOut ? '发送超时，请检查飞书或插件状态' : '无法连接到所属 Bot 进程',
      });
    } finally {
      clearTimeout(sendProxyTimer);
      res.off('close', onSendClientClose);
    }
    return true;
  }

  return false;
}
