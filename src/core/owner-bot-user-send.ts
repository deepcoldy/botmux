/**
 * 私有 Bot 自身 user_access_token 的代发与表情回执原语。
 *
 * 与中心化平台代发（owner-platform-send.ts）共用同一套确定性 uuid、签名块拼装、
 * 防自回环登记与「POST 之后一律 providerAttempted」的幂等错误语义；区别只在凭证来源：
 * 这里使用用户在该私有 Bot 上经 `/login`（或按需授权）拿到的本人 user_access_token，
 * 直接调飞书 OpenAPI，不经过平台中转。
 *
 * 安全边界：
 * - 缺 `im:message.send_as_user`（或表情写权限）时 fail-closed 返回
 *   `missing_bot_user_scope`，**绝不**退化为 Bot 应用身份发送；
 * - 原生回合的精确回声证据必须在 journal claim 和 POST 前落盘，否则返回
 *   `echo_evidence_unavailable`，防止回复被轮询器重新识别为问题；
 * - 任何结果/日志都不携带 token、密钥或提供商响应正文。
 */
import { isNativeTopicId } from './native-topic-id.js';
import type { BotConfig } from '../bot-registry.js';
import { createHash } from 'node:crypto';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { isUsableOpenId } from '../utils/open-id.js';
import {
  checkUserTokenScopes,
  resolveUserTokenWithScopes,
} from '../utils/user-token.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { postJson, deleteJson } from '../platform/platform-http.js';
import { withHardTimeout } from '../platform/credential-grant-client.js';
import { ownerPlatformMessageUuid } from './owner-platform-send.js';
import { splitOwnerSendSignature } from './owner-send-signature.js';
import {
  buildOwnerSignedPayload,
  buildOwnerTextPayloadWithSignature,
} from './owner-send-payload.js';
import { notePersonalSubstituteOwnerOutbound } from '../services/personal-substitute-state-store.js';
import type { OutputProviderRequestIdentity } from '../services/output-delivery-journal.js';

export type OwnerBotUserBot = Pick<
  BotConfig,
  'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport' | 'clientAssertion'
>;

/** Reply target. `replyToMessageId` set means reply endpoint; otherwise `chatId` top-level. */
export interface OwnerBotUserSendTarget {
  /** Top-level chat receive id (`oc_...`). Required when not replying. */
  chatId?: string;
  /** Reply to this message id (`om_...`); empty string/null is a malformed legacy target. */
  replyToMessageId?: string | null;
  /** Only meaningful with `replyToMessageId`: post into the message thread. */
  replyInThread?: boolean;
}

/** Optional self-echo evidence registration for personal-substitute loop prevention. */
export interface OwnerBotUserEchoRegistration {
  /** Chats the outbound message is expected in; defaults to the top-level target chat. */
  chatIds?: readonly string[];
  owner?: { openId?: string; unionId?: string };
}

