import { resolveSignatureBot } from './substitute-signature-bot.js';
import { notePersonalSubstituteOwnerOutbound } from '../services/personal-substitute-state-store.js';
import { logger } from '../utils/logger.js';
import { substituteOwnerMessage } from './substitute-owner-post.js';
import { createHash } from 'node:crypto';
import type { BotConfig } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  requestCredentialGrant,
  withHardTimeout,
  type CredentialGrantResult,
} from '../platform/credential-grant-client.js';
import { getJson, postJson } from '../platform/platform-http.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';

export type OwnerPlatformBot = Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport'>;

export interface OwnerPlatformSendTarget {
  /** Required for a top-level chat message; ignored by the reply endpoint. */
  chatId: string;
  /** Reply to this message when present; null retains a malformed legacy reply target. */
  replyToMessageId?: string | null;
  /** Only meaningful with replyToMessageId. */
  replyInThread?: boolean;
}

export interface OwnerPlatformSendInput {
  bot: OwnerPlatformBot;
  /** The currently authorized machine owner. Open IDs are resolved by the same bot. */
  owner: { unionId?: string; openId?: string } | undefined;
  sessionId: string;
  target: OwnerPlatformSendTarget;
  /** Signature, when configured, is applied by the caller before this boundary. */
  text: string;
  personalPost?: { signature?: string; chatIds?: readonly string[] };
  attachments?: readonly unknown[];
  clientRequestId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  beforeGrant?(): void;
  beforeSend?(): void;
}

export interface OwnerPlatformSendDeps {
  requestGrant: typeof requestCredentialGrant;
  get?: typeof getJson;
  post: typeof postJson;
  resolveUnionId(larkAppId: string, openId: string, signal?: AbortSignal): Promise<string | null>;
}

export type OwnerPlatformSendOutcome =
  | { ok: true; messageId: string }
  | { ok: false; code: string; providerAttempted: boolean; authorizeUrl?: string };

/** Feishu bounds uuid to 50 bytes. Hashing also removes arbitrary caller text. */
export function ownerPlatformMessageUuid(clientRequestId: string): string {
  return `bm1_${createHash('sha256').update(clientRequestId).digest('hex').slice(0, 46)}`;
}

function errorCode(error: unknown, fallback: string): string {
  return error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : fallback;
}

function grantFailure(result: CredentialGrantResult): Extract<OwnerPlatformSendOutcome, { ok: false }> {
  if (result.ok) return { ok: false, code: 'credential_grant_failed', providerAttempted: false };
  const authorizeUrl = 'authorizeUrl' in result && typeof result.authorizeUrl === 'string'
    ? result.authorizeUrl
    : undefined;
  const withUrl = (code: string): Extract<OwnerPlatformSendOutcome, { ok: false }> => ({
    ok: false, code, providerAttempted: false, ...(authorizeUrl ? { authorizeUrl } : {}),
  });
  switch (result.reason) {
    case 'unbound': return withUrl('platform_unbound');
    case 'not_authorized':
    case 'consent_missing': return withUrl('owner_not_authorized');
    case 'not_teammate': return withUrl('owner_not_teammate');
    case 'not_deployed': return withUrl('platform_not_deployed');
    case 'network':
    case 'unavailable':
    case 'rate_limited': return withUrl('credential_grant_unavailable');
    default: return withUrl('credential_grant_failed');
  }
}

async function defaultResolveUnionId(larkAppId: string, openId: string, signal?: AbortSignal): Promise<string | null> {
  const { resolveUnionIdFromOpenId } = await import('../im/lark/client.js');
  return signal ? resolveUnionIdFromOpenId(larkAppId, openId, signal) : resolveUnionIdFromOpenId(larkAppId, openId);
}

function providerFailure(code: string): OwnerPlatformSendOutcome {
  return { ok: false, code, providerAttempted: true };
}

/** Send one message with a short-lived owner token. The Lark POST is the
 * point of no return: every result after it stays provider-attempted. Neither
 * grant variables nor provider response details are included in the outcome. */
