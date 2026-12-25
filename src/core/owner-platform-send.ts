import { createHash } from 'node:crypto';
import type { BotConfig } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  requestCredentialGrant,
  withHardTimeout,
  type CredentialGrantResult,
} from '../platform/credential-grant-client.js';
import { postJson } from '../platform/platform-http.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import {
  appendOwnerSendSignature,
  splitOwnerSendSignature,
  type OwnerSendSignatureParts,
} from './owner-send-signature.js';

export type OwnerPlatformBot = Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport'>;

export interface OwnerPlatformSendTarget {
  /** Required for a top-level chat message; ignored by the reply endpoint. */
  chatId: string;
  /** Reply to this message when present; null retains a malformed legacy reply target. */
  replyToMessageId?: string | null;
  /** Only meaningful with replyToMessageId. */
  replyInThread?: boolean;
}

export interface OwnerPlatformMention {
  name: string;
  /** App-scoped input only; resolved to a union_id before the Lark send. */
  openId?: string;
  /** Stable within one developer; accepted directly by text and post mentions. */
  unionId?: string;
  /** Stable across apps within one tenant; accepted directly by text and post mentions. */
  userId?: string;
}

export interface OwnerPlatformSendInput {
  bot: OwnerPlatformBot;
  /** The currently authorized machine owner. Open IDs are resolved by the same bot. */
  owner: { unionId?: string; openId?: string } | undefined;
  sessionId: string;
  target: OwnerPlatformSendTarget;
  /** Unsigned body, or an already-signed body for an idempotent upstream caller. */
  text: string;
  /** Configured signature; non-empty values switch to a rich-post quote block. */
  ownerSendSignature?: string;
  /** Explicit mentions. open_id values are never passed directly to the platform token. */
  mentions?: readonly OwnerPlatformMention[];
  attachments?: readonly unknown[];
  clientRequestId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  beforeGrant?(): void;
  beforeSend?(): void;
}

export interface OwnerPlatformSendDeps {
  requestGrant: typeof requestCredentialGrant;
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

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,125}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const INLINE_AT_RE = /<at\b[^>]*\buser_id\s*=\s*(?:"(all|[A-Za-z0-9_-]{1,128})"|'(all|[A-Za-z0-9_-]{1,128})')[^>]*>/gi;
const POST_REQUEST_MAX_BYTES = 30 * 1024;
const TEXT_REQUEST_MAX_BYTES = 150 * 1024;

interface ResolvedMention {
  id: string;
  name: string;
}

interface InlineMention extends ResolvedMention {
  start: number;
  end: number;
}

interface InlineMentionCandidate extends InlineMention {
  sourceId: string;
}

type OpenIdResolver = (openId: string) => Promise<string | null>;
type MentionFailure = { ok: false; code: string };

function validUserId(value: string): boolean {
  return USER_ID_RE.test(value) && !value.startsWith('ou_') && !value.startsWith('on_');
}

async function resolveMention(
  mention: OwnerPlatformMention,
  resolveOpenId: OpenIdResolver,
): Promise<ResolvedMention | MentionFailure> {
  const ids = [mention.openId, mention.unionId, mention.userId].filter((id): id is string => typeof id === 'string');
  if (ids.length !== 1 || typeof mention.name !== 'string' || !mention.name) return { ok: false, code: 'invalid_mentions' };
  if (mention.unionId !== undefined) {
    return UNION_ID_RE.test(mention.unionId)
      ? { id: mention.unionId, name: mention.name }
      : { ok: false, code: 'invalid_mentions' };
  }
  if (mention.userId !== undefined) {
    return validUserId(mention.userId)
      ? { id: mention.userId, name: mention.name }
      : { ok: false, code: 'invalid_mentions' };
  }
  if (!mention.openId || !OPEN_ID_RE.test(mention.openId)) return { ok: false, code: 'invalid_mentions' };
  try {
    const unionId = await resolveOpenId(mention.openId);
    return unionId && UNION_ID_RE.test(unionId)
      ? { id: unionId, name: mention.name }
      : { ok: false, code: 'mention_identity_unavailable' };
  } catch {
    return { ok: false, code: 'mention_identity_unavailable' };
  }
}

