import { getBot, type BotConfig } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  createImgNumberer,
  extractResources,
  parseApiMessage,
} from '../im/lark/message-parser.js';
import { getJson } from '../platform/platform-http.js';
import { withHardTimeout } from '../platform/credential-grant-client.js';
import { GROUP_MSG_GET_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { resolveUserTokenWithScopes } from '../utils/user-token.js';
import {
  HOST_CHAT_INFO_TOOL,
  HOST_HISTORY_TOOL,
  HOST_QUOTED_TOOL,
  type HostSessionReadToolName,
} from './plugins/mcp/session-read-tools.js';
import { normalizeHistoryReadFilters } from './history-read-options.js';
import type {
  SubstituteSessionReadContext,
  SubstituteSessionReadResult,
} from './substitute-session-read.js';

export interface PersonalSubstituteNativeGroupContext {
  ownerOpenId: string;
  threadId?: string;
}

export type PersonalSubstituteNativeGroupBot = Pick<
  BotConfig,
  'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'clientAssertion'
>;

/** Native-group reads have no Bot-identity fallback. Tests inject both provider
 * boundaries; production defaults are the same scoped-token/direct-GET path used
 * by the native P2P reader. */
export interface PersonalSubstituteNativeGroupReadDeps {
  bot?(larkAppId: string): PersonalSubstituteNativeGroupBot;
  resolveToken?: typeof resolveUserTokenWithScopes;
  get?: typeof getJson;
  timeoutMs?: number;
}

export interface ExecutePersonalSubstituteNativeGroupReadInput {
  tool: HostSessionReadToolName;
  arguments: unknown;
  context: SubstituteSessionReadContext & {
    nativeGroup: PersonalSubstituteNativeGroupContext;
  };
  assertCurrent(): void;
}

interface ResolvedDeps {
  bot(larkAppId: string): PersonalSubstituteNativeGroupBot;
  resolveToken: typeof resolveUserTokenWithScopes;
  get: typeof getJson;
  timeoutMs: number;
}

interface AuthorizedReader {
  accessToken: string;
  origin: string;
}

type Authorization = { ok: true; reader: AuthorizedReader } | { ok: false; result: SubstituteSessionReadResult };

class NativeGroupReadError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) { super(message); }
}

const GROUP_MESSAGE_SCOPE = GROUP_MSG_GET_AS_USER_OAUTH_SCOPES[0];
const CHAT_READ_SCOPE = 'im:chat:read';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const PROVIDER_PAGE_SIZE = 50;
const DEFAULT_TIMEOUT_MS = 8_000;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const OUTPUT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_QUOTED_DETAIL_ITEMS = 100;
const AUTH_STATUS = new Set([401, 403]);
const AUTH_CODES = new Set([230027, 99991668, 99991672, 99991676, 99991677, 99991679]);
const RATE_LIMIT_CODES = new Set([99991400]);
const DETAIL_DEGRADED_MESSAGE = 'Native-group reads return only the exact message representation supplied by this response; full card/merge-forward hydration is not available and no Bot API fallback was attempted.';
const ATTACHMENT_UNSUPPORTED_MESSAGE = 'Attachment download is not available in this native-group read-only slice. Resource metadata is returned unchanged; retry with download=false for message content. No Bot API fallback was attempted.';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function success(value: unknown, isError = false): SubstituteSessionReadResult {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') > OUTPUT_MAX_BYTES) {
    return failure('native_group_response_too_large', 'The bounded native-group result exceeds the response ceiling; retry with a smaller limit or fewer message ids.');
  }
  return { ...(isError ? { isError: true } : {}), text };
}

function failure(code: string, message: string, extra: Record<string, unknown> = {}): SubstituteSessionReadResult {
  return {
    isError: true,
    text: JSON.stringify({ ...extra, error: { code, message: message.slice(0, 1000) } }),
  };
}

function resolveDeps(overrides: PersonalSubstituteNativeGroupReadDeps): ResolvedDeps {
  const timeoutMs = overrides.timeoutMs;
  return {
    bot: overrides.bot ?? (larkAppId => getBot(larkAppId).config),
    resolveToken: overrides.resolveToken ?? resolveUserTokenWithScopes,
    get: overrides.get ?? getJson,
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs! >= 100 && timeoutMs! <= 30_000
      ? timeoutMs!
      : DEFAULT_TIMEOUT_MS,
  };
}

