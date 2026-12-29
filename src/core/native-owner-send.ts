/**
 * Native session-history owner-send workflow:
 * 1. Read-only session context & verified group target-Bot discovery
 * 2. Server-bound Preview (zero side effects; freezes owner, channel, target, body)
 * 3. Live-reverified Confirmed Send (anti-replay, anti-double-click, anti-switch/revoke/hijack)
 * 4. Same-machine consumption ACK observation (never conflating Feishu messageId with Bot acceptance)
 *
 * Works purely with Botmux + Feishu OpenAPI (private Bot user_access_token first,
 * central platform channel compatible fallback). Zero dependency on Persona,
 * OpenLark/olk, LarkX, imUserBridge plugins, or private-chat polling.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Session } from '../types.js';
import type { BotConfig } from '../bot-registry.js';
import { larkTransportEnabled, isSchedulePrivateSessionChatId } from './types.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { getUserTokenEpoch } from '../utils/user-token.js';
import { sendOwnerTextViaPrivateBot, type OwnerBotUserDeps } from './owner-bot-user-send.js';
import { sendOwnerTextViaPlatform, type OwnerPlatformSendDeps } from './owner-platform-send.js';
import {
  sameAckOwnerIdentity,
  type AckOwnerIdentity,
  type MessageAckView,
} from './steward/message-ack.js';
import type {
  StewardAckProbe,
  StewardAckResult,
  StewardLocalDaemon,
} from './steward/service.js';
import { notePersonalSubstituteOwnerMessageAliases } from '../services/personal-substitute-state-store.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import {
  NativeOwnerSendProbeCoordinator,
  type NativeOwnerProbeIdentity,
  type NativeOwnerSendProbeBot,
  type NativeOwnerSendProbeDeps,
  type NativeOwnerSendProbeSnapshot,
} from './native-owner-send-probe.js';

export type NativeOwnerSendMode = 'reply_origin_topic' | 'dispatch_group_bot';
export type NativeOwnerSendChannel = 'private-bot' | 'platform';

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const CONFIRMATION_TOKEN_RE = /^[a-f0-9]{64}$/;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const PAYLOAD_DIGEST_RE = /^[a-f0-9]{64}$/;
const MAX_DRAFT_BYTES = 64 * 1024;
const BOT_LIST_MAX_PAGES = 20;
const CONFIRMATION_TTL_MS = 2 * 60_000;
const MAX_CONFIRMATIONS = 256;
const ACK_DEFAULT_TIMEOUT_MS = 4_000;
const ACK_MAX_TIMEOUT_MS = 10_000;
const ACK_BUFFERED_RECHECK_MS = 1_500;
const ACK_POLL_INTERVAL_MS = 250;

/**
 * Target/identity fields that are strictly server-authoritative. A client
 * submitting any of these is rejected with 400 fail-closed.
 */
export const NATIVE_OWNER_SEND_FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'chatId',
  'rootMessageId',
  'scope',
  'chatType',
  'chatMode',
  'appId',
  'larkAppId',
  'openId',
  'ownerOpenId',
  'unionId',
  'ownerUnionId',
  'channel',
  'signature',
  'ownerSendSignature',
  'sessionId',
]);

export interface VerifiedGroupTargetBot {
  /** Verified receiver-scoped `ou_` open_id returned by Feishu `/members/bots` in this exact chat. */
  targetBotId: string;
  displayName: string;
  verifiedInChat: true;
  /** True when multiple bots in this chat share the exact same display name. */
  nameAmbiguous: boolean;
  /** Matched same-owner local daemon appId when uniquely identifiable on this machine. */
  localBotAppId?: string;
  sameMachineAckSupported: boolean;
}

export interface NativeOwnerSendSessionCapabilities {
  replyOriginTopic: {
    supported: boolean;
    reason?: string;
  };
  dispatchGroupBot: {
    supported: boolean;
    reason?: string;
  };
}

export interface NativeOwnerSendSessionContext {
  sessionId: string;
  appId: string;
  botName?: string;
  chatId?: string;
  chatName?: string;
  chatType?: 'group' | 'p2p';
  chatMode: 'group' | 'topic' | 'p2p' | 'unknown';
  scope: 'thread' | 'chat';
  rootMessageId?: string;
  isSessionGroup: boolean;
  capabilities: NativeOwnerSendSessionCapabilities;
  targetBots: VerifiedGroupTargetBot[];
  targetBotsError?: string;
  probe: NativeOwnerSendProbeSnapshot;
}

export interface NativeOwnerSendPreview {
  confirmationToken: string;
  clientRequestId: string;
  payloadDigest: string;
  expiresAt: number;
  sessionId: string;
  appId: string;
  channel: NativeOwnerSendChannel;
  mode: NativeOwnerSendMode;
  sender: {
    openId: string;
    unionId?: string;
    name?: string;
  };
  target: {
    chatId: string;
    chatName?: string;
    chatMode: 'group' | 'topic';
    deliveryScope: 'thread' | 'chat_top_level';
    originRootMessageId?: string;
    targetBot?: {
      targetBotId: string;
      displayName: string;
      localBotAppId?: string;
      sameMachineAckSupported: boolean;
    };
  };
  sourceMessageId?: string;
  bodyText: string;
  explicitMentionText?: string;
}

export interface NativeOwnerSendConfirmResult {
  sent: true;
  replayed: boolean;
  messageId: string;
  channel: NativeOwnerSendChannel;
  mode: NativeOwnerSendMode;
  clientRequestId: string;
  chatId: string;
  originRootMessageId?: string;
  targetBot?: {
    targetBotId: string;
    displayName: string;
    localBotAppId?: string;
  };
  ack: StewardAckResult | null;
}

export class NativeOwnerSendError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'NativeOwnerSendError';
  }
}

export type NativeOwnerSendBotConfig = NativeOwnerSendProbeBot & Pick<BotConfig, 'name'>;

export interface ChatBotRosterPage {
  items: Array<{ botId: string; botName: string }>;
  hasMore: boolean;
  pageToken?: string;
}

