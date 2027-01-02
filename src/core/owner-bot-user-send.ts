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
import { createHash, randomBytes } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { TRANSIENT_LARK_CODES } from '../im/lark/api-gate.js';
import { structuredLarkCode } from '../im/lark/lark-errors.js';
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
  ownerSignatureQuoteNode,
  stringifyOwnerPostContent,
  type OwnerPostNode,
} from './owner-send-payload.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import { config } from '../config.js';
import {
  commitOwnerSendProvenancePrePost,
  noteOwnerSendProvenanceMessageId,
  noteOwnerSendProvenancePrePost,
  rollbackOwnerSendProvenancePrePost,
  type OwnerSendProvenanceKind,
  type ProvenancePrePostRollbackHandle,
} from '../services/owner-send-provenance-store.js';
import {
  commitPersonalSubstituteOwnerOutbound,
  notePersonalSubstituteOwnerOutbound,
  rollbackPersonalSubstituteOwnerOutbound,
  type OwnerOutboundRollbackHandle,
} from '../services/personal-substitute-state-store.js';
import type { OutputProviderPayload, OutputProviderRequestIdentity } from '../services/output-delivery-journal.js';
import {
  abortOwnerSendEvidenceTransaction,
  commitOwnerSendEvidenceTransaction,
} from '../services/owner-send-evidence-transaction.js';

export type OwnerBotUserBot = Pick<
  BotConfig,
  'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport' | 'clientAssertion' | 'nativeOwnerSendEnabled'
>;

export interface OwnerBotUserMention {
  /** Receiver-verified app-scoped open_id in this bot's own namespace. */
  openId: string;
  name: string;
}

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
  /** Defaults to `true` (mandatory fail-closed for personal-substitute P2P); non-P2P callers with independent fail-closed provenance may set `false`. */
  required?: boolean;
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
  /** Optional explicit @mentions (top-level chat messages only; never combined with replyToMessageId). */
  mentions?: readonly OwnerBotUserMention[];
  /** Provenance category recorded in the cross-bot structural ledger. */
  provenanceKind?: OwnerSendProvenanceKind;
  /** Stable per logical request; hashed into the provider uuid. */
  clientRequestId: string;
  /** Register outbound echo evidence before the POST (personal-substitute guard). */
  echo?: OwnerBotUserEchoRegistration;
  /** Revalidate local turn authority before persisting echo evidence. No journal
   * claim or provider effect belongs to this read-only checkpoint. */
  beforeEcho?(): void;
  /** Final authority + durable provider-attempt fence, after token resolution. */
  beforeSend?(identity: OutputProviderRequestIdentity, payload: OutputProviderPayload): void;
  /** Body of the first request of this clientRequestId, sent again as it was. */
  firstPayload?: OutputProviderPayload;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type OwnerBotUserSendErrorCode =
  | 'invalid_request'
  | 'invalid_target'
  | 'invalid_mentions'
  | 'bot_mention_reply_unsupported'
  | 'native_owner_send_disabled'
  | 'native_owner_send_not_enabled'
  | 'owner_changed'
  | 'authorization_revoked'
  | 'self_bot_identity_unknown'
  | 'target_bot_not_in_chat'
  | 'reply_target_missing'
  | 'chat_id_required'
  | 'empty_text'
  | 'text_too_large'
  | 'missing_bot_user_scope'
  | 'request_cancelled'
  | 'bot_user_token_unavailable'
  | 'provenance_unavailable'
  | 'echo_evidence_unavailable'
  | 'lark_send_network'
  | `lark_send_http_${number}`
  | `lark_send_transient_${number}`
  | 'lark_send_rejected'
  | 'session_not_current'
  | 'output_permission_revoked'
  | 'local_journal_unavailable'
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
  noteOutbound?: (...args: Parameters<typeof notePersonalSubstituteOwnerOutbound>) => OwnerOutboundRollbackHandle | void;
  rollbackOutbound?: typeof rollbackPersonalSubstituteOwnerOutbound;
  provenanceDataDir?: string | null;
  provenanceLockMaxWaitMs?: number;
}