function checkedArguments(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  const value = record(raw);
  if (!value) throw new NativeGroupReadError('invalid_arguments', 'Tool arguments must be an object.');
  for (const selector of [
    'sessionId', 'session_id', 'chatId', 'chat_id', 'larkAppId', 'lark_app_id', 'appId', 'app_id',
    'ownerOpenId', 'owner_open_id', 'threadId', 'thread_id',
    'containerId', 'container_id', 'containerIdType', 'container_id_type',
  ]) {
    if (Object.hasOwn(value, selector)) {
      throw new NativeGroupReadError('session_context_forbidden', `${selector} is host-fixed and cannot be supplied.`);
    }
  }
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw new NativeGroupReadError('invalid_arguments', `Unknown argument: ${unknown[0]}`);
  return value;
}

function boundedLimit(raw: unknown, key: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw new NativeGroupReadError('invalid_arguments', `${key} must be a positive integer.`);
  }
  return Math.min(raw as number, MAX_LIMIT);
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value !== undefined && typeof value !== 'boolean') {
    throw new NativeGroupReadError('invalid_arguments', `${key} must be boolean.`);
  }
  return value as boolean | undefined;
}

function validateContext(context: ExecutePersonalSubstituteNativeGroupReadInput['context']): void {
  if (!nonEmptyString(context.sessionId) || !nonEmptyString(context.chatId) || !nonEmptyString(context.larkAppId)
      || !isUsableOpenId(context.nativeGroup.ownerOpenId)) {
    throw new NativeGroupReadError('invalid_native_group_context', 'The authenticated native-group owner and frozen session/chat context are required.');
  }
  const threadId = context.nativeGroup.threadId;
  if (threadId !== undefined && (threadId.length > 256 || !/^omt_[A-Za-z0-9_-]+$/.test(threadId))) {
    throw new NativeGroupReadError('invalid_native_group_context', 'The frozen native-group thread id is invalid.');
  }
}

function requiredScopeFailure(requiredScopes: readonly string[], missingScopes: readonly string[]): SubstituteSessionReadResult {
  return failure(
    'user_authorization_required',
    `Authorize the owner with ${missingScopes.join(', ')} and retry. The owner must also retain access to this chat. Native-group reads never fall back to Bot identity.`,
    { requiredScopes: [...requiredScopes], missingScopes: [...missingScopes], botFallback: false },
  );
}

async function authorize(
  context: ExecutePersonalSubstituteNativeGroupReadInput['context'],
  requiredScopes: readonly string[],
  deps: ResolvedDeps,
  assertCurrent: () => void,
): Promise<Authorization> {
  let bot: PersonalSubstituteNativeGroupBot;
  let origin: string;
  try {
    bot = deps.bot(context.larkAppId);
    if (bot.larkAppId !== context.larkAppId) throw new Error('app mismatch');
    origin = larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).openApi;
  } catch {
    return { ok: false, result: failure(
      'native_group_config_unavailable',
      'The frozen native-group app configuration is unavailable. No Bot API fallback was attempted.',
      { requiredScopes: [...requiredScopes], botFallback: false },
    ) };
  }

  let snapshot: Awaited<ReturnType<typeof resolveUserTokenWithScopes>>;
  try {
    snapshot = await withHardTimeout(
      signal => deps.resolveToken(
        bot.larkAppId,
        bot.larkAppSecret,
        normalizeBrand(bot.brand),
        context.nativeGroup.ownerOpenId,
        signal,
        bot.openApiBaseUrl,
        bot.clientAssertion,
      ),
      deps.timeoutMs,
    );
  } catch {
    return { ok: false, result: failure(
      'user_token_unavailable',
      `The owner user token could not be resolved. Authorize ${requiredScopes.join(', ')} and retry; no Bot API fallback was attempted.`,
      { requiredScopes: [...requiredScopes], botFallback: false },
    ) };
  }
  assertCurrent();
  if (!snapshot || typeof snapshot.accessToken !== 'string' || !snapshot.accessToken) {
    return { ok: false, result: failure(
      'user_token_unavailable',
      `No usable owner user token is available. Authorize ${requiredScopes.join(', ')} and retry; no Bot API fallback was attempted.`,
      { requiredScopes: [...requiredScopes], botFallback: false },
    ) };
  }
  const granted = Array.isArray(snapshot.scopes)
    ? snapshot.scopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  const missing = requiredScopes.filter(required =>
    !granted.some(candidate => larkScopeSatisfies(required, candidate)));
  if (missing.length) return { ok: false, result: requiredScopeFailure(requiredScopes, missing) };
  return { ok: true, reader: { accessToken: snapshot.accessToken, origin } };
}

