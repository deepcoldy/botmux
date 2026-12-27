/**
 * Thin wrappers over Feishu IM v1 chat APIs for the dashboard's groups board.
 *
 * Phase B (Web Dashboard) — Task 24. These wrappers are stateless; they reuse
 * the per-bot Lark SDK client created by `bot-registry`.
 *
 * The "proxy bot" pattern in `addBotToChat`: Feishu requires the inviter to
 * already be a member of the chat, so the dashboard picks an existing-member
 * bot to do the invite. This wrapper just exposes the underlying call —
 * proxy selection happens at the route layer.
 */
import { getBot, getBotClient, getOwnerOpenId } from '../bot-registry.js';
import { config } from '../config.js';
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { extractLarkBusinessCode } from '../im/lark/lark-errors.js';
import { withLarkCallTimeout } from '../im/lark/lark-get.js';
import { larkGet, listChatBotMembers, getLarkErrorCode } from '../im/lark/client.js';
import { listOnlineDaemons, type OnlineDaemonInfo } from '../utils/daemon-discovery.js';
import { logger } from '../utils/logger.js';
import { classifyThrownAddOutcome, describeThrownAddError, type InviteAddOutcome } from '../utils/invite-outcome.js';
import { knownBotAppIds } from './known-bot-app-ids.js';

export interface ChatBrief {
  chatId: string;
  name?: string;
  description?: string;
  chatMode?: string;
  chatStatus?: string;
  ownerId?: string;
  /** 群头像 URL（/open-apis/im/v1/chats 的 avatar 字段）。 */
  avatar?: string;
}

const VALID_CHAT_ID_RE = /^[^\s/\\?#%\x00-\x1f\x7f]+$/;
const MAX_LIST_CHATS_PAGES = 100;
const MAX_CHAT_MANAGER_RETRIES = 10;
const MAX_CHAT_MANAGER_RETRY_DELAY_MS = 30_000;

function isValidChatId(chatId: unknown): chatId is string {
  return typeof chatId === 'string'
    && chatId !== '.'
    && chatId !== '..'
    && VALID_CHAT_ID_RE.test(chatId);
}

function isValidIpcPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isSafeInteger(port) && port >= 1 && port <= 65_535;
}

function isExplicitLarkSuccess(res: unknown): res is Record<string, any> {
  return res !== null && typeof res === 'object' && (res as { code?: unknown }).code === 0;
}

function parseFiniteLarkCode(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function formatLarkFailure(res: unknown): string {
  if (!res || typeof res !== 'object') {
    return 'missing API success acknowledgement (code: undefined)';
  }
  const record = res as { code?: unknown; msg?: unknown };
  const msg = typeof record.msg === 'string' && record.msg.length > 0
    ? record.msg
    : (record.code === undefined ? 'missing API success acknowledgement' : 'unknown');
  return `${msg} (code: ${record.code})`;
}

function formatThrownLarkError(e: unknown): string {
  const code = extractLarkBusinessCode(e);
  const message = (e as { message?: unknown } | null | undefined)?.message;
  const text = typeof message === 'string' && message.length > 0 ? message : String(e);
  if (code !== undefined && !new RegExp(`\\(code:\\s*${code}\\)`).test(text)) {
    return `${text} (code: ${code})`;
  }
  return text;
}

/**
 * List chats the given bot is a member of, draining pagination internally.
 * Uses /open-apis/im/v1/chats.
 */
export async function listChats(larkAppId: string, signal?: AbortSignal): Promise<ChatBrief[]> {
  const client = getBotClient(larkAppId);
  const out: ChatBrief[] = [];
  const seenCursors = new Set<string>();
  const seenChatIds = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_LIST_CHATS_PAGES; page++) {
    // 调用方（如秘书 inbox 的 1.5s 提示预算）超时后必须能停止翻页，不能把
    // 后续所有群页继续拉完。signal 同时透传给在途请求以取消当前 HTTP。
    signal?.throwIfAborted();
    const res: any = await larkGet(client, '/open-apis/im/v1/chats', {
      page_size: 100,
      user_id_type: 'open_id',
      ...(pageToken ? { page_token: pageToken } : {}),
    }, signal ? { signal } : undefined);
    if (!isExplicitLarkSuccess(res)) {
      throw new Error(`Failed to list chats: ${formatLarkFailure(res)}`);
    }
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    for (const c of items) {
      if (!c || typeof c !== 'object' || !isValidChatId(c.chat_id)) continue;
      const chatStatus = typeof c.chat_status === 'string' ? c.chat_status : undefined;
      // Feishu keeps dissolved_save chats in /im/v1/chats so users can retain
      // their history. They are no longer manageable groups, though: member
      // APIs reject them with 232009 even while is_in_chat may still say true.
      // Fail closed for missing/future states as well: the groups board offers
      // mutating controls, so only an explicit normal status is manageable.
      if (chatStatus !== 'normal') continue;
      if (seenChatIds.has(c.chat_id)) continue;
      seenChatIds.add(c.chat_id);
      out.push({
        chatId: c.chat_id,
        name: c.name,
        description: c.description,
        chatMode: c.chat_mode,
        chatStatus,
        ownerId: c.owner_id,
        avatar: c.avatar,
      });
    }
    if (!res.data?.has_more) break;
    const next = res.data?.page_token;
    if (typeof next !== 'string' || !next.trim() || seenCursors.has(next)) {
      throw new Error('Invalid chats pagination cursor');
    }
    seenCursors.add(next);
    pageToken = next;
    if (page + 1 >= MAX_LIST_CHATS_PAGES) {
      logger.warn(`[groups-store] listChats reached page limit (${MAX_LIST_CHATS_PAGES}) for bot=${larkAppId}; stopping pagination`);
    }
  }
  return out;
}

/**
 * Check whether the given bot is a member of the given chat.
 * Uses /open-apis/im/v1/chats/:chat_id/members/is_in_chat — the bot's own
 * access token implicitly identifies the bot being checked.
 *
 * Errors (chat not found, no permission, etc.) are swallowed and treated as
 * "not in chat" so callers can use this as a simple boolean predicate.
 */