interface ResolvedDeps {
  checkScopes: typeof checkUserTokenScopes;
  resolveToken: typeof resolveUserTokenWithScopes;
  post: typeof postJson;
  del: typeof deleteJson;
  noteOutbound: (...args: Parameters<typeof notePersonalSubstituteOwnerOutbound>) => OwnerOutboundRollbackHandle | void;
  rollbackOutbound: typeof rollbackPersonalSubstituteOwnerOutbound;
  provenanceDataDir: string | null;
  provenanceLockMaxWaitMs?: number;
}

function resolveDeps(overrides: OwnerBotUserDeps): ResolvedDeps {
  return {
    checkScopes: overrides.checkScopes ?? checkUserTokenScopes,
    resolveToken: overrides.resolveToken ?? resolveUserTokenWithScopes,
    post: overrides.post ?? postJson,
    del: overrides.del ?? deleteJson,
    noteOutbound: overrides.noteOutbound ?? notePersonalSubstituteOwnerOutbound,
    rollbackOutbound: overrides.rollbackOutbound ?? rollbackPersonalSubstituteOwnerOutbound,
    provenanceDataDir: overrides.provenanceDataDir !== undefined
      ? overrides.provenanceDataDir
      : config.session.dataDir,
    ...(overrides.provenanceLockMaxWaitMs !== undefined
      ? { provenanceLockMaxWaitMs: overrides.provenanceLockMaxWaitMs }
      : {}),
  };
}

