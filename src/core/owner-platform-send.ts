import { isNativeTopicId } from './native-topic-id.js';
import type { OutputProviderPayload, OutputProviderRequestIdentity } from '../services/output-delivery-journal.js';
import {
  beginPersonalCardPost,
  commitPersonalSubstituteOwnerOutbound,
  notePersonalSubstituteOwnerMessageAliases,
  notePersonalSubstituteOwnerOutbound,
  personalCardEvidence,
  rollbackPersonalSubstituteOwnerOutbound,
  type OwnerOutboundRollbackHandle,
} from '../services/personal-substitute-state-store.js';
import { resolveSignatureBot } from './substitute-signature-bot.js';
import { getAllBots } from '../bot-registry.js';
import { inertPersonalText, sanitizePersonalAnswer, signedPersonalText } from './personal-substitute-sanitize.js';
import { personalFlatMarkdown, personalReplyPayloads, type PersonalPayload } from './personal-substitute-card.js';
import type { PersonalSubstituteReplyFormat } from './personal-substitute-config.js';
import { logger } from '../utils/logger.js';
import { createHash, randomBytes } from 'node:crypto';
import type { BotConfig } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { TRANSIENT_LARK_CODES } from '../im/lark/api-gate.js';
import { structuredLarkCode } from '../im/lark/lark-errors.js';
import {
  requestCredentialGrant,
  withHardTimeout,
  type CredentialGrantResult,
} from '../platform/credential-grant-client.js';
import { getJson, postJson } from '../platform/platform-http.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import {
  appendOwnerSendSignature,
  splitOwnerSendSignature,
  type OwnerSendSignatureParts,
} from './owner-send-signature.js';
import { ownerSignatureQuoteNode, stringifyOwnerPostContent, buildOwnerMarkdownPostPayload, neutralizeOwnerPostAtTags, type OwnerPostNode } from './owner-send-markdown-post.js';
import { markdownLiteralRanges } from '../services/markdown-literal-ranges.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import { config } from '../config.js';
import {
  commitOwnerSendProvenancePrePost,
  noteOwnerSendProvenanceMessageId,
  noteOwnerSendProvenancePrePost,
  rollbackOwnerSendProvenancePrePost,
  type ProvenancePrePostRollbackHandle,
} from '../services/owner-send-provenance-store.js';
import {
  abortOwnerSendEvidenceTransaction,
  commitOwnerSendEvidenceTransaction,
} from '../services/owner-send-evidence-transaction.js';

export type OwnerPlatformBot = Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport' | 'nativeOwnerSendEnabled'>;

export interface OwnerPlatformSendTarget {
  /** Required for a top-level chat message. Bot-name mentions only support this
   * form and read the roster of this exact chat. */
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
  /** Exact display name of any same-tenant app bot in the target chat. */
  botName?: string;
  /** Optional platform app ID frozen at preview time; rejects platform view drift before POST. */
  expectedPlatformAppId?: string;
  /** Optional platform-app-scoped bot `ou_` frozen at preview time; rejects same-name swaps before POST. */
  expectedPlatformBotId?: string;
}

export interface OwnerPlatformResolvedBotMention {
  botName: string;
  platformBotId: string;
}

export interface OwnerPlatformBotRosterResult {
  ok: true;
  platformAppId: string;
  bots: Array<{ id: string; name: string }>;
}

export type OwnerPlatformBotRosterOutcome =
  | OwnerPlatformBotRosterResult
  | { ok: false; code: string; authorizeUrl?: string };

export interface OwnerPlatformSendInput {
  bot: OwnerPlatformBot;
  /** The currently authorized machine owner. Open IDs are resolved by the same bot. */
  owner: { unionId?: string; openId?: string } | undefined;
  sessionId: string;
  target: OwnerPlatformSendTarget;
  /** Unsigned body, or an already-signed body for an idempotent upstream caller. */
  text: string;
  personalPost?: { chatIds?: readonly string[]; journaled?: boolean; replyFormat?: PersonalSubstituteReplyFormat; senderOpenId?: string; nativeP2p?: true; nativeGroup?: true };
  /** Pre-POST self-echo suppression for non-personalPost callers (e.g. native session-history owner send). */
  echo?: { chatIds?: readonly string[]; owner?: { openId?: string; unionId?: string }; required?: boolean };
  /** Configured signature; non-empty values add a final rich-post quote block. */
  ownerSendSignature?: string;
  /** Steward opt-out: preserve the legacy literal text/signed-post encoding. */
  plain?: boolean;
  /** Explicit mentions. Human open_id values are converted first; bot names are
   * resolved to the platform app's own open_id view after the scoped grant. */
  mentions?: readonly OwnerPlatformMention[];
  attachments?: readonly unknown[];
  clientRequestId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Whole-operation deadline, including lookups, grant and the provider POST. */
  totalTimeoutMs?: number;
  beforeGrant?(): void;
  /** Optional post-platform-roster verification hook executed AFTER platform bot
   * mentions resolve and BEFORE beforeSend/POST. Throwing aborts with providerAttempted: false. */
  verifyBotMentions?(resolved: {
    platformAppId: string;
    roster: ReadonlyArray<{ id: string; name: string }>;
    resolvedMentions: ReadonlyArray<OwnerPlatformResolvedBotMention>;
  }): Promise<void> | void;
  /** Exact provider identity persisted by the output journal before the POST.
   * Replays must present precisely this URL/body/uuid or the journal fails closed. */
  beforeSend?(identity: OutputProviderRequestIdentity, payload: OutputProviderPayload): void;
  /** Body of the first request of this clientRequestId, sent again as it was: the
   * Bot name and the roster behind a rebuilt one may have changed since. */
  firstPayload?: OutputProviderPayload;
}