export async function isInChat(larkAppId: string, chatId: string): Promise<boolean> {
  if (!isValidChatId(chatId)) return false;
  const client = getBotClient(larkAppId);
  try {
    const res: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
    if (!isExplicitLarkSuccess(res)) return false;
    return res.data?.is_in_chat === true;
  } catch {
    return false;
  }
}

/** 230002 机器人不在群，232009 群已解散。 */
const BOT_OUT_OF_CHAT_CODES: ReadonlySet<number> = new Set([230002, 232009]);

/**
 * 机器人在不在群里，只在飞书明确回答时给 true/false；限流、网络错误等拿不准时给 undefined，
 * 让调用方别把「查不到」当成「不在群」。
 */
export async function botInChat(larkAppId: string, chatId: string): Promise<boolean | undefined> {
  if (!isValidChatId(chatId)) return undefined;
  try {
    const res: any = await larkGet(
      getBotClient(larkAppId),
      `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`,
    );
    if (isExplicitLarkSuccess(res)) {
      const membership = res.data?.is_in_chat;
      return typeof membership === 'boolean' ? membership : undefined;
    }
    const code = parseFiniteLarkCode(res?.code);
    return code !== undefined && BOT_OUT_OF_CHAT_CODES.has(code) ? false : undefined;
  } catch (error) {
    const code = getLarkErrorCode(error);
    return code !== undefined && BOT_OUT_OF_CHAT_CODES.has(code) ? false : undefined;
  }
}

/**
 * Whether a chat is gone for this bot, only on an explicit answer: a dissolved
 * chat still answers with chat_status `dissolved`/`dissolved_save`, and a chat
 * the bot was removed from still answers `normal` with is_in_chat=false.
 * Any error or other state is undefined (unknown), never gone.
 */
export async function probeChatGone(larkAppId: string, chatId: string): Promise<'disbanded' | 'bot_removed' | undefined> {
  if (!isValidChatId(chatId)) return undefined;
  const client = getBotClient(larkAppId);
  const path = `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`;
  try {
    const info: any = await larkGet(client, path);
    if (!isExplicitLarkSuccess(info)) return undefined;
    const status = info.data?.chat_status;
    if (status === 'dissolved' || status === 'dissolved_save') return 'disbanded';
    if (status !== 'normal') return undefined;
    const member: any = await larkGet(client, `${path}/members/is_in_chat`);
    return isExplicitLarkSuccess(member) && member.data?.is_in_chat === false ? 'bot_removed' : undefined;
  } catch {
    return undefined;
  }
}

export type RenameChatResult =
  | { ok: true; oldName: string; newName: string; changed: boolean }
  | {
      ok: false;
      /** `name_changed`: the live name no longer matched `expectedOldName`. */
      error: 'bot_not_in_chat' | 'permission_denied' | 'lark_api_error' | 'rate_limited' | 'name_changed';
      detail?: string;
      oldName?: string;
      newName?: string;
      larkCode?: number;
      retryAfterSeconds?: number;
    };

/**
 * Rename one chat using exactly the supplied bot identity.
 *
 * Deliberately does not try another configured bot on failure: callers use
 * this for session-scoped AI actions, where credential fallback would violate
 * the "the acting bot must itself be in the chat" boundary.
 */