export interface NativeOwnerSendServiceDeps {
  readBot(): NativeOwnerSendBotConfig | undefined;
  readBotName?(): string | undefined;
  readBotOpenId?(): string | undefined;
  readOwner(): NativeOwnerProbeIdentity;
  findSession(sessionId: string): Session | undefined;
  isSessionGroup?(chatId: string): boolean;
  resolveChatMode(chatId: string, signal?: AbortSignal): Promise<'group' | 'topic' | 'p2p' | 'unknown'>;
  resolveChatName?(chatId: string, signal?: AbortSignal): Promise<string | undefined>;
  fetchChatBotRosterPage(
    chatId: string,
    pageToken?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; page: ChatBotRosterPage } | { ok: false; reason: string }>;
  probeCoordinator?: NativeOwnerSendProbeCoordinator;
  probeDeps?: NativeOwnerSendProbeDeps;
  readUserTokenEpoch?: (appId: string, openId?: string) => number;
  sendPrivateBot?: typeof sendOwnerTextViaPrivateBot;
  privateBotDeps?: OwnerBotUserDeps;
  sendPlatform?: typeof sendOwnerTextViaPlatform;
  platformDeps?: Partial<OwnerPlatformSendDeps>;
  noteOwnerMessageAliases?: typeof notePersonalSubstituteOwnerMessageAliases;
  listLocalDaemons?: () => Promise<StewardLocalDaemon[]>;
  readDaemonOwner?: (botAppId: string) => AckOwnerIdentity | undefined;
  queryDaemonAck?: (
    daemon: StewardLocalDaemon,
    messageId: string,
    ownerClaim: AckOwnerIdentity,
  ) => Promise<StewardAckProbe>;
  ackSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  ackTimeoutMs?: number;
  now?: () => number;
}

interface StoredConfirmation {
  confirmationToken: string;
  clientRequestId: string;
  payloadDigest: string;
  createdAt: number;
  expiresAt: number;
  state: 'pending' | 'in_flight' | 'succeeded' | 'uncertain';
  appId: string;
  sessionId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  ownerName?: string;
  authEpoch: number;
  channel: NativeOwnerSendChannel;
  mode: NativeOwnerSendMode;
  chatId: string;
  chatName?: string;
  chatMode: 'group' | 'topic';
  originRootMessageId?: string;
  sourceMessageId?: string;
  targetBot?: {
    targetBotId: string;
    displayName: string;
    localBotAppId?: string;
    sameMachineAckSupported: boolean;
  };
  safeBodyText: string;
  messageId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** Neutralize raw `<at ...>` / `</at>` tags in user text so only server-verified mentions become real @mentions. */
export function neutralizeNativeOwnerSendText(rawText: string): string {
  return rawText.replace(/<at\b/gi, '&lt;at').replace(/<\/at\s*>/gi, '&lt;/at&gt;');
}

function assertNoForbiddenFields(raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (NATIVE_OWNER_SEND_FORBIDDEN_FIELDS.has(key) && raw[key] !== undefined) {
      throw new NativeOwnerSendError('forbidden_target_override', 400);
    }
  }
}

export function parseNativeOwnerSendPreviewBody(raw: unknown): {
  mode: NativeOwnerSendMode;
  text: string;
  sourceMessageId?: string;
  targetBotId?: string;
  targetBotName?: string;
} {
  if (!isPlainObject(raw)) {
    throw new NativeOwnerSendError('invalid_body', 400);
  }
  assertNoForbiddenFields(raw);
  const allowedKeys = new Set(['mode', 'text', 'sourceMessageId', 'targetBotId', 'targetBotName']);
  if (Object.keys(raw).some(key => !allowedKeys.has(key))) {
    throw new NativeOwnerSendError('invalid_body', 400);
  }
  const mode = raw.mode;
  if (mode !== 'reply_origin_topic' && mode !== 'dispatch_group_bot') {
    throw new NativeOwnerSendError('invalid_mode', 400);
  }
  if (typeof raw.text !== 'string') {
    throw new NativeOwnerSendError('empty_text', 400);
  }
  if (raw.text.includes('\u0000')) {
    throw new NativeOwnerSendError('invalid_text', 400);
  }
  const trimmed = raw.text.trim();
  if (!trimmed) {
    throw new NativeOwnerSendError('empty_text', 400);
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_DRAFT_BYTES) {
    throw new NativeOwnerSendError('text_too_large', 413);
  }
  let sourceMessageId: string | undefined;
  if (raw.sourceMessageId !== undefined) {
    if (typeof raw.sourceMessageId !== 'string' || !MESSAGE_ID_RE.test(raw.sourceMessageId.trim())) {
      throw new NativeOwnerSendError('invalid_source_message_id', 400);
    }
    sourceMessageId = raw.sourceMessageId.trim();
  }
  let targetBotId: string | undefined;
  let targetBotName: string | undefined;
  if (raw.targetBotId !== undefined) {
    if (typeof raw.targetBotId !== 'string' || !isUsableOpenId(raw.targetBotId.trim())) {
      throw new NativeOwnerSendError('invalid_target_bot', 400);
    }
    targetBotId = raw.targetBotId.trim();
  }
  if (raw.targetBotName !== undefined) {
    const cleanName = nonEmptyString(raw.targetBotName);
    if (!cleanName || cleanName.length > 200 || /[\r\n\0]/.test(raw.targetBotName as string)) {
      throw new NativeOwnerSendError('invalid_target_bot', 400);
    }
    targetBotName = cleanName;
  }
  if (mode === 'reply_origin_topic' && (targetBotId !== undefined || targetBotName !== undefined)) {
    throw new NativeOwnerSendError('bot_mention_reply_unsupported', 400);
  }
  if (mode === 'dispatch_group_bot' && !targetBotId) {
    throw new NativeOwnerSendError('target_bot_required', 400);
  }
  return {
    mode,
    text: trimmed,
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(targetBotId ? { targetBotId } : {}),
    ...(targetBotName ? { targetBotName } : {}),
  };
}

export function parseNativeOwnerSendConfirmBody(raw: unknown): {
  confirmationToken: string;
  clientRequestId: string;
  payloadDigest: string;
} {
  if (!isPlainObject(raw)) {
    throw new NativeOwnerSendError('invalid_body', 400);
  }
  assertNoForbiddenFields(raw);
  const allowedKeys = new Set(['confirmationToken', 'clientRequestId', 'payloadDigest']);
  if (Object.keys(raw).some(key => !allowedKeys.has(key))) {
    throw new NativeOwnerSendError('invalid_body', 400);
  }
  const confirmationToken = typeof raw.confirmationToken === 'string' ? raw.confirmationToken.trim() : '';
  const clientRequestId = typeof raw.clientRequestId === 'string' ? raw.clientRequestId.trim() : '';
  const payloadDigest = typeof raw.payloadDigest === 'string' ? raw.payloadDigest.trim() : '';
  if (!CONFIRMATION_TOKEN_RE.test(confirmationToken)) {
    throw new NativeOwnerSendError('invalid_confirmation_token', 400);
  }
  if (!CLIENT_REQUEST_ID_RE.test(clientRequestId)) {
    throw new NativeOwnerSendError('invalid_client_request_id', 400);
  }
  if (!PAYLOAD_DIGEST_RE.test(payloadDigest)) {
    throw new NativeOwnerSendError('invalid_payload_digest', 400);
  }
  return { confirmationToken, clientRequestId, payloadDigest };
}

