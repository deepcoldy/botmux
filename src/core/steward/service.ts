import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { loadBotConfigs, type BotConfig } from '../../bot-registry.js';
import { appendOwnerSendSignature, normalizeOwnerSendSignature } from '../owner-send-signature.js';
import {
  OWNER_PLATFORM_SEND_TOTAL_TIMEOUT_MS,
  checkOwnerPlatformTextRequest,
  requestOwnerPlatformGrant,
  sendOwnerTextViaPlatform,
  type OwnerPlatformSendDeps,
  type OwnerPlatformSendOutcome,
} from '../owner-platform-send.js';
import {
  readPlatformOwnerSessionMessages,
  readPlatformOwnerSessions,
  type StewardPlatformReadOptions,
} from '../../platform/steward-owner-read-client.js';
import {
  filterStewardSessions,
  normalizeStewardMessageLimit,
  projectStewardMessagesDocument,
  type StewardSessionSummary,
} from './session-read.js';

const SEND_TEXT_MAX_BYTES = 128 * 1024;
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,125}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const BOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STATUS_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export type StewardHostBot = Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport' | 'steward'>;

export interface StewardRequestContext {
  sessionId: string;
  chatId: string;
  /** Production routes always freeze this from the daemon-owned Session. Null
   * marks an ownerless/foreign-bot session and fails closed. */
  sessionOwner?: { openId?: string; unionId?: string } | null;
  /** Re-proves the exact live session/capability at an external-effect fence. */
  assertCurrent(): void;
  /** Request-owned cancellation propagated from the IPC client disconnect. */
  signal?: AbortSignal;
}

export class StewardRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'StewardRequestError';
  }
}

interface PlatformReader {
  sessions(
    filter: { machineId?: string; botAppId?: string; statuses?: readonly string[] },
    options?: StewardPlatformReadOptions,
  ): ReturnType<typeof readPlatformOwnerSessions>;
  messages(
    input: { machineId: string; sessionId: string; limit: number },
    options?: StewardPlatformReadOptions,
  ): ReturnType<typeof readPlatformOwnerSessionMessages>;
}

export interface StewardHostServiceDeps {
  bot(): StewardHostBot | undefined;
  owner(): { openId?: string; unionId?: string } | undefined;
  localMachineId(): string | undefined;
  listLocalSessions(): Promise<unknown[]>;
  /** Reads any same-machine target through its owning daemon's standard history API. */
  readLocalSessionMessages(sessionId: string, limit: number): Promise<{ status: number; body: unknown; botAppId?: string }>;
  platformCredentialsUrl(): string | null;
  platform?: PlatformReader;
  send?: typeof sendOwnerTextViaPlatform;
  sendOverrides?: Partial<OwnerPlatformSendDeps>;
  /** Fresh shared-config assertion at the final provider-write fence. */
  checkExpectedWorktreeBinding?(binding: StewardExpectedWorktreeBinding): boolean;
  /** Test seam for the hard provider timeout; production uses the shared default. */
  sendTimeoutMs?: number;
  /** Test seam for the whole send deadline; production stays below the CLI timeout. */
  sendTotalTimeoutMs?: number;
}

export interface StewardMention {
  name: string;
  openId?: string;
  unionId?: string;
  userId?: string;
  /** Exact display name resolved through the platform app's chat-bot list. */
  botName?: string;
}

export interface StewardExpectedWorktreeBinding {
  larkAppId: string;
  chatId: string;
  workingDir: string;
}

export interface StewardSendRequest {
  action: 'send-as-owner';
  text: string;
  chatId?: string;
  replyToMessageId?: string;
  replyInThread?: boolean;
  mentions: StewardMention[];
  clientRequestId: string;
  expectedBinding?: StewardExpectedWorktreeBinding;
}

export interface StewardSessionsRequest {
  action: 'sessions';
  allMachines?: boolean;
  machineId?: string;
  botAppId?: string;
  statuses?: string[];
  query?: string;
}