/** Extract only complete, explicit at tags. Escaped/malformed tags remain plain
 * body text, matching the legacy text transport instead of promoting every
 * at-looking substring into a real mention. */
function inlineMentionCandidates(text: string): InlineMentionCandidate[] {
  const out: InlineMentionCandidate[] = [];
  const lower = text.toLowerCase();
  let acceptedEnd = 0;
  for (const match of text.matchAll(INLINE_AT_RE)) {
    const start = match.index;
    if (start < acceptedEnd) continue;
    const open = match[0];
    const sourceId = match[1] ?? match[2];
    if (!sourceId) continue;
    let end = start + open.length;
    let name = sourceId;
    if (!/\/\s*>$/.test(open)) {
      const close = lower.indexOf('</at>', end);
      if (close < 0) continue;
      const inner = text.slice(end, close);
      if (inner.includes('<')) continue;
      name = inner || sourceId;
      end = close + '</at>'.length;
    }
    out.push({ start, end, sourceId, id: sourceId, name });
    acceptedEnd = end;
  }
  return out;
}

async function resolveInlineMentions(
  text: string,
  resolveOpenId: OpenIdResolver,
): Promise<{ ok: true; value: InlineMention[] } | MentionFailure> {
  const out: InlineMention[] = [];
  for (const candidate of inlineMentionCandidates(text)) {
    if (candidate.sourceId === 'all') {
      out.push(candidate);
      continue;
    }
    const resolved = await resolveMention(
      candidate.sourceId.startsWith('ou_')
        ? { openId: candidate.sourceId, name: candidate.name }
        : candidate.sourceId.startsWith('on_')
          ? { unionId: candidate.sourceId, name: candidate.name }
          : { userId: candidate.sourceId, name: candidate.name },
      resolveOpenId,
    );
    if ('ok' in resolved) return resolved;
    out.push({ ...candidate, id: resolved.id });
  }
  return { ok: true, value: out };
}

