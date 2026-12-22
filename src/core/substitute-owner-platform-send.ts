import { createHash } from 'node:crypto';
import type { BotConfig } from '../bot-registry.js';
import type { FrozenSessionReplyTarget, SubstituteOwnerTurnPolicy } from '../types.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  requestCredentialGrant,
  withHardTimeout,
  type CredentialGrantResult,
} from '../platform/credential-grant-client.js';
import { postJson } from '../platform/platform-http.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';

export interface SubstituteOwnerPlatformSendInput {
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport'>;
  ownerPolicy: SubstituteOwnerTurnPolicy;
  sessionId: string;
  chatId: string;
  target: FrozenSessionReplyTarget;
  /** Already signed exactly once by the shared owner-send payload builder. */
  text: string;
  attachments?: readonly unknown[];
  clientRequestId: string;
  signal?: AbortSignal;
  /** Hard Lark POST budget; injectable for timeout regression tests. */
  timeoutMs?: number;
  /** Revalidate turn/config authority before asking for a credential. */
  beforeGrant(): void;
  /** The journal's exact external-effect boundary, called after the grant. */
  beforeSend(): void;
}

export interface SubstituteOwnerPlatformSendDeps {
  requestGrant: typeof requestCredentialGrant;
  post: typeof postJson;
  resolveUnionId(larkAppId: string, openId: string, signal?: AbortSignal): Promise<string | null>;
}

export type SubstituteOwnerPlatformSendOutcome =
  | { ok: true; messageId: string }
  | { ok: false; code: string; providerAttempted: boolean };

/** Feishu bounds uuid to 50 bytes. Hashing also removes arbitrary caller text. */
export function substituteOwnerPlatformUuid(clientRequestId: string): string {
  return `bm1_${createHash('sha256').update(clientRequestId).digest('hex').slice(0, 46)}`;
}

function errorCode(error: unknown, fallback: string): string {
  return error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : fallback;
}

function grantFailureCode(result: CredentialGrantResult): string {
  if (result.ok) return 'credential_grant_failed';
  switch (result.reason) {
    case 'unbound': return 'platform_unbound';
    case 'not_authorized':
    case 'consent_missing': return 'owner_not_authorized';
    case 'not_teammate': return 'owner_not_teammate';
    case 'not_deployed': return 'platform_not_deployed';
    case 'network':
    case 'unavailable':
    case 'rate_limited': return 'credential_grant_unavailable';
    default: return 'credential_grant_failed';
  }
}

async function defaultResolveUnionId(larkAppId: string, openId: string, signal?: AbortSignal): Promise<string | null> {
  const { resolveUnionIdFromOpenId } = await import('../im/lark/client.js');
  return signal ? resolveUnionIdFromOpenId(larkAppId, openId, signal) : resolveUnionIdFromOpenId(larkAppId, openId);
}

function providerFailure(code: string): SubstituteOwnerPlatformSendOutcome {
  return { ok: false, code, providerAttempted: true };
}

/** Send one signed text answer with a short-lived owner token. The Lark POST is
 * the point of no return: every result after it stays provider-attempted. */
export async function sendSubstituteOwnerPlatform(
  input: SubstituteOwnerPlatformSendInput,
  overrides: Partial<SubstituteOwnerPlatformSendDeps> = {},
): Promise<SubstituteOwnerPlatformSendOutcome> {
  try {
    input.beforeGrant();
  } catch (error) {
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
  }
  if (input.attachments?.length) {
    return { ok: false, code: 'attachments_unsupported', providerAttempted: false };
  }
  const owner = input.ownerPolicy.personalOwner;
  let unionId = owner?.unionId;
  if (!unionId && owner?.openId) {
    try {
      unionId = await (overrides.resolveUnionId ?? defaultResolveUnionId)(input.bot.larkAppId, owner.openId, input.signal) ?? undefined;
    } catch {
      return { ok: false, code: 'owner_identity_unavailable', providerAttempted: false };
    }
  }
  if (!unionId || !/^on_[A-Za-z0-9_-]{1,125}$/.test(unionId)) {
    return { ok: false, code: 'owner_union_id_required', providerAttempted: false };
  }

  const grant = await (overrides.requestGrant ?? requestCredentialGrant)({
    tool: 'lark-cli',
    unionId,
    appId: input.bot.larkAppId,
    sessionId: input.sessionId,
    requiredScopes: [...SEND_AS_USER_OAUTH_SCOPES],
    ...(input.bot.larkTransport?.mode === 'hosted' && input.bot.larkTransport.platformUrl
      ? { platformUrl: input.bot.larkTransport.platformUrl }
      : {}),
  }, { ...(input.signal ? { signal: input.signal } : {}) });
  if (!grant.ok) return { ok: false, code: grantFailureCode(grant), providerAttempted: false };
  const token = grant.value.variables.LARKSUITE_CLI_USER_ACCESS_TOKEN;
  if (grant.value.expiresAt <= Date.now()) {
    return { ok: false, code: 'credential_expired', providerAttempted: false };
  }
  const uuid = substituteOwnerPlatformUuid(input.clientRequestId);
  const replying = input.target.mode === 'quote' || input.target.mode === 'thread';
  const rootMessageId = input.target.mode === 'plain' ? undefined : input.target.rootMessageId;
  if (replying && !rootMessageId) return { ok: false, code: 'reply_target_missing', providerAttempted: false };
  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = replying
    ? `${origin}/open-apis/im/v1/messages/${encodeURIComponent(rootMessageId!)}/reply`
    : `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`;
  const body = replying
    ? {
        msg_type: 'text',
        content: JSON.stringify({ text: input.text }),
        reply_in_thread: input.target.mode === 'thread',
        uuid,
      }
    : {
        receive_id: input.chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: input.text }),
        uuid,
      };

  try {
    input.beforeSend();
  } catch (error) {
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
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
  // No response body is echoed: it can contain provider data unrelated to the
  // machine's structured error code.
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