function safeProviderCode(body: Record<string, unknown> | undefined): number | undefined {
  return typeof body?.code === 'number' && Number.isSafeInteger(body.code) ? body.code : undefined;
}

function providerError(
  operation: string,
  status: number,
  body: Record<string, unknown> | undefined,
  requiredScopes: readonly string[],
): NativeGroupReadError {
  const code = safeProviderCode(body);
  const evidence = {
    operation,
    ...(Number.isInteger(status) ? { providerStatus: status } : {}),
    ...(code !== undefined ? { providerCode: code } : {}),
    botFallback: false,
  };
  if (AUTH_STATUS.has(status) || code !== undefined && AUTH_CODES.has(code)) {
    return new NativeGroupReadError(
      'user_authorization_required',
      `The provider rejected the owner user-token read. Reauthorize ${requiredScopes.join(', ')} and confirm the owner can access this chat; no Bot API fallback was attempted.`,
      { ...evidence, requiredScopes: [...requiredScopes], missingScopes: [...requiredScopes] },
    );
  }
  if (status === 429 || status >= 500 || code !== undefined && RATE_LIMIT_CODES.has(code)) {
    return new NativeGroupReadError(
      'native_group_provider_unavailable',
      'The user-token OpenAPI read is temporarily unavailable; retry later. No Bot API fallback was attempted.',
      evidence,
    );
  }
  if (code === undefined) {
    return new NativeGroupReadError(
      'native_group_invalid_response',
      'The user-token OpenAPI response had no valid result code. No content was released and no Bot API fallback was attempted.',
      evidence,
    );
  }
  return new NativeGroupReadError(
    'native_group_provider_rejected',
    'The user-token OpenAPI read was rejected. No content was released and no Bot API fallback was attempted.',
    evidence,
  );
}

async function request(input: {
  path: string;
  params?: URLSearchParams;
  operation: 'history' | 'quoted' | 'chat_metadata' | 'chat_members';
  requiredScopes: readonly string[];
  context: ExecutePersonalSubstituteNativeGroupReadInput['context'];
  reader: AuthorizedReader;
  deps: ResolvedDeps;
  assertCurrent: () => void;
}): Promise<Record<string, unknown>> {
  input.assertCurrent();
  const query = input.params?.toString();
  const url = `${input.reader.origin}${input.path}${query ? `?${query}` : ''}`;
  let response: Awaited<ReturnType<typeof getJson>>;
  try {
    response = await withHardTimeout(
      signal => input.deps.get(url, {
        headers: { authorization: `Bearer ${input.reader.accessToken}` },
        timeoutMs: input.deps.timeoutMs,
        freshConnection: true,
        maxResponseBytes: RESPONSE_MAX_BYTES,
        signal,
      }),
      input.deps.timeoutMs,
    );
  } catch {
    throw new NativeGroupReadError(
      'native_group_provider_unavailable',
      'The bounded user-token OpenAPI request failed or timed out. No content was released and no Bot API fallback was attempted.',
      { operation: input.operation, botFallback: false },
    );
  }
  input.assertCurrent();
  const body = record(response.json);
  const code = safeProviderCode(body);
  if (response.status < 200 || response.status >= 300 || code !== 0) {
    throw providerError(input.operation, response.status, body, input.requiredScopes);
  }
  const data = record(body?.data);
  if (!data) {
    throw new NativeGroupReadError(
      'native_group_invalid_response',
      'The user-token OpenAPI response omitted its data object. No content was released and no Bot API fallback was attempted.',
      { operation: input.operation, botFallback: false },
    );
  }
  return data;
}

function isUnavailablePublicGroupMessage(raw: Record<string, unknown>): boolean {
  return raw.deleted === true || raw.recalled === true
    || raw.is_private === true || raw.is_ephemeral === true
    || nonEmptyString(raw.visible_to_user_id) !== undefined;
}

