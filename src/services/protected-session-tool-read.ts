import { getBot, getBotClient } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { readManagedOriginScopedCapability } from '../core/managed-origin-capability.js';
import {
  hasExplicitProtectedResultReadIntent,
  type ProtectedResultReadBinding,
} from './protected-result-read-authorization.js';
import {
  protectedLarkRequestReferences,
  withProtectedLarkReadContext,
  type ProtectedLarkHumanRequest,
} from '../core/protected-lark-read-context.js';
import { logger } from '../utils/logger.js';

export const PROTECTED_SESSION_TOOL_READ_ENV = {
  enabled: 'BOTMUX_PROTECTED_SESSION_TOOL_READ',
  callerOpenId: 'BOTMUX_PROTECTED_READ_OPEN_ID',
  userUnionId: 'BOTMUX_PROTECTED_READ_UNION_ID',
  credential: 'BOTMUX_PROTECTED_READ_USER_TOKEN',
  channelId: 'BOTMUX_PROTECTED_READ_CHANNEL_ID',
  capability: 'BOTMUX_PROTECTED_READ_CAPABILITY',
} as const;

/** Resolved by the trusted worker after the outbox origin has been authorized.
 * These values are passed only to its short-lived host child, never to the
 * sandbox. The capability file remains the synchronous revocation anchor. */
export interface ProtectedSessionToolReadAuthority {
  callerOpenId: string;
  userUnionId: string;
  credential: string;
  channelId: string;
  capability: string;
}

/** Hosted panes have no direct Lark credential, so every local sandbox relay
 * must serve their history/quoted reads, including ordinary unprotected turns. */
export function protectedSessionToolRelayOptions(cfg: {
  chatId: string; larkHosted?: boolean; sandboxWithholdBotSecret?: boolean; protectedResults?: boolean;
}, readAuthority?: (origin: { capability: string; turnId: string; dispatchAttempt?: number }) =>
  Promise<ProtectedSessionToolReadAuthority | undefined>) {
  const protectedRead = cfg.protectedResults === true ? readAuthority : undefined;
  return cfg.larkHosted === true || cfg.sandboxWithholdBotSecret === true || cfg.protectedResults === true ? {
    sessionToolChatId: cfg.chatId,
    sessionToolProtectedResults: cfg.protectedResults === true,
    ...(protectedRead ? { sessionToolReadAuthority: protectedRead } : {}),
  } : {};
}

async function boundedJson(response: Response, isCurrent: () => boolean, maxBytes = 1024 * 1024): Promise<any> {
  if (!response.ok || !isCurrent()) throw new Error('protected_result_user_permission_unavailable');
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    throw new Error('protected_result_user_permission_unavailable');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('protected_result_user_permission_unavailable');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes || !isCurrent()) throw new Error('protected_result_user_permission_unavailable');
      chunks.push(part.value);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!isCurrent() || value?.code !== 0) throw new Error('protected_result_user_permission_unavailable');
    return value.data;
  } finally { await reader.cancel().catch(() => {}); }
}

/** Reauthenticate a structured host-relay read in the host child. No proof is
 * accepted from the sandbox: the original user message and personal permission
 * are fetched again, and every redaction decision rechecks the host-private
 * rotating origin capability. */