export async function sendOwnerTextViaPlatform(
  input: OwnerPlatformSendInput,
  overrides: Partial<OwnerPlatformSendDeps> = {},
): Promise<OwnerPlatformSendOutcome> {
  try {
    input.beforeGrant?.();
  } catch (error) {
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
  }
  if (input.attachments?.length) {
    return { ok: false, code: 'attachments_unsupported', providerAttempted: false };
  }
  let unionId = input.owner?.unionId;
  if (!unionId && input.owner?.openId) {
    try {
      unionId = await (overrides.resolveUnionId ?? defaultResolveUnionId)(input.bot.larkAppId, input.owner.openId, input.signal) ?? undefined;
    } catch {
      return { ok: false, code: 'owner_identity_unavailable', providerAttempted: false };
    }
  }
  if (!unionId || !/^on_[A-Za-z0-9_-]{1,125}$/.test(unionId)) {
    return { ok: false, code: 'owner_union_id_required', providerAttempted: false };
  }

  let grant: CredentialGrantResult;
  try {
    grant = await (overrides.requestGrant ?? requestCredentialGrant)({
      tool: 'lark-cli',
      unionId,
      appId: input.bot.larkAppId,
      sessionId: input.sessionId,
      requiredScopes: [...SEND_AS_USER_OAUTH_SCOPES],
      ...(input.bot.larkTransport?.mode === 'hosted' && input.bot.larkTransport.platformUrl
        ? { platformUrl: input.bot.larkTransport.platformUrl }
        : {}),
    }, { ...(input.signal ? { signal: input.signal } : {}) });
  } catch {
    return { ok: false, code: 'credential_grant_unavailable', providerAttempted: false };
  }
  if (!grant.ok) return grantFailure(grant);
  const token = grant.value.variables.LARKSUITE_CLI_USER_ACCESS_TOKEN;
  if (grant.value.expiresAt <= Date.now()) {
    return { ok: false, code: 'credential_expired', providerAttempted: false };
  }
  const uuid = ownerPlatformMessageUuid(input.clientRequestId);
  const replying = input.target.replyToMessageId !== undefined;
  if (replying && !input.target.replyToMessageId) {
    return { ok: false, code: 'reply_target_missing', providerAttempted: false };
  }
  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = replying
    ? `${origin}/open-apis/im/v1/messages/${encodeURIComponent(input.target.replyToMessageId!)}/reply`
    : `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`;
  const signature = input.personalPost?.signature;
  const mention = signature?.includes('@{{bot}}')
    ? await resolveSignatureBot(input.bot.larkAppId, input.target.chatId, origin, grant.value, input.signal, overrides.get)
    : undefined;
  const message = input.personalPost
    ? substituteOwnerMessage(input.text, signature, mention)
    : { msg_type: 'text', content: JSON.stringify({ text: input.text }) };
  const body = replying
    ? {
        ...message,
        reply_in_thread: input.target.replyInThread === true,
        uuid,
      }
    : {
        receive_id: input.target.chatId,
        ...message,
        uuid,
      };

  try {
    input.beforeSend?.();
  } catch (error) {
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
  }
  if (input.personalPost) {
    try {
      notePersonalSubstituteOwnerOutbound(input.bot.larkAppId, input.clientRequestId,
        message.msg_type as 'text' | 'post', message.content, input.personalPost.chatIds ?? [input.target.chatId], input.owner);
    } catch (error) {
      // Provider delivery remains the source of truth. A persistence failure
      // must not create a second owner-answer attempt; later ID evidence applies.
      logger.warn(`[personal-substitute] failed to persist outbound echo evidence: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let response: { status: number; json: unknown };
  const timeoutMs = input.timeoutMs ?? 10_000;
  try {
    response = await withHardTimeout(
      signal => (overrides.post ?? postJson)(url, body, {
        headers: { authorization: `Bearer ${token}` },
        timeoutMs,
        freshConnection: true,
        signal,
      }),
      timeoutMs,
      input.signal,
    );
  } catch {
    return providerFailure('lark_send_network');
  }
  // A provider response body can contain unrelated sensitive data; only status
  // and the structured message id cross this boundary.
  if (response.status < 200 || response.status >= 300) return providerFailure(`lark_send_http_${response.status}`);
  const rec = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
    ? response.json as Record<string, unknown>
    : {};
  if (rec.code !== 0) return providerFailure('lark_send_rejected');
  const data = rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
    ? rec.data as Record<string, unknown>
    : {};
  return typeof data.message_id === 'string' && data.message_id.length > 0
    ? { ok: true, messageId: data.message_id }
    : providerFailure('lark_invalid_response');
}