function assertMessageContainer(
  raw: Record<string, unknown>,
  context: ExecutePersonalSubstituteNativeGroupReadInput['context'],
  container: { type: 'chat' | 'thread'; id: string },
): void {
  if (raw.chat_id !== context.chatId || container.type === 'thread' && raw.thread_id !== container.id) {
    throw new NativeGroupReadError(
      'native_group_boundary_violation',
      'The provider returned a message outside the frozen chat/thread container. The entire result was withheld and no Bot API fallback was attempted.',
      { botFallback: false },
    );
  }
}

interface ParsedNativeMessage {
  raw: Record<string, unknown>;
  messageId: string;
  msgType: string;
  rawContent: string;
  parsed: ReturnType<typeof parseApiMessage>;
  resources: ReturnType<typeof extractResources>;
}

function parseNativeMessage(raw: Record<string, unknown>): ParsedNativeMessage {
  try {
    const messageId = nonEmptyString(raw.message_id);
    if (!messageId || messageId.length > 256 || !/^om_[A-Za-z0-9_-]+$/.test(messageId)) throw new Error('message id');
    const msgType = nonEmptyString(raw.msg_type) ?? 'text';
    const body = record(raw.body);
    const rawContent = typeof body?.content === 'string' ? body.content : '';
    const numberer = createImgNumberer();
    const resources = extractResources(msgType, rawContent, numberer);
    const parsed = parseApiMessage(raw, numberer, { resolveMentions: true, enableLocalFill: false });
    if (parsed.messageId !== messageId) throw new Error('message identity');
    return { raw, messageId, msgType, rawContent, parsed, resources };
  } catch (error) {
    if (error instanceof NativeGroupReadError) throw error;
    throw new NativeGroupReadError(
      'native_group_invalid_response',
      'The provider returned a malformed message. No content was released and no Bot API fallback was attempted.',
      { botFallback: false },
    );
  }
}

function messageIdentity(value: ParsedNativeMessage): Record<string, unknown> {
  return {
    ...value.parsed,
    chatId: value.raw.chat_id,
    ...(nonEmptyString(value.raw.thread_id) ? { threadId: nonEmptyString(value.raw.thread_id) } : {}),
  };
}

function detailError(): Record<string, unknown> {
  return { code: 'native_group_detail_hydration_unsupported', message: DETAIL_DEGRADED_MESSAGE };
}