export interface OwnerPlatformSendDeps {
  requestGrant: typeof requestCredentialGrant;
  post: typeof postJson;
  get: typeof getJson;
  resolveUnionId(larkAppId: string, openId: string, signal?: AbortSignal): Promise<string | null>;
  /** Override provenance storage directory (`null` opts out in pure policy tests; defaults to `config.session.dataDir`). */
  provenanceDataDir?: string | null;
  /** Override lock wait timeout for provenance pre-POST writes (injectable for fault tests). */
  provenanceLockMaxWaitMs?: number;
}

export type OwnerPlatformSendOutcome =
  | { ok: true; threadId?: string; messageId: string; openMessageId?: string; ownerAliasesRecorded?: true }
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

const TRANSPORT_ERROR_NAMES = new Set(['Error', 'TypeError', 'AbortError', 'TimeoutError', 'NetworkError', 'DOMException', 'FetchError']);
function transportErrorName(value: unknown): string {
  return typeof value === 'string' && TRANSPORT_ERROR_NAMES.has(value) ? value : 'unknown';
}
function transportErrorCode(value: unknown): string {
  // Do not stringify arbitrary errors: messages, request options and provider
  // payloads can contain credentials or URLs. Only conventional system/undici
  // diagnostic codes cross this boundary; anything else becomes "unknown".
  return typeof value === 'string' && value.length <= 64
    && /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+)$/.test(value)
    && !/(?:TOKEN|SECRET|AUTHORIZATION|BEARER|URL)/.test(value)
    ? value : 'unknown';
}
function logLarkTransportFailure(error: unknown, startedAt: number): void {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const cause = record.cause && typeof record.cause === 'object' ? record.cause as Record<string, unknown> : {};
  const elapsedMs = Math.max(0, Date.now() - startedAt);
  logger.warn(`[platform-owner-send] Lark POST transport failure name=${transportErrorName(record.name)} code=${transportErrorCode(record.code)} causeCode=${transportErrorCode(cause.code)} elapsedMs=${elapsedMs}`);
}

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,125}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const BOT_LIST_MAX_PAGES = 20;
const BOT_LIST_RESPONSE_MAX_BYTES = 256 * 1024;
export const OWNER_PLATFORM_SEND_TOTAL_TIMEOUT_MS = 80_000;
const INLINE_AT_RE = /<at\b[^>]*\buser_id\s*=\s*(?:"(all|[A-Za-z0-9_-]{1,128})"|'(all|[A-Za-z0-9_-]{1,128})')[^>]*>/gi;
const POST_REQUEST_MAX_BYTES = 30 * 1024;
const PERSONAL_RICH_MAX_BYTES = 30_000;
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
  return USER_ID_RE.test(value) && !value.startsWith('ou_') && !value.startsWith('on_') && !value.startsWith('cli_');
}

function normalizedBotName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name.length <= 200 && !/[\r\n\0]/.test(value) ? name : null;
}

async function resolveMention(
  mention: OwnerPlatformMention,
  resolveOpenId: OpenIdResolver,
): Promise<ResolvedMention | MentionFailure> {
  const ids = [mention.openId, mention.unionId, mention.userId, mention.botName]
    .filter((id): id is string => typeof id === 'string');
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
  const literals = markdownLiteralRanges(text, { includeOpenFences: true, multiline: true });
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
    if (/\r?\n/.test(text.slice(start, end))
        || literals.some(range => start < range.end && end > range.start)) continue;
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

type SignatureBot = Awaited<ReturnType<typeof resolveSignatureBot>>;

function ownerSignatureWithBot(signature: string, bot: SignatureBot | undefined, native: boolean): string {
  if (!bot) return signature;
  const replacement = native && bot.openId && OPEN_ID_RE.test(bot.openId)
    ? `<at user_id="${bot.openId}">${encodeMentionName(bot.name || 'bot')}</at>`
    : `@${bot.name || 'bot'}`;
  return signature.replaceAll('@{{bot}}', replacement);
}

type PostNode = OwnerPostNode;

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
    rendered += neutralizeOwnerPostAtTags(body.slice(cursor, mention.start));
    rendered += `<at user_id="${mention.id}">${encodeMentionName(mention.name)}</at>`;
    cursor = mention.end;
  }
  rendered += neutralizeOwnerPostAtTags(body.slice(cursor));
  return rendered;
}

function ownerPlatformTextPayload(
  parts: OwnerSendSignatureParts,
  mentions: readonly ResolvedMention[],
  inlineMentions: readonly InlineMention[],
  signatureBot?: SignatureBot,
): { msg_type: 'text'; content: string } {
  const body = renderTextBody(parts.body, mentions, inlineMentions);
  const signature = ownerSignatureWithBot(parts.signature, signatureBot, false);
  return {
    msg_type: 'text',
    content: JSON.stringify({
      text: signature ? appendOwnerSendSignature(body, signature) : body,
    }),
  };
}

/** Build the single atomic Lark payload. A signature is rendered as its own
 * Markdown paragraph because md nodes cannot share a paragraph with text/at
 * nodes. The ordinary body keeps text/at nodes, preserving literal newlines and
 * preventing body prose from being reinterpreted as Markdown. */