function computePayloadDigest(input: {
  appId: string;
  sessionId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  authEpoch: number;
  channel: NativeOwnerSendChannel;
  mode: NativeOwnerSendMode;
  chatId: string;
  originRootMessageId?: string;
  targetBotId?: string;
  targetBotName?: string;
  safeBodyText: string;
}): string {
  return createHash('sha256').update(JSON.stringify([
    'native-owner-send-v1',
    input.appId,
    input.sessionId,
    input.ownerOpenId,
    input.ownerUnionId ?? '',
    input.authEpoch,
    input.channel,
    input.mode,
    input.chatId,
    input.originRootMessageId ?? '',
    input.targetBotId ?? '',
    input.targetBotName ?? '',
    input.safeBodyText,
  ])).digest('hex');
}

function sessionScopeAndRoot(session: Session): { scope: 'thread' | 'chat'; rootMessageId?: string } {
  const root = nonEmptyString(session.rootMessageId);
  if (root && MESSAGE_ID_RE.test(root)) {
    return { scope: 'thread', rootMessageId: root };
  }
  return { scope: 'chat' };
}

function mapSendFailureStatus(code: string, providerAttempted: boolean): number {
  if (code === 'text_too_large') return 413;
  if (
    code === 'native_owner_send_disabled'
    || code === 'native_owner_send_not_enabled'
    || code === 'missing_bot_user_scope'
    || code === 'owner_not_authorized'
    || code === 'owner_not_teammate'
  ) {
    return 403;
  }
  if (code === 'owner_changed' || code === 'authorization_revoked' || code === 'session_not_current' || code === 'target_bot_not_in_chat') {
    return 409;
  }
  if (code === 'bot_mention_reply_unsupported' || code === 'invalid_mentions' || code === 'empty_text') {
    return 400;
  }
  return providerAttempted ? 502 : 503;
}

export class NativeOwnerSendService {
  private readonly probeCoordinator: NativeOwnerSendProbeCoordinator;
  private readonly confirmations = new Map<string, StoredConfirmation>();
  private readonly sentMessagesBySession = new Map<string, {
    appId: string;
    chatId: string;
    ownerOpenId: string;
    ownerUnionId?: string;
    targetBotName?: string;
    targetBotAppId?: string;
    sentAt: number;
  }>();