async function history(input: ExecutePersonalSubstituteNativeGroupReadInput, deps: ResolvedDeps): Promise<SubstituteSessionReadResult> {
  const args = checkedArguments(input.arguments, ['scope', 'view', 'limit', 'query', 'type', 'since', 'until', 'withCardJson']);
  if (args.scope !== undefined && !['thread', 'ambient', 'chat'].includes(String(args.scope))) {
    throw new NativeGroupReadError('invalid_arguments', 'scope must be thread, ambient, or chat; omit it for the session default.');
  }
  if (args.type !== undefined && typeof args.type !== 'string') {
    throw new NativeGroupReadError('invalid_arguments', 'type must be a comma-separated string.');
  }
  const filters = normalizeHistoryReadFilters({
    ...(args.view !== undefined ? { view: args.view } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.type !== undefined ? { types: args.type.split(',').map(value => value.trim()).filter(Boolean) } : {}),
    ...(args.since !== undefined ? { since: args.since } : {}),
    ...(args.until !== undefined ? { until: args.until } : {}),
    ...(args.withCardJson !== undefined ? { withCardJson: args.withCardJson } : {}),
  });
  if (!filters) throw new NativeGroupReadError('invalid_arguments', 'Invalid history filters.');
  const sessionScope = input.context.nativeGroup.threadId ? 'thread' : 'chat';
  const scope = args.scope === undefined ? sessionScope : args.scope as 'thread' | 'ambient' | 'chat';
  if (scope !== sessionScope) {
    throw new NativeGroupReadError(
      'native_group_scope_forbidden',
      `This native-group session is frozen to its ${sessionScope} container. Cross-container chat/thread/ambient reads are not available and no Bot API fallback was attempted.`,
      { botFallback: false },
    );
  }
  const container = scope === 'thread'
    ? { type: 'thread' as const, id: input.context.nativeGroup.threadId! }
    : { type: 'chat' as const, id: input.context.chatId };
  const limit = boundedLimit(args.limit, 'limit') ?? DEFAULT_LIMIT;
  const requiredScopes = [GROUP_MESSAGE_SCOPE];
  const authorized = await authorize(input.context, requiredScopes, deps, input.assertCurrent);
  if (!authorized.ok) return authorized.result;

  const rawMessages: Record<string, unknown>[] = [];
  let pageToken: string | undefined;
  const visited = new Set<string>();
  const pageCap = Math.ceil(limit / PROVIDER_PAGE_SIZE);
  for (let page = 0; page < pageCap && rawMessages.length < limit; page += 1) {
    const params = new URLSearchParams({
      container_id_type: container.type,
      container_id: container.id,
      page_size: String(Math.min(PROVIDER_PAGE_SIZE, limit - rawMessages.length)),
      sort_type: 'ByCreateTimeDesc',
      with_sender_name: 'true',
      ...(pageToken ? { page_token: pageToken } : {}),
    });
    const data = await request({
      path: '/open-apis/im/v1/messages', params, operation: 'history', requiredScopes,
      context: input.context, reader: authorized.reader, deps, assertCurrent: input.assertCurrent,
    });
    if (!Array.isArray(data.items)) {
      throw new NativeGroupReadError('native_group_invalid_response', 'The history page omitted its items array; no messages were released.', { botFallback: false });
    }
    for (const value of data.items) {
      const raw = record(value);
      if (!raw) throw new NativeGroupReadError('native_group_invalid_response', 'The history page contained a malformed message; no messages were released.', { botFallback: false });
      assertMessageContainer(raw, input.context, container);
      rawMessages.push(raw);
    }
    if (rawMessages.length >= limit || data.has_more !== true) break;
    const next = nonEmptyString(data.page_token);
    if (!next || next.length > 2048 || next === pageToken || visited.has(next)) {
      throw new NativeGroupReadError('native_group_invalid_response', 'The history continuation token was missing or repeated; no messages were released.', { botFallback: false });
    }
    visited.add(next);
    pageToken = next;
  }

  const since = filters.since === undefined ? undefined : Date.parse(filters.since);
  const until = filters.until === undefined ? undefined : Date.parse(filters.until);
  const types = filters.types ?? [];
  const query = filters.query?.trim();
  const view = filters.view ?? 'full';
  const window = rawMessages.slice(0, limit).reverse().filter(raw => !isUnavailablePublicGroupMessage(raw));
  const candidates = window.filter(raw => {
    const time = Number(raw.create_time);
    const msgType = nonEmptyString(raw.msg_type) ?? 'text';
    return (since === undefined || Number.isFinite(time) && time >= since)
      && (until === undefined || Number.isFinite(time) && time < until)
      && (!types.length || types.some(type => (type === 'merge_forward_expanded' ? 'merge_forward' : type) === msgType));
  });
  const messages: Record<string, unknown>[] = [];
  const detailsDeferred: string[] = [];
  const detailFailures: string[] = [];
  for (const raw of candidates) {
    input.assertCurrent();
    const value = parseNativeMessage(raw);
    const deferred = value.msgType === 'merge_forward'
      || value.msgType === 'interactive' && (view === 'index' || filters.withCardJson === true || query !== undefined);
    const matches = !query || [value.parsed.content, value.parsed.senderId, value.parsed.senderName ?? '']
      .join('\n').toLowerCase().includes(query.toLowerCase());
    if (!matches && !deferred) continue;
    if (deferred) {
      detailsDeferred.push(value.messageId);
      if (view === 'full') detailFailures.push(value.messageId);
    }
    const queryMatch = !matches && deferred ? { queryMatch: 'deferred' as const } : {};
    if (view === 'index') {
      const chars = Array.from(value.parsed.content.replace(/\s+/g, ' ').trim());
      messages.push({
        messageId: value.messageId,
        chatId: input.context.chatId,
        rootId: value.parsed.rootId,
        ...(nonEmptyString(raw.thread_id) ? { threadId: nonEmptyString(raw.thread_id) } : {}),
        senderId: value.parsed.senderId,
        senderType: value.parsed.senderType,
        ...(value.parsed.senderName ? { senderName: value.parsed.senderName } : {}),
        msgType: value.msgType,
        createTime: value.parsed.createTime,
        preview: chars.slice(0, 240).join(''),
        previewTruncated: chars.length > 240,
        resourceCount: value.resources.length,
        resourceTypes: [...new Set(value.resources.map(resource => resource.type))],
        detailsDeferred: deferred,
        ...queryMatch,
      });
    } else {
      messages.push({
        ...messageIdentity(value),
        ...(value.resources.length ? { resources: value.resources } : {}),
        ...(deferred ? { detailError: detailError() } : {}),
        ...queryMatch,
      });
    }
  }
  input.assertCurrent();
  return success({
    sessionId: input.context.sessionId,
    chatId: input.context.chatId,
    scope,
    sessionScope,
    ...(scope === 'thread' ? { threadId: container.id } : {}),
    messages,
    total: messages.length,
    incomplete: detailFailures.length > 0,
    retrieval: {
      view,
      listedCount: window.length,
      metadataMatchedCount: candidates.length,
      returnedCount: messages.length,
      detailsDeferred,
      detailFailures,
      filters: {
        ...(query ? { query } : {}),
        types,
        ...(since !== undefined ? { since: new Date(since).toISOString() } : {}),
        ...(until !== undefined ? { until: new Date(until).toISOString() } : {}),
      },
      filterScope: 'fetched-window',
      requestedLimit: limit,
      countLimitReached: rawMessages.length >= limit,
    },
    rangeHint: 'Only the selected container inside the host-frozen native-group chat was read with the owner user token. Use botmux_quoted for an exact message; attachment download and full detail hydration are explicitly degraded.',
    hint: 'Use botmux_quoted with an exact om_ message id. Native-group reads never fall back to Bot APIs.',
  });
}