function ownerPlatformContent(
  parts: OwnerSendSignatureParts,
  mentions: readonly ResolvedMention[],
  inlineMentions: readonly InlineMention[],
  signatureBot?: SignatureBot,
): { msg_type: 'text' | 'post'; content: string } {
  if (!parts.signature) return ownerPlatformTextPayload(parts, mentions, inlineMentions, signatureBot);
  const bodyNodes: PostNode[] = [];
  mentions.forEach((mention, index) => {
    if (index > 0) bodyNodes.push({ tag: 'text', text: ' ', un_escape: true });
    bodyNodes.push({ tag: 'at', user_id: mention.id });
  });
  let cursor = 0;
  let prefix = parts.body && mentions.length ? ' ' : '';
  const pushText = (text: string): void => {
    if (text) bodyNodes.push({ tag: 'text', text: neutralizeOwnerPostAtTags(text), un_escape: true });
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
  const signature = ownerSignatureWithBot(parts.signature, signatureBot, true);
  content.push([ownerSignatureQuoteNode(signature)]);
  return { msg_type: 'post', content: stringifyOwnerPostContent(content) };
}

type OwnerPlatformRequestResult =
  | { ok: true; body: PersonalPayload & { uuid: string; receive_id?: string; reply_in_thread?: boolean } }
  | { ok: false; code: 'text_too_large' };

/** Build and size the exact provider request. Shared by the real POST and the
 * no-send preflight so nested JSON escaping cannot drift between the two. */
function buildOwnerPlatformRequest(
  input: Pick<OwnerPlatformSendInput, 'target' | 'clientRequestId' | 'personalPost' | 'owner' | 'plain'>,
  contentParts: OwnerSendSignatureParts,
  resolved: readonly ResolvedMention[],
  inlineMentions: readonly InlineMention[],
  signatureBot?: SignatureBot,
  skipCard = false,
): OwnerPlatformRequestResult {
  const uuid = ownerPlatformMessageUuid(input.clientRequestId);
  const replying = input.target.replyToMessageId !== undefined;
  const buildRequestBody = (payloadValue: PersonalPayload) => replying
    ? { ...payloadValue, reply_in_thread: input.target.replyInThread === true, uuid }
    : { receive_id: input.target.chatId, ...payloadValue, uuid };
  const format = input.personalPost?.replyFormat;
  const hasMentions = resolved.length > 0 || inlineMentions.length > 0;
  if (!input.plain && input.personalPost && (format === 'card' || format === 'post') && !hasMentions) {
    const chatIds = input.personalPost?.chatIds ?? [input.target.chatId];
    for (const payload of personalReplyPayloads(skipCard ? 'post' : format, contentParts)) {
      if (payload.msg_type === 'interactive' && !personalCardEvidence(payload.content, input.owner?.openId, chatIds)) continue;
      const body = buildRequestBody(payload);
      const budget = payload.msg_type === 'text' ? TEXT_REQUEST_MAX_BYTES : PERSONAL_RICH_MAX_BYTES;
      if (Buffer.byteLength(JSON.stringify(body), 'utf8') <= budget) return { ok: true, body };
    }
    return { ok: false, code: 'text_too_large' };
  }
  let payload = !input.plain && (!input.personalPost || format === 'post' || (format === 'card' && hasMentions))
    ? buildOwnerMarkdownPostPayload({
      body: contentParts.body,
      signature: ownerSignatureWithBot(contentParts.signature, signatureBot, true),
    }, resolved, inlineMentions)
    : ownerPlatformContent(contentParts, resolved, inlineMentions, signatureBot);
  let body = buildRequestBody(payload);
  if (payload.msg_type === 'post' && Buffer.byteLength(JSON.stringify(body), 'utf8') > POST_REQUEST_MAX_BYTES) {
    // Feishu caps post requests at 30 KB while text requests allow 150 KB.
    payload = input.personalPost && !resolved.length && !inlineMentions.length
      ? { msg_type: 'text', content: JSON.stringify({ text: signedPersonalText({
        body: contentParts.body, signature: ownerSignatureWithBot(contentParts.signature, signatureBot, false),
      }) }) }
      : ownerPlatformTextPayload(contentParts, resolved, inlineMentions, signatureBot);
    body = buildRequestBody(payload);
  }
  return Buffer.byteLength(JSON.stringify(body), 'utf8') > TEXT_REQUEST_MAX_BYTES
    ? { ok: false, code: 'text_too_large' }
    : { ok: true, body };
}

const MAX_OPEN_ID_PLACEHOLDER = `ou_${'x'.repeat(125)}`;
const MAX_UNION_ID_PLACEHOLDER = `on_${'x'.repeat(125)}`;
const MAX_USER_ID_PLACEHOLDER = 'x'.repeat(128);
const MAX_CHAT_ID_PLACEHOLDER = `oc_${'x'.repeat(128)}`;

/** Conservative no-I/O size/mention preflight for Steward's neutralized text.
 * Unknown provider-side bot/open_id mappings use the longest legal IDs. */
export function checkOwnerPlatformTextRequest(
  input: Pick<OwnerPlatformSendInput, 'target' | 'text' | 'ownerSendSignature' | 'mentions' | 'clientRequestId' | 'plain'>,
): { ok: true } | { ok: false; code: 'text_too_large' | 'invalid_mentions' } {
  const resolved: ResolvedMention[] = [];
  for (const mention of input.mentions ?? []) {
    const identities = [mention.openId, mention.unionId, mention.userId, mention.botName]
      .filter(value => value !== undefined);
    if (identities.length !== 1 || typeof mention.name !== 'string' || !mention.name) {
      return { ok: false, code: 'invalid_mentions' };
    }
    if (mention.botName !== undefined && !normalizedBotName(mention.botName)) {
      return { ok: false, code: 'invalid_mentions' };
    }
    resolved.push({
      id: mention.botName !== undefined ? MAX_OPEN_ID_PLACEHOLDER
        : mention.openId !== undefined || mention.unionId !== undefined ? MAX_UNION_ID_PLACEHOLDER
          : MAX_USER_ID_PLACEHOLDER,
      name: mention.name,
    });
  }
  const parts = splitOwnerSendSignature(input.text, input.ownerSendSignature);
  const result = buildOwnerPlatformRequest({
    owner: undefined,
    target: input.target.replyToMessageId !== undefined
      ? input.target
      : { chatId: MAX_CHAT_ID_PLACEHOLDER },
    clientRequestId: input.clientRequestId,
    plain: input.plain,
  }, parts, resolved, []);
  return result.ok ? { ok: true } : result;
}

/** Send with one request-owned cancellation and an overall deadline below the
 * Steward CLI's 90s wait. The race bounds callers even if an injected transport
 * ignores abort; the inner final fence still prevents a late provider POST. */
export async function sendOwnerTextViaPlatform(
  input: OwnerPlatformSendInput,
  overrides: Partial<OwnerPlatformSendDeps> = {},
): Promise<OwnerPlatformSendOutcome> {
  const scoped = input.totalTimeoutMs !== undefined
    || (input.mentions ?? []).some(mention => mention.botName !== undefined);
  if (!scoped) return sendOwnerTextViaPlatformInner(input, overrides, Number.POSITIVE_INFINITY);
  const totalTimeoutMs = input.totalTimeoutMs ?? OWNER_PLATFORM_SEND_TOTAL_TIMEOUT_MS;
  if (!Number.isSafeInteger(totalTimeoutMs) || totalTimeoutMs <= 0) {
    return { ok: false, code: 'invalid_timeout', providerAttempted: false };
  }
  if (input.signal?.aborted) {
    return { ok: false, code: 'steward_request_cancelled', providerAttempted: false };
  }

  const controller = new AbortController();
  let providerAttempted = false;
  let settleCancellation!: (outcome: OwnerPlatformSendOutcome) => void;
  const cancellation = new Promise<OwnerPlatformSendOutcome>(resolve => { settleCancellation = resolve; });
  const cancel = (code: string): void => {
    controller.abort(new Error(code));
    settleCancellation({ ok: false, code, providerAttempted });
  };
  const onParentAbort = (): void => cancel('steward_request_cancelled');
  input.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => cancel('steward_send_timeout'), totalTimeoutMs);
  timer.unref?.();
  const trackedOverrides: Partial<OwnerPlatformSendDeps> = {
    ...overrides,
    post: (url, body, options) => {
      providerAttempted = true;
      return (overrides.post ?? postJson)(url, body, options);
    },
  };
  try {
    return await Promise.race([
      sendOwnerTextViaPlatformInner(
        { ...input, signal: controller.signal }, trackedOverrides, Date.now() + totalTimeoutMs,
      ),
      cancellation,
    ]);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onParentAbort);
  }
}