  constructor(private readonly deps: NativeOwnerSendServiceDeps) {
    this.probeCoordinator = deps.probeCoordinator ?? new NativeOwnerSendProbeCoordinator(deps.probeDeps);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  invalidateProbeCache(appId?: string): void {
    this.probeCoordinator.invalidate(appId);
  }

  private sweepConfirmations(): void {
    const now = this.now();
    for (const [token, record] of this.confirmations) {
      // Keep succeeded/uncertain records for 10 min for replay/retry safety; expire unused pending after TTL.
      const maxAge = record.state === 'pending' ? record.expiresAt : record.createdAt + 10 * 60_000;
      if (record.state !== 'in_flight' && now > maxAge) {
        this.confirmations.delete(token);
      }
    }
  }

  private async listVerifiedGroupBots(
    bot: NativeOwnerSendBotConfig,
    chatId: string,
    owner: NativeOwnerProbeIdentity,
    signal?: AbortSignal,
  ): Promise<{ ok: true; bots: VerifiedGroupTargetBot[] } | { ok: false; error: string }> {
    const selfBotOpenId = this.deps.readBotOpenId?.();
    const collected: Array<{ botId: string; botName: string }> = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    let complete = false;
    for (let page = 0; page < BOT_LIST_MAX_PAGES; page++) {
      if (signal?.aborted) return { ok: false, error: 'request_cancelled' };
      const res = await this.deps.fetchChatBotRosterPage(chatId, pageToken, signal);
      if (!res.ok) return { ok: false, error: res.reason || 'target_bot_roster_unavailable' };
      for (const item of res.page.items) {
        const id = nonEmptyString(item.botId);
        const name = nonEmptyString(item.botName);
        if (!id || !isUsableOpenId(id) || !name) {
          return { ok: false, error: 'target_bot_roster_malformed' };
        }
        collected.push({ botId: id, botName: name });
      }
      if (!res.page.hasMore) {
        if (res.page.pageToken !== undefined && res.page.pageToken !== '') {
          return { ok: false, error: 'target_bot_roster_incomplete' };
        }
        complete = true;
        break;
      }
      if (!res.page.pageToken || seenTokens.has(res.page.pageToken)) {
        return { ok: false, error: 'target_bot_roster_incomplete' };
      }
      seenTokens.add(res.page.pageToken);
      pageToken = res.page.pageToken;
    }
    if (!complete) return { ok: false, error: 'target_bot_roster_incomplete' };

    const uniqueRows: Array<{ botId: string; botName: string }> = [];
    const seenBotIds = new Set<string>();
    for (const row of collected) {
      if (selfBotOpenId && row.botId === selfBotOpenId) continue;
      if (seenBotIds.has(row.botId)) continue;
      seenBotIds.add(row.botId);
      uniqueRows.push(row);
    }

    const nameCounts = new Map<string, number>();
    for (const row of uniqueRows) {
      nameCounts.set(row.botName, (nameCounts.get(row.botName) ?? 0) + 1);
    }

    // Best-effort match against same-owner local online daemons for ACK visibility.
    let sameOwnerDaemons: StewardLocalDaemon[] = [];
    if (this.deps.listLocalDaemons && this.deps.readDaemonOwner && owner.state === 'resolved') {
      try {
        const claim: AckOwnerIdentity = {
          appId: bot.larkAppId,
          ...(owner.openId ? { openId: owner.openId } : {}),
          ...(owner.unionId ? { unionId: owner.unionId } : {}),
        };
        const allDaemons = await this.deps.listLocalDaemons();
        sameOwnerDaemons = allDaemons.filter(daemon =>
          daemon.botAppId !== bot.larkAppId
          && sameAckOwnerIdentity(this.deps.readDaemonOwner!(daemon.botAppId) ?? {}, claim));
      } catch {
        sameOwnerDaemons = [];
      }
    }

    const deduped = new Map<string, VerifiedGroupTargetBot>();
    for (const row of uniqueRows) {
      const nameAmbiguous = (nameCounts.get(row.botName) ?? 0) > 1;
      const matchedDaemons = !nameAmbiguous
        ? sameOwnerDaemons.filter(daemon => daemon.botName?.trim() === row.botName)
        : [];
      const uniqueDaemon = matchedDaemons.length === 1 ? matchedDaemons[0] : undefined;
      deduped.set(row.botId, {
        targetBotId: row.botId,
        displayName: row.botName,
        verifiedInChat: true,
        nameAmbiguous,
        ...(uniqueDaemon ? { localBotAppId: uniqueDaemon.botAppId } : {}),
        sameMachineAckSupported: Boolean(uniqueDaemon),
      });
    }
    return {
      ok: true,
      bots: [...deduped.values()].sort((a, b) => a.displayName.localeCompare(b.displayName)),
    };
  }

  private resolveSessionForSend(
    bot: NativeOwnerSendBotConfig,
    sessionId: string,
  ): {
    session: Session;
    chatId?: string;
    chatType?: 'group' | 'p2p';
    scope: 'thread' | 'chat';
    rootMessageId?: string;
    sessionGroup: boolean;
    unsupportedReason?: string;
  } {
    const session = this.deps.findSession(sessionId);
    if (!session) {
      throw new NativeOwnerSendError('session_not_found', 404);
    }
    if (session.larkAppId && session.larkAppId !== bot.larkAppId) {
      throw new NativeOwnerSendError('session_bot_mismatch', 403);
    }
    if (bot.apiOnly === true || !larkTransportEnabled(session)) {
      return { session, scope: 'chat', sessionGroup: false, unsupportedReason: 'session_not_lark' };
    }
    const chatId = nonEmptyString(session.chatId);
    if (!chatId || !CHAT_ID_RE.test(chatId) || isSchedulePrivateSessionChatId(chatId)) {
      return { session, scope: 'chat', sessionGroup: false, unsupportedReason: 'session_chat_unsupported' };
    }
    const chatType: 'group' | 'p2p' = session.chatType === 'p2p' ? 'p2p' : 'group';
    const sessionGroup = this.deps.isSessionGroup?.(chatId) === true;
    const { scope, rootMessageId } = sessionScopeAndRoot(session);
    if (chatType === 'p2p' || sessionGroup) {
      return {
        session,
        chatId,
        chatType,
        scope,
        rootMessageId,
        sessionGroup,
        unsupportedReason: 'private_chat_unsupported',
      };
    }
    return { session, chatId, chatType, scope, rootMessageId, sessionGroup };
  }

  /** Read-only context for the Session History draft/send UI. Zero outbound side effects. */
  async getSessionContext(
    sessionId: string,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<NativeOwnerSendSessionContext> {
    const bot = this.deps.readBot();
    if (!bot) throw new NativeOwnerSendError('bot_not_found', 404);
    const owner = this.deps.readOwner();
    const resolved = this.resolveSessionForSend(bot, sessionId);
    const [probe, chatMode, chatName] = await Promise.all([
      this.probeCoordinator.probe({
        bot,
        owner,
        refresh: options.refresh,
        signal: options.signal,
      }),
      resolved.chatId && !resolved.unsupportedReason
        ? this.deps.resolveChatMode(resolved.chatId, options.signal).catch(() => 'unknown' as const)
        : Promise.resolve<'group' | 'topic' | 'p2p' | 'unknown'>(resolved.chatType === 'p2p' ? 'p2p' : 'unknown'),
      resolved.chatId && !resolved.unsupportedReason && this.deps.resolveChatName
        ? this.deps.resolveChatName(resolved.chatId, options.signal).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const replyOriginTopic = resolved.unsupportedReason
      ? { supported: false, reason: resolved.unsupportedReason }
      : resolved.scope === 'thread' && resolved.rootMessageId
        ? { supported: true }
        : { supported: false, reason: 'origin_topic_missing' };

    let targetBots: VerifiedGroupTargetBot[] = [];
    let targetBotsError: string | undefined;
    let dispatchGroupBot: { supported: boolean; reason?: string };

    if (resolved.unsupportedReason) {
      dispatchGroupBot = { supported: false, reason: resolved.unsupportedReason };
    } else if (chatMode === 'topic') {
      dispatchGroupBot = { supported: false, reason: 'dispatch_regular_group_only' };
    } else if (chatMode !== 'group') {
      dispatchGroupBot = { supported: false, reason: 'chat_mode_unknown' };
    } else {
      const roster = await this.listVerifiedGroupBots(bot, resolved.chatId!, owner, options.signal);
      if (!roster.ok) {
        targetBotsError = roster.error;
        dispatchGroupBot = { supported: false, reason: roster.error };
      } else {
        targetBots = roster.bots;
        dispatchGroupBot = targetBots.length > 0
          ? { supported: true }
          : { supported: false, reason: 'no_other_verified_bots_in_chat' };
      }
    }

    return {
      sessionId,
      appId: bot.larkAppId,
      botName: this.deps.readBotName?.() ?? bot.name,
      ...(resolved.chatId ? { chatId: resolved.chatId } : {}),
      ...(chatName ? { chatName } : {}),
      ...(resolved.chatType ? { chatType: resolved.chatType } : {}),
      chatMode,
      scope: resolved.scope,
      ...(resolved.rootMessageId ? { rootMessageId: resolved.rootMessageId } : {}),
      isSessionGroup: resolved.sessionGroup,
      capabilities: {
        replyOriginTopic,
        dispatchGroupBot,
      },
      targetBots,
      ...(targetBotsError ? { targetBotsError } : {}),
      probe,
    };
  }

  /**
   * Step 1 of the two-step send contract: validate every server-authoritative
   * boundary, freeze exact content/target/identity/channel, and return a short-lived
   * confirmation ticket without sending anything to Feishu.
   */
  async createPreview(
    sessionId: string,
    rawBody: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<NativeOwnerSendPreview> {
    this.sweepConfirmations();
    const parsed = parseNativeOwnerSendPreviewBody(rawBody);
    const bot = this.deps.readBot();
    if (!bot) throw new NativeOwnerSendError('bot_not_found', 404);
    const gate = evaluateNativeOwnerSendGate(bot, 'dashboard_session');
    if (!gate.allowed) {
      throw new NativeOwnerSendError(gate.code, 403, { providerAttempted: false });
    }
    const owner = this.deps.readOwner();
    if (owner.state !== 'resolved' || !isUsableOpenId(owner.openId)) {
      throw new NativeOwnerSendError(
        owner.state === 'ambiguous' ? 'owner_ambiguous' : 'owner_unresolved',
        403,
        { providerAttempted: false },
      );
    }

    const resolved = this.resolveSessionForSend(bot, sessionId);
    if (resolved.unsupportedReason || !resolved.chatId) {
      throw new NativeOwnerSendError(resolved.unsupportedReason ?? 'session_chat_unsupported', 422);
    }
    const chatId = resolved.chatId;
    const chatMode = await this.deps.resolveChatMode(chatId, options.signal).catch(() => 'unknown' as const);
    if (parsed.mode === 'reply_origin_topic') {
      if (resolved.scope !== 'thread' || !resolved.rootMessageId) {
        throw new NativeOwnerSendError('origin_topic_missing', 422);
      }
      if (chatMode === 'p2p') {
        throw new NativeOwnerSendError('private_chat_unsupported', 422);
      }
    } else {
      if (chatMode === 'topic') {
        throw new NativeOwnerSendError('dispatch_regular_group_only', 422);
      }
      if (chatMode !== 'group') {
        throw new NativeOwnerSendError('chat_mode_unknown', 422);
      }
    }

    const probe = await this.probeCoordinator.probe({
      bot,
      owner,
      refresh: true,
      signal: options.signal,
    });
    if (!probe.canSend || !probe.activeChannel) {
      const code = probe.overall === 'app_unsupported' || probe.overall === 'app_pending_review'
        ? probe.overall
        : probe.overall === 'probe_failed'
          ? 'probe_failed'
          : 'owner_not_authorized';
      throw new NativeOwnerSendError(code, code === 'probe_failed' ? 503 : 403, {
        providerAttempted: false,
        overall: probe.overall,
        appSupport: probe.appSupport.state,
        userAuth: probe.userAuth.state,
      });
    }
    const channel = probe.activeChannel;
    if (channel === 'platform' && !owner.unionId) {
      throw new NativeOwnerSendError('owner_union_id_required', 403, { providerAttempted: false });
    }

    let verifiedTargetBot: StoredConfirmation['targetBot'];
    if (parsed.mode === 'dispatch_group_bot') {
      const roster = await this.listVerifiedGroupBots(bot, chatId, owner, options.signal);
      if (!roster.ok) {
        throw new NativeOwnerSendError(roster.error, 502, { providerAttempted: false });
      }
      const match = roster.bots.find(candidate => candidate.targetBotId === parsed.targetBotId);
      if (!match) {
        throw new NativeOwnerSendError('target_bot_not_in_chat', 422, { providerAttempted: false });
      }
      if (parsed.targetBotName && match.displayName !== parsed.targetBotName) {
        throw new NativeOwnerSendError('target_bot_name_mismatch', 409, { providerAttempted: false });
      }
      if (channel === 'platform' && match.nameAmbiguous) {
        throw new NativeOwnerSendError('mention_bot_ambiguous', 409, { providerAttempted: false });
      }
      verifiedTargetBot = {
        targetBotId: match.targetBotId,
        displayName: match.displayName,
        ...(match.localBotAppId ? { localBotAppId: match.localBotAppId } : {}),
        sameMachineAckSupported: match.sameMachineAckSupported,
      };
    }

    const chatName = this.deps.resolveChatName
      ? await this.deps.resolveChatName(chatId, options.signal).catch(() => undefined)
      : undefined;
    const safeBodyText = neutralizeNativeOwnerSendText(parsed.text);
    const authEpoch = (this.deps.readUserTokenEpoch ?? getUserTokenEpoch)(bot.larkAppId, owner.openId);
    const now = this.now();
    const confirmationToken = randomBytes(32).toString('hex');
    const clientRequestId = `nos_${randomBytes(16).toString('hex')}`;
    const resolvedChatMode: 'group' | 'topic' = chatMode === 'topic' ? 'topic' : 'group';
    const payloadDigest = computePayloadDigest({
      appId: bot.larkAppId,
      sessionId,
      ownerOpenId: owner.openId,
      ownerUnionId: owner.unionId,
      authEpoch,
      channel,
      mode: parsed.mode,
      chatId,
      originRootMessageId: resolved.rootMessageId,
      targetBotId: verifiedTargetBot?.targetBotId,
      targetBotName: verifiedTargetBot?.displayName,
      safeBodyText,
    });
    const senderName = probe.userAuth.authorizedUserName ?? owner.name;
    const record: StoredConfirmation = {
      confirmationToken,
      clientRequestId,
      payloadDigest,
      createdAt: now,
      expiresAt: now + CONFIRMATION_TTL_MS,
      state: 'pending',
      appId: bot.larkAppId,
      sessionId,
      ownerOpenId: owner.openId,
      ...(owner.unionId ? { ownerUnionId: owner.unionId } : {}),
      ...(senderName ? { ownerName: senderName } : {}),
      authEpoch,
      channel,
      mode: parsed.mode,
      chatId,
      ...(chatName ? { chatName } : {}),
      chatMode: resolvedChatMode,
      ...(resolved.rootMessageId ? { originRootMessageId: resolved.rootMessageId } : {}),
      ...(parsed.sourceMessageId ? { sourceMessageId: parsed.sourceMessageId } : {}),
      ...(verifiedTargetBot ? { targetBot: verifiedTargetBot } : {}),
      safeBodyText,
    };

    // Re-check live switch & Bot validity after async probe/roster lookups before minting ticket.
    const postAwaitBot = this.deps.readBot();
    if (!postAwaitBot || postAwaitBot.larkAppId !== bot.larkAppId || postAwaitBot.apiOnly === true) {
      throw new NativeOwnerSendError('session_not_current', 409, { providerAttempted: false });
    }
    const postAwaitGate = evaluateNativeOwnerSendGate(postAwaitBot, 'dashboard_session');
    if (!postAwaitGate.allowed) {
      throw new NativeOwnerSendError(postAwaitGate.code, 403, { providerAttempted: false });
    }

    this.confirmations.set(confirmationToken, record);
    if (this.confirmations.size > MAX_CONFIRMATIONS) {
      for (const [key, entry] of this.confirmations) {
        if (this.confirmations.size <= MAX_CONFIRMATIONS) break;
        if (entry.state === 'in_flight') continue;
        this.confirmations.delete(key);
      }
    }

    return {
      confirmationToken,
      clientRequestId,
      payloadDigest,
      expiresAt: record.expiresAt,
      sessionId,
      appId: bot.larkAppId,
      channel,
      mode: parsed.mode,
      sender: {
        openId: owner.openId,
        ...(owner.unionId ? { unionId: owner.unionId } : {}),
        ...(senderName ? { name: senderName } : {}),
      },
      target: {
        chatId,
        ...(chatName ? { chatName } : {}),
        chatMode: resolvedChatMode,
        deliveryScope: parsed.mode === 'reply_origin_topic' ? 'thread' : 'chat_top_level',
        ...(resolved.rootMessageId ? { originRootMessageId: resolved.rootMessageId } : {}),
        ...(verifiedTargetBot ? { targetBot: verifiedTargetBot } : {}),
      },
      ...(parsed.sourceMessageId ? { sourceMessageId: parsed.sourceMessageId } : {}),
      bodyText: safeBodyText,
      ...(verifiedTargetBot ? { explicitMentionText: `@${verifiedTargetBot.displayName}` } : {}),
    };
  }

  /**
   * Step 2 of the two-step send contract: execute the bound send ONLY after
   * re-verifying switch, owner, revocation epoch, session target, and (for
   * group dispatch) live target Bot membership.
   */
  async confirmSend(
    sessionId: string,
    rawBody: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<NativeOwnerSendConfirmResult> {
    const parsed = parseNativeOwnerSendConfirmBody(rawBody);
    const record = this.confirmations.get(parsed.confirmationToken);
    if (!record) {
      this.sweepConfirmations();
      throw new NativeOwnerSendError('confirmation_not_found', 409, { providerAttempted: false });
    }
    if (record.state === 'pending' && this.now() > record.expiresAt) {
      this.confirmations.delete(parsed.confirmationToken);
      this.sweepConfirmations();
      throw new NativeOwnerSendError('confirmation_expired', 409, { providerAttempted: false });
    }
    this.sweepConfirmations();
    if (record.sessionId !== sessionId) {
      throw new NativeOwnerSendError('confirmation_session_mismatch', 403, { providerAttempted: false });
    }
    if (record.clientRequestId !== parsed.clientRequestId || record.payloadDigest !== parsed.payloadDigest) {
      throw new NativeOwnerSendError('confirmation_mismatch', 409, { providerAttempted: false });
    }
    if (record.state === 'in_flight') {
      throw new NativeOwnerSendError('send_in_progress', 409, { providerAttempted: false });
    }
    if (record.state === 'succeeded' && record.messageId) {
      const ack = record.mode === 'dispatch_group_bot'
        ? await this.observeAck({
            appId: record.appId,
            chatId: record.chatId,
            messageId: record.messageId,
            ownerOpenId: record.ownerOpenId,
            ownerUnionId: record.ownerUnionId,
            targetBotName: record.targetBot?.displayName,
            targetBotAppId: record.targetBot?.localBotAppId,
            signal: options.signal,
            singleShot: true,
          })
        : null;
      return {
        sent: true,
        replayed: true,
        messageId: record.messageId,
        channel: record.channel,
        mode: record.mode,
        clientRequestId: record.clientRequestId,
        chatId: record.chatId,
        ...(record.originRootMessageId ? { originRootMessageId: record.originRootMessageId } : {}),
        ...(record.targetBot ? {
          targetBot: {
            targetBotId: record.targetBot.targetBotId,
            displayName: record.targetBot.displayName,
            ...(record.targetBot.localBotAppId ? { localBotAppId: record.targetBot.localBotAppId } : {}),
          },
        } : {}),
        ack,
      };
    }
    if (record.state === 'pending' && this.now() > record.expiresAt) {
      this.confirmations.delete(parsed.confirmationToken);
      throw new NativeOwnerSendError('confirmation_expired', 409, { providerAttempted: false });
    }

    // Synchronous authority check + lock into `in_flight` BEFORE any await.
    const assertLiveAuthority = (): NativeOwnerSendBotConfig => {
      if (options.signal?.aborted) {
        throw Object.assign(new Error('request_cancelled'), { code: 'request_cancelled' });
      }
      const liveBot = this.deps.readBot();
      if (!liveBot || liveBot.larkAppId !== record.appId || liveBot.apiOnly === true) {
        throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' });
      }
      const gate = evaluateNativeOwnerSendGate(liveBot, 'dashboard_session');
      if (!gate.allowed) {
        throw Object.assign(new Error(gate.code), { code: gate.code });
      }
      const liveOwner = this.deps.readOwner();
      if (
        liveOwner.state !== 'resolved'
        || liveOwner.openId !== record.ownerOpenId
        || (record.ownerUnionId && liveOwner.unionId !== record.ownerUnionId)
      ) {
        throw Object.assign(new Error('owner_changed'), { code: 'owner_changed' });
      }
      const liveEpoch = (this.deps.readUserTokenEpoch ?? getUserTokenEpoch)(record.appId, record.ownerOpenId);
      if (liveEpoch !== record.authEpoch) {
        throw Object.assign(new Error('authorization_revoked'), { code: 'authorization_revoked' });
      }
      const liveSession = this.deps.findSession(record.sessionId);
      if (
        !liveSession
        || (liveSession.larkAppId && liveSession.larkAppId !== record.appId)
        || nonEmptyString(liveSession.chatId) !== record.chatId
      ) {
        throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' });
      }
      const { rootMessageId: liveRoot } = sessionScopeAndRoot(liveSession);
      if (record.mode === 'reply_origin_topic' && liveRoot !== record.originRootMessageId) {
        throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' });
      }
      return liveBot;
    };

    const previousState = record.state;
    let initialBot: NativeOwnerSendBotConfig;
    try {
      initialBot = assertLiveAuthority();
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'session_not_current';
      // Terminal authority failures (switch off, owner changed, token revoked,
      // session moved) must retire even uncertain tickets so they cannot be
      // replayed if the switch is later toggled back on.
      this.confirmations.delete(parsed.confirmationToken);
      throw new NativeOwnerSendError(code, mapSendFailureStatus(code, false), { providerAttempted: false });
    }

    record.state = 'in_flight';
    let providerAttempted = false;
    try {
      // Re-verify live target Bot membership in this exact chat before sending.
      if (record.mode === 'dispatch_group_bot' && record.targetBot) {
        const roster = await this.listVerifiedGroupBots(
          initialBot,
          record.chatId,
          { state: 'resolved', openId: record.ownerOpenId, unionId: record.ownerUnionId },
          options.signal,
        );
        if (!roster.ok) {
          throw new NativeOwnerSendError(roster.error, 502, { providerAttempted: false });
        }
        const match = roster.bots.find(candidate => candidate.targetBotId === record.targetBot!.targetBotId);
        if (!match || match.displayName !== record.targetBot.displayName) {
          throw new NativeOwnerSendError('target_bot_not_in_chat', 409, { providerAttempted: false });
        }
        if (record.channel === 'platform' && match.nameAmbiguous) {
          throw new NativeOwnerSendError('mention_bot_ambiguous', 409, { providerAttempted: false });
        }
      }

      const liveBot = assertLiveAuthority();
      const providerRequestId = JSON.stringify([
        'native-owner-send-v1',
        record.appId,
        record.sessionId,
        record.ownerOpenId,
        record.clientRequestId,
      ]);

      let messageId: string;
      let openMessageId: string | undefined;
      if (record.channel === 'private-bot') {
        const sendDirect = this.deps.sendPrivateBot ?? sendOwnerTextViaPrivateBot;
        const outcome = await sendDirect({
          bot: liveBot,
          openId: record.ownerOpenId,
          target: record.mode === 'reply_origin_topic'
            ? {
                chatId: record.chatId,
                replyToMessageId: record.originRootMessageId!,
                replyInThread: true,
              }
            : {
                chatId: record.chatId,
              },
          text: record.safeBodyText,
          ...(record.mode === 'dispatch_group_bot' && record.targetBot ? {
            mentions: [{ openId: record.targetBot.targetBotId, name: record.targetBot.displayName }],
          } : {}),
          provenanceKind: 'native_owner_send',
          clientRequestId: providerRequestId,
          echo: {
            chatIds: [record.chatId],
            owner: {
              openId: record.ownerOpenId,
              ...(record.ownerUnionId ? { unionId: record.ownerUnionId } : {}),
            },
          },
          beforeSend: () => {
            assertLiveAuthority();
          },
          ...(options.signal ? { signal: options.signal } : {}),
        }, this.deps.privateBotDeps);
        if (!outcome.ok) {
          providerAttempted = outcome.providerAttempted;
          throw new NativeOwnerSendError(outcome.code, mapSendFailureStatus(outcome.code, outcome.providerAttempted), {
            providerAttempted: outcome.providerAttempted,
            ...(outcome.providerAttempted ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
          });
        }
        messageId = outcome.messageId;
      } else {
        const sendPlatform = this.deps.sendPlatform ?? sendOwnerTextViaPlatform;
        const outcome = await sendPlatform({
          bot: liveBot,
          owner: { openId: record.ownerOpenId, unionId: record.ownerUnionId },
          sessionId: record.sessionId,
          target: record.mode === 'reply_origin_topic'
            ? {
                chatId: record.chatId,
                replyToMessageId: record.originRootMessageId!,
                replyInThread: true,
              }
            : {
                chatId: record.chatId,
              },
          text: record.safeBodyText,
          ...(record.mode === 'dispatch_group_bot' && record.targetBot ? {
            mentions: [{ botName: record.targetBot.displayName, name: record.targetBot.displayName }],
          } : {}),
          clientRequestId: providerRequestId,
          echo: {
            chatIds: [record.chatId],
            owner: {
              openId: record.ownerOpenId,
              ...(record.ownerUnionId ? { unionId: record.ownerUnionId } : {}),
            },
          },
          ...(options.signal ? { signal: options.signal } : {}),
          beforeGrant: () => {
            assertLiveAuthority();
          },
          beforeSend: () => {
            assertLiveAuthority();
          },
        }, this.deps.platformDeps);
        if (!outcome.ok) {
          providerAttempted = outcome.providerAttempted;
          throw new NativeOwnerSendError(outcome.code, mapSendFailureStatus(outcome.code, outcome.providerAttempted), {
            providerAttempted: outcome.providerAttempted,
            ...(outcome.providerAttempted ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
            ...(outcome.authorizeUrl ? { authorizeUrl: outcome.authorizeUrl } : {}),
          });
        }
        messageId = outcome.messageId;
        openMessageId = outcome.openMessageId;
      }

      // Structural self-echo suppression on the originating Bot (never depends on signature text).
      try {
        const aliasIds = openMessageId && openMessageId !== messageId
          ? [messageId, openMessageId]
          : [messageId];
        (this.deps.noteOwnerMessageAliases ?? notePersonalSubstituteOwnerMessageAliases)(
          record.appId,
          [record.chatId],
          aliasIds,
          this.now(),
          providerRequestId,
        );
      } catch {
        // Provider already accepted the message; bookkeeping failure must never report send failure.
      }

      record.state = 'succeeded';
      record.messageId = messageId;
      this.sentMessagesBySession.set(`${record.sessionId}\0${messageId}`, {
        appId: record.appId,
        chatId: record.chatId,
        ownerOpenId: record.ownerOpenId,
        ...(record.ownerUnionId ? { ownerUnionId: record.ownerUnionId } : {}),
        ...(record.targetBot?.displayName ? { targetBotName: record.targetBot.displayName } : {}),
        ...(record.targetBot?.localBotAppId ? { targetBotAppId: record.targetBot.localBotAppId } : {}),
        sentAt: this.now(),
      });
      while (this.sentMessagesBySession.size > MAX_CONFIRMATIONS) {
        const oldest = this.sentMessagesBySession.keys().next().value;
        if (oldest === undefined) break;
        this.sentMessagesBySession.delete(oldest);
      }

      // Same-machine ACK observation is strictly additive and never turns a
      // Feishu-accepted send into an error.
      const ack = record.mode === 'dispatch_group_bot'
        ? await this.observeAck({
            appId: record.appId,
            chatId: record.chatId,
            messageId,
            ownerOpenId: record.ownerOpenId,
            ownerUnionId: record.ownerUnionId,
            targetBotName: record.targetBot?.displayName,
            targetBotAppId: record.targetBot?.localBotAppId,
            signal: options.signal,
          })
        : null;

      return {
        sent: true,
        replayed: false,
        messageId,
        channel: record.channel,
        mode: record.mode,
        clientRequestId: record.clientRequestId,
        chatId: record.chatId,
        ...(record.originRootMessageId ? { originRootMessageId: record.originRootMessageId } : {}),
        ...(record.targetBot ? {
          targetBot: {
            targetBotId: record.targetBot.targetBotId,
            displayName: record.targetBot.displayName,
            ...(record.targetBot.localBotAppId ? { localBotAppId: record.targetBot.localBotAppId } : {}),
          },
        } : {}),
        ack,
      };
    } catch (error) {
      if (providerAttempted) {
        record.state = 'uncertain';
      } else {
        const code = error instanceof NativeOwnerSendError
          ? error.code
          : (error as { code?: string })?.code ?? 'native_owner_send_failed';
        if (code === 'native_owner_send_disabled' || code === 'native_owner_send_not_enabled'
            || code === 'owner_changed' || code === 'authorization_revoked' || code === 'session_not_current') {
          this.confirmations.delete(parsed.confirmationToken);
        } else {
          record.state = previousState;
        }
      }
      if (error instanceof NativeOwnerSendError) throw error;
      const code = (error as { code?: string })?.code ?? 'native_owner_send_failed';
      throw new NativeOwnerSendError(code, mapSendFailureStatus(code, providerAttempted), {
        providerAttempted,
        ...(providerAttempted ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
      });
    }
  }

  /** Read-only ACK refresh for a message sent from this session. */
  async queryMessageAck(
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ messageId: string; ack: StewardAckResult }> {
    const cleanId = nonEmptyString(messageId);
    if (!cleanId || !MESSAGE_ID_RE.test(cleanId)) {
      throw new NativeOwnerSendError('invalid_message_id', 400);
    }
    const sent = this.sentMessagesBySession.get(`${sessionId}\0${cleanId}`);
    if (!sent) {
      throw new NativeOwnerSendError('message_not_found_in_session', 404);
    }
    const ack = await this.observeAck({
      appId: sent.appId,
      chatId: sent.chatId,
      messageId: cleanId,
      ownerOpenId: sent.ownerOpenId,
      ownerUnionId: sent.ownerUnionId,
      targetBotName: sent.targetBotName,
      targetBotAppId: sent.targetBotAppId,
      signal: options.signal,
      singleShot: true,
    });
    return { messageId: cleanId, ack };
  }

  private async defaultAckSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async observeAck(input: {
    appId: string;
    chatId: string;
    messageId: string;
    ownerOpenId: string;
    ownerUnionId?: string;
    targetBotName?: string;
    targetBotAppId?: string;
    signal?: AbortSignal;
    singleShot?: boolean;
  }): Promise<StewardAckResult> {
    const startedAt = this.now();
    const timeoutMs = input.singleShot
      ? 0
      : Math.min(ACK_MAX_TIMEOUT_MS, Math.max(0, this.deps.ackTimeoutMs ?? ACK_DEFAULT_TIMEOUT_MS));
    const deadline = startedAt + timeoutMs;
    const base: StewardAckResult = {
      status: 'unconfirmed_timeout',
      waitedMs: 0,
      checkedDaemons: 0,
    };
    if (!this.deps.listLocalDaemons || !this.deps.readDaemonOwner || !this.deps.queryDaemonAck) {
      return { ...base, status: 'no_local_daemon', waitedMs: Math.max(0, this.now() - startedAt) };
    }
    const claim: AckOwnerIdentity = {
      appId: input.appId,
      openId: input.ownerOpenId,
      ...(input.ownerUnionId ? { unionId: input.ownerUnionId } : {}),
    };
    let checkedDaemons = 0;
    try {
      const allDaemons = await this.deps.listLocalDaemons();
      const sameOwner = allDaemons.filter(daemon =>
        daemon.botAppId !== input.appId
        && sameAckOwnerIdentity(this.deps.readDaemonOwner!(daemon.botAppId) ?? {}, claim));
      let targets: StewardLocalDaemon[];
      if (input.targetBotAppId) {
        targets = sameOwner.filter(daemon => daemon.botAppId === input.targetBotAppId);
      } else if (input.targetBotName) {
        targets = sameOwner.filter(daemon => daemon.botName?.trim() === input.targetBotName);
      } else {
        targets = sameOwner.filter(daemon => daemon.chatIds?.includes(input.chatId));
      }
      checkedDaemons = targets.length;
      if (targets.length === 0) {
        return { ...base, status: 'no_local_daemon', waitedMs: Math.max(0, this.now() - startedAt) };
      }

      const sleep = this.deps.ackSleep ?? ((ms, signal) => this.defaultAckSleep(ms, signal));
      let bufferedRecord: MessageAckView | undefined;
      let bufferedSince = 0;
      let terminalCandidate: { record: MessageAckView; status: 'rejected' | 'ignored' } | undefined;

      for (;;) {
        const probes = await Promise.all(targets.map(async daemon => {
          try {
            const probe = await this.deps.queryDaemonAck!(daemon, input.messageId, claim);
            return probe?.found ? probe.record : undefined;
          } catch {
            return undefined;
          }
        }));
        const consumed = probes.find(record => record?.status === 'consumed');
        if (consumed) return this.ackFromRecord(consumed, 'consumed', startedAt, targets.length);
        const buffered = probes.find(record => record?.status === 'buffered');
        if (buffered) {
          terminalCandidate = undefined;
          if (!bufferedRecord || bufferedRecord.botAppId !== buffered.botAppId || bufferedRecord.reason !== buffered.reason) {
            bufferedRecord = buffered;
            bufferedSince = this.now();
          } else if (this.now() - bufferedSince >= ACK_BUFFERED_RECHECK_MS) {
            return this.ackFromRecord(buffered, 'buffered', startedAt, targets.length);
          }
        } else {
          bufferedRecord = undefined;
          bufferedSince = 0;
          const rejected = probes.find(record => record?.status === 'rejected');
          const ignored = probes.find(record => record?.status === 'ignored' && record.reason !== 'duplicate_delivery');
          const immediate = rejected ?? ignored;
          if (immediate && targets.length === 1) {
            return this.ackFromRecord(immediate, immediate.status as 'rejected' | 'ignored', startedAt, targets.length);
          }
          if (immediate) {
            terminalCandidate = { record: immediate, status: immediate.status as 'rejected' | 'ignored' };
          }
        }
        const remaining = deadline - this.now();
        if (remaining <= 0 || input.signal?.aborted) {
          if (bufferedRecord) return this.ackFromRecord(bufferedRecord, 'buffered', startedAt, targets.length);
          if (terminalCandidate) return this.ackFromRecord(terminalCandidate.record, terminalCandidate.status, startedAt, targets.length);
          return { ...base, waitedMs: Math.max(0, this.now() - startedAt), checkedDaemons: targets.length };
        }
        await sleep(Math.min(ACK_POLL_INTERVAL_MS, remaining), input.signal);
      }
    } catch {
      return { ...base, waitedMs: Math.max(0, this.now() - startedAt), checkedDaemons };
    }
  }

  private ackFromRecord(
    record: MessageAckView,
    status: StewardAckResult['status'],
    startedAt: number,
    checkedDaemons: number,
  ): StewardAckResult {
    return {
      status,
      ...(record.botAppId ? { botAppId: record.botAppId } : {}),
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.stage ? { stage: record.stage } : {}),
      ...(record.reason ? { reason: record.reason } : {}),
      waitedMs: Math.max(0, this.now() - startedAt),
      checkedDaemons,
    };
  }
}