async function quotedMessage(
  messageId: string,
  rawMode: boolean,
  download: boolean,
  input: ExecutePersonalSubstituteNativeGroupReadInput,
  deps: ResolvedDeps,
  reader: AuthorizedReader,
): Promise<Record<string, unknown>> {
  const data = await request({
    path: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
    params: new URLSearchParams({ with_sender_name: 'true', card_msg_content_type: 'user_card_content' }),
    operation: 'quoted', requiredScopes: [GROUP_MESSAGE_SCOPE], context: input.context, reader, deps,
    assertCurrent: input.assertCurrent,
  });
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > MAX_QUOTED_DETAIL_ITEMS) {
    throw new NativeGroupReadError('native_group_invalid_response', 'The exact-message response had an invalid item count.', { messageId, botFallback: false });
  }
  const items = data.items.map(value => {
    const item = record(value);
    if (!item) throw new NativeGroupReadError('native_group_invalid_response', 'The exact-message response contained a malformed item.', { messageId, botFallback: false });
    assertMessageContainer(item, input.context, input.context.nativeGroup.threadId
      ? { type: 'thread', id: input.context.nativeGroup.threadId }
      : { type: 'chat', id: input.context.chatId });
    return item;
  });
  if (items[0]!.message_id !== messageId) {
    throw new NativeGroupReadError('native_group_boundary_violation', 'The exact-message response anchor differs from the requested message id; all content was withheld.', { messageId, botFallback: false });
  }
  if (isUnavailablePublicGroupMessage(items[0]!)) {
    throw new NativeGroupReadError(
      'native_group_message_unavailable',
      'The quoted message is deleted, recalled, or private and cannot be released. No Bot API fallback was attempted.',
      { messageId, botFallback: false },
    );
  }
  const value = parseNativeMessage(items[0]!);
  const result: Record<string, unknown> = {
    ...messageIdentity(value),
    resources: value.resources,
  };
  if (rawMode) {
    result.rawContent = value.rawContent;
    if (value.msgType === 'interactive') result.detailError = detailError();
  }
  if (value.msgType === 'merge_forward') result.detailError = detailError();
  if (value.resources.length) {
    if (download) {
      result.attachmentDownloadSkipped = true;
      result.attachmentError = {
        code: 'native_group_attachment_download_unsupported',
        message: ATTACHMENT_UNSUPPORTED_MESSAGE,
      };
    } else result.attachmentDownloadSkipped = true;
  }
  return result;
}