export type OwnerPlatformGrantInput = Pick<OwnerPlatformSendInput,
  'bot' | 'owner' | 'sessionId' | 'mentions' | 'signal' | 'beforeGrant'>;
export type OwnerPlatformGrantOutcome =
  | { ok: true; grant: Extract<CredentialGrantResult, { ok: true }>['value'] }
  | Extract<OwnerPlatformSendOutcome, { ok: false }>;

/** Shared by a real owner send and create-group's pre-creation authorization
 * check. It resolves the exact owner and requests the exact scope set, but has
 * no provider-message side effect. The returned credential never crosses the
 * Steward IPC/CLI boundary. */
export async function requestOwnerPlatformGrant(
  input: OwnerPlatformGrantInput,
  overrides: Partial<OwnerPlatformSendDeps> = {},
): Promise<OwnerPlatformGrantOutcome> {
  if (!evaluateNativeOwnerSendGate(input.bot, 'private_bot_direct').allowed) {
    return { ok: false, code: 'native_owner_send_disabled', providerAttempted: false };
  }
  const resolveOpenId = (openId: string): Promise<string | null> =>
    (overrides.resolveUnionId ?? defaultResolveUnionId)(input.bot.larkAppId, openId, input.signal);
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
      requiredScopes: input.mentions?.some(mention => mention.botName !== undefined)
        ? [...SEND_AS_USER_OAUTH_SCOPES, 'im:chat.members:read']
        : [...SEND_AS_USER_OAUTH_SCOPES],
      ...(input.bot.larkTransport?.mode === 'hosted' && input.bot.larkTransport.platformUrl
        ? { platformUrl: input.bot.larkTransport.platformUrl }
        : {}),
    }, { ...(input.signal ? { signal: input.signal } : {}) });
  } catch {
    return { ok: false, code: 'credential_grant_unavailable', providerAttempted: false };
  }
  if (!grant.ok) return grantFailure(grant);
  if (grant.value.expiresAt <= Date.now()) {
    return { ok: false, code: 'credential_expired', providerAttempted: false };
  }
  return { ok: true, grant: grant.value };
}

/**
 * Read-only paginated `/open-apis/im/v1/chats/:chatId/members/bots` lookup in
 * the platform OAuth app's own `open_id` namespace. Zero message side effects.
 * Used at preview time to bind a verified source-Bot target to its platform-app
 * identity (`LARKSUITE_CLI_APP_ID` + platform-scoped `bot_id`) without ever
 * comparing `open_id` values across different Feishu apps.
 */