export interface StewardMessagesRequest {
  action: 'session-messages';
  targetSessionId: string;
  machineId?: string;
  limit: number;
}

function fail(code: string, status = 400, details: Record<string, unknown> = {}): never {
  throw new StewardRequestError(code, status, details);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function encodeMentionName(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function validUserId(value: string): boolean {
  return USER_ID_RE.test(value) && !value.startsWith('ou_') && !value.startsWith('on_') && !value.startsWith('cli_');
}

function parseSend(body: Record<string, unknown>): StewardSendRequest {
  const text = stringField(body.text);
  if (!text?.trim() || Buffer.byteLength(text, 'utf8') > SEND_TEXT_MAX_BYTES) fail('invalid_text');
  const chatId = body.chatId === undefined ? undefined : stringField(body.chatId);
  if (body.chatId !== undefined && (!chatId || !CHAT_ID_RE.test(chatId))) fail('invalid_chat_id');
  const replyToMessageId = body.replyToMessageId === undefined ? undefined : stringField(body.replyToMessageId);
  if (body.replyToMessageId !== undefined && (!replyToMessageId || !MESSAGE_ID_RE.test(replyToMessageId))) fail('invalid_reply_to');
  if (!chatId && !replyToMessageId) fail('chat_id_required');
  const replyInThread = body.replyInThread === true;
  if (body.replyInThread !== undefined && typeof body.replyInThread !== 'boolean') fail('invalid_thread_flag');
  if (replyInThread && !replyToMessageId) fail('thread_requires_reply_to');
  const clientRequestId = stringField(body.clientRequestId);
  if (!clientRequestId || clientRequestId.length > 256 || /[\r\n\0]/.test(clientRequestId)) fail('invalid_client_request_id');
  if (!Array.isArray(body.mentions) || body.mentions.length > 20) fail('invalid_mentions');
  const seen = new Set<string>();
  const mentions = body.mentions.map(raw => {
    const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const openId = stringField(rec.openId);
    const unionId = stringField(rec.unionId);
    const userId = stringField(rec.userId);
    const rawBotName = stringField(rec.botName);
    const botName = rawBotName?.trim();
    const name = stringField(rec.name)?.trim() ?? '';
    const identities = [openId, unionId, userId, rawBotName].filter((id): id is string => !!id);
    const id = identities[0] ?? '';
    // NUL keeps bot display names in a separate namespace from every human ID.
    const dedupeKey = rawBotName !== undefined ? `bot:\0${botName ?? ''}` : id;
    if (identities.length !== 1 || !name || name.length > 200 || /[\r\n\0]/.test(name) || seen.has(dedupeKey)
      || (rawBotName !== undefined && (!botName || botName.length > 200 || /[\r\n\0]/.test(rawBotName)))
      || (openId !== undefined && !OPEN_ID_RE.test(openId))
      || (unionId !== undefined && !UNION_ID_RE.test(unionId))
      || (userId !== undefined && !validUserId(userId))) {
      fail('invalid_mentions');
    }
    seen.add(dedupeKey);
    return {
      name,
      ...(openId ? { openId } : {}), ...(unionId ? { unionId } : {}), ...(userId ? { userId } : {}),
      ...(botName ? { botName } : {}),
    };
  });
  if (replyToMessageId && mentions.some(mention => mention.botName !== undefined)) {
    fail('bot_mention_reply_unsupported');
  }
  let expectedBinding: StewardExpectedWorktreeBinding | undefined;
  if (body.expectedBinding !== undefined) {
    const rec = body.expectedBinding && typeof body.expectedBinding === 'object' && !Array.isArray(body.expectedBinding)
      ? body.expectedBinding as Record<string, unknown> : {};
    const larkAppId = stringField(rec.larkAppId);
    const workingDir = stringField(rec.workingDir);
    if (!chatId || replyToMessageId || !larkAppId || !larkAppId.startsWith('cli_') || !BOT_ID_RE.test(larkAppId)
      || !workingDir || workingDir.length > 4096 || /[\r\n\0]/.test(workingDir) || !isAbsolute(workingDir)) {
      fail('invalid_expected_binding');
    }
    expectedBinding = { larkAppId, chatId, workingDir: resolve(workingDir) };
  }
  return {
    action: 'send-as-owner', text, ...(chatId ? { chatId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}), replyInThread, mentions, clientRequestId,
    ...(expectedBinding ? { expectedBinding } : {}),
  };
}

function parseOwnerSendPreflight(body: Record<string, unknown>): StewardSendRequest {
  // A synthetic target/key lets the real text, mention and signature validators
  // run without reserving a replay key or touching any chat.
  return parseSend({
    action: 'send-as-owner', text: body.text, mentions: body.mentions,
    chatId: 'oc_preflight', clientRequestId: 'preflight',
  });
}

function parseMachine(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '' || value === 'local') return undefined;
  if (typeof value !== 'string' || !MACHINE_ID_RE.test(value)) fail('invalid_machine_id');
  return value;
}

function parseSessions(body: Record<string, unknown>): StewardSessionsRequest {
  if (body.allMachines !== undefined && typeof body.allMachines !== 'boolean') fail('invalid_all_machines');
  if (body.allMachines === true && body.machineId !== undefined) fail('machine_filter_conflict');
  const botAppId = body.botAppId === undefined ? undefined : stringField(body.botAppId);
  if (body.botAppId !== undefined && (!botAppId || !BOT_ID_RE.test(botAppId))) fail('invalid_bot');
  if (body.statuses !== undefined && (!Array.isArray(body.statuses)
    || body.statuses.some(status => typeof status !== 'string' || !STATUS_RE.test(status)))) fail('invalid_status');
  if (body.query !== undefined && body.q !== undefined) fail('invalid_query');
  const rawQuery = body.query ?? body.q;
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : undefined;
  if (rawQuery !== undefined && (!query || query.length > 200)) fail('invalid_query');
  return {
    action: 'sessions', allMachines: body.allMachines === true,
    ...(body.machineId !== undefined ? { machineId: parseMachine(body.machineId) } : {}),
    ...(botAppId ? { botAppId } : {}),
    ...(Array.isArray(body.statuses) ? { statuses: [...new Set(body.statuses as string[])] } : {}),
    ...(query ? { query } : {}),
  };
}

function parseMessages(body: Record<string, unknown>): StewardMessagesRequest {
  const targetSessionId = stringField(body.targetSessionId);
  if (!targetSessionId || targetSessionId.length > 256 || /[\r\n\0/]/.test(targetSessionId)) fail('invalid_session_id');
  const limit = normalizeStewardMessageLimit(body.limit);
  if (limit === undefined) fail('invalid_limit');
  return {
    action: 'session-messages', targetSessionId, limit,
    ...(body.machineId !== undefined ? { machineId: parseMachine(body.machineId) } : {}),
  };
}

function sendFailure(outcome: Extract<OwnerPlatformSendOutcome, { ok: false }>, credentialsUrl: string | null): never {
  const code = outcome.code === 'platform_not_deployed' ? 'platform_send_as_user_unsupported' : outcome.code;
  const status = code === 'text_too_large' ? 413
    : code === 'owner_not_authorized' || code === 'owner_not_teammate' || code === 'steward_session_required' ? 403
      : code === 'platform_send_as_user_unsupported' ? 501
        : code === 'platform_unbound' || code === 'credential_grant_unavailable' ? 503
          : code === 'mention_bot_lookup_failed' || code === 'steward_send_timeout' ? 502
            : code === 'chat_id_required' ? 400
              : outcome.providerAttempted ? 502 : 409;
  const authorizeUrl = outcome.authorizeUrl ?? (code === 'owner_not_authorized' ? credentialsUrl ?? undefined : undefined);
  throw new StewardRequestError(code, status, {
    providerAttempted: outcome.providerAttempted,
    ...(outcome.providerAttempted ? { outcomeUnknown: true, retryHint: 'reuse_client_request_id' } : {}),
    ...(authorizeUrl ? { authorizeUrl } : {}),
  });
}

function platformFailure(code: string, status?: number): never {
  const httpStatus = code === 'session_not_found' || code === 'machine_not_found' ? 404
    : code === 'platform_forbidden' ? 403
      : code === 'platform_endpoint_unsupported' ? 501
        : code === 'platform_invalid_response' || code === 'platform_response_too_large' ? 502 : 503;
  fail(code, httpStatus, { ...(status !== undefined ? { platformStatus: status } : {}) });
}

export function freshExpectedWorktreeBindingMatches(binding: StewardExpectedWorktreeBinding): boolean {
  try {
    const bot = loadBotConfigs().find(cfg => cfg.larkAppId === binding.larkAppId);
    const current = bot?.oncallChats?.find(row => row.chatId === binding.chatId);
    return !!current && resolve(current.workingDir) === resolve(binding.workingDir);
  } catch {
    return false;
  }
}

export class StewardHostService {
  private readonly platform: PlatformReader;
  private readonly send: typeof sendOwnerTextViaPlatform;
  /** Bounded process-local replay/conflict fence; the provider uuid remains the
   * durable dedupe key across daemon restarts. */
  private readonly sendRequests = new Map<string, { fingerprint: string; messageId?: string }>();

  constructor(private readonly deps: StewardHostServiceDeps) {
    this.platform = deps.platform ?? { sessions: readPlatformOwnerSessions, messages: readPlatformOwnerSessionMessages };
    this.send = deps.send ?? sendOwnerTextViaPlatform;
  }

  private authority(ctx: StewardRequestContext): { bot: StewardHostBot; chatId: string } {
    const bot = this.deps.bot();
    const chatId = bot?.steward?.enabled === true ? bot.steward.chatId : undefined;
    if (!bot || !chatId || ctx.chatId !== chatId) fail('steward_session_required', 403);
    if (ctx.sessionOwner === null) {
      fail('owner_identity_unavailable', 403, { reason: 'session_owner_unavailable' });
    }
    if (ctx.sessionOwner) {
      const currentOwner = this.deps.owner();
      if (!currentOwner) fail('owner_identity_unavailable', 403);
      const comparisons: boolean[] = [];
      if (ctx.sessionOwner.openId && currentOwner.openId) comparisons.push(ctx.sessionOwner.openId === currentOwner.openId);
      if (ctx.sessionOwner.unionId && currentOwner.unionId) comparisons.push(ctx.sessionOwner.unionId === currentOwner.unionId);
      if (!comparisons.length || comparisons.some(matches => !matches)) fail('session_owner_mismatch', 403);
    }
    return { bot, chatId };
  }

  async handle(body: Record<string, unknown>, ctx: StewardRequestContext): Promise<Record<string, unknown>> {
    this.authority(ctx);
    ctx.assertCurrent();
    switch (body.action) {
      case 'send-as-owner': return this.sendAsOwner(parseSend(body), ctx);
      case 'check-send-as-owner': return this.checkSendAsOwner(parseOwnerSendPreflight(body), ctx);
      case 'sessions': return this.sessions(parseSessions(body));
      case 'session-messages': return this.messages(parseMessages(body));
      default: return fail('unknown_steward_action', 400);
    }
  }

  private readSessionOwner(ctx: StewardRequestContext): { openId?: string; unionId?: string } | null | undefined {
    return ctx.sessionOwner === undefined ? this.deps.owner() : ctx.sessionOwner;
  }

  private prepareSend(request: StewardSendRequest, ctx: StewardRequestContext) {
    const { bot } = this.authority(ctx);
    const owner = this.readSessionOwner(ctx);
    if (!owner) fail('owner_identity_unavailable', 403);
    const signature = normalizeOwnerSendSignature(bot.steward?.ownerSendSignature ?? '');
    const mentionText = request.mentions
      .map(mention => {
        const identity = mention.botName !== undefined
          ? `bot:\0${mention.botName}`
          : mention.openId ?? mention.unionId ?? mention.userId;
        return `<at user_id="${identity}">${encodeMentionName(mention.name)}</at>`;
      })
      .join(' ');
    const safeBody = request.text.replace(/<at\b/gi, '&lt;at').replace(/<\/at\s*>/gi, '&lt;/at&gt;');
    // Keep the legacy canonical text for size/conflict checks. The actual send
    // passes structured mentions/signature separately so rich-post rendering
    // cannot duplicate either of them.
    const canonicalText = appendOwnerSendSignature(`${mentionText ? `${mentionText} ` : ''}${safeBody}`, signature);
    if (Buffer.byteLength(canonicalText, 'utf8') > SEND_TEXT_MAX_BYTES) fail('text_too_large', 413);
    const requestSize = checkOwnerPlatformTextRequest({
      target: {
        chatId: request.chatId ?? '',
        ...(request.replyToMessageId ? { replyToMessageId: request.replyToMessageId } : {}),
        replyInThread: request.replyInThread,
      },
      text: safeBody,
      ownerSendSignature: signature,
      mentions: request.mentions,
      clientRequestId: request.clientRequestId,
    });
    if (!requestSize.ok) fail(requestSize.code, requestSize.code === 'text_too_large' ? 413 : 400);
    return { bot, owner, signature, mentionText, safeBody, canonicalText };
  }

  private async checkSendAsOwner(request: StewardSendRequest, ctx: StewardRequestContext): Promise<Record<string, unknown>> {
    const { bot, owner } = this.prepareSend(request, ctx);
    const ownerSnapshot = JSON.stringify(owner);
    const assertAuthority = (): void => {
      ctx.assertCurrent();
      this.authority(ctx);
      if (ownerSnapshot !== JSON.stringify(this.readSessionOwner(ctx))) {
        throw Object.assign(new Error('steward_authority_changed'), { code: 'steward_authority_changed' });
      }
    };
    // Request the exact scopes (including bot-roster read for a bot mention)
    // before the caller creates a group/worktree. No provider message is sent.
    const granted = await requestOwnerPlatformGrant({
      bot, owner, sessionId: ctx.sessionId, mentions: request.mentions,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      beforeGrant: assertAuthority,
    }, this.deps.sendOverrides);
    if (!granted.ok) return sendFailure(granted, this.deps.platformCredentialsUrl());
    assertAuthority();
    return { authorized: true, ownerUnionId: granted.grant.unionId };
  }

  private async sendAsOwner(request: StewardSendRequest, ctx: StewardRequestContext): Promise<Record<string, unknown>> {
    const { bot, owner, signature, safeBody, canonicalText } = this.prepareSend(request, ctx);
    const readOwner = (): { openId?: string; unionId?: string } | null | undefined => this.readSessionOwner(ctx);
    const snapshot = JSON.stringify([bot.larkAppId, owner?.openId ?? '', owner?.unionId ?? '', signature]);
    const requestKey = `${ctx.sessionId}\0${request.clientRequestId}`;
    const fingerprint = createHash('sha256').update(JSON.stringify({
      bot: bot.larkAppId, owner, target: [request.chatId ?? '', request.replyToMessageId ?? '', request.replyInThread],
      text: canonicalText,
      // Rendered canonical text is for byte accounting, not identity: bot names
      // may contain markup characters. Hash the normalized structure and order.
      mentions: request.mentions,
      expectedBinding: request.expectedBinding ?? null,
    })).digest('hex');
    const previous = this.sendRequests.get(requestKey);
    if (previous && previous.fingerprint !== fingerprint) fail('client_request_id_reused', 409);
    if (previous?.messageId) {
      return {
        messageId: previous.messageId, clientRequestId: request.clientRequestId, replayed: true,
        ...(request.chatId ? { chatId: request.chatId } : {}),
        ...(request.replyToMessageId ? { replyToMessageId: request.replyToMessageId } : {}),
        ...(request.replyInThread ? { thread: true } : {}),
      };
    }
    const assertExpectedBinding = (): void => {
      if (!request.expectedBinding) return;
      let matches = false;
      try {
        matches = (this.deps.checkExpectedWorktreeBinding ?? freshExpectedWorktreeBindingMatches)(request.expectedBinding);
      } catch { matches = false; }
      if (!matches) throw Object.assign(new Error('worktree_binding_changed'), { code: 'worktree_binding_changed' });
    };
    const assertAuthority = (): void => {
      if (ctx.signal?.aborted) {
        throw Object.assign(new Error('steward_request_cancelled'), { code: 'steward_request_cancelled' });
      }
      ctx.assertCurrent();
      const current = this.authority(ctx);
      const currentOwner = readOwner();
      const currentSignature = normalizeOwnerSendSignature(current.bot.steward?.ownerSendSignature ?? '');
      if (snapshot !== JSON.stringify([
        current.bot.larkAppId, currentOwner?.openId ?? '', currentOwner?.unionId ?? '', currentSignature,
      ])) {
        throw Object.assign(new Error('steward_authority_changed'), { code: 'steward_authority_changed' });
      }
      assertExpectedBinding();
    };
    assertAuthority();
    if (!previous) {
      this.sendRequests.set(requestKey, { fingerprint });
      while (this.sendRequests.size > 512) {
        const oldest = this.sendRequests.keys().next().value;
        if (oldest === undefined) break;
        this.sendRequests.delete(oldest);
      }
    }
    const providerRequestId = JSON.stringify([
      'steward-send-as-owner-v1', bot.larkAppId, ctx.sessionId, owner.unionId ?? owner.openId ?? '', request.clientRequestId,
    ]);
    const totalTimeoutMs = this.deps.sendTotalTimeoutMs
      ?? (ctx.signal || request.mentions.some(mention => mention.botName !== undefined)
        ? OWNER_PLATFORM_SEND_TOTAL_TIMEOUT_MS : undefined);
    const outcome = await this.send({
      bot,
      owner,
      sessionId: ctx.sessionId,
      target: {
        chatId: request.chatId ?? '',
        ...(request.replyToMessageId ? { replyToMessageId: request.replyToMessageId } : {}),
        replyInThread: request.replyInThread,
      },
      text: safeBody,
      ownerSendSignature: signature,
      mentions: request.mentions,
      clientRequestId: providerRequestId,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(this.deps.sendTimeoutMs !== undefined ? { timeoutMs: this.deps.sendTimeoutMs } : {}),
      ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
      beforeGrant: assertAuthority,
      beforeSend: assertAuthority,
    }, this.deps.sendOverrides);
    if (!outcome.ok) return sendFailure(outcome, this.deps.platformCredentialsUrl());
    this.sendRequests.set(requestKey, { fingerprint, messageId: outcome.messageId });
    return {
      messageId: outcome.messageId,
      clientRequestId: request.clientRequestId,
      ...(request.chatId ? { chatId: request.chatId } : {}),
      ...(request.replyToMessageId ? { replyToMessageId: request.replyToMessageId } : {}),
      ...(request.replyInThread ? { thread: true } : {}),
    };
  }

  private localRows(rows: unknown[], machineId: string | undefined): unknown[] {
    if (!machineId) return rows;
    return rows.map(row => row && typeof row === 'object' && !Array.isArray(row)
      ? { ...row as Record<string, unknown>, machineId }
      : row);
  }

  private async localSessions(request: StewardSessionsRequest): Promise<Record<string, unknown>> {
    const machineId = this.deps.localMachineId();
    const sessions = filterStewardSessions(this.localRows(await this.deps.listLocalSessions(), machineId), {
      ...(request.botAppId ? { botAppId: request.botAppId } : {}),
      ...(request.statuses?.length ? { statuses: new Set(request.statuses) } : {}),
      ...(request.query ? { query: request.query } : {}),
    });
    return { ok: true, scope: 'local', ...(machineId ? { machineId } : {}), sessions, total: sessions.length };
  }

  private async sessions(request: StewardSessionsRequest): Promise<Record<string, unknown>> {
    const localMachineId = this.deps.localMachineId();
    const remoteRequested = request.allMachines === true || (!!request.machineId && request.machineId !== localMachineId);
    if (!remoteRequested) return this.localSessions(request);
    const result = await this.platform.sessions({
      ...(request.machineId && request.machineId !== localMachineId ? { machineId: request.machineId } : {}),
      ...(request.botAppId ? { botAppId: request.botAppId } : {}),
      ...(request.statuses?.length ? { statuses: request.statuses } : {}),
      ...(request.query ? { query: request.query } : {}),
    });
    if (!result.ok) {
      // An older platform cannot fulfil the aggregate promise. Only the explicit
      // all-machines form degrades to a clearly marked local-only response; a
      // selected remote machine never receives a misleading local substitute.
      if (request.allMachines && (result.code === 'platform_endpoint_unsupported' || result.code === 'platform_unbound')) {
        const local = await this.localSessions({ ...request, allMachines: false });
        return { ...local, scope: 'all-machines', partial: true, degraded: result.code };
      }
      return platformFailure(result.code, 'status' in result ? result.status : undefined);
    }
    const rows: unknown[] = [];
    const machines = result.value.machines.map(machine => ({
      machineId: machine.machineId,
      ...(machine.machineName ? { machineName: machine.machineName } : {}),
      online: machine.online,
      ...(machine.error ? { error: machine.error } : {}),
      sessionCount: machine.sessions.length,
    }));
    for (const machine of result.value.machines) {
      for (const row of machine.sessions) {
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          rows.push({ ...row as Record<string, unknown>, machineId: machine.machineId,
            ...(machine.machineName ? { machineName: machine.machineName } : {}) });
        }
      }
    }
    const sessions: StewardSessionSummary[] = filterStewardSessions(rows, {
      ...(request.botAppId ? { botAppId: request.botAppId } : {}),
      ...(request.statuses?.length ? { statuses: new Set(request.statuses) } : {}),
      ...(request.query ? { query: request.query } : {}),
    });
    return {
      ok: true, scope: request.allMachines ? 'all-machines' : 'machine',
      ...(request.machineId ? { machineId: request.machineId } : {}),
      machines, sessions, total: sessions.length,
      ...(machines.some(machine => machine.error) ? { partial: true } : {}),
    };
  }

  private async messages(request: StewardMessagesRequest): Promise<Record<string, unknown>> {
    const localMachineId = this.deps.localMachineId();
    if (!request.machineId || request.machineId === localMachineId) {
      const result = await this.deps.readLocalSessionMessages(request.targetSessionId, request.limit);
      if (result.status !== 200 || !result.body || typeof result.body !== 'object') {
        const body = result.body && typeof result.body === 'object' && !Array.isArray(result.body)
          ? result.body as Record<string, unknown> : {};
        const code = typeof body.error === 'string' && /^[a-z][a-z0-9_:-]{0,127}$/.test(body.error)
          ? body.error : 'history_unavailable';
        fail(code, result.status === 404 ? 404 : code === 'daemon_offline' ? 503 : result.status >= 500 ? 502 : result.status);
      }
      return projectStewardMessagesDocument(result.body, {
        sessionId: request.targetSessionId, limit: request.limit,
        ...(result.botAppId ? { botAppId: result.botAppId } : {}),
        ...(localMachineId ? { machineId: localMachineId } : {}),
      });
    }
    const result = await this.platform.messages({
      machineId: request.machineId, sessionId: request.targetSessionId, limit: request.limit,
    });
    if (!result.ok) return platformFailure(result.code, 'status' in result ? result.status : undefined);
    return projectStewardMessagesDocument(result.value, {
      sessionId: request.targetSessionId, machineId: request.machineId, limit: request.limit,
      ...(typeof result.value.botAppId === 'string' ? { botAppId: result.value.botAppId } : {}),
    });
  }
}