async function quoted(input: ExecutePersonalSubstituteNativeGroupReadInput, deps: ResolvedDeps): Promise<SubstituteSessionReadResult> {
  const args = checkedArguments(input.arguments, ['messageIds', 'download', 'raw']);
  const rawIds = typeof args.messageIds === 'string' ? [args.messageIds] : args.messageIds;
  if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 4
      || rawIds.some(id => typeof id !== 'string' || id.length > 256 || !/^om_[A-Za-z0-9_-]+$/.test(id))) {
    throw new NativeGroupReadError('invalid_arguments', 'messageIds must contain one to four valid om_ message ids.');
  }
  const messageIds = [...new Set(rawIds as string[])];
  const download = optionalBoolean(args, 'download') ?? false;
  const rawMode = optionalBoolean(args, 'raw') ?? false;
  const authorized = await authorize(input.context, [GROUP_MESSAGE_SCOPE], deps, input.assertCurrent);
  if (!authorized.ok) return authorized.result;
  const messages: Record<string, unknown>[] = [];
  const errors: { messageId: string; error: { code: string; message: string } }[] = [];
  for (const messageId of messageIds) {
    input.assertCurrent();
    try {
      messages.push(await quotedMessage(messageId, rawMode, download, input, deps, authorized.reader));
    } catch (error) {
      if (!(error instanceof NativeGroupReadError)) throw error;
      if (messageIds.length === 1) return failure(error.code, error.message, { messageId, ...error.extra });
      errors.push({ messageId, error: { code: error.code, message: error.message.slice(0, 1000) } });
    }
  }
  input.assertCurrent();
  if (messageIds.length === 1 && messages.length === 1) return success(messages[0]);
  return success({
    sessionId: input.context.sessionId,
    chatId: input.context.chatId,
    messages,
    errors,
    requestedCount: messageIds.length,
    total: messages.length,
    incomplete: errors.length > 0,
  }, errors.length > 0);
}

interface MemberCursor {
  version: 1;
  appId: string;
  chatId: string;
  ownerOpenId: string;
  providerToken: string;
}

function encodeMemberCursor(context: ExecutePersonalSubstituteNativeGroupReadInput['context'], providerToken: string): string {
  const cursor: MemberCursor = {
    version: 1,
    appId: context.larkAppId,
    chatId: context.chatId,
    ownerOpenId: context.nativeGroup.ownerOpenId,
    providerToken,
  };
  return `bng1.${Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')}`;
}

function decodeMemberCursor(raw: string, context: ExecutePersonalSubstituteNativeGroupReadInput['context']): string {
  if (!raw.startsWith('bng1.') || raw.length > 4096) {
    throw new NativeGroupReadError('invalid_arguments', 'Invalid native-group member page token.');
  }
  try {
    const cursor = record(JSON.parse(Buffer.from(raw.slice(5), 'base64url').toString('utf8')));
    if (cursor?.version !== 1 || cursor.appId !== context.larkAppId || cursor.chatId !== context.chatId
        || cursor.ownerOpenId !== context.nativeGroup.ownerOpenId
        || typeof cursor.providerToken !== 'string' || !cursor.providerToken || cursor.providerToken.length > 2048) {
      throw new Error('mismatch');
    }
    return cursor.providerToken;
  } catch {
    throw new NativeGroupReadError('invalid_arguments', 'The member page token does not belong to this frozen app/chat/owner.');
  }
}

function chatMetadata(data: Record<string, unknown>, chatId: string): Record<string, unknown> {
  if (data.chat_id !== undefined && data.chat_id !== chatId) {
    throw new NativeGroupReadError('native_group_boundary_violation', 'Chat metadata crossed the frozen chat boundary and was withheld.', { botFallback: false });
  }
  const rawMode = nonEmptyString(data.chat_mode)?.toLowerCase();
  const rawMessageType = nonEmptyString(data.group_message_type)?.toLowerCase();
  const chatMode = rawMode === 'p2p' ? 'p2p'
    : rawMode === 'topic' || rawMessageType === 'thread' ? 'topic'
      : rawMode === 'group' ? 'group' : undefined;
  if (!chatMode || typeof data.external !== 'boolean') {
    throw new NativeGroupReadError('native_group_invalid_response', 'Chat metadata omitted a recognized mode or external flag.', { botFallback: false });
  }
  const count = (value: unknown): number | undefined => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  };
  const userCount = count(data.user_count);
  const botCount = count(data.bot_count);
  return {
    name: nonEmptyString(data.name) ?? null,
    description: nonEmptyString(data.description) ?? null,
    chatMode,
    external: data.external,
    ...(userCount !== undefined ? { userCount } : {}),
    ...(botCount !== undefined ? { botCount } : {}),
  };
}