export async function fetchOwnerPlatformBotRoster(
  input: {
    bot: OwnerPlatformBot;
    owner: { unionId?: string; openId?: string } | undefined;
    sessionId: string;
    chatId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    beforeGrant?(): void;
  },
  overrides: Partial<OwnerPlatformSendDeps> = {},
): Promise<OwnerPlatformBotRosterOutcome> {
  if (!CHAT_ID_RE.test(input.chatId)) {
    return { ok: false, code: 'chat_id_required' };
  }
  const granted = await requestOwnerPlatformGrant({
    bot: input.bot,
    owner: input.owner,
    sessionId: input.sessionId,
    mentions: [{ botName: 'roster_probe', name: 'roster_probe' }],
    signal: input.signal,
    beforeGrant: input.beforeGrant,
  }, overrides);
  if (!granted.ok) {
    return { ok: false, code: granted.code, ...(granted.authorizeUrl ? { authorizeUrl: granted.authorizeUrl } : {}) };
  }
  const grant = granted.grant;
  const platformAppId = typeof grant.variables.LARKSUITE_CLI_APP_ID === 'string'
    ? grant.variables.LARKSUITE_CLI_APP_ID.trim()
    : '';
  const token = grant.variables.LARKSUITE_CLI_USER_ACCESS_TOKEN;
  if (!platformAppId || !token) {
    return { ok: false, code: 'target_bot_binding_unavailable' };
  }
  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const timeoutMs = input.timeoutMs ?? 10_000;
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const bots: Array<{ id: string; name: string }> = [];
  const pageTokens = new Set<string>();
  let pageToken: string | undefined;
  let complete = false;
  for (let page = 0; page < BOT_LIST_MAX_PAGES; page++) {
    const botsUrl = new URL(`${origin}/open-apis/im/v1/chats/${encodeURIComponent(input.chatId)}/members/bots`);
    if (pageToken) botsUrl.searchParams.set('page_token', pageToken);
    let response: { status: number; json: unknown };
    try {
      response = await withHardTimeout(
        signal => (overrides.get ?? getJson)(botsUrl.toString(), {
          headers: { authorization: `Bearer ${token}` },
          timeoutMs,
          freshConnection: true,
          maxResponseBytes: BOT_LIST_RESPONSE_MAX_BYTES,
          signal,
        }),
        timeoutMs,
        input.signal,
      );
    } catch {
      return { ok: false, code: 'mention_bot_lookup_failed' };
    }
    const rec = record(response.json);
    if (rec?.code === 99991679 || rec?.code === '99991679') {
      return { ok: false, code: 'owner_not_authorized' };
    }
    const data = response.status >= 200 && response.status < 300 && rec?.code === 0 ? record(rec.data) : undefined;
    if (!data || !Array.isArray(data.items)
      || (data.has_more !== undefined && typeof data.has_more !== 'boolean')) {
      return { ok: false, code: 'mention_bot_lookup_failed' };
    }
    for (const raw of data.items) {
      const item = record(raw);
      if (!item || typeof item.bot_id !== 'string' || typeof item.bot_name !== 'string') {
        return { ok: false, code: 'mention_bot_lookup_failed' };
      }
      bots.push({ id: item.bot_id, name: item.bot_name });
    }
    const next = data.page_token;
    if (data.has_more !== true) {
      if (next !== undefined && next !== null && next !== '') {
        return { ok: false, code: 'mention_bot_lookup_failed' };
      }
      complete = true;
      break;
    }
    if (typeof next !== 'string' || !next || pageTokens.has(next)) {
      return { ok: false, code: 'mention_bot_lookup_failed' };
    }
    pageTokens.add(next);
    pageToken = next;
  }
  if (!complete) return { ok: false, code: 'mention_bot_lookup_failed' };
  return { ok: true, platformAppId, bots };
}

/** Send one text or signed rich-post message with a short-lived owner token. The
 * Lark POST is the point of no return: every result after it stays
 * provider-attempted. Neither grant variables nor provider response details are
 * included in the outcome. */