export interface SendOwnerTextViaPrivateBotInput {
  bot: OwnerBotUserBot;
  /** The authorizing person's app-scoped open_id; selects that person's token file. */
  openId: string;
  target: OwnerBotUserSendTarget;
  /** Unsigned body, or a body already carrying the configured signature. */
  text: string;
  /** Configured signature; non-empty values add a final Markdown quote block. */
  ownerSendSignature?: string;
  /** Stable per logical request; hashed into the provider uuid. */
  clientRequestId: string;
  /** Register outbound echo evidence before the POST (personal-substitute guard). */
  echo?: OwnerBotUserEchoRegistration;
  /** Revalidate local turn authority before persisting echo evidence. No journal
   * claim or provider effect belongs to this read-only checkpoint. */
  beforeEcho?(): void;
  /** Final authority + durable provider-attempt fence, after token resolution. */
  beforeSend?(identity: OutputProviderRequestIdentity): void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type OwnerBotUserSendErrorCode =
  | 'invalid_request'
  | 'invalid_target'
  | 'reply_target_missing'
  | 'chat_id_required'
  | 'empty_text'
  | 'text_too_large'
  | 'missing_bot_user_scope'
  | 'request_cancelled'
  | 'bot_user_token_unavailable'
  | 'echo_evidence_unavailable'
  | 'lark_send_network'
  | `lark_send_http_${number}`
  | 'lark_send_rejected'
  | 'session_not_current'
  | 'lark_invalid_response';

export type OwnerBotUserAuthErrorCode =
  | 'missing_bot_user_scope'
  | 'request_cancelled'
  | 'bot_user_token_unavailable';

export interface OwnerBotUserScopeFailure {
  ok: false;
  code: OwnerBotUserAuthErrorCode;
  providerAttempted: false;
  /** Scopes no accepted requirement group was satisfied by. */
  missingScopes: string[];
  /** checkUserTokenScopes state, or `unavailable`/`cancelled` when resolution stopped. */
  tokenState: string;
}

export interface OwnerBotUserSendFailure {
  ok: false;
  code: OwnerBotUserSendErrorCode;
  providerAttempted: boolean;
  /** Present for authorization failures. */
  missingScopes?: string[];
  tokenState?: string;
}

export type OwnerBotUserSendOutcome =
  | { ok: true; threadId?: string; messageId: string }
  | OwnerBotUserSendFailure;

export interface AddOwnerReactionViaPrivateBotInput {
  bot: OwnerBotUserBot;
  openId: string;
  messageId: string;
  /** Feishu emoji type, e.g. `THUMBSUP`. */
  emojiType: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DeleteOwnerReactionViaPrivateBotInput {
  bot: OwnerBotUserBot;
  openId: string;
  messageId: string;
  /** reaction_id returned by the add call. */
  reactionId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type OwnerBotUserReactionErrorCode =
  | 'invalid_request'
  | 'missing_bot_user_scope'
  | 'request_cancelled'
  | 'bot_user_token_unavailable'
  | 'lark_reaction_network'
  | `lark_reaction_http_${number}`
  | 'lark_reaction_rejected'
  | 'lark_invalid_response';

export interface OwnerBotUserReactionFailure {
  ok: false;
  code: OwnerBotUserReactionErrorCode;
  providerAttempted: boolean;
  missingScopes?: string[];
  tokenState?: string;
}

export type OwnerBotUserReactionOutcome =
  | { ok: true; reactionId?: string }
  | OwnerBotUserReactionFailure;

/**
 * Reaction writes accept either the granular write-only scope or the legacy
 * broad `im:message` grant. Groups are OR-ed; every scope inside a group is AND.
 */
export const OWNER_BOT_USER_REACTION_SCOPE_GROUPS: readonly (readonly string[])[] = [
  ['im:message.reactions:write_only'],
  ['im:message'],
];

const TEXT_REQUEST_MAX_BYTES = 150 * 1024;
const POST_REQUEST_MAX_BYTES = 30 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const EMOJI_TYPE_RE = /^[A-Za-z0-9_]{1,128}$/;

export interface OwnerBotUserDeps {
  checkScopes?: typeof checkUserTokenScopes;
  resolveToken?: typeof resolveUserTokenWithScopes;
  post?: typeof postJson;
  del?: typeof deleteJson;
  noteOutbound?: typeof notePersonalSubstituteOwnerOutbound;
}

interface ResolvedDeps {
  checkScopes: typeof checkUserTokenScopes;
  resolveToken: typeof resolveUserTokenWithScopes;
  post: typeof postJson;
  del: typeof deleteJson;
  noteOutbound: typeof notePersonalSubstituteOwnerOutbound;
}

function resolveDeps(overrides: OwnerBotUserDeps): ResolvedDeps {
  return {
    checkScopes: overrides.checkScopes ?? checkUserTokenScopes,
    resolveToken: overrides.resolveToken ?? resolveUserTokenWithScopes,
    post: overrides.post ?? postJson,
    del: overrides.del ?? deleteJson,
    noteOutbound: overrides.noteOutbound ?? notePersonalSubstituteOwnerOutbound,
  };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function authFailure(
  code: OwnerBotUserAuthErrorCode,
  missingScopes: readonly string[],
  tokenState: string,
): OwnerBotUserScopeFailure {
  return {
    ok: false,
    code,
    providerAttempted: false,
    missingScopes: [...new Set(missingScopes)],
    tokenState,
  };
}

function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object'
    && ((error as { name?: unknown }).name === 'AbortError'
      || (error as { name?: unknown }).name === 'TimeoutError');
}

/**
 * Pure scope preflight (no network) followed by token resolution and an
 * authoritative re-check against the resolved snapshot, so a refresh that
 * returns a narrower grant cannot be used. Every failure is a structured
 * result — a throwing resolver (abort / missing hosted transport) must not
 * reject the caller's promise.
 */
async function authorizePrivateBotUser(
  bot: OwnerBotUserBot,
  openId: string,
  groups: readonly (readonly string[])[],
  deps: ResolvedDeps,
  signal?: AbortSignal,
): Promise<{ accessToken: string } | OwnerBotUserScopeFailure> {
  if (signal?.aborted) {
    return authFailure('request_cancelled', groups.flat(), 'cancelled');
  }
  if (!isUsableOpenId(openId)) {
    return authFailure('missing_bot_user_scope', groups.flat(), 'unknown');
  }
  const brand = normalizeBrand(bot.brand);
  const preflights = groups.map(group =>
    deps.checkScopes(bot.larkAppId, brand, openId, group));
  // Any ready group means the stored credential is usable (including a
  // refreshable expired access token). Otherwise fail closed without network.
  if (!preflights.some(result => result.state === 'ready')) {
    const missing = [...new Set(preflights.flatMap(result => result.missingScopes))];
    return authFailure(
      'missing_bot_user_scope',
      missing.length > 0 ? missing : groups.flat(),
      preflights[0]?.state ?? 'unknown',
    );
  }

  let snapshot: { accessToken?: string; scopes?: string[] } | null;
  try {
    snapshot = await deps.resolveToken(
      bot.larkAppId,
      bot.larkAppSecret,
      brand,
      openId,
      signal,
      bot.openApiBaseUrl,
      bot.clientAssertion,
    );
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      return authFailure('request_cancelled', groups.flat(), 'cancelled');
    }
    // Hosted transport unavailable, refresh subsystem error, etc. — no POST
    // was attempted, so this is a deterministic pre-provider failure.
    return authFailure('bot_user_token_unavailable', groups.flat(), 'unavailable');
  }
  if (!snapshot?.accessToken) {
    return authFailure('bot_user_token_unavailable', groups.flat(), 'unavailable');
  }
  const granted = snapshot.scopes ?? [];
  const covered = groups.some(group =>
    group.every(scope => granted.some(candidate => larkScopeSatisfies(scope, candidate))));
  if (!covered) {
    const missing = groups.flat().filter(scope =>
      !granted.some(candidate => larkScopeSatisfies(scope, candidate)));
    return authFailure('missing_bot_user_scope', missing, 'missing');
  }
  return { accessToken: snapshot.accessToken };
}

function responseRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Send Markdown as the authorizing user, with deterministic text fallback. */
export async function sendOwnerTextViaPrivateBot(
  input: SendOwnerTextViaPrivateBotInput,
  overrides: OwnerBotUserDeps = {},
): Promise<OwnerBotUserSendOutcome> {
  const deps = resolveDeps(overrides);
  if (!nonEmptyString(input.clientRequestId)) {
    return { ok: false, code: 'invalid_request', providerAttempted: false };
  }
  const target = input.target ?? {};
  const replyFieldPresent = target.replyToMessageId !== undefined;
  const replyTo = nonEmptyString(target.replyToMessageId);
  if (replyFieldPresent && !replyTo) {
    return { ok: false, code: 'reply_target_missing', providerAttempted: false };
  }
  const chatId = nonEmptyString(target.chatId);
  if (!replyTo && !chatId) {
    return { ok: false, code: 'chat_id_required', providerAttempted: false };
  }

  const parts = splitOwnerSendSignature(input.text ?? '', input.ownerSendSignature);
  if (!parts.body.trim() && !parts.signature) {
    return { ok: false, code: 'empty_text', providerAttempted: false };
  }

  const replying = replyTo !== null;
  const uuid = ownerPlatformMessageUuid(input.clientRequestId);
  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = replying
    ? `${origin}/open-apis/im/v1/messages/${encodeURIComponent(replyTo!)}/reply`
    : `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`;

  const buildRequestBody = (payload: { msg_type: 'text' | 'post'; content: string }) => replying
    ? {
        ...payload,
        reply_in_thread: target.replyInThread === true,
        uuid,
      }
    : {
        receive_id: chatId!,
        ...payload,
        uuid,
      };

  let payload = buildOwnerSignedPayload(parts);
  let requestBody = buildRequestBody(payload);
  if (payload.msg_type === 'post'
      && Buffer.byteLength(JSON.stringify(requestBody), 'utf8') > POST_REQUEST_MAX_BYTES) {
    // Same Feishu caps as the platform transport: post 30 KB, text 150 KB.
    payload = buildOwnerTextPayloadWithSignature(parts.body, parts.signature);
    requestBody = buildRequestBody(payload);
  }
  if (Buffer.byteLength(JSON.stringify(requestBody), 'utf8') > TEXT_REQUEST_MAX_BYTES) {
    return { ok: false, code: 'text_too_large', providerAttempted: false };
  }

  const authorized = await authorizePrivateBotUser(
    input.bot,
    input.openId,
    [SEND_AS_USER_OAUTH_SCOPES],
    deps,
    input.signal,
  );
  if ('ok' in authorized) return authorized;
  if (input.signal?.aborted) {
    return { ok: false, code: 'request_cancelled', providerAttempted: false };
  }

  // Register the exact provider body before the journal claim and POST, mirroring
  // the platform sender. Native polling can beat the receipt alias, so an echo
  // registration supplied by the personal substitute is mandatory, not advisory.
  if (input.echo) {
    try { input.beforeEcho?.(); }
    catch { return { ok: false, code: 'session_not_current', providerAttempted: false }; }
    const echoChatIds = [...new Set(
      (input.echo.chatIds ?? (chatId ? [chatId] : []))
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map(id => id.trim()),
    )];
    if (echoChatIds.length === 0) {
      return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
    }
    // The token's authorizing open_id is authoritative; a caller-supplied
    // different id must not weaken or break sender matching.
    const registeredOwner = {
      openId: input.openId,
      ...(typeof input.echo.owner?.unionId === 'string' && input.echo.owner.unionId
        ? { unionId: input.echo.owner.unionId }
        : {}),
    };
    try {
      deps.noteOutbound(
        input.bot.larkAppId,
        input.clientRequestId,
        payload.msg_type,
        payload.content,
        echoChatIds,
        registeredOwner,
        Date.now(),
      );
    } catch {
      return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
    }
  }

  const requestIdentity: OutputProviderRequestIdentity = {
    provider: 'lark-send-as-user',
    providerUuid: uuid,
    requestFingerprint: createHash('sha256').update(JSON.stringify([url, requestBody])).digest('hex'),
  };
  try {
    input.beforeSend?.(requestIdentity);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
    return { ok: false, code: 'session_not_current', providerAttempted: false };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let response: { status: number; json: unknown };
  try {
    response = await withHardTimeout(
      signal => deps.post(url, requestBody, {
        headers: { authorization: `Bearer ${authorized.accessToken}` },
        timeoutMs,
        freshConnection: true,
        signal,
      }),
      timeoutMs,
      input.signal,
    );
  } catch {
    // A parent cancellation after the request was handed to the transport is
    // still provider-uncertain; a timeout/network error likewise may have
    // reached the provider. Keep providerAttempted so callers never blindly
    // retry without the same clientRequestId/uuid.
    if (input.signal?.aborted) {
      return { ok: false, code: 'request_cancelled', providerAttempted: true };
    }
    return { ok: false, code: 'lark_send_network', providerAttempted: true };
  }

  if (response.status < 200 || response.status >= 300) {
    return { ok: false, code: `lark_send_http_${response.status}`, providerAttempted: true };
  }
  const rec = responseRecord(response.json);
  if (!rec || rec.code !== 0) {
    return { ok: false, code: 'lark_send_rejected', providerAttempted: true };
  }
  const data = responseRecord(rec.data);
  return typeof data?.message_id === 'string' && data.message_id.length > 0
    ? {
        ok: true, messageId: data.message_id,
        ...(target.replyInThread && isNativeTopicId(data.thread_id) ? { threadId: data.thread_id } : {}),
      }
    : { ok: false, code: 'lark_invalid_response', providerAttempted: true };
}

/** Add an emoji reaction as the authorizing user; returns the reaction_id. */
export async function addOwnerReactionViaPrivateBot(
  input: AddOwnerReactionViaPrivateBotInput,
  overrides: OwnerBotUserDeps = {},
): Promise<OwnerBotUserReactionOutcome> {
  const deps = resolveDeps(overrides);
  const messageId = nonEmptyString(input.messageId);
  const emojiType = typeof input.emojiType === 'string' ? input.emojiType.trim() : '';
  if (!messageId || !EMOJI_TYPE_RE.test(emojiType)) {
    return { ok: false, code: 'invalid_request', providerAttempted: false };
  }

  const authorized = await authorizePrivateBotUser(
    input.bot, input.openId, OWNER_BOT_USER_REACTION_SCOPE_GROUPS, deps, input.signal,
  );
  if ('ok' in authorized) return authorized;

  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = `${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let response: { status: number; json: unknown };
  try {
    response = await withHardTimeout(
      signal => deps.post(url, { reaction_type: { emoji_type: emojiType } }, {
        headers: { authorization: `Bearer ${authorized.accessToken}` },
        timeoutMs,
        freshConnection: true,
        signal,
      }),
      timeoutMs,
      input.signal,
    );
  } catch {
    if (input.signal?.aborted) {
      return { ok: false, code: 'request_cancelled', providerAttempted: true };
    }
    return { ok: false, code: 'lark_reaction_network', providerAttempted: true };
  }

  if (response.status < 200 || response.status >= 300) {
    return { ok: false, code: `lark_reaction_http_${response.status}`, providerAttempted: true };
  }
  const rec = responseRecord(response.json);
  if (!rec || rec.code !== 0) {
    return { ok: false, code: 'lark_reaction_rejected', providerAttempted: true };
  }
  const data = responseRecord(rec.data);
  return typeof data?.reaction_id === 'string' && data.reaction_id.length > 0
    ? { ok: true, reactionId: data.reaction_id }
    : { ok: false, code: 'lark_invalid_response', providerAttempted: true };
}

/** Remove an emoji reaction as the authorizing user. */
export async function deleteOwnerReactionViaPrivateBot(
  input: DeleteOwnerReactionViaPrivateBotInput,
  overrides: OwnerBotUserDeps = {},
): Promise<OwnerBotUserReactionOutcome> {
  const deps = resolveDeps(overrides);
  const messageId = nonEmptyString(input.messageId);
  const reactionId = nonEmptyString(input.reactionId);
  if (!messageId || !reactionId) {
    return { ok: false, code: 'invalid_request', providerAttempted: false };
  }

  const authorized = await authorizePrivateBotUser(
    input.bot, input.openId, OWNER_BOT_USER_REACTION_SCOPE_GROUPS, deps, input.signal,
  );
  if ('ok' in authorized) return authorized;

  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = `${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`
    + `/reactions/${encodeURIComponent(reactionId)}`;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let response: { status: number; json: unknown };
  try {
    response = await withHardTimeout(
      signal => deps.del(url, {
        headers: { authorization: `Bearer ${authorized.accessToken}` },
        timeoutMs,
        freshConnection: true,
        signal,
      }),
      timeoutMs,
      input.signal,
    );
  } catch {
    if (input.signal?.aborted) {
      return { ok: false, code: 'request_cancelled', providerAttempted: true };
    }
    return { ok: false, code: 'lark_reaction_network', providerAttempted: true };
  }

  if (response.status < 200 || response.status >= 300) {
    return { ok: false, code: `lark_reaction_http_${response.status}`, providerAttempted: true };
  }
  const rec = responseRecord(response.json);
  if (!rec || rec.code !== 0) {
    return { ok: false, code: 'lark_reaction_rejected', providerAttempted: true };
  }
  return { ok: true };
}