export async function renameChat(
  larkAppId: string,
  chatId: string,
  newName: string,
  opts: {
    beforeUpdate?: () =>
      | { ok: true }
      | { ok: false; error: 'rate_limited'; retryAfterSeconds: number };
    /** Compare-and-set: only rename while the freshly read name is still this
     *  one (automatic renames must not overwrite a member's manual name). */
    expectedOldName?: string;
  } = {},
): Promise<RenameChatResult> {
  if (!isValidChatId(chatId)) {
    return { ok: false, error: 'lark_api_error', detail: 'Invalid chatId', newName };
  }
  const client = getBotClient(larkAppId);
  const membership = await botInChat(larkAppId, chatId);
  if (membership === false) {
    return { ok: false, error: 'bot_not_in_chat' };
  }
  if (membership === undefined) {
    return {
      ok: false,
      error: 'lark_api_error',
      detail: 'Failed to verify bot chat membership',
      newName,
    };
  }
  let oldName: string | undefined;
  try {
    const current: any = await larkGet(
      client,
      `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
      { user_id_type: 'open_id' },
    );
    if (!isExplicitLarkSuccess(current)) {
      const larkCode = parseFiniteLarkCode(current?.code);
      return {
        ok: false,
        error: classifyRenameChatError(larkCode),
        detail: formatLarkFailure(current),
        newName,
        larkCode,
      };
    }
    const fetchedOldName = typeof current.data?.name === 'string' ? current.data.name.trim() : '';
    oldName = fetchedOldName;
    if (opts.expectedOldName !== undefined && fetchedOldName !== opts.expectedOldName.trim()) {
      return { ok: false, error: 'name_changed', oldName: fetchedOldName, newName };
    }
    if (fetchedOldName === newName.trim()) return { ok: true, oldName: fetchedOldName, newName, changed: false };
    const gate = opts.beforeUpdate?.();
    if (gate && !gate.ok) return { ...gate, oldName: fetchedOldName, newName };

    const updated: any = await (client as any).im.v1.chat.update({
      path: { chat_id: chatId },
      data: { name: newName },
    });
    if (!isExplicitLarkSuccess(updated)) {
      const larkCode = parseFiniteLarkCode(updated?.code);
      return {
        ok: false,
        error: classifyRenameChatError(larkCode),
        detail: formatLarkFailure(updated),
        oldName: fetchedOldName,
        newName,
        larkCode,
      };
    }
    return { ok: true, oldName: fetchedOldName, newName, changed: true };
  } catch (e: any) {
    const larkCode = extractLarkBusinessCode(e)
      ?? parseFiniteLarkCode(e?.response?.data?.code)
      ?? parseFiniteLarkCode(e?.code);
    const detail = e?.message ?? String(e);
    const error = larkCode !== undefined
      ? classifyRenameChatError(larkCode)
      : (/permission|forbidden|99991672|99991663|2300\d|232001|232025/i.test(detail)
          ? 'permission_denied'
          : 'lark_api_error');
    return {
      ok: false,
      error,
      detail,
      oldName,
      newName,
      larkCode,
    };
  }
}

function classifyRenameChatError(code: unknown): 'permission_denied' | 'lark_api_error' {
  const numeric = parseFiniteLarkCode(code);
  if (numeric === undefined) return 'lark_api_error';
  // Lark uses 99991672 / 99991663 for missing/disabled app scope; 230xxx
  // and 232001 / 232025 cover chat-role / operation-permission failures.
  return numeric === 99991672
    || numeric === 99991663
    || numeric === 232001
    || numeric === 232025
    || (numeric >= 230000 && numeric < 231000)
    ? 'permission_denied'
    : 'lark_api_error';
}

/**
 * Feishu chat topology chosen at CREATION time. It is fixed for the chat's
 * lifetime through this API — it is NOT the same as `group_message_type`
 * (a normal group can opt into threaded messages while staying `group`).
 * `p2p` is not creatable here (it is a direct message, not a group).
 */
export type ChatMode = 'group' | 'topic';

/**
 * Create a brand-new chat with `bot_id_list` as initial bot members.  The
 * `creatorLarkAppId` bot becomes the chat's owner and an implicit member; the
 * other bots in `botIds` are added in the same call.  Used by the dashboard's
 * "Create new group" flow.
 *
 * `chatMode: 'topic'` creates a 话题群 (every top-level message starts its own
 * thread). Omit it to keep Feishu's default, a 普通群.
 *
 * Returns the new chatId on success.  Throws on any non-zero Lark response so
 * the route can surface a real error.  We deliberately don't soften failures
 * here (unlike `isInChat`) because the caller wants to know whether the chat
 * actually got created.
 */
export async function createChat(
  creatorLarkAppId: string,
  opts: { name?: string; botIds: string[]; userIds?: string[]; chatMode?: ChatMode },
): Promise<{ chatId: string; invalidBotIds: string[]; invalidUserIds: string[] }> {
  return createChatInternal(creatorLarkAppId, opts, undefined);
}

/**
 * Create a chat with a caller-supplied `uuid` for idempotent creation.
 *
 * Feishu `im.v1.chat.create` accepts a `uuid` in **params** (not data) and
 * dedupes by it for ~10h — same uuid re-sent within the window returns the
 * original chatId instead of creating a second chat (design
 * 2026-11-20-dm-collab-group §5.1 / §10.3; issue #3405). The uuid travels as
 * `params.uuid`, verified against the SDK payload type.
 *
 * Everything else (creator filtering, empty-list omission, chat_mode explicit
 * only) is identical to `createChat`.
 */
export async function createChatWithUuid(
  creatorLarkAppId: string,
  opts: { name?: string; botIds: string[]; userIds?: string[]; chatMode?: ChatMode; uuid: string },
): Promise<{ chatId: string; invalidBotIds: string[]; invalidUserIds: string[] }> {
  return createChatInternal(creatorLarkAppId, opts, opts.uuid);
}

async function createChatInternal(
  creatorLarkAppId: string,
  opts: { name?: string; botIds: string[]; userIds?: string[]; chatMode?: ChatMode },
  uuid: string | undefined,
): Promise<{ chatId: string; invalidBotIds: string[]; invalidUserIds: string[] }> {
  const client = getBotClient(creatorLarkAppId);
  // Filter out the creator from bot_id_list — Lark errors if the inviter
  // appears in their own invite list.
  const otherBots = opts.botIds.filter(id => id !== creatorLarkAppId);
  const userIds = (opts.userIds ?? []).filter(Boolean);
  const data: Record<string, unknown> = {};
  if (opts.name) data.name = opts.name;
  if (otherBots.length > 0) data.bot_id_list = otherBots;
  if (userIds.length > 0) data.user_id_list = userIds;
  // Only send chat_mode when the caller explicitly chose one: an omitted field
  // keeps Feishu's default ('group') and avoids pinning behavior that a future
  // API default might change.
  if (opts.chatMode) data.chat_mode = opts.chatMode;
  const params: Record<string, unknown> = {};
  if (userIds.length > 0) params.user_id_type = 'open_id';
  // uuid is a params-level idempotency key (not data), per the SDK payload type.
  if (uuid !== undefined) params.uuid = uuid;
  const res: any = await (client as any).im.v1.chat.create({ data, params });
  if (!isExplicitLarkSuccess(res)) {
    throw new Error(`Failed to create chat: ${formatLarkFailure(res)}`);
  }
  const chatId = res.data?.chat_id;
  if (!isValidChatId(chatId)) {
    throw new Error('Failed to create chat: missing or invalid chat_id in response');
  }
  return {
    chatId,
    invalidBotIds: Array.isArray(res.data?.invalid_bot_id_list) ? res.data.invalid_bot_id_list : [],
    invalidUserIds: Array.isArray(res.data?.invalid_user_id_list) ? res.data.invalid_user_id_list : [],
  };
}

/**
 * Transfer ownership of a chat from the calling bot to a Feishu user.  Used
 * after `createChat` so the dashboard operator (who's been invited as a
 * member) ends up as the actual owner — otherwise the bot stays group owner
 * and the user can't manage the chat.
 *
 * Calls /open-apis/im/v1/chats/:chat_id with `owner_id` in the body and
 * `user_id_type=open_id`. The caller's bot must currently be the owner; this
 * is the case right after createChat since the creator bot is the implicit
 * owner.
 *
 * Defaults to open_id for existing callers. Deferred federation completion can
 * pass union_id after another deployment has added the user, avoiding any
 * cross-app open_id handoff.
 */
export async function transferChatOwner(
  ownerLarkAppId: string,
  chatId: string,
  newOwnerId: string,
  userIdType: 'open_id' | 'union_id' = 'open_id',
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isValidChatId(chatId)) return { ok: false, error: 'invalid chatId' };
  const client = getBotClient(ownerLarkAppId);
  try {
    const res: any = await (client as any).im.v1.chat.update({
      path: { chat_id: chatId },
      params: { user_id_type: userIdType },
      data: { owner_id: newOwnerId },
    });
    if (!isExplicitLarkSuccess(res)) {
      return { ok: false, error: formatLarkFailure(res) };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: formatThrownLarkError(e) };
  }
}

/**
 * 飞书群管 API 常见永久错误（权限未开通/缺失、非群主、群状态异常等），遇到后直接 fail-fast，不浪费重试预算。
 */
export function isPermanentChatManagerErrorCode(code: number | string | undefined): boolean {
  const numeric = parseFiniteLarkCode(code);
  return (
    numeric === 99991672 || // 权限未配置 (缺失 im:chat.managers:write_only)
    numeric === 99991663 || // 租户未开启此权限
    numeric === 230002 ||   // 机器人不在群内
    numeric === 232001 ||   // 当前用户无操作权限
    numeric === 232009 ||   // 群不存在或已解散或状态异常
    numeric === 232014 ||   // 群管理员人数已达上限
    numeric === 232018 ||   // 群类型不支持
    numeric === 232025 ||   // 仅群主可以添加管理员
    numeric === 40001       // token invalid
  );
}

/**
 * Add group managers to a chat owned by the bot.
 *
 * Calls POST /open-apis/im/v1/chats/:chat_id/managers/add_managers.
 * Includes bounded exponential backoff retry for transient errors (e.g. 232011 user indexing lag).
 * Permanent errors (such as missing scope or permission denied) fail-fast immediately without retry.
 */
export async function addChatManagers(
  ownerLarkAppId: string,
  chatId: string,
  managerIds: string[],
  memberIdType: 'open_id' | 'union_id' | 'user_id' = 'open_id',
  opts?: { maxRetries?: number; retryDelayMs?: number },
): Promise<{ ok: true; addedManagers: string[] } | { ok: false; error: string }> {
  if (!isValidChatId(chatId)) return { ok: false, error: 'invalid chatId' };
  const filtered = managerIds.filter(Boolean);
  if (filtered.length === 0) return { ok: true, addedManagers: [] };
  const client = getBotClient(ownerLarkAppId);
  const rawMaxRetries = opts?.maxRetries;
  const maxRetries = typeof rawMaxRetries === 'number' && Number.isFinite(rawMaxRetries)
    ? Math.min(MAX_CHAT_MANAGER_RETRIES, Math.max(0, Math.trunc(rawMaxRetries)))
    : (rawMaxRetries === Infinity ? MAX_CHAT_MANAGER_RETRIES : (rawMaxRetries === -Infinity ? 0 : 2));
  const defaultRetryDelayMs = process.env.NODE_ENV === 'test' ? 1 : 200;
  const rawRetryDelayMs = opts?.retryDelayMs;
  const retryDelayMs = typeof rawRetryDelayMs === 'number' && Number.isFinite(rawRetryDelayMs)
    ? Math.min(MAX_CHAT_MANAGER_RETRY_DELAY_MS, Math.max(0, rawRetryDelayMs))
    : (rawRetryDelayMs === Infinity
        ? MAX_CHAT_MANAGER_RETRY_DELAY_MS
        : (rawRetryDelayMs === -Infinity ? 0 : defaultRetryDelayMs));
  let lastError = 'unknown';

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const fn = (client as any).im?.v1?.chatManagers?.addManagers;
      let res: any;
      if (typeof fn === 'function') {
        res = await (client as any).im.v1.chatManagers.addManagers({
          path: { chat_id: chatId },
          params: { member_id_type: memberIdType },
          data: { manager_ids: filtered },
        });
      } else {
        res = await (client as any).request({
          method: 'POST',
          url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/managers/add_managers`,
          params: { member_id_type: memberIdType },
          data: { manager_ids: filtered },
        });
      }
      if (isExplicitLarkSuccess(res)) {
        const added = Array.isArray(res.data?.chat_managers) ? res.data.chat_managers : filtered;
        return { ok: true, addedManagers: added };
      }
      lastError = formatLarkFailure(res);
      if (isPermanentChatManagerErrorCode(res?.code)) {
        logger.warn(
          `[groups-store] addChatManagers permanent error code=${res?.code} (${res?.msg}) for chat=${chatId.substring(0, 12)}, skipping retry`,
        );
        return { ok: false, error: lastError };
      }
    } catch (e: any) {
      lastError = formatThrownLarkError(e);
      const errCode = getLarkErrorCode(e)
        ?? extractLarkBusinessCode(e)
        ?? parseFiniteLarkCode(e?.response?.data?.code)
        ?? parseFiniteLarkCode(e?.code);
      if (isPermanentChatManagerErrorCode(errCode)) {
        logger.warn(
          `[groups-store] addChatManagers permanent thrown error code=${errCode} for chat=${chatId.substring(0, 12)}, skipping retry`,
        );
        return { ok: false, error: lastError };
      }
    }
    if (attempt <= maxRetries) {
      logger.info(
        `[groups-store] addChatManagers attempt ${attempt} transient failure for chat=${chatId.substring(0, 12)} (${lastError}); retrying in ${retryDelayMs * attempt}ms...`,
      );
      await new Promise(r => setTimeout(r, retryDelayMs * attempt));
    }
  }

  return { ok: false, error: lastError };
}