function encodeMentionTextName(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function buildMentionedOwnerPostPayload(
  body: string,
  signature: string,
  mentions: readonly OwnerBotUserMention[],
): { msg_type: 'post'; content: string } {
  const row: OwnerPostNode[] = [];
  mentions.forEach((mention, index) => {
    if (index > 0) row.push({ tag: 'text', text: ' ', un_escape: true });
    row.push({ tag: 'at', user_id: mention.openId });
  });
  if (body) {
    row.push({ tag: 'text', text: mentions.length > 0 ? ` ${body}` : body, un_escape: true });
  }
  const rows: OwnerPostNode[][] = [];
  if (row.length > 0) rows.push(row);
  if (signature) rows.push([ownerSignatureQuoteNode(signature)]);
  return { msg_type: 'post', content: stringifyOwnerPostContent(rows) };
}

function buildMentionedOwnerTextPayload(
  body: string,
  signature: string,
  mentions: readonly OwnerBotUserMention[],
): { msg_type: 'text' | 'post'; content: string } {
  const prefix = mentions
    .map(mention => `<at user_id="${mention.openId}">${encodeMentionTextName(mention.name)}</at>`)
    .join(' ');
  const combined = prefix ? (body ? `${prefix} ${body}` : prefix) : body;
  return signature
    ? buildOwnerTextPayloadWithSignature(combined, signature)
    : { msg_type: 'text', content: JSON.stringify({ text: combined }) };
}

function mapBeforeHookErrorCode(error: unknown): OwnerBotUserSendErrorCode {
  const rawCode = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
  return rawCode === 'native_owner_send_disabled'
    || rawCode === 'native_owner_send_not_enabled'
    || rawCode === 'owner_changed'
    || rawCode === 'authorization_revoked'
    || rawCode === 'self_bot_identity_unknown'
    || rawCode === 'target_bot_not_in_chat'
    || rawCode === 'request_cancelled'
    || rawCode === 'output_permission_revoked'
    || rawCode === 'local_journal_unavailable'
    ? rawCode
    : 'session_not_current';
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
  if (!evaluateNativeOwnerSendGate(input.bot, 'private_bot_direct').allowed) {
    return { ok: false, code: 'native_owner_send_disabled', providerAttempted: false };
  }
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
  const mentions: OwnerBotUserMention[] = [];
  if (input.mentions && input.mentions.length > 0) {
    if (replyTo) {
      return { ok: false, code: 'bot_mention_reply_unsupported', providerAttempted: false };
    }
    const seen = new Set<string>();
    for (const rawMention of input.mentions) {
      const openId = nonEmptyString(rawMention?.openId);
      const name = nonEmptyString(rawMention?.name);
      if (!openId || !isUsableOpenId(openId) || !name || name.length > 200 || /[\r\n\0]/.test(name) || seen.has(openId)) {
        return { ok: false, code: 'invalid_mentions', providerAttempted: false };
      }
      seen.add(openId);
      mentions.push({ openId, name });
    }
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

  let payload: { msg_type: 'text' | 'post'; content: string } = mentions.length > 0
    ? buildMentionedOwnerPostPayload(parts.body, parts.signature, mentions)
    : buildOwnerSignedPayload(parts);
  let requestBody = buildRequestBody(payload);
  if (payload.msg_type === 'post'
      && Buffer.byteLength(JSON.stringify(requestBody), 'utf8') > POST_REQUEST_MAX_BYTES) {
    // Same Feishu caps as the platform transport: post 30 KB, text 150 KB.
    payload = mentions.length > 0
      ? buildMentionedOwnerTextPayload(parts.body, parts.signature, mentions)
      : buildOwnerTextPayloadWithSignature(parts.body, parts.signature);
    requestBody = buildRequestBody(payload);
  }
  if (input.firstPayload) {
    payload = { msg_type: input.firstPayload.msgType as 'text' | 'post', content: input.firstPayload.content };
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

  if (input.echo) {
    try { input.beforeEcho?.(); }
    catch (error) {
      return { ok: false, code: mapBeforeHookErrorCode(error), providerAttempted: false };
    }
  }

  const provenanceChats = [...new Set(
    [...(input.echo?.chatIds ?? []), ...(chatId ? [chatId] : [])]
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map(id => id.trim()),
  )];
  const provenanceKind: OwnerSendProvenanceKind = input.provenanceKind ?? 'private_bot';
  const evidenceTransactionId = deps.provenanceDataDir !== null && provenanceChats.length > 0 && input.echo
    ? randomBytes(8).toString('hex')
    : undefined;
  let provenanceRollback: ProvenancePrePostRollbackHandle | undefined;
  let outboxRollback: OwnerOutboundRollbackHandle | undefined;
  const rollbackPrePostEvidence = (): void => {
    abortOwnerSendEvidenceTransaction(evidenceTransactionId);
    if (outboxRollback) {
      const handle = outboxRollback;
      outboxRollback = undefined;
      deps.rollbackOutbound(handle);
    }
    if (provenanceRollback && deps.provenanceDataDir !== null) {
      const handle = provenanceRollback;
      provenanceRollback = undefined;
      rollbackOwnerSendProvenancePrePost(deps.provenanceDataDir, handle);
    }
  };
  if (deps.provenanceDataDir !== null && provenanceChats.length > 0) {
    const prov = noteOwnerSendProvenancePrePost(deps.provenanceDataDir, {
      requestKey: input.clientRequestId,
      originAppId: input.bot.larkAppId,
      kind: provenanceKind,
      transactionId: evidenceTransactionId,
      chatIds: provenanceChats,
      msgType: payload.msg_type,
      content: payload.content,
      owner: {
        openId: input.openId,
        ...(typeof input.echo?.owner?.unionId === 'string' && input.echo.owner.unionId
          ? { unionId: input.echo.owner.unionId }
          : {}),
      },
      ...(deps.provenanceLockMaxWaitMs !== undefined ? { lockMaxWaitMs: deps.provenanceLockMaxWaitMs } : {}),
    });
    if (!prov.ok) {
      logger.warn(`[owner-bot-user-send] refusing send before POST: provenance persistence failed (${prov.reason})`);
      return { ok: false, code: 'provenance_unavailable', providerAttempted: false };
    }
    provenanceRollback = prov.rollback;
  }

  // Register the exact provider body before the journal claim and POST, mirroring
  // the platform sender. Native polling can beat the receipt alias, so an echo
  // registration supplied by the personal substitute is mandatory, not advisory.
  if (input.echo) {
    const echoRequired = input.echo.required !== false;
    const echoChatIds = [...new Set(
      (input.echo.chatIds ?? (chatId ? [chatId] : []))
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map(id => id.trim()),
    )];
    if (echoChatIds.length === 0) {
      if (echoRequired) {
        rollbackPrePostEvidence();
        return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
      }
    } else {
      // The token's authorizing open_id is authoritative; a caller-supplied
      // different id must not weaken or break sender matching.
      const registeredOwner = {
        openId: input.openId,
        ...(typeof input.echo.owner?.unionId === 'string' && input.echo.owner.unionId
          ? { unionId: input.echo.owner.unionId }
          : {}),
      };
      try {
        const handle = deps.noteOutbound(
          input.bot.larkAppId,
          input.clientRequestId,
          payload.msg_type,
          payload.content,
          echoChatIds,
          registeredOwner,
          Date.now(),
          undefined,
          evidenceTransactionId,
        );
        if (handle) outboxRollback = handle;
      } catch {
        if (echoRequired) {
          rollbackPrePostEvidence();
          return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
        }
      }
    }
  }

  const requestIdentity: OutputProviderRequestIdentity = {
    provider: 'lark-send-as-user',
    providerUuid: uuid,
    requestFingerprint: createHash('sha256').update(JSON.stringify([url, requestBody])).digest('hex'),
  };
  try {
    input.beforeSend?.(requestIdentity, { msgType: payload.msg_type, content: payload.content });
  } catch (error) {
    rollbackPrePostEvidence();
    if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
    return { ok: false, code: mapBeforeHookErrorCode(error), providerAttempted: false };
  }

  if (input.signal?.aborted) {
    rollbackPrePostEvidence();
    return { ok: false, code: 'request_cancelled', providerAttempted: false };
  }
  const outboxCommitted = commitPersonalSubstituteOwnerOutbound(outboxRollback);
  const provenanceCommitted = commitOwnerSendProvenancePrePost(provenanceRollback);
  const transactionCommitted = outboxCommitted && provenanceCommitted
    ? commitOwnerSendEvidenceTransaction(evidenceTransactionId)
    : true;
  if (!outboxCommitted || !provenanceCommitted || !transactionCommitted) {
    rollbackPrePostEvidence();
    return {
      ok: false,
      code: !provenanceCommitted || !transactionCommitted ? 'provenance_unavailable' : 'echo_evidence_unavailable',
      providerAttempted: false,
    };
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

  // Once POST has been attempted, HTTP non-2xx or non-zero business errors do
  // not prove absence of provider delivery; retain the bounded pre-receipt
  // pending provenance until TTL or settlement by a valid message_id receipt.
  const rec = responseRecord(response.json);
  // Before the HTTP status, like the platform transport: Feishu also carries
  // frequency control as HTTP 400, which would read as a final rejection.
  const businessCode = structuredLarkCode(rec);
  if (businessCode !== undefined && TRANSIENT_LARK_CODES.has(businessCode)) {
    return { ok: false, code: `lark_send_transient_${businessCode}`, providerAttempted: true };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, code: `lark_send_http_${response.status}`, providerAttempted: true };
  }
  if (!rec || rec.code !== 0) {
    return { ok: false, code: 'lark_send_rejected', providerAttempted: true };
  }
  const data = responseRecord(rec.data);
  if (typeof data?.message_id === 'string' && data.message_id.trim().length > 0) {
    if (deps.provenanceDataDir !== null && provenanceChats.length > 0) {
      noteOwnerSendProvenanceMessageId(deps.provenanceDataDir, {
        originAppId: input.bot.larkAppId,
        kind: provenanceKind,
        chatIds: provenanceChats,
        messageIds: [data.message_id],
        requestKey: input.clientRequestId,
      });
    }
    return {
      ok: true, messageId: data.message_id,
      ...(target.replyInThread && isNativeTopicId(data.thread_id) ? { threadId: data.thread_id } : {}),
    };
  }
  return { ok: false, code: 'lark_invalid_response', providerAttempted: true };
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