export async function runProtectedHostSessionToolRead<T>(input: {
  appId: string;
  sessionId: string;
  chatId: string;
  work: () => Promise<T>;
}): Promise<T> {
  const env = process.env;
  if (env[PROTECTED_SESSION_TOOL_READ_ENV.enabled] !== '1') return input.work();
  const ungranted = () => input.work();
  const turnId = env.BOTMUX_TURN_ID ?? '';
  const dispatchAttempt = Number(env.BOTMUX_DISPATCH_ATTEMPT);
  const expectedAttempt = Number.isSafeInteger(dispatchAttempt) && dispatchAttempt > 0 ? dispatchAttempt : undefined;
  const callerOpenId = env[PROTECTED_SESSION_TOOL_READ_ENV.callerOpenId] ?? '';
  const userUnionId = env[PROTECTED_SESSION_TOOL_READ_ENV.userUnionId] ?? '';
  const credential = env[PROTECTED_SESSION_TOOL_READ_ENV.credential] ?? '';
  const channelId = env[PROTECTED_SESSION_TOOL_READ_ENV.channelId] ?? '';
  const capability = env[PROTECTED_SESSION_TOOL_READ_ENV.capability] ?? '';
  const dataDir = env.SESSION_DATA_DIR ?? '';
  if (env.BOTMUX_HOST_RELAY_AUTHORIZED !== '1' || env.BOTMUX_REMOTE_RUNNER_SESSION_TOOL !== '1'
    || !/^om_[A-Za-z0-9_-]{1,200}$/.test(turnId) || !/^ou_[A-Za-z0-9_-]{1,200}$/.test(callerOpenId)
    || !/^on_[A-Za-z0-9_-]{1,200}$/.test(userUnionId) || !credential || credential.length > 16 * 1024
    || !/^[a-f0-9]{64}$/.test(channelId) || !/^[a-f0-9]{64}$/.test(capability) || !dataDir) return ungranted();
  const binding: ProtectedResultReadBinding = { appId: input.appId, userUnionId,
    sessionId: input.sessionId, taskId: turnId, chatId: input.chatId };
  const current = () => {
    const claim = readManagedOriginScopedCapability(dataDir, input.sessionId, channelId, capability);
    return claim?.capability === capability && claim.turnId === turnId
      && claim.dispatchAttempt === expectedAttempt && claim.larkAppId === input.appId;
  };
  if (!current()) return ungranted();
  const bot = getBot(input.appId).config;
  const canonicalReadTypes = new Map<string, 'docx' | 'bitable'>();
  const api = async (path: string): Promise<any> => {
    if (!current()) throw new Error('protected_result_stale_read_authority');
    const response = await fetch(`${larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).openApi}/open-apis/${path}`, {
      headers: { authorization: `Bearer ${credential}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    return boundedJson(response, current);
  };
  return withProtectedLarkReadContext({
    binding, callerOpenId, isCurrent: current,
    resolveOriginal: async () => {
      if (!current()) return undefined;
      // Do not use getMessageDetail here: an unrelated pending delivery fences
      // the whole chat and would redact the very user message being verified.
      // The host SDK response is used only for authorization, never returned.
      const response = await getBotClient(input.appId).im.message.get({ path: { message_id: turnId } });
      if (!current() || response.code !== 0) return undefined;
      const message = response.data?.items?.find((item: any) => item.message_id === turnId);
      if (!message || message.msg_type !== 'text' || message.sender?.sender_type !== 'user'
        || message.sender.id !== callerOpenId || message.chat_id !== input.chatId || !current()) return undefined;
      try {
        const content = JSON.parse(message.body?.content ?? '{}').text;
        if (typeof content !== 'string' || content.length > 64_000
          || !hasExplicitProtectedResultReadIntent(content)) return undefined;
        const original: ProtectedLarkHumanRequest = { messageId: turnId, senderOpenId: callerOpenId,
          senderType: 'user', chatId: input.chatId, content,
          ...(message.parent_id ? { parentId: message.parent_id } : {}) };
        return protectedLarkRequestReferences(original).length ? original : undefined;
      } catch { return undefined; }
    },
    canonicalizeObject: async (object, request) => {
      if (object.kind !== 'document') return { ...object };
      const kinds = new Set([...request.content.matchAll(/https:\/\/[A-Za-z0-9.-]+\/(docx|wiki|base)\/([A-Za-z0-9_-]{1,200})(?=[/?#\s"<>]|$)/g)]
        .filter(match => match[2] === object.id).map(match => match[1]));
      if (kinds.size !== 1) return undefined;
      if (!kinds.has('wiki')) {
        canonicalReadTypes.set(object.id, kinds.has('base') ? 'bitable' : 'docx');
        return { ...object };
      }
      const data = await api(`wiki/v2/spaces/get_node?token=${encodeURIComponent(object.id)}`);
      if (!current() || !['docx', 'bitable'].includes(data?.node?.obj_type)
        || typeof data.node.obj_token !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(data.node.obj_token)) return undefined;
      canonicalReadTypes.set(data.node.obj_token, data.node.obj_type);
      return { kind: 'document', id: data.node.obj_token };
    },
    checkPermission: async object => {
      try {
        if (object.kind === 'message') {
          const data = await api(`im/v1/messages/${encodeURIComponent(object.id)}`);
          return current() && data?.items?.some((item: any) => item.message_id === object.id
            && item.chat_id === object.chatId && !item.deleted) === true;
        }
        if (object.kind === 'document') {
          const type = canonicalReadTypes.get(object.id);
          if (type === 'bitable') {
            const data = await api(`drive/v1/permissions/${encodeURIComponent(object.id)}/members/auth?type=bitable&action=view`);
            return current() && data?.auth_result === true;
          }
          if (type !== 'docx') return false;
          const data = await api(`docx/v1/documents/${encodeURIComponent(object.id)}`);
          return current() && data?.document?.document_id === object.id;
        }
        return false;
      } catch { return false; }
    },
    audit: entry => logger.info(`[protected-result-relay-read] ${JSON.stringify({ ...entry, grantedAt: Date.now() })}`),
    work: input.work,
  });
}