/**
 * Disband a chat the calling bot OWNS. Used by the session-group birth flow
 * to clean up an orphan group when the initiating user's invite was rejected
 * — the group can never serve as a conversation home, so leaving it behind
 * would strand an empty bot-owned chat in the tenant (PR review).
 *
 * Calls DELETE /open-apis/im/v1/chats/:chat_id (owner-only).
 */
export async function deleteChat(
  larkAppId: string,
  chatId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isValidChatId(chatId)) return { ok: false, error: 'invalid chatId' };
  const client = getBotClient(larkAppId);
  try {
    const res: any = await (client as any).im.v1.chat.delete({
      path: { chat_id: chatId },
    });
    if (!isExplicitLarkSuccess(res)) {
      return { ok: false, error: formatLarkFailure(res) };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: formatThrownLarkError(e) };
  }
}

/**
 * Fresh bot member count (`bot_count` of chat.get); undefined when the lookup
 * fails or the field is missing. Used to read back invites: Feishu can answer a
 * member-add with code 0 and no invalid ids while nobody actually joined.
 */
export async function getChatBotCount(larkAppId: string, chatId: string): Promise<number | undefined> {
  if (!isValidChatId(chatId)) return undefined;
  const client = getBotClient(larkAppId);
  try {
    const res: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    if (!isExplicitLarkSuccess(res)) return undefined;
    const n = parseFiniteLarkCode(res.data?.bot_count);
    return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Fresh (uncached) chat name; undefined when the lookup fails. */
export async function getChatName(larkAppId: string, chatId: string): Promise<string | undefined> {
  if (!isValidChatId(chatId)) return undefined;
  const client = getBotClient(larkAppId);
  try {
    const res: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    if (!isExplicitLarkSuccess(res)) return undefined;
    return typeof res.data?.name === 'string' ? res.data.name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetch the current owner of a chat (open_id by default, optionally union_id).
 * Used by group-creator to
 * verify the post-transfer state when transferChatOwner returns an error —
 * Lark sometimes ACKs a transfer slowly (e.g. 504 Gateway Timeout) even though
 * the server-side write succeeded, so a follow-up read disambiguates "really
 * failed" from "ACK lost".
 *
 * Returns undefined when the API itself errors or doesn't include owner_id;
 * callers treat undefined as "unknown" and keep the original error.
 */
export async function getChatOwner(
  larkAppId: string,
  chatId: string,
  userIdType: 'open_id' | 'union_id' = 'open_id',
): Promise<string | undefined> {
  if (!isValidChatId(chatId)) return undefined;
  const client = getBotClient(larkAppId);
  try {
    const res: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {
      user_id_type: userIdType,
    });
    if (!isExplicitLarkSuccess(res)) return undefined;
    const owner = res.data?.owner_id;
    return typeof owner === 'string' && owner.length > 0 ? owner : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this bot provably owns the group. Feishu omits the owner fields when
 * the owner is a bot, so with no other bot or agent in the group the owner can
 * only be this bot. Any other answer, or an error, is false.
 */
export async function botProvablyOwnsChat(larkAppId: string, chatId: string): Promise<boolean> {
  if (!isValidChatId(chatId)) return false;
  try {
    // Callers hold the bot's turn gate while waiting.
    const res: any = await larkGet(getBotClient(larkAppId), `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {}, { timeoutMs: 10_000 });
    const chat = isExplicitLarkSuccess(res) ? res.data : undefined;
    return !!chat && chat.chat_status === 'normal' && (chat.chat_mode === 'group' || chat.chat_mode === 'topic')
      && !chat.owner_id && !chat.owner_id_type
      && String(chat.bot_count) === '1' && String(chat.agent_count) === '0';
  } catch {
    return false;
  }
}

export type LocalBotOnlyChatProof =
  | { ok: true; multiBot: boolean; onlinePeers: OnlineDaemonInfo[] }
  | { ok: false; reason: 'not_bot_owned' | 'multi_bot_unverified' };

/**
 * Prove that every Bot in a group is under this machine's control. The legacy
 * one-Bot check remains the fast path. For multiple Bots, only an online local
 * daemon's authenticated membership answer counts as evidence: configured but
 * offline Bots, observed names and historical sessions are not proof. If any
 * member Bot cannot be accounted for, the exact-count check fails closed.
 */
export async function proveLocalBotOnlyChat(larkAppId: string, chatId: string): Promise<LocalBotOnlyChatProof> {
  if (!isValidChatId(chatId)) {
    return { ok: false, reason: 'not_bot_owned' };
  }
  if (await botProvablyOwnsChat(larkAppId, chatId)) {
    return { ok: true, multiBot: false, onlinePeers: [] };
  }
  try {
    const res: any = await larkGet(
      getBotClient(larkAppId),
      `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
      {},
      { timeoutMs: 10_000 },
    );
    const chat = isExplicitLarkSuccess(res) ? res.data : undefined;
    const botCount = parseFiniteLarkCode(chat?.bot_count);
    if (!chat || chat.chat_status !== 'normal' || (chat.chat_mode !== 'group' && chat.chat_mode !== 'topic')
      || chat.owner_id || chat.owner_id_type || String(chat.agent_count) !== '0'
      || botCount === undefined || !Number.isSafeInteger(botCount) || botCount <= 1) {
      return { ok: false, reason: 'not_bot_owned' };
    }

    const known = knownBotAppIds({ dataDir: config.session.dataDir, strict: true });
    known.add(larkAppId);
    const online = listOnlineDaemons(config.session.dataDir, { strict: true });
    const relevant = online.filter(daemon => daemon.larkAppId === larkAppId || known.has(daemon.larkAppId));
    const descriptorsByApp = new Map<string, OnlineDaemonInfo[]>();
    const seenPorts = new Set<number>();
    for (const daemon of relevant) {
      // Every candidate daemon must advertise a valid, unique loopback IPC port.
      // Otherwise two apps pointing at the same port would query one live daemon
      // twice and inflate the verified peer count.
      if (!isValidIpcPort(daemon.ipcPort) || seenPorts.has(daemon.ipcPort)) {
        return { ok: false, reason: 'multi_bot_unverified' };
      }
      seenPorts.add(daemon.ipcPort);
      const rows = descriptorsByApp.get(daemon.larkAppId) ?? [];
      rows.push(daemon);
      descriptorsByApp.set(daemon.larkAppId, rows);
    }
    // A stale alias or a second live daemon is not another Bot. More
    // importantly, two different endpoints for one app (or an unknown daemon
    // claiming a relevant peer's port) make ownership and the later disband
    // executor ambiguous, so never cherry-pick one descriptor.
    if ([...descriptorsByApp.values()].some(rows => rows.length !== 1)) {
      return { ok: false, reason: 'multi_bot_unverified' };
    }
    if (online.some(daemon => daemon.larkAppId !== larkAppId && !known.has(daemon.larkAppId) && seenPorts.has(daemon.ipcPort))) {
      return { ok: false, reason: 'multi_bot_unverified' };
    }
    const localPeers = relevant.filter(daemon => daemon.larkAppId !== larkAppId);
    const ownMembership = await botInChat(larkAppId, chatId);
    if (ownMembership !== true) return { ok: false, reason: 'multi_bot_unverified' };

    const verified = await Promise.all(localPeers.map(async daemon => {
      try {
        const response = await fetchDaemonIpc(
          daemon.ipcPort,
          `/api/groups/${encodeURIComponent(chatId)}/membership`,
          { signal: AbortSignal.timeout(10_000) },
        );
        const body = await response.json().catch(() => undefined) as { inChat?: unknown } | undefined;
        return response.ok && body?.inChat === true ? daemon : undefined;
      } catch {
        return undefined;
      }
    }));
    const onlinePeers = new Map(
      verified.filter((daemon): daemon is OnlineDaemonInfo => !!daemon)
        .map(daemon => [daemon.larkAppId, daemon]),
    );
    return onlinePeers.size + 1 === botCount
      ? { ok: true, multiBot: true, onlinePeers: [...onlinePeers.values()] }
      : { ok: false, reason: 'multi_bot_unverified' };
  } catch {
    return { ok: false, reason: 'multi_bot_unverified' };
  }
}

/**
 * Get a shareable join link for a chat — the link others can click to *join*
 * the group, unlike the applink:// "open chat" URL which only works for members
 * who are already in the chat.
 *
 * Calls POST /open-apis/im/v1/chats/:chat_id/link. Accepted scope is any of
 * im:chat / im:chat:read / im:chat:readonly (the bot already holds im:chat:read,
 * verified at startup). `validity_period` is week | year | permanently.
 *
 * Not supported for p2p / secret / team chats — those return a non-zero code,
 * which we surface as an error so the caller can fall back to the applink.
 */
export async function getChatShareLink(
  larkAppId: string,
  chatId: string,
  validityPeriod: 'week' | 'year' | 'permanently' = 'permanently',
): Promise<{ ok: true; shareLink: string } | { ok: false; error: string }> {
  if (!isValidChatId(chatId)) return { ok: false, error: 'invalid chatId' };
  try {
    // getBotClient stays inside the try: this fetch is best-effort and must
    // never turn a successful group creation into a hard failure, so even a
    // bad/unconfigured larkAppId resolves to {ok:false}, not a thrown error.
    const client = getBotClient(larkAppId);
    const res: any = await (client as any).im.v1.chat.link({
      path: { chat_id: chatId },
      data: { validity_period: validityPeriod },
    });
    if (!isExplicitLarkSuccess(res)) {
      return { ok: false, error: formatLarkFailure(res) };
    }
    const shareLink = res.data?.share_link;
    if (typeof shareLink !== 'string' || shareLink.length === 0) {
      return { ok: false, error: 'empty share_link in response' };
    }
    return { ok: true, shareLink };
  } catch (e: any) {
    return { ok: false, error: formatThrownLarkError(e) };
  }
}

/**
 * Positive proof that a chat still exists in `normal` state and the bot remains
 * a member. Unlike botInChat, this never treats a dissolved_save membership as
 * evidence that deletion failed or that session creation may safely resume.
 */
export async function probeChatRetained(larkAppId: string, chatId: string): Promise<true | undefined> {
  if (!isValidChatId(chatId)) return undefined;
  const client = getBotClient(larkAppId);
  const path = `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`;
  try {
    const info: any = await larkGet(client, path);
    if (!isExplicitLarkSuccess(info) || info.data?.chat_status !== 'normal') return undefined;
    const member: any = await larkGet(client, `${path}/members/is_in_chat`);
    return isExplicitLarkSuccess(member) && member.data?.is_in_chat === true ? true : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Disband (delete) a chat. The Lark API only succeeds when the calling bot is
 * the chat's current owner, OR is the creator AND the app holds
 * `im:chat:operate_as_owner`. Routes that fan-out to multiple bots can use
 * this best-effort: try each in-chat bot until one succeeds.
 */
export async function disbandChat(
  larkAppId: string, chatId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isValidChatId(chatId)) return { ok: false, error: 'invalid chatId' };
  const client = getBotClient(larkAppId);
  try {
    const res: any = await (client as any).im.v1.chat.delete({ path: { chat_id: chatId } });
    if (!isExplicitLarkSuccess(res)) {
      return { ok: false, error: formatLarkFailure(res) };
    }
    return { ok: true };
  } catch (e: any) {
    // Axios/SDK HTTP non-2xx throws before the business body is returned; the
    // code lives on response.data.code (232009/230002 can arrive as HTTP 400)
    // while e.message is generic. Preserve it so callers can tell "already
    // gone" from a real failure.
    return { ok: false, error: formatThrownLarkError(e) };
  }
}

/**
 * Make the calling bot leave a chat.  Per Lark docs, self-removal succeeds
 * regardless of role (owner/manager/member). Useful when the bot can't disband
 * (not owner, no operate_as_owner scope) but still wants to detach.
 */
export async function leaveChat(
  larkAppId: string, chatId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isValidChatId(chatId)) return { ok: false, error: 'invalid chatId' };
  const client = getBotClient(larkAppId);
  try {
    const res: any = await (client as any).im.v1.chatMembers.delete({
      path: { chat_id: chatId },
      params: { member_id_type: 'app_id' },
      data: { id_list: [larkAppId] },
    });
    if (!isExplicitLarkSuccess(res)) {
      return { ok: false, error: formatLarkFailure(res) };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: formatThrownLarkError(e) };
  }
}

/**
 * Add bot apps to a chat using a "proxy" bot that's already a member.
 * Uses /open-apis/im/v1/chats/:chat_id/members with member_id_type=app_id.
 * Returns per-id result derived from the API's invalid_id_list.
 *
 * On total failure (network error, non-zero code) every id reports the same
 * error so the caller can present a uniform per-id status. Each failure carries
 * a structured `outcome`: `rejected` for a definitive API answer (non-zero
 * business code / invalid id), `unknown` for a thrown transport/HTTP failure
 * where the server may have committed the write despite the lost response.
 */
export async function addBotToChat(
  proxyLarkAppId: string,
  chatId: string,
  targetLarkAppIds: string[],
): Promise<Array<{ id: string; ok: boolean; error?: string; outcome?: InviteAddOutcome }>> {
  if (targetLarkAppIds.length === 0) return [];
  if (!isValidChatId(chatId)) {
    return targetLarkAppIds.map(id => ({ id, ok: false, error: 'invalid chatId', outcome: 'rejected' }));
  }
  const client = getBotClient(proxyLarkAppId);
  const out: { id: string; ok: boolean; error?: string; outcome?: InviteAddOutcome }[] = [];
  try {
    const res: any = await (client as any).im.v1.chatMembers.create({
      path: { chat_id: chatId },
      params: { member_id_type: 'app_id' },
      data: { id_list: targetLarkAppIds },
    });
    if (!isExplicitLarkSuccess(res)) {
      const errMsg = formatLarkFailure(res);
      const outcome: InviteAddOutcome = parseFiniteLarkCode(res?.code) !== undefined ? 'rejected' : 'unknown';
      for (const id of targetLarkAppIds) out.push({ id, ok: false, error: errMsg, outcome });
      return out;
    }
    const invalid = new Set<string>(Array.isArray(res.data?.invalid_id_list) ? res.data.invalid_id_list : []);
    for (const id of targetLarkAppIds) {
      out.push(invalid.has(id)
        ? { id, ok: false, error: 'invalid_id', outcome: 'rejected' }
        : { id, ok: true });
    }
  } catch (e: any) {
    // Classify the thrown SDK/HTTP error structurally: an explicit 4xx or a
    // numeric business rejection is a definitive `rejected` (preserve the
    // response's code/msg); network loss / timeout / abort / 5xx are `unknown`
    // because the add may have committed server-side.
    const outcome = classifyThrownAddOutcome(e);
    const msg = describeThrownAddError(e);
    for (const id of targetLarkAppIds) out.push({ id, ok: false, error: msg, outcome });
  }
  return out;
}

/**
 * Add USERS to an existing chat by **union_id** (tenant-stable, NOT app-scoped
 * like open_id). Used to pull bot owners into a federated group regardless of
 * which bot they paired through. Returns the union_ids Lark could not add.
 * Best-effort: total failure reports all ids invalid.
 *
 * Uses /open-apis/im/v1/chats/:chat_id/members with member_id_type=union_id.
 */
export async function addUsersToChatByUnionId(
  proxyLarkAppId: string,
  chatId: string,
  unionIds: string[],
): Promise<{ invalidUserIds: string[] }> {
  return addUsersToChatById(proxyLarkAppId, chatId, unionIds, 'union_id');
}

export async function addUsersToChatByOpenId(proxyLarkAppId: string, chatId: string, ids: string[]): Promise<{ invalidUserIds: string[] }> {
  return addUsersToChatById(proxyLarkAppId, chatId, ids, 'open_id');
}

async function addUsersToChatById(proxyLarkAppId: string, chatId: string, userIds: string[], memberIdType: 'open_id' | 'union_id'): Promise<{ invalidUserIds: string[] }> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return { invalidUserIds: [] };
  if (!isValidChatId(chatId)) return { invalidUserIds: ids };
  const client = getBotClient(proxyLarkAppId);
  // Add ONE id per call: Lark fails the WHOLE batch (HTTP 400, code 232024) if any
  // single union_id is outside the bot's app visibility scope — that would drop
  // valid owners too. Per-id calls isolate the out-of-scope ones so the rest land.
  const invalidUserIds: string[] = [];
  for (const id of ids) {
    try {
      const res: any = await (client as any).im.v1.chatMembers.create({
        path: { chat_id: chatId },
        params: { member_id_type: memberIdType },
        data: { id_list: [id] },
      });
      if (!isExplicitLarkSuccess(res)) {
        logger.warn(`[groups] addUsersByUnionId rejected: ${formatLarkFailure(res)} (proxy=${proxyLarkAppId})`);
        invalidUserIds.push(id);
      } else if (Array.isArray(res.data?.invalid_id_list) && res.data.invalid_id_list.length > 0) {
        invalidUserIds.push(id);
      }
    } catch (e: any) {
      // code 232024 = user not in app's visibility scope / no collaboration perm.
      const code = e?.response?.data?.code ?? e?.code;
      logger.warn(`[groups] addUsersByUnionId threw: code=${code} ${e?.message ?? e} (proxy=${proxyLarkAppId})`);
      invalidUserIds.push(id);
    }
  }
  return { invalidUserIds };
}

/**
 * 「进群自动拉 owner」：本 bot 被加进群（im.chat.member.bot.added_v1）时，把
 * 自己的 owner 拉进群——bot 应始终处于 owner 可见的群里（不打黑工；与
 * federated-group 的 owner-in-group 策略同源，这里是单点兜底，使任意来源的
 * 拉群动作（/invite、手动添加、平台批量添加）都收敛到同一行为）。
 *
 * 与 handleBotAdded 的 autoStart 流程完全解耦：不受 autoStartOnGroupJoin 开关
 * 影响、不 spawn 会话、失败只记日志不打扰群（飞书自身会展示「xx 邀请 xx 入群」
 * 系统消息，无需我们再发一条）。
 *
 * 用 open_id + 自身 app scope 即可（owner 是本 bot 配置里的用户，open_id 天然
 * 在本 app 域内；chatMembers.create 由本 bot 自己发起，已在群/无权限等一律容错）。
 */
export type OwnerGroupJoinResult = 'added' | 'already' | 'skipped' | 'failed';

export async function autoInviteOwnerOnGroupJoin(
  larkAppId: string,
  chatId: string,
  operatorOpenId?: string,
): Promise<OwnerGroupJoinResult> {
  if (!isValidChatId(chatId)) return 'failed';
  let bot: ReturnType<typeof getBot>;
  let ownerOpenId: string | undefined;
  try {
    bot = getBot(larkAppId);
    ownerOpenId = getOwnerOpenId(larkAppId);
  } catch (e: any) {
    logger.warn(`[groups] autoInviteOwner: bot lookup failed for ${larkAppId}: ${e?.message ?? e}`);
    return 'failed';
  }
  // 显式 false 关闭（告警/oncall 类 bot 被平台批量拉群、不想打扰 owner 的场景）。
  if (bot.config.autoInviteOwnerOnGroupAdd === false) return 'skipped';
  if (!ownerOpenId) return 'skipped';
  // owner 自己把 bot 拉进来的 → 无需再拉。
  if (operatorOpenId && operatorOpenId === ownerOpenId) return 'already';

  const client = getBotClient(larkAppId);
  try {
    // 预查一次成员表避免对「owner 早已在群」的常态产生无意义写（也顺带发现
    // 无权限拉人场景的提前失败；查不到就照样 try-add，API 自身容错）。
    const params: Record<string, string> = { member_id_type: 'open_id', page_size: '100' };
    const res = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`, params);
    if (isExplicitLarkSuccess(res) && Array.isArray(res.data?.items)) {
      if (res.data.items.some((it: any) => it?.member_id === ownerOpenId)) return 'already';
    }
  } catch {
    // 成员表拿不到不阻断（D7 同款思路：静默拿不到 ≠ 不在群），交给 add 的返回判定。
  }

  try {
    const res: any = await (client as any).im.v1.chatMembers.create({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id' },
      data: { id_list: [ownerOpenId] },
    });
    if (!isExplicitLarkSuccess(res)) {
      logger.warn(`[groups] autoInviteOwner rejected: ${formatLarkFailure(res)} (bot=${larkAppId} chat=${chatId})`);
      return 'failed';
    }
    if (Array.isArray(res.data?.invalid_id_list) && res.data.invalid_id_list.includes(ownerOpenId)) {
      logger.warn(`[groups] autoInviteOwner: owner open_id invalid (visibility scope?) (bot=${larkAppId} chat=${chatId})`);
      return 'failed';
    }
    logger.info(`[groups] autoInviteOwner: pulled owner into chat=${chatId} (bot=${larkAppId})`);
    return 'added';
  } catch (e: any) {
    const code = e?.response?.data?.code ?? e?.code;
    logger.warn(`[groups] autoInviteOwner threw: code=${code} ${e?.message ?? e} (bot=${larkAppId} chat=${chatId})`);
    return 'failed';
  }
}

export interface ChatMemberDisplay {
  openId: string;
  name: string;
  memberType: 'user' | 'bot' | 'unknown';
  /** Configured Feishu app ID when this bot maps to a local botmux bot. */
  larkAppId?: string;
}

function pickNonEmptyDisplayName(candidates: readonly unknown[], fallback: string): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
  }
  return fallback;
}

export async function listChatMemberDisplays(larkAppId: string, chatId: string, pageTimeoutMs?: number): Promise<ChatMemberDisplay[]> {
  if (!isValidChatId(chatId)) throw new Error('Invalid chatId');
  const client = getBotClient(larkAppId);
  const out: ChatMemberDisplay[] = [];
  const seen = new Map<string, number>();
  const seenCursors = new Set<string>();
  // Once two different configured apps claim the same observer-scoped openId,
  // keep that row ambiguous even if later duplicate rows repeat one claimant.
  const ambiguousBotOpenIds = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const params: Record<string, string> = {
      member_id_type: 'open_id',
      page_size: '100',
      with_member_name: 'true',
    };
    if (pageToken) params.page_token = pageToken;
    const url = `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`;
    const controller = pageTimeoutMs === undefined ? undefined : new AbortController();
    const read = larkGet(client, url, params, { timeoutMs: pageTimeoutMs, signal: controller?.signal });
    // Token acquisition happens before the SDK passes the signal to Axios.
    // Bound that wait too, and cancel any late/in-flight HTTP request.
    const res: any = pageTimeoutMs === undefined ? await read
      : await withLarkCallTimeout(read, pageTimeoutMs, 'list chat members').finally(() => controller?.abort());
    if (!isExplicitLarkSuccess(res)) {
      throw new Error(`Failed to list chat members: ${formatLarkFailure(res)}`);
    }
    if (pageTimeoutMs !== undefined && !Array.isArray(res.data?.items)) throw new Error('Invalid chat members page');
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    for (const item of items) {
      const openId = String(item?.member_id ?? '').trim();
      if (!openId) continue;
      const name = pickNonEmptyDisplayName([item?.name, item?.member_name, item?.display_name], openId);
      const typeRaw = String(item?.member_type ?? item?.type ?? '').trim();
      const memberType: ChatMemberDisplay['memberType'] = typeRaw === 'bot' || typeRaw === 'app'
        ? 'bot'
        : typeRaw === 'user' ? 'user' : 'unknown';
      const existing = seen.get(openId);
      if (existing === undefined) {
        seen.set(openId, out.length);
        out.push({ openId, name, memberType });
      } else {
        const prev = out[existing]!;
        const resolvedName = name === openId && prev.name !== openId ? prev.name : name;
        const resolvedType = memberType === 'unknown' && prev.memberType !== 'unknown' ? prev.memberType : memberType;
        out[existing] = {
          openId,
          name: resolvedName,
          memberType: resolvedType,
          ...(prev.larkAppId ? { larkAppId: prev.larkAppId } : {}),
        };
      }
    }
    if (!res.data?.has_more) break;
    const next = res.data?.page_token;
    const invalidCursor = typeof next !== 'string' || !next.trim() || seenCursors.has(next);
    if (invalidCursor) {
      if (pageTimeoutMs !== undefined) throw new Error('Invalid chat members cursor');
      break;
    }
    seenCursors.add(next);
    pageToken = next;
  }
  try {
    const members = listChatBotMembers(larkAppId, chatId);
    const bots = pageTimeoutMs === undefined ? await members
      : await withLarkCallTimeout(members, pageTimeoutMs, 'enrich chat bot members');
    for (const bot of bots) {
      const openId = String(bot.openId ?? '').trim();
      if (!openId) continue;
      const name = pickNonEmptyDisplayName([bot.displayName, bot.name], openId);
      const botLarkAppId = typeof bot.larkAppId === 'string' ? bot.larkAppId.trim() : '';
      const existing = seen.get(openId);
      if (existing === undefined) {
        seen.set(openId, out.length);
        out.push({
          openId,
          name,
          memberType: 'bot',
          ...(botLarkAppId ? { larkAppId: botLarkAppId } : {}),
        });
      } else {
        const prev = out[existing]!;
        const resolvedName = name === openId && prev.name !== openId ? prev.name : name;
        if (botLarkAppId && prev.larkAppId && botLarkAppId !== prev.larkAppId) {
          ambiguousBotOpenIds.add(openId);
        }
        // An observed external row (empty appId) does not erase a configured
        // identity, but conflicting configured identities fail closed.
        const resolvedAppId = ambiguousBotOpenIds.has(openId)
          ? undefined
          : botLarkAppId || prev.larkAppId;
        out[existing] = {
          openId,
          name: resolvedName,
          memberType: 'bot',
          ...(resolvedAppId ? { larkAppId: resolvedAppId } : {}),
        };
      }
    }
  } catch (err) {
    logger.debug(`Failed to merge chat bot displays for ${chatId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}