function encodeMentionName(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

interface PostNode {
  tag: 'text' | 'at' | 'md';
  text?: string;
  user_id?: string;
  un_escape?: boolean;
}

function renderTextBody(
  body: string,
  mentions: readonly ResolvedMention[],
  inlineMentions: readonly InlineMention[],
): string {
  const mentionText = mentions
    .map(mention => `<at user_id="${mention.id}">${encodeMentionName(mention.name)}</at>`)
    .join(' ');
  let rendered = mentionText ? `${mentionText} ` : '';
  let cursor = 0;
  for (const mention of inlineMentions) {
    rendered += body.slice(cursor, mention.start);
    rendered += `<at user_id="${mention.id}">${encodeMentionName(mention.name)}</at>`;
    cursor = mention.end;
  }
  rendered += body.slice(cursor);
  return rendered;
}

function ownerPlatformTextPayload(
  parts: OwnerSendSignatureParts,
  mentions: readonly ResolvedMention[],
  inlineMentions: readonly InlineMention[],
): { msg_type: 'text'; content: string } {
  const body = renderTextBody(parts.body, mentions, inlineMentions);
  return {
    msg_type: 'text',
    content: JSON.stringify({
      text: parts.signature ? appendOwnerSendSignature(body, parts.signature) : body,
    }),
  };
}

/** Build the single atomic Lark payload. A signature is rendered as its own
 * Markdown paragraph because md nodes cannot share a paragraph with text/at
 * nodes. The ordinary body keeps text/at nodes, preserving literal newlines and
 * preventing body prose from being reinterpreted as Markdown. */
function ownerPlatformContent(
  input: OwnerPlatformSendInput,
  parts: OwnerSendSignatureParts,
  mentions: readonly ResolvedMention[],
  inlineMentions: readonly InlineMention[],
): { msg_type: 'text' | 'post'; content: string } {
  if (!parts.signature) return ownerPlatformTextPayload(parts, mentions, inlineMentions);
  const bodyNodes: PostNode[] = [];
  mentions.forEach((mention, index) => {
    if (index > 0) bodyNodes.push({ tag: 'text', text: ' ', un_escape: true });
    bodyNodes.push({ tag: 'at', user_id: mention.id });
  });
  let cursor = 0;
  let prefix = parts.body && mentions.length ? ' ' : '';
  const pushText = (text: string): void => {
    if (text) bodyNodes.push({ tag: 'text', text, un_escape: true });
  };
  for (const mention of inlineMentions) {
    pushText(`${prefix}${parts.body.slice(cursor, mention.start)}`);
    prefix = '';
    bodyNodes.push({ tag: 'at', user_id: mention.id });
    cursor = mention.end;
  }
  pushText(`${prefix}${parts.body.slice(cursor)}`);
  const content: Array<PostNode[]> = [];
  if (bodyNodes.length) content.push(bodyNodes);
  content.push([{ tag: 'md', text: parts.signature.split('\n').map(line => `> ${line}`).join('\n') }]);
  return { msg_type: 'post', content: JSON.stringify({ zh_cn: { content } }) };
}

/** Send one text or signed rich-post message with a short-lived owner token. The
 * Lark POST is the point of no return: every result after it stays
 * provider-attempted. Neither grant variables nor provider response details are
 * included in the outcome. */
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
  const unionLookups = new Map<string, Promise<string | null>>();
  const resolveOpenId: OpenIdResolver = openId => {
    const existing = unionLookups.get(openId);
    if (existing) return existing;
    const pending = Promise.resolve().then(() =>
      (overrides.resolveUnionId ?? defaultResolveUnionId)(input.bot.larkAppId, openId, input.signal));
    unionLookups.set(openId, pending);
    return pending;
  };
  const mentions: ResolvedMention[] = [];
  for (const mention of input.mentions ?? []) {
    const resolved = await resolveMention(mention, resolveOpenId);
    if ('ok' in resolved) return { ok: false, code: resolved.code, providerAttempted: false };
    mentions.push(resolved);
  }
  const signatureParts = splitOwnerSendSignature(input.text, input.ownerSendSignature);
  const inlineMentions = signatureParts.signature
    ? await resolveInlineMentions(signatureParts.body, resolveOpenId)
    : { ok: true as const, value: [] as InlineMention[] };
  if (!inlineMentions.ok) return { ok: false, code: inlineMentions.code, providerAttempted: false };

  const uuid = ownerPlatformMessageUuid(input.clientRequestId);
  const replying = input.target.replyToMessageId !== undefined;
  if (replying && !input.target.replyToMessageId) {
    return { ok: false, code: 'reply_target_missing', providerAttempted: false };
  }
  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = replying
    ? `${origin}/open-apis/im/v1/messages/${encodeURIComponent(input.target.replyToMessageId!)}/reply`
    : `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`;
  let payload = ownerPlatformContent(input, signatureParts, mentions, inlineMentions.value);
  const buildRequestBody = (payloadValue: { msg_type: 'text' | 'post'; content: string }) => replying
    ? {
        ...payloadValue,
        reply_in_thread: input.target.replyInThread === true,
        uuid,
      }
    : {
        receive_id: input.target.chatId,
        ...payloadValue,
        uuid,
      };
  let body = buildRequestBody(payload);
  if (payload.msg_type === 'post'
      && Buffer.byteLength(JSON.stringify(body), 'utf8') > POST_REQUEST_MAX_BYTES) {
    // Feishu caps post requests at 30 KB while text requests allow 150 KB. Keep
    // delivery for long bodies by using the plain-text signature form.
    payload = ownerPlatformTextPayload(signatureParts, mentions, inlineMentions.value);
    body = buildRequestBody(payload);
  }
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > TEXT_REQUEST_MAX_BYTES) {
    return { ok: false, code: 'text_too_large', providerAttempted: false };
  }

  let unionId = input.owner?.unionId;
  if (!unionId && input.owner?.openId) {
    try {
      unionId = await resolveOpenId(input.owner.openId) ?? undefined;
    } catch {
      return { ok: false, code: 'owner_identity_unavailable', providerAttempted: false };
    }
  }
  if (!unionId || !UNION_ID_RE.test(unionId)) {
    return { ok: false, code: 'owner_union_id_required', providerAttempted: false };
  }
  // Identity lookups above may yield while live authority changes. Keep the
  // early fence, and prove the same owner/session again immediately before the
  // credential side effect as well as before the provider POST.
  try {
    input.beforeGrant?.();
  } catch (error) {
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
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

  try {
    input.beforeSend?.();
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