async function chatInfo(input: ExecutePersonalSubstituteNativeGroupReadInput, deps: ResolvedDeps): Promise<SubstituteSessionReadResult> {
  const args = checkedArguments(input.arguments, ['memberLimit', 'pageToken']);
  if (args.pageToken !== undefined && (typeof args.pageToken !== 'string' || !args.pageToken || args.pageToken.length > 4096)) {
    throw new NativeGroupReadError('invalid_arguments', 'pageToken must be a bounded opaque string.');
  }
  const memberLimit = boundedLimit(args.memberLimit, 'memberLimit') ?? DEFAULT_LIMIT;
  const providerToken = args.pageToken === undefined
    ? undefined
    : decodeMemberCursor(args.pageToken as string, input.context);
  const requiredScopes = [GROUP_MESSAGE_SCOPE, CHAT_READ_SCOPE];
  const authorized = await authorize(input.context, requiredScopes, deps, input.assertCurrent);
  if (!authorized.ok) return authorized.result;
  const encodedChatId = encodeURIComponent(input.context.chatId);
  const [metadataData, memberData] = await Promise.all([
    request({
      path: `/open-apis/im/v1/chats/${encodedChatId}`, operation: 'chat_metadata', requiredScopes,
      context: input.context, reader: authorized.reader, deps, assertCurrent: input.assertCurrent,
    }),
    request({
      path: `/open-apis/im/v1/chats/${encodedChatId}/members`,
      params: new URLSearchParams({
        member_id_type: 'open_id', page_size: String(memberLimit),
        ...(providerToken ? { page_token: providerToken } : {}),
      }),
      operation: 'chat_members', requiredScopes, context: input.context,
      reader: authorized.reader, deps, assertCurrent: input.assertCurrent,
    }),
  ]);
  if (!Array.isArray(memberData.items)) {
    throw new NativeGroupReadError('native_group_invalid_response', 'The member page omitted its items array.', { botFallback: false });
  }
  const members: { openId: string; name?: string }[] = [];
  for (const value of memberData.items) {
    const item = record(value);
    const openId = nonEmptyString(item?.member_id);
    if (!openId || openId.length > 256) continue;
    const name = nonEmptyString(item?.name);
    members.push({ openId, ...(name ? { name: name.slice(0, 1024) } : {}) });
  }
  let nextPageToken: string | undefined;
  if (memberData.has_more === true) {
    const next = nonEmptyString(memberData.page_token);
    if (!next || next.length > 2048 || next === providerToken) {
      throw new NativeGroupReadError('native_group_invalid_response', 'The member page returned an invalid continuation token.', { botFallback: false });
    }
    nextPageToken = encodeMemberCursor(input.context, next);
  }
  input.assertCurrent();
  return success({
    sessionId: input.context.sessionId,
    ...chatMetadata(metadataData, input.context.chatId),
    chatId: input.context.chatId,
    members,
    ...(nextPageToken ? { nextPageToken } : {}),
  });
}

/** Execute only direct, owner-user-token OpenAPI reads. Every anticipated
 * provider/authorization failure is a structured tool result; there is no Bot
 * client, host history relay, resource download, or implicit identity fallback. */
export async function executePersonalSubstituteNativeGroupRead(
  input: ExecutePersonalSubstituteNativeGroupReadInput,
  overrides: PersonalSubstituteNativeGroupReadDeps = {},
): Promise<SubstituteSessionReadResult> {
  const deps = resolveDeps(overrides);
  try {
    input.assertCurrent();
    validateContext(input.context);
    switch (input.tool) {
      case HOST_HISTORY_TOOL: return await history(input, deps);
      case HOST_QUOTED_TOOL: return await quoted(input, deps);
      case HOST_CHAT_INFO_TOOL: return await chatInfo(input, deps);
      default: return failure('invalid_arguments', 'Unknown native-group read tool.');
    }
  } catch (error) {
    if (error instanceof NativeGroupReadError) return failure(error.code, error.message, error.extra);
    return failure(
      'native_group_read_failed',
      'The native-group read could not be completed safely. No content was released and no Bot API fallback was attempted.',
      { botFallback: false },
    );
  }
}