async function sendOwnerTextViaPlatformInner(
  input: OwnerPlatformSendInput,
  overrides: Partial<OwnerPlatformSendDeps>,
  deadlineAt: number,
): Promise<OwnerPlatformSendOutcome> {
  if (!evaluateNativeOwnerSendGate(input.bot, 'private_bot_direct').allowed) {
    return { ok: false, code: 'native_owner_send_disabled', providerAttempted: false };
  }
  try {
    input.beforeGrant?.();
  } catch (error) {
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
  }
  if (input.attachments?.length) {
    return { ok: false, code: 'attachments_unsupported', providerAttempted: false };
  }
  if (input.target.replyToMessageId
      && (input.mentions ?? []).some(mention => mention.botName !== undefined)) {
    return { ok: false, code: 'bot_mention_reply_unsupported', providerAttempted: false };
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
  const botMentions: Array<{
    index: number;
    botName: string;
    name: string;
    expectedPlatformAppId?: string;
    expectedPlatformBotId?: string;
  }> = [];
  for (const mention of input.mentions ?? []) {
    if (mention.botName !== undefined) {
      const botName = normalizedBotName(mention.botName);
      const identities = [mention.openId, mention.unionId, mention.userId, mention.botName]
        .filter(value => value !== undefined);
      if (identities.length !== 1 || !botName || typeof mention.name !== 'string' || !mention.name) {
        return { ok: false, code: 'invalid_mentions', providerAttempted: false };
      }
      if (mention.expectedPlatformBotId !== undefined && !OPEN_ID_RE.test(mention.expectedPlatformBotId)) {
        return { ok: false, code: 'invalid_mentions', providerAttempted: false };
      }
      // A longest-valid-ID placeholder keeps the pre-grant size check
      // conservative. Every slot is replaced from the platform-view roster
      // before the exact provider body is rebuilt.
      botMentions.push({
        index: mentions.length,
        botName,
        name: mention.name,
        ...(mention.expectedPlatformAppId !== undefined ? { expectedPlatformAppId: mention.expectedPlatformAppId } : {}),
        ...(mention.expectedPlatformBotId !== undefined ? { expectedPlatformBotId: mention.expectedPlatformBotId } : {}),
      });
      mentions.push({ id: MAX_OPEN_ID_PLACEHOLDER, name: mention.name });
      continue;
    }
    const resolved = await resolveMention(mention, resolveOpenId);
    if ('ok' in resolved) return { ok: false, code: resolved.code, providerAttempted: false };
    mentions.push(resolved);
  }
  const format = input.personalPost?.replyFormat;
  const rich = !input.plain && (format === 'card' || format === 'post');
  const name = rich && !mentions.length ? getAllBots().find(b => b.config.larkAppId === input.bot.larkAppId)?.botName || 'bot' : undefined;
  const contentParts = input.personalPost
    ? sanitizePersonalAnswer(input.text, input.ownerSendSignature,
      [input.owner?.openId, input.owner?.unionId, input.personalPost.senderOpenId].filter((id): id is string => !!id), name)
    : splitOwnerSendSignature(input.text, input.ownerSendSignature);
  if (input.personalPost && !rich) {
    contentParts.body = inertPersonalText(personalFlatMarkdown(contentParts.body, 'text'));
  }
  const inlineMentions = !input.personalPost
    ? await resolveInlineMentions(contentParts.body, resolveOpenId)
    : { ok: true as const, value: [] as InlineMention[] };
  if (!inlineMentions.ok) return { ok: false, code: inlineMentions.code, providerAttempted: false };

  const replying = input.target.replyToMessageId !== undefined;
  if (replying && !input.target.replyToMessageId) {
    return { ok: false, code: 'reply_target_missing', providerAttempted: false };
  }
  const origin = larkHosts(normalizeBrand(input.bot.brand), input.bot.openApiBaseUrl).openApi;
  const url = replying
    ? `${origin}/open-apis/im/v1/messages/${encodeURIComponent(input.target.replyToMessageId!)}/reply`
    : `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`;
  let signatureBot: SignatureBot | undefined;
  const chatIds = input.personalPost?.chatIds ?? [input.target.chatId];
  const needsSignatureBot = (!rich || mentions.length > 0) && !!input.personalPost && contentParts.signature.includes('@{{bot}}');
  const prepareRequest = (resolved: readonly ResolvedMention[], skipCard = false) =>
    buildOwnerPlatformRequest(input, contentParts, resolved, inlineMentions.value, signatureBot, skipCard);
  // Conservative preflight uses longest-valid unknown bot IDs; the exact
  // provider body is rebuilt and checked again after bot resolution.
  const preflight = prepareRequest(mentions);
  if (!preflight.ok) return { ok: false, code: preflight.code, providerAttempted: false };
  const prepared = input.firstPayload || (!botMentions.length && !needsSignatureBot) ? preflight : undefined;

  // Identity lookups and authority revalidation live in the shared grant path,
  // which applies the exact scopes this request needs.
  const granted = await requestOwnerPlatformGrant(input, overrides);
  if (!granted.ok) return granted;
  const grant = granted.grant;
  const token = grant.variables.LARKSUITE_CLI_USER_ACCESS_TOKEN;

  const timeoutMs = input.timeoutMs ?? 10_000;
  const get = (getUrl: string): Promise<{ status: number; json: unknown }> => {
    const requestTimeoutMs = Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now()));
    return withHardTimeout(
      signal => (overrides.get ?? getJson)(getUrl, {
        headers: { authorization: `Bearer ${token}` },
        timeoutMs: requestTimeoutMs,
        freshConnection: true,
        maxResponseBytes: BOT_LIST_RESPONSE_MAX_BYTES,
        signal,
      }),
      requestTimeoutMs,
      input.signal,
    );
  };
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const permissionDenied = (response: { status: number; json: unknown }): boolean => {
    const code = record(response.json)?.code;
    return code === 99991679 || code === '99991679';
  };

  const fetchPlatformBots = async (
    targetChatId: string,
  ): Promise<{ ok: true; bots: Array<{ id: string; name: string }> } | { ok: false; code: string }> => {
    if (!CHAT_ID_RE.test(targetChatId)) {
      return { ok: false, code: 'chat_id_required' };
    }
    const bots: Array<{ id: string; name: string }> = [];
    const pageTokens = new Set<string>();
    let pageToken: string | undefined;
    let complete = false;
    for (let page = 0; page < BOT_LIST_MAX_PAGES; page++) {
      const botsUrl = new URL(`${origin}/open-apis/im/v1/chats/${encodeURIComponent(targetChatId)}/members/bots`);
      if (pageToken) botsUrl.searchParams.set('page_token', pageToken);
      let response: { status: number; json: unknown };
      try {
        response = await get(botsUrl.toString());
      } catch {
        return { ok: false, code: 'mention_bot_lookup_failed' };
      }
      if (permissionDenied(response)) {
        return { ok: false, code: 'owner_not_authorized' };
      }
      const rec = record(response.json);
      const data = response.status >= 200 && response.status < 300 && rec?.code === 0 ? record(rec.data) : undefined;
      if (!data || !Array.isArray(data.items)
        || (data.has_more !== undefined && typeof data.has_more !== 'boolean')) {
        return { ok: false, code: 'mention_bot_lookup_failed' };
      }
      for (const raw of data.items) {
        const item = record(raw);
        if (!item || typeof item.bot_id !== 'string' || typeof item.bot_name !== 'string') {
          return { ok: false, code: 'mention_bot_lookup_failed' };
        }
        bots.push({ id: item.bot_id, name: item.bot_name });
      }
      const next = data.page_token;
      if (data.has_more !== true) {
        // Only an absent/null/empty token can be a final page. Any other
        // value, including a malformed non-string token, is not proof of a
        // complete roster and must never resolve uniqueness from this prefix.
        if (next !== undefined && next !== null && next !== '') {
          return { ok: false, code: 'mention_bot_lookup_failed' };
        }
        complete = true;
        break;
      }
      if (typeof next !== 'string' || !next || pageTokens.has(next)) {
        return { ok: false, code: 'mention_bot_lookup_failed' };
      }
      pageTokens.add(next);
      pageToken = next;
    }
    if (!complete) return { ok: false, code: 'mention_bot_lookup_failed' };
    return { ok: true, bots };
  };

  // Bot-mention roster matching is skipped for a saved replay below. Signature
  // resolution still runs: its echo aliases are required by the receiving app.
  if (needsSignatureBot) {
    signatureBot = await resolveSignatureBot(
      input.bot.larkAppId, input.target.chatId, origin, grant, input.signal, get,
    );
  }

  if (!input.firstPayload && botMentions.length) {
    const rosterRes = await fetchPlatformBots(input.target.chatId);
    if (!rosterRes.ok) {
      return { ok: false, code: rosterRes.code, providerAttempted: false };
    }
    const bots = rosterRes.bots;
    const livePlatformAppId = typeof grant.variables.LARKSUITE_CLI_APP_ID === 'string'
      ? grant.variables.LARKSUITE_CLI_APP_ID.trim()
      : '';
    const resolvedBotMentions: OwnerPlatformResolvedBotMention[] = [];

    for (const mention of botMentions) {
      const matches = bots.filter(bot => bot.name === mention.botName);
      if (!matches.length) return { ok: false, code: 'mention_bot_not_found', providerAttempted: false };
      if (matches.length > 1) return { ok: false, code: 'mention_bot_ambiguous', providerAttempted: false };
      if (!OPEN_ID_RE.test(matches[0]!.id)) {
        return { ok: false, code: 'mention_bot_lookup_failed', providerAttempted: false };
      }
      if (mention.expectedPlatformAppId !== undefined || mention.expectedPlatformBotId !== undefined) {
        if (!livePlatformAppId || livePlatformAppId !== mention.expectedPlatformAppId) {
          return { ok: false, code: 'mention_bot_identity_mismatch', providerAttempted: false };
        }
        if (!mention.expectedPlatformBotId || matches[0]!.id !== mention.expectedPlatformBotId) {
          return { ok: false, code: 'mention_bot_identity_mismatch', providerAttempted: false };
        }
      }
      mentions[mention.index] = { id: matches[0]!.id, name: mention.name };
      resolvedBotMentions.push({ botName: mention.botName, platformBotId: matches[0]!.id });
    }
    if (input.verifyBotMentions) {
      try {
        await input.verifyBotMentions({
          platformAppId: livePlatformAppId,
          roster: bots,
          resolvedMentions: resolvedBotMentions,
        });
      } catch (error) {
        return { ok: false, code: errorCode(error, 'mention_bot_identity_mismatch'), providerAttempted: false };
      }
    }
  }

  let request = prepared ?? prepareRequest(mentions);
  if (!request.ok) return { ok: false, code: request.code, providerAttempted: false };
  if (input.firstPayload) {
    const { msgType, content } = input.firstPayload;
    request = { ok: true, body: { ...request.body, msg_type: msgType as PersonalPayload['msg_type'], content } };
  }
  // Human ID mapping and bot pagination can all yield while live authority or
  // request cancellation changes. This is the final synchronous pre-POST fence.
  if (Date.now() >= deadlineAt) {
    return { ok: false, code: 'steward_send_timeout', providerAttempted: false };
  }
  if (input.signal?.aborted) {
    return { ok: false, code: 'steward_request_cancelled', providerAttempted: false };
  }
  let outboxRollback: OwnerOutboundRollbackHandle | undefined;
  let provenanceRollback: ProvenancePrePostRollbackHandle | undefined;
  const provenanceDataDir = overrides.provenanceDataDir !== undefined
    ? overrides.provenanceDataDir
    : config.session.dataDir;
  const evidenceTransactionId = provenanceDataDir !== null && (input.personalPost || input.echo)
    ? randomBytes(8).toString('hex')
    : undefined;
  const rollbackPrePostEvidence = (): void => {
    abortOwnerSendEvidenceTransaction(evidenceTransactionId);
    if (outboxRollback) {
      const handle = outboxRollback;
      outboxRollback = undefined;
      rollbackPersonalSubstituteOwnerOutbound(handle);
    }
    if (provenanceRollback && provenanceDataDir !== null) {
      const handle = provenanceRollback;
      provenanceRollback = undefined;
      rollbackOwnerSendProvenancePrePost(provenanceDataDir, handle);
    }
  };
  // The alias set belongs to the frozen signature, not to a later roster. Persist
  // it beside firstPayload so even a pre-commit crash cannot lose echo evidence.
  const mentionAliases = input.firstPayload?.mentionAliases
    ?? (signatureBot?.openId && signatureBot.echoIds?.length ? { [signatureBot.openId]: signatureBot.echoIds } : undefined);
  if (input.personalPost) {
    // Validate and persist before the journal claim. Never switch payloads
    // after beforeSend, including on a timeout or ambiguous receipt.
    try { input.beforeGrant?.(); }
    catch (error) { return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false }; }
    const recordBody = (body: PersonalPayload) => notePersonalSubstituteOwnerOutbound(
      input.bot.larkAppId, input.clientRequestId, body.msg_type, body.content, chatIds, input.owner, Date.now(),
      mentionAliases, evidenceTransactionId,
    );
    try {
      outboxRollback = recordBody(request.body);
    } catch {
      if (request.body.msg_type === 'interactive' && !input.firstPayload) {
        request = prepareRequest(mentions, true);
        if (!request.ok) return { ok: false, code: request.code, providerAttempted: false };
        try { outboxRollback = recordBody(request.body); }
        catch { return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false }; }
      } else if (input.personalPost.nativeP2p || input.personalPost.nativeGroup) {
        // A native poller can observe the provider message before its receipt
        // alias exists. Without the exact pre-POST body there is no safe way to
        // distinguish an answer from a new prompt, regardless of payload type.
        return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
      } else logger.warn('[personal-substitute] failed to persist outbound echo evidence');
    }
  } else if (input.echo) {
    const echoChats = [...new Set(
      [...(input.echo.chatIds ?? []), input.target.chatId]
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map(id => id.trim()),
    )];
    const echoOwner = input.echo.owner ?? input.owner;
    const echoRequired = input.echo.required !== false;
    if (echoChats.length === 0 || (!echoOwner?.openId && !echoOwner?.unionId)) {
      if (echoRequired) return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
    } else {
      try {
        outboxRollback = notePersonalSubstituteOwnerOutbound(
          input.bot.larkAppId,
          input.clientRequestId,
          request.body.msg_type,
          request.body.content,
          echoChats,
          echoOwner,
          Date.now(),
          undefined,
          evidenceTransactionId,
        );
      } catch (error) {
        if (echoRequired) return { ok: false, code: 'echo_evidence_unavailable', providerAttempted: false };
        logger.warn(`[platform-owner-send] optional echo evidence unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const provenanceChats = [...new Set(
    [...(input.personalPost?.chatIds ?? []), ...(input.echo?.chatIds ?? []), input.target.chatId]
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map(id => id.trim()),
  )];
  if (provenanceDataDir !== null && provenanceChats.length > 0) {
    const prov = noteOwnerSendProvenancePrePost(provenanceDataDir, {
      requestKey: input.clientRequestId,
      originAppId: input.bot.larkAppId,
      kind: 'platform',
      transactionId: evidenceTransactionId,
      chatIds: provenanceChats,
      msgType: request.body.msg_type,
      content: request.body.content,
      owner: input.owner,
      ...(overrides.provenanceLockMaxWaitMs !== undefined ? { lockMaxWaitMs: overrides.provenanceLockMaxWaitMs } : {}),
    });
    if (!prov.ok) {
      rollbackPrePostEvidence();
      logger.warn(`[platform-owner-send] refusing send before POST: provenance persistence failed (${prov.reason})`);
      return { ok: false, code: 'provenance_unavailable', providerAttempted: false };
    }
    provenanceRollback = prov.rollback;
  }

  const requestIdentity: OutputProviderRequestIdentity = {
    provider: 'lark-send-as-user',
    providerUuid: request.body.uuid,
    requestFingerprint: createHash('sha256').update(JSON.stringify([url, request.body])).digest('hex'),
  };
  try {
    input.beforeSend?.(requestIdentity, {
      msgType: request.body.msg_type, content: request.body.content,
      ...(mentionAliases ? { mentionAliases } : {}),
    });
  } catch (error) {
    rollbackPrePostEvidence();
    // Journal fence errors are control-plane evidence, not a provider/session
    // outcome. Preserve them so the worker can fail closed as delivery_uncertain.
    if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
    return { ok: false, code: errorCode(error, 'session_not_current'), providerAttempted: false };
  }

  const body = request.body;
  const finish = body.msg_type === 'interactive'
    ? beginPersonalCardPost(input.bot.larkAppId, input.clientRequestId) : undefined;
  try {
    // Echo persistence, journal claiming and card bookkeeping above are synchronous
    // but can exhaust the whole-operation budget before the event loop gets a
    // chance to fire the outer timer. Never start the provider after that point.
    if (Date.now() >= deadlineAt) {
      rollbackPrePostEvidence();
      return { ok: false, code: 'steward_send_timeout', providerAttempted: false };
    }
    if (input.signal?.aborted) {
      rollbackPrePostEvidence();
      return { ok: false, code: 'steward_request_cancelled', providerAttempted: false };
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
    let response: { status: number; json: unknown };
    const postTimeoutMs = Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now()));
    const postStartedAt = Date.now();
    try {
      response = await withHardTimeout(
        signal => (overrides.post ?? postJson)(url, body, {
          headers: { authorization: `Bearer ${token}` },
          timeoutMs: postTimeoutMs,
          freshConnection: true,
          signal,
        }),
        postTimeoutMs,
        input.signal,
      );
    } catch (error) {
      logLarkTransportFailure(error, postStartedAt);
      return providerFailure('lark_send_network');
    }
    // A provider response body can contain unrelated sensitive data; only status,
    // a validated numeric business code and the structured message id cross
    // this boundary. Check the business code before HTTP status so legacy
    // frequency-control responses carried as HTTP 400 remain retryable.
    // Once POST has been attempted, non-2xx HTTP or non-zero business errors do
    // not prove absence of provider delivery; retain the bounded pre-receipt
    // pending provenance until TTL or settlement by a valid message_id receipt.
    const rec = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
      ? response.json as Record<string, unknown>
      : {};
    const businessCode = structuredLarkCode(rec);
    if (businessCode !== undefined && TRANSIENT_LARK_CODES.has(businessCode)) {
      return providerFailure(`lark_send_transient_${businessCode}`);
    }
    if (response.status < 200 || response.status >= 300) {
      return providerFailure(`lark_send_http_${response.status}`);
    }
    if (rec.code !== 0) {
      // Only the non-replaying bridge journal retains a numeric rejection code.
      // Other callers depend on the exact terminal error class.
      const code = typeof rec.code === 'number' || typeof rec.code === 'string' ? String(rec.code) : '';
      return providerFailure(input.personalPost?.journaled && /^-?\d{1,12}$/.test(code)
        ? 'lark_send_rejected_' + code : 'lark_send_rejected');
    }
    const data = rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? rec.data as Record<string, unknown>
      : {};
    if (typeof data.message_id !== 'string' || !data.message_id.trim()) return providerFailure('lark_invalid_response');
    const openMessageId = data.open_message_id;
    const result = {
      ok: true as const, messageId: data.message_id,
      ...(input.target.replyInThread && isNativeTopicId(data.thread_id) ? { threadId: data.thread_id } : {}),
      ...(typeof openMessageId === 'string' && /^om_[\w-]{1,251}$/.test(openMessageId) ? { openMessageId } : {}),
    };
    if (provenanceDataDir !== null && provenanceChats.length > 0) {
      noteOwnerSendProvenanceMessageId(provenanceDataDir, {
        originAppId: input.bot.larkAppId,
        kind: 'platform',
        chatIds: provenanceChats,
        messageIds: result.openMessageId ? [result.messageId, result.openMessageId] : [result.messageId],
        requestKey: input.clientRequestId,
      });
    }
    if (!finish) return result;
    // Publish IDs and retire this fingerprint in one mutation before releasing
    // any early, opaque WS events. The journal will still confirm independently.
    try {
      notePersonalSubstituteOwnerMessageAliases(input.bot.larkAppId,
        input.personalPost?.chatIds ?? [input.target.chatId],
        result.openMessageId ? [result.messageId, result.openMessageId] : [result.messageId],
        Date.now(), input.clientRequestId);
      return { ...result, ownerAliasesRecorded: true };
    } catch {
      // The alias batch is also fenced in RAM. Retry only the local bookkeeping
      // in the outer receipt handler, never the HTTP operation.
      return result;
    }
  } finally {
    finish?.();
  }
}
