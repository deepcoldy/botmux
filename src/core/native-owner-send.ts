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
import {
  fetchOwnerPlatformBotRoster,
  ownerPlatformMessageUuid,
  sendOwnerTextViaPlatform,
  type OwnerPlatformSendDeps,
} from './owner-platform-send.js';
import { config } from '../config.js';
import {
  hashConfirmationToken,
  isValidNativeOwnerSendSessionId,
  NATIVE_OWNER_SEND_IN_FLIGHT_LEASE_MS,
  NATIVE_OWNER_SEND_RETENTION_MS,
  NativeOwnerSendLedger,
  NativeOwnerSendLedgerError,
  type ClaimInFlightResult,
  type DurableOwnerSendRecord,
} from '../services/native-owner-send-ledger.js';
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
const CONFIRMATION_RETENTION_MS = NATIVE_OWNER_SEND_RETENTION_MS;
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
  /** Durable pre-POST idempotency ledger directory. Defaults to `config.session.dataDir`; pass `null` only to disable persistence in isolated pure tests. */
  ledgerDataDir?: string | null;
  /** Process ID stamped onto durable `in_flight` claims (injectable for crash/race tests). */
  pid?: number;
  /** Liveness predicate for recovering crashed `in_flight` claims (injectable for tests). */
  isPidAlive?: (pid: number) => boolean;
}

interface StoredConfirmation {
  confirmationToken: string;
  clientRequestId: string;
  /** Canonical provider/ledger clientRequestId when adopted onto an earlier concurrent attempt. */
  providerClientRequestId?: string;
  operationKey: string;
  payloadDigest: string;
  createdAt: number;
  expiresAt: number;
  /** Immutable 10-minute retention deadline for uncertain/succeeded attempts; never extended. */
  retentionExpiresAt: number;
  state: 'pending' | 'in_flight' | 'succeeded' | 'uncertain';
  /** RAM mirror of the durable claim timestamp, used to recover stale leases in this process. */
  inFlightClaimedAt?: number;
  /** Unique per-invocation claim ID owning the current RAM `in_flight` state. */
  inFlightOwnerId?: string;
  /** State to restore if an in-memory pre-claim check stalls past lease before any durable claim or POST. */
  ramPreClaimRestoreState?: 'pending' | 'uncertain';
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
    platformAppId?: string;
    platformBotId?: string;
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
  bodyText?: string;
} {
  if (!isPlainObject(raw)) {
    throw new NativeOwnerSendError('invalid_body', 400);
  }
  assertNoForbiddenFields(raw);
  const allowedKeys = new Set(['confirmationToken', 'clientRequestId', 'payloadDigest', 'bodyText']);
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
  let bodyText: string | undefined;
  if (raw.bodyText !== undefined) {
    if (typeof raw.bodyText !== 'string' || raw.bodyText.includes('\u0000') || !raw.bodyText.trim()) {
      throw new NativeOwnerSendError('invalid_text', 400);
    }
    if (Buffer.byteLength(raw.bodyText, 'utf8') > MAX_DRAFT_BYTES) {
      throw new NativeOwnerSendError('text_too_large', 413);
    }
    bodyText = raw.bodyText;
  }
  return {
    confirmationToken,
    clientRequestId,
    payloadDigest,
    ...(bodyText !== undefined ? { bodyText } : {}),
  };
}

function computeOperationKey(input: {
  appId: string;
  sessionId: string;
  ownerOpenId: string;
  mode: NativeOwnerSendMode;
  chatId: string;
  originRootMessageId?: string;
  targetBotId?: string;
  targetBotName?: string;
  safeBodyText: string;
}): string {
  // Channel-agnostic logical operation key: prevents switching between
  // `private-bot` and `platform` after an uncertain attempt from minting a
  // second clientRequestId/uuid for the exact same logical send.
  // Intentionally omits `ownerUnionId` because `appId + ownerOpenId` already
  // uniquely identifies the owner in that Feishu app, and `ownerUnionId` may
  // transition `undefined -> on_*` when switching from `private-bot` to `platform`.
  return createHash('sha256').update(JSON.stringify([
    'native-owner-send-op-v2',
    input.appId,
    input.sessionId,
    input.ownerOpenId,
    input.mode,
    input.chatId,
    input.originRootMessageId ?? '',
    input.targetBotId ?? '',
    input.targetBotName ?? '',
    input.safeBodyText,
  ])).digest('hex');
}

function buildProviderRequestId(input: {
  appId: string;
  sessionId: string;
  ownerOpenId: string;
  clientRequestId: string;
}): string {
  return JSON.stringify([
    'native-owner-send-v1',
    input.appId,
    input.sessionId,
    input.ownerOpenId,
    input.clientRequestId,
  ]);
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
  platformAppId?: string;
  platformBotId?: string;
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
    input.platformAppId ?? '',
    input.platformBotId ?? '',
    input.safeBodyText,
  ])).digest('hex');
}

function sessionScopeAndRoot(session: Session): { scope: 'thread' | 'chat'; rootMessageId?: string } {
  // Chat-scoped sessions may carry an audit seed in `rootMessageId` that is
  // NOT an actual Feishu thread root; never treat it as `reply_origin_topic`.
  if (session.scope === 'chat') {
    return { scope: 'chat' };
  }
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
  if (
    code === 'owner_changed'
    || code === 'authorization_revoked'
    || code === 'session_not_current'
    || code === 'target_bot_not_in_chat'
    || code === 'mention_bot_not_found'
    || code === 'mention_bot_ambiguous'
    || code === 'mention_bot_identity_mismatch'
    || code === 'target_bot_binding_unavailable'
    || code === 'platform_cross_app_bot_dispatch_unsupported'
    || code === 'self_bot_identity_unknown'
    || code === 'channel_switch_blocked_uncertain_operation'
  ) {
    return 409;
  }
  if (code === 'bot_mention_reply_unsupported' || code === 'invalid_mentions' || code === 'empty_text') {
    return 400;
  }
  return providerAttempted ? 502 : 503;
}

function isTerminalOwnerSendAuthority(code: string): boolean {
  return code === 'native_owner_send_disabled' || code === 'native_owner_send_not_enabled'
    || code === 'owner_changed' || code === 'authorization_revoked' || code === 'session_not_current'
    || code === 'platform_cross_app_bot_dispatch_unsupported';
}

export class NativeOwnerSendService {
  private readonly probeCoordinator: NativeOwnerSendProbeCoordinator;
  private readonly ledger: NativeOwnerSendLedger | null;
  private readonly instanceId: string;
  private readonly pid: number;
  private readonly confirmations = new Map<string, StoredConfirmation>();
  private readonly sentMessagesBySession = new Map<string, {
    appId: string;
    chatId: string;
    ownerOpenId: string;
    ownerUnionId?: string;
    targetBotId?: string;
    targetBotName?: string;
    targetBotAppId?: string;
    sentAt: number;
  }>();

  constructor(private readonly deps: NativeOwnerSendServiceDeps) {
    this.probeCoordinator = deps.probeCoordinator ?? new NativeOwnerSendProbeCoordinator(deps.probeDeps);
    if (deps.ledgerDataDir === null) {
      this.ledger = null;
    } else {
      const dir = deps.ledgerDataDir !== undefined ? deps.ledgerDataDir : config.session.dataDir;
      this.ledger = new NativeOwnerSendLedger(typeof dir === 'string' ? dir.trim() : '', {
        isPidAlive: deps.isPidAlive,
      });
    }
    this.instanceId = `inst_${randomBytes(8).toString('hex')}`;
    this.pid = deps.pid ?? process.pid;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  invalidateProbeCache(appId?: string): void {
    this.probeCoordinator.invalidate(appId);
  }

  private reconcileInFlightRecord(record: StoredConfirmation, now: number): void {
    if (record.state !== 'in_flight') return;
    const claimedAt = record.inFlightClaimedAt;
    const stale = claimedAt === undefined
      || now - claimedAt > NATIVE_OWNER_SEND_IN_FLIGHT_LEASE_MS
      || now < claimedAt - 30_000;
    if (stale) {
      // If the invocation stalled in pre-claim checks (before durable claim /
      // provider POST), restore its prior state rather than turning a fresh
      // pending ticket into a phantom 10-minute uncertain block.
      record.state = record.ramPreClaimRestoreState ?? 'uncertain';
      delete record.inFlightClaimedAt;
      delete record.inFlightOwnerId;
      delete record.ramPreClaimRestoreState;
    }
  }

  private sweepConfirmations(preservePendingToken?: string): void {
    const now = this.now();
    for (const [token, record] of this.confirmations) {
      this.reconcileInFlightRecord(record, now);
      if (record.state === 'in_flight') continue;
      if (record.state === 'pending') {
        // Keep the caller's own expired pending ticket intact for the immediate
        // `confirmation_expired` branch right after sweep; evict all others.
        if (token === preservePendingToken) continue;
        if (now > record.expiresAt) {
          this.confirmations.delete(token);
        }
        continue;
      }
      // `uncertain` and `succeeded` entries expire strictly at their immutable
      // 10-minute retention deadline, consistently with or without prior sweeps.
      if (now > record.retentionExpiresAt) {
        this.confirmations.delete(token);
      }
    }
    this.ledger?.pruneExpired(now);
  }

  private admitConfirmation(record: StoredConfirmation, preserveUncertain = false): void {
    const confirmationToken = record.confirmationToken;
    if (this.confirmations.size >= MAX_CONFIRMATIONS) {
      // Make room BEFORE inserting the new ticket. Never evict the token being
      // minted, and never return a token that is no longer retained.
      for (const [key, entry] of this.confirmations) {
        if (this.confirmations.size < MAX_CONFIRMATIONS) break;
        if (key === confirmationToken || entry.state !== 'pending') continue;
        this.confirmations.delete(key);
      }
      for (const [key, entry] of this.confirmations) {
        if (this.confirmations.size < MAX_CONFIRMATIONS) break;
        if (key === confirmationToken || entry.state === 'in_flight') continue;
        this.confirmations.delete(key);
      }
      if (this.confirmations.size >= MAX_CONFIRMATIONS) {
        throw new NativeOwnerSendError('confirmation_capacity_exceeded', 409, {
          providerAttempted: false,
          ...(preserveUncertain ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
        });
      }
    }
    this.confirmations.set(confirmationToken, record);
  }

  private findInMemoryActiveOperation(operationKey: string, now: number): StoredConfirmation | undefined {
    let best: StoredConfirmation | undefined;
    for (const rec of this.confirmations.values()) {
      if (rec.operationKey !== operationKey) continue;
      if (rec.state === 'pending') continue;
      if (rec.state !== 'in_flight' && now > rec.retentionExpiresAt) continue;
      if (!best || rec.state === 'succeeded' || (best.state !== 'succeeded' && rec.createdAt < best.createdAt)) {
        best = rec;
      }
    }
    return best;
  }

  private async fetchCompleteSourceBotRoster(
    chatId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; rawItems: Array<{ botId: string; botName: string }> } | { ok: false; error: string }> {
    const collected: Array<{ botId: string; botName: string }> = [];
    const seenTokens = new Set<string>();
    const seenIds = new Set<string>();
    let pageToken: string | undefined;
    let complete = false;
    for (let page = 0; page < BOT_LIST_MAX_PAGES; page++) {
      if (signal?.aborted) return { ok: false, error: 'request_cancelled' };
      const res = await this.deps.fetchChatBotRosterPage(chatId, pageToken, signal);
      if (!res.ok) return { ok: false, error: res.reason || 'target_bot_roster_unavailable' };
      for (const item of res.page.items) {
        const id = nonEmptyString(item.botId);
        const name = nonEmptyString(item.botName);
        if (!id || !isUsableOpenId(id) || !name || name.length > 200) {
          return { ok: false, error: 'target_bot_roster_malformed' };
        }
        if (!seenIds.has(id)) {
          seenIds.add(id);
          collected.push({ botId: id, botName: name });
        }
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
    return { ok: true, rawItems: collected };
  }

  private resolveSelfBotOpenId(): string | undefined {
    const raw = nonEmptyString(this.deps.readBotOpenId?.());
    return raw && /^ou_[A-Za-z0-9_-]{1,117}$/.test(raw) ? raw : undefined;
  }

  private async listVerifiedGroupBots(
    bot: NativeOwnerSendBotConfig,
    chatId: string,
    owner: NativeOwnerProbeIdentity,
    signal?: AbortSignal,
  ): Promise<{ ok: true; bots: VerifiedGroupTargetBot[]; rawItems: Array<{ botId: string; botName: string }> } | { ok: false; error: string }> {
    // Fail closed when the source Bot's own open_id is unknown: never fall back
    // to display-name filtering or allow the source Bot to appear as a target.
    const selfBotOpenId = this.resolveSelfBotOpenId();
    if (!selfBotOpenId) {
      return { ok: false, error: 'self_bot_identity_unknown' };
    }
    const rawRes = await this.fetchCompleteSourceBotRoster(chatId, signal);
    if (!rawRes.ok) return rawRes;
    const uniqueRows = rawRes.rawItems.filter(row => row.botId !== selfBotOpenId);

    const nameCounts = new Map<string, number>();
    for (const row of rawRes.rawItems) {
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
      rawItems: rawRes.rawItems,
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
    if (!isValidNativeOwnerSendSessionId(sessionId)) {
      throw new NativeOwnerSendError('invalid_session_id', 400, { providerAttempted: false });
    }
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
    if (!isValidNativeOwnerSendSessionId(sessionId)) {
      throw new NativeOwnerSendError('invalid_session_id', 400, { providerAttempted: false });
    }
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
        throw new NativeOwnerSendError(
          roster.error,
          roster.error === 'self_bot_identity_unknown' ? 409 : 502,
          { providerAttempted: false },
        );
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

      let platformAppId: string | undefined;
      let platformBotId: string | undefined;
      if (channel === 'platform') {
        // Feishu `/members/bots` returns only app-scoped `open_id` (`ou_`) and
        // display name with no cross-app Bot ID. Only same-app platform grants
        // (`platformAppId === bot.larkAppId`) share an `open_id` namespace and
        // can prove exact target Bot identity; cross-app platform `@Bot`
        // dispatch MUST fail closed before preview/send.
        const platRoster = await fetchOwnerPlatformBotRoster({
          bot,
          owner: { openId: owner.openId, unionId: owner.unionId },
          sessionId,
          chatId,
          signal: options.signal,
        }, this.deps.platformDeps ?? {});
        if (!platRoster.ok) {
          throw new NativeOwnerSendError(
            platRoster.code,
            mapSendFailureStatus(platRoster.code, false),
            {
              providerAttempted: false,
              ...(platRoster.authorizeUrl ? { authorizeUrl: platRoster.authorizeUrl } : {}),
            },
          );
        }
        platformAppId = platRoster.platformAppId;
        if (!platformAppId) {
          throw new NativeOwnerSendError('target_bot_binding_unavailable', 409, { providerAttempted: false });
        }
        if (platformAppId !== bot.larkAppId) {
          throw new NativeOwnerSendError('platform_cross_app_bot_dispatch_unsupported', 409, {
            providerAttempted: false,
            availablePaths: ['private_bot_direct', 'reply_origin_topic', 'copy_draft'],
          });
        }
        // Same Feishu app namespace: exact `bot_id` comparison is authoritative.
        const sameAppMatch = platRoster.bots.find(b => b.id === match.targetBotId);
        const sameAppNameMatches = platRoster.bots.filter(b => b.name === match.displayName);
        if (!sameAppMatch || sameAppMatch.name !== match.displayName) {
          throw new NativeOwnerSendError('target_bot_not_in_chat', 409, { providerAttempted: false });
        }
        if (sameAppNameMatches.length !== 1) {
          throw new NativeOwnerSendError('mention_bot_ambiguous', 409, { providerAttempted: false });
        }
        platformBotId = sameAppMatch.id;
      }

      verifiedTargetBot = {
        targetBotId: match.targetBotId,
        displayName: match.displayName,
        ...(match.localBotAppId ? { localBotAppId: match.localBotAppId } : {}),
        sameMachineAckSupported: match.sameMachineAckSupported,
        ...(platformAppId ? { platformAppId } : {}),
        ...(platformBotId ? { platformBotId } : {}),
      };
    }

    const chatName = this.deps.resolveChatName
      ? await this.deps.resolveChatName(chatId, options.signal).catch(() => undefined)
      : undefined;
    const safeBodyText = neutralizeNativeOwnerSendText(parsed.text);
    if (Buffer.byteLength(safeBodyText, 'utf8') > MAX_DRAFT_BYTES) {
      throw new NativeOwnerSendError('text_too_large', 413, { providerAttempted: false });
    }
    const authEpoch = (this.deps.readUserTokenEpoch ?? getUserTokenEpoch)(bot.larkAppId, owner.openId);
    const now = this.now();
    this.sweepConfirmations();
    const confirmationToken = randomBytes(32).toString('hex');
    const resolvedChatMode: 'group' | 'topic' = chatMode === 'topic' ? 'topic' : 'group';
    const operationKey = computeOperationKey({
      appId: bot.larkAppId,
      sessionId,
      ownerOpenId: owner.openId,
      mode: parsed.mode,
      chatId,
      originRootMessageId: resolved.rootMessageId,
      targetBotId: verifiedTargetBot?.targetBotId,
      targetBotName: verifiedTargetBot?.displayName,
      safeBodyText,
    });
    // Reuse the original clientRequestId & immutable retention deadline when an
    // active uncertain/in_flight/succeeded attempt for this exact logical
    // operation already exists (including across daemon restarts). Never
    // extends the 10-minute window and never auto-sends. Prefer an authoritative
    // durable `succeeded` receipt over stale RAM `uncertain` so another instance's
    // settlement unblocks idempotent replay.
    const ramOp = this.findInMemoryActiveOperation(operationKey, now);
    const diskOp = this.ledger?.findActiveByOperation(operationKey, now);
    const existingOp = diskOp?.state === 'succeeded'
      ? diskOp
      : (ramOp?.state === 'succeeded' ? ramOp : (diskOp ?? ramOp));
    if (existingOp && existingOp.state !== 'succeeded' && existingOp.channel !== channel) {
      // Feishu uuid dedupe does NOT span different calling apps/channels.
      // Explicitly block cross-channel re-preview/resend while the prior
      // uncertain/in-flight attempt is still within its immutable 10m window.
      throw new NativeOwnerSendError('channel_switch_blocked_uncertain_operation', 409, {
        providerAttempted: false,
        outcomeUnknown: true,
        existingChannel: existingOp.channel,
        requestedChannel: channel,
        clientRequestId: existingOp.clientRequestId,
        retentionExpiresAt: existingOp.retentionExpiresAt,
      });
    }
    if (!existingOp && this.ledger) {
      let atCapacity = false;
      try {
        atCapacity = this.ledger.isAtCapacity(now, operationKey);
      } catch (err) {
        if (err instanceof NativeOwnerSendLedgerError) {
          throw new NativeOwnerSendError('native_owner_send_ledger_unavailable', 503, {
            providerAttempted: false,
            reason: err.reason,
          });
        }
        throw err;
      }
      if (atCapacity) {
        throw new NativeOwnerSendError('native_owner_send_ledger_full', 503, {
          providerAttempted: false,
        });
      }
    }
    const clientRequestId = existingOp?.clientRequestId ?? `nos_${randomBytes(16).toString('hex')}`;
    const createdAt = existingOp?.createdAt ?? now;
    const retentionExpiresAt = existingOp?.retentionExpiresAt ?? (createdAt + CONFIRMATION_RETENTION_MS);
    const expiresAt = Math.min(now + CONFIRMATION_TTL_MS, retentionExpiresAt);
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
      platformAppId: verifiedTargetBot?.platformAppId,
      platformBotId: verifiedTargetBot?.platformBotId,
      safeBodyText,
    });
    const senderName = probe.userAuth.authorizedUserName ?? owner.name;
    const record: StoredConfirmation = {
      confirmationToken,
      clientRequestId,
      operationKey,
      payloadDigest,
      createdAt,
      expiresAt,
      retentionExpiresAt,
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

    this.admitConfirmation(record);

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
        ...(verifiedTargetBot ? {
          targetBot: {
            targetBotId: verifiedTargetBot.targetBotId,
            displayName: verifiedTargetBot.displayName,
            ...(verifiedTargetBot.localBotAppId ? { localBotAppId: verifiedTargetBot.localBotAppId } : {}),
            sameMachineAckSupported: verifiedTargetBot.sameMachineAckSupported,
          },
        } : {}),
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
    if (!isValidNativeOwnerSendSessionId(sessionId)) {
      throw new NativeOwnerSendError('invalid_session_id', 400, { providerAttempted: false });
    }
    const parsed = parseNativeOwnerSendConfirmBody(rawBody);
    const tokenHash = hashConfirmationToken(parsed.confirmationToken);
    // Sweep expired uncertain/succeeded records BEFORE lookup so behavior past
    // the 10-minute retention boundary is identical with or without prior sweeps.
    this.sweepConfirmations(parsed.confirmationToken);
    let record = this.confirmations.get(parsed.confirmationToken);
    if (!record && this.ledger) {
      let restored: ReturnType<NativeOwnerSendLedger['findByTicket']>;
      try {
        restored = this.ledger.findByTicket(tokenHash, this.now());
      } catch (err) {
        if (err instanceof NativeOwnerSendLedgerError) {
          throw new NativeOwnerSendError('native_owner_send_ledger_unavailable', 503, {
            providerAttempted: false,
            reason: err.reason,
          });
        }
        throw err;
      }
      if (restored) {
        const persisted = restored.record;
        const ticket = restored.ticket;
        if (persisted.sessionId !== sessionId) {
          throw new NativeOwnerSendError('confirmation_session_mismatch', 403, { providerAttempted: false });
        }
        const matchesRequestId = persisted.clientRequestId === parsed.clientRequestId
          || ticket.ticketClientRequestId === parsed.clientRequestId;
        if (!matchesRequestId || ticket.payloadDigest !== parsed.payloadDigest) {
          throw new NativeOwnerSendError('confirmation_mismatch', 409, { providerAttempted: false });
        }
        if (persisted.state === 'in_flight') {
          throw new NativeOwnerSendError('send_in_progress', 409, { providerAttempted: false });
        }
        if (persisted.state !== 'succeeded' && this.now() > persisted.retentionExpiresAt) {
          throw new NativeOwnerSendError('confirmation_not_found', 409, { providerAttempted: false });
        }
        const liveBot = this.deps.readBot();
        if (!liveBot || liveBot.larkAppId !== persisted.appId || liveBot.apiOnly === true) {
          if (persisted.state !== 'succeeded') this.ledger.revokeTicket(tokenHash, this.now());
          throw new NativeOwnerSendError('session_not_current', 409, { providerAttempted: false });
        }
        const liveOwner = this.deps.readOwner();
        if (
          liveOwner.state !== 'resolved'
          || liveOwner.openId !== persisted.ownerOpenId
          || (persisted.ownerUnionId && liveOwner.unionId !== persisted.ownerUnionId)
        ) {
          if (persisted.state !== 'succeeded') this.ledger.revokeTicket(tokenHash, this.now());
          throw new NativeOwnerSendError('owner_changed', 409, { providerAttempted: false });
        }
        if (persisted.state === 'succeeded' && persisted.messageId) {
          const ack = persisted.mode === 'dispatch_group_bot'
            ? await this.observeAck({
                appId: persisted.appId,
                chatId: persisted.chatId,
                messageId: persisted.messageId,
                ownerOpenId: persisted.ownerOpenId,
                ownerUnionId: persisted.ownerUnionId,
                targetBotId: persisted.targetBot?.targetBotId,
                targetBotName: persisted.targetBot?.displayName,
                targetBotAppId: persisted.targetBot?.localBotAppId,
                signal: options.signal,
                singleShot: true,
              })
            : null;
          return {
            sent: true,
            replayed: true,
            messageId: persisted.messageId,
            channel: persisted.channel,
            mode: persisted.mode,
            clientRequestId: persisted.clientRequestId,
            chatId: persisted.chatId,
            ...(persisted.originRootMessageId ? { originRootMessageId: persisted.originRootMessageId } : {}),
            ...(persisted.targetBot ? {
              targetBot: {
                targetBotId: persisted.targetBot.targetBotId,
                displayName: persisted.targetBot.displayName,
                ...(persisted.targetBot.localBotAppId ? { localBotAppId: persisted.targetBot.localBotAppId } : {}),
              },
            } : {}),
            ack,
          };
        }
        // Persisted uncertain attempt across daemon restart: never persisted plaintext on disk.
        // Reject stale reply_origin_topic tickets whose live session is chat-scope or moved.
        if (persisted.mode === 'reply_origin_topic') {
          const liveSession = this.deps.findSession(persisted.sessionId);
          const { scope: liveScope, rootMessageId: liveRoot } = liveSession
            ? sessionScopeAndRoot(liveSession)
            : { scope: 'chat' as const, rootMessageId: undefined };
          if (
            !liveSession
            || (liveSession.larkAppId && liveSession.larkAppId !== persisted.appId)
            || nonEmptyString(liveSession.chatId) !== persisted.chatId
            || liveScope !== 'thread'
            || !liveRoot
            || liveRoot !== persisted.originRootMessageId
          ) {
            this.ledger.revokeTicket(tokenHash, this.now());
            throw new NativeOwnerSendError('session_not_current', 409, { providerAttempted: false });
          }
        }
        // Require verified source Bot self open_id before retrying any @Bot dispatch ticket.
        if (persisted.mode === 'dispatch_group_bot') {
          const selfBotOpenId = this.resolveSelfBotOpenId();
          if (!selfBotOpenId) {
            throw new NativeOwnerSendError('self_bot_identity_unknown', 409, { providerAttempted: false });
          }
          if (persisted.targetBot?.targetBotId === selfBotOpenId) {
            this.ledger.revokeTicket(tokenHash, this.now());
            throw new NativeOwnerSendError('target_bot_not_in_chat', 409, { providerAttempted: false });
          }
        }
        // Reject any historical cross-app platform @Bot dispatch record before retry/send.
        if (persisted.channel === 'platform' && persisted.mode === 'dispatch_group_bot') {
          const tb = persisted.targetBot;
          if (!tb?.platformAppId || !tb?.platformBotId) {
            this.ledger.revokeTicket(tokenHash, this.now());
            throw new NativeOwnerSendError('target_bot_binding_unavailable', 409, { providerAttempted: false });
          }
          if (tb.platformAppId !== persisted.appId || tb.platformBotId !== tb.targetBotId) {
            this.ledger.revokeTicket(tokenHash, this.now());
            throw new NativeOwnerSendError('platform_cross_app_bot_dispatch_unsupported', 409, {
              providerAttempted: false,
              availablePaths: ['private_bot_direct', 'reply_origin_topic', 'copy_draft'],
            });
          }
        }
        // Verify live switch and token revocation epoch before allowing retry.
        const gate = evaluateNativeOwnerSendGate(liveBot, 'dashboard_session');
        if (!gate.allowed) {
          this.ledger.revokeTicket(tokenHash, this.now());
          throw new NativeOwnerSendError(gate.code, 403, { providerAttempted: false });
        }
        const liveEpoch = (this.deps.readUserTokenEpoch ?? getUserTokenEpoch)(persisted.appId, persisted.ownerOpenId);
        if (liveEpoch !== ticket.authEpoch) {
          this.ledger.revokeTicket(tokenHash, this.now());
          throw new NativeOwnerSendError('authorization_revoked', 409, { providerAttempted: false });
        }
        if (parsed.bodyText === undefined) {
          throw new NativeOwnerSendError('confirmation_repreview_required', 409, {
            providerAttempted: false,
            outcomeUnknown: true,
            retryHint: 'repreview_same_draft',
            clientRequestId: persisted.clientRequestId,
          });
        }
        const recomputedDigest = computePayloadDigest({
          appId: persisted.appId,
          sessionId: persisted.sessionId,
          ownerOpenId: persisted.ownerOpenId,
          ownerUnionId: persisted.ownerUnionId,
          authEpoch: ticket.authEpoch,
          channel: persisted.channel,
          mode: persisted.mode,
          chatId: persisted.chatId,
          originRootMessageId: persisted.originRootMessageId,
          targetBotId: persisted.targetBot?.targetBotId,
          platformAppId: persisted.targetBot?.platformAppId,
          platformBotId: persisted.targetBot?.platformBotId,
          safeBodyText: parsed.bodyText,
        });
        if (recomputedDigest !== ticket.payloadDigest) {
          throw new NativeOwnerSendError('confirmation_mismatch', 409, { providerAttempted: false });
        }
        record = {
          confirmationToken: parsed.confirmationToken,
          clientRequestId: ticket.ticketClientRequestId ?? persisted.clientRequestId,
          providerClientRequestId: persisted.clientRequestId,
          operationKey: persisted.operationKey,
          payloadDigest: ticket.payloadDigest,
          createdAt: persisted.createdAt,
          expiresAt: ticket.expiresAt,
          retentionExpiresAt: persisted.retentionExpiresAt,
          state: 'uncertain',
          appId: persisted.appId,
          sessionId: persisted.sessionId,
          ownerOpenId: persisted.ownerOpenId,
          ...(persisted.ownerUnionId ? { ownerUnionId: persisted.ownerUnionId } : {}),
          authEpoch: ticket.authEpoch,
          channel: persisted.channel,
          mode: persisted.mode,
          chatId: persisted.chatId,
          chatMode: persisted.chatMode,
          ...(persisted.originRootMessageId ? { originRootMessageId: persisted.originRootMessageId } : {}),
          ...(persisted.targetBot ? { targetBot: persisted.targetBot } : {}),
          safeBodyText: parsed.bodyText,
        };
        this.admitConfirmation(record, record.state === 'uncertain');
      }
    }
    if (!record) {
      throw new NativeOwnerSendError('confirmation_not_found', 409, { providerAttempted: false });
    }
    if (record.state !== 'pending' && record.state !== 'in_flight' && this.now() > record.retentionExpiresAt) {
      this.confirmations.delete(parsed.confirmationToken);
      throw new NativeOwnerSendError('confirmation_not_found', 409, { providerAttempted: false });
    }
    if (record.state === 'pending' && this.now() > record.expiresAt) {
      this.confirmations.delete(parsed.confirmationToken);
      throw new NativeOwnerSendError('confirmation_expired', 409, { providerAttempted: false });
    }
    if (record.sessionId !== sessionId) {
      throw new NativeOwnerSendError('confirmation_session_mismatch', 403, { providerAttempted: false });
    }
    if (record.clientRequestId !== parsed.clientRequestId || record.payloadDigest !== parsed.payloadDigest) {
      throw new NativeOwnerSendError('confirmation_mismatch', 409, { providerAttempted: false });
    }
    if (parsed.bodyText !== undefined && parsed.bodyText !== record.safeBodyText) {
      throw new NativeOwnerSendError('confirmation_mismatch', 409, { providerAttempted: false });
    }
    this.reconcileInFlightRecord(record, this.now());
    if (record.state === 'in_flight') {
      throw new NativeOwnerSendError('send_in_progress', 409, { providerAttempted: false });
    }
    const assertReplayIdentity = (appId: string, ownerOpenId: string, ownerUnionId?: string): void => {
      const liveBot = this.deps.readBot();
      if (!liveBot || liveBot.larkAppId !== appId || liveBot.apiOnly === true) {
        throw new NativeOwnerSendError('session_not_current', 409, { providerAttempted: false });
      }
      const liveOwner = this.deps.readOwner();
      if (
        liveOwner.state !== 'resolved'
        || liveOwner.openId !== ownerOpenId
        || (ownerUnionId && liveOwner.unionId !== ownerUnionId)
      ) {
        throw new NativeOwnerSendError('owner_changed', 409, { providerAttempted: false });
      }
    };
    if (record.state === 'succeeded' && record.messageId) {
      assertReplayIdentity(record.appId, record.ownerOpenId, record.ownerUnionId);
      const ack = record.mode === 'dispatch_group_bot'
        ? await this.observeAck({
            appId: record.appId,
            chatId: record.chatId,
            messageId: record.messageId,
            ownerOpenId: record.ownerOpenId,
            ownerUnionId: record.ownerUnionId,
            targetBotId: record.targetBot?.targetBotId,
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
        clientRequestId: record.providerClientRequestId ?? record.clientRequestId,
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
    // If RAM still shows `uncertain` after another instance already settled
    // this logical operation on disk, replay that authoritative durable receipt
    // BEFORE running mutable switch checks (matching post-restart behavior even
    // if the switch was later toggled off), while still verifying bot/owner identity.
    if (this.ledger && record.state === 'uncertain') {
      let latestSettled: DurableOwnerSendRecord | undefined;
      try {
        const byTicket = this.ledger.findByTicket(tokenHash, this.now());
        if (byTicket?.record.state === 'succeeded' && byTicket.record.messageId) {
          latestSettled = byTicket.record;
        } else {
          const byOp = this.ledger.findActiveByOperation(record.operationKey, this.now());
          if (byOp?.state === 'succeeded' && byOp.messageId) {
            latestSettled = byOp;
          }
        }
      } catch {
        latestSettled = undefined;
      }
      if (latestSettled?.messageId) {
        assertReplayIdentity(record.appId, record.ownerOpenId, record.ownerUnionId);
        record.state = 'succeeded';
        record.messageId = latestSettled.messageId;
        record.channel = latestSettled.channel;
        record.providerClientRequestId = latestSettled.clientRequestId;
        const ack = record.mode === 'dispatch_group_bot'
          ? await this.observeAck({
              appId: record.appId,
              chatId: record.chatId,
              messageId: latestSettled.messageId,
              ownerOpenId: record.ownerOpenId,
              ownerUnionId: record.ownerUnionId,
              targetBotId: record.targetBot?.targetBotId,
              targetBotName: record.targetBot?.displayName,
              targetBotAppId: record.targetBot?.localBotAppId,
              signal: options.signal,
              singleShot: true,
            })
          : null;
        return {
          sent: true,
          replayed: true,
          messageId: latestSettled.messageId,
          channel: latestSettled.channel,
          mode: record.mode,
          clientRequestId: latestSettled.clientRequestId,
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
      const { scope: liveScope, rootMessageId: liveRoot } = sessionScopeAndRoot(liveSession);
      if (
        record.mode === 'reply_origin_topic'
        && (liveScope !== 'thread' || !liveRoot || liveRoot !== record.originRootMessageId)
      ) {
        throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' });
      }
      if (record.mode === 'dispatch_group_bot' && record.targetBot) {
        const selfBotOpenId = this.resolveSelfBotOpenId();
        if (!selfBotOpenId) {
          throw Object.assign(new Error('self_bot_identity_unknown'), { code: 'self_bot_identity_unknown' });
        }
        if (record.targetBot.targetBotId === selfBotOpenId) {
          throw Object.assign(new Error('target_bot_not_in_chat'), { code: 'target_bot_not_in_chat' });
        }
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
      // session moved, target is self) retire even uncertain tickets; transient
      // self_bot_identity_unknown blocks with 0 POSTs without discarding an
      // uncertain ticket's idempotency binding.
      if (code !== 'self_bot_identity_unknown') {
        this.confirmations.delete(parsed.confirmationToken);
        this.ledger?.revokeTicket(tokenHash, this.now());
      }
      throw new NativeOwnerSendError(code, mapSendFailureStatus(code, false), { providerAttempted: false });
    }

    const existingActiveRam = this.findInMemoryActiveOperation(record.operationKey, this.now());
    if (existingActiveRam && existingActiveRam.confirmationToken !== record.confirmationToken) {
      let diskSettled: DurableOwnerSendRecord | undefined;
      if (this.ledger) {
        try {
          const byOp = this.ledger.findActiveByOperation(record.operationKey, this.now());
          if (byOp?.state === 'succeeded' && byOp.messageId) {
            diskSettled = byOp;
          }
        } catch {
          diskSettled = undefined;
        }
      }
      if (diskSettled?.messageId) {
        record.state = 'succeeded';
        record.messageId = diskSettled.messageId;
        record.channel = diskSettled.channel;
        record.providerClientRequestId = diskSettled.clientRequestId;
        if (existingActiveRam.state !== 'in_flight') {
          existingActiveRam.state = 'succeeded';
          existingActiveRam.messageId = diskSettled.messageId;
          existingActiveRam.channel = diskSettled.channel;
          existingActiveRam.providerClientRequestId = diskSettled.clientRequestId;
        }
        // Continue through the normal claimInFlight already_succeeded path so
        // this ticket is atomically bound to the durable record before replay.
      }
      if (!diskSettled?.messageId && existingActiveRam.state === 'succeeded' && existingActiveRam.messageId) {
        record.state = 'succeeded';
        record.messageId = existingActiveRam.messageId;
        record.channel = existingActiveRam.channel;
        record.providerClientRequestId = existingActiveRam.providerClientRequestId ?? existingActiveRam.clientRequestId;
        const ack = record.mode === 'dispatch_group_bot'
          ? await this.observeAck({
              appId: record.appId,
              chatId: record.chatId,
              messageId: existingActiveRam.messageId,
              ownerOpenId: record.ownerOpenId,
              ownerUnionId: record.ownerUnionId,
              targetBotId: record.targetBot?.targetBotId,
              targetBotName: record.targetBot?.displayName,
              targetBotAppId: record.targetBot?.localBotAppId,
              signal: options.signal,
              singleShot: true,
            })
          : null;
        return {
          sent: true,
          replayed: true,
          messageId: existingActiveRam.messageId,
          channel: existingActiveRam.channel,
          mode: record.mode,
          clientRequestId: existingActiveRam.providerClientRequestId ?? existingActiveRam.clientRequestId,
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
      if (!diskSettled?.messageId && existingActiveRam.state !== 'succeeded' && existingActiveRam.channel !== record.channel) {
        throw new NativeOwnerSendError('channel_switch_blocked_uncertain_operation', 409, {
          providerAttempted: false,
          outcomeUnknown: true,
          existingChannel: existingActiveRam.channel,
          requestedChannel: record.channel,
          clientRequestId: existingActiveRam.providerClientRequestId ?? existingActiveRam.clientRequestId,
          retentionExpiresAt: existingActiveRam.retentionExpiresAt,
        });
      }
    }

    const claimOwnerId = `${this.instanceId}:${randomBytes(8).toString('hex')}`;
    const stillOwnsRamClaim = (): boolean =>
      this.confirmations.get(parsed.confirmationToken) === record
      && record.inFlightOwnerId === claimOwnerId;
    const clearRamInFlightMeta = (): void => {
      delete record.inFlightClaimedAt;
      delete record.inFlightOwnerId;
      delete record.ramPreClaimRestoreState;
    };
    record.state = 'in_flight';
    record.inFlightClaimedAt = this.now();
    record.inFlightOwnerId = claimOwnerId;
    record.ramPreClaimRestoreState = previousState === 'uncertain' ? 'uncertain' : 'pending';
    let providerAttempted = false;
    let claimedClientRequestId: string | undefined;
    let claimedPreviousState: 'none' | 'uncertain' = 'none';
    try {
      // Re-verify live target Bot membership in this exact chat before sending.
      if (record.mode === 'dispatch_group_bot' && record.targetBot) {
        const roster = await this.listVerifiedGroupBots(
          initialBot,
          record.chatId,
          { state: 'resolved', openId: record.ownerOpenId, unionId: record.ownerUnionId },
          options.signal,
        );
        if (!stillOwnsRamClaim()) {
          throw new NativeOwnerSendError('send_in_progress', 409, { providerAttempted: false });
        }
        if (!roster.ok) {
          throw new NativeOwnerSendError(
            roster.error,
            roster.error === 'self_bot_identity_unknown' ? 409 : 502,
            { providerAttempted: false },
          );
        }
        const match = roster.bots.find(candidate => candidate.targetBotId === record.targetBot!.targetBotId);
        if (!match || match.displayName !== record.targetBot.displayName) {
          throw new NativeOwnerSendError('target_bot_not_in_chat', 409, { providerAttempted: false });
        }
        if (record.channel === 'platform' && match.nameAmbiguous) {
          throw new NativeOwnerSendError('mention_bot_ambiguous', 409, { providerAttempted: false });
        }
        if (record.channel === 'platform') {
          if (!record.targetBot.platformAppId || !record.targetBot.platformBotId) {
            throw new NativeOwnerSendError('target_bot_binding_unavailable', 409, { providerAttempted: false });
          }
          if (
            record.targetBot.platformAppId !== record.appId
            || record.targetBot.platformBotId !== record.targetBot.targetBotId
          ) {
            throw new NativeOwnerSendError('platform_cross_app_bot_dispatch_unsupported', 409, {
              providerAttempted: false,
              availablePaths: ['private_bot_direct', 'reply_origin_topic', 'copy_draft'],
            });
          }
        }
        // Refresh same-machine ACK binding from the live roster so a newly joined
        // same-name Bot immediately clears any stale `localBotAppId` instead of
        // borrowing another daemon's ACK.
        record.targetBot = {
          ...record.targetBot,
          sameMachineAckSupported: match.sameMachineAckSupported,
        };
        if (match.localBotAppId) {
          record.targetBot.localBotAppId = match.localBotAppId;
        } else {
          delete record.targetBot.localBotAppId;
        }
      }

      if (!stillOwnsRamClaim()) {
        throw new NativeOwnerSendError('send_in_progress', 409, { providerAttempted: false });
      }
      const liveBot = assertLiveAuthority();
      if (this.now() > record.retentionExpiresAt) {
        this.confirmations.delete(parsed.confirmationToken);
        throw new NativeOwnerSendError('confirmation_not_found', 409, { providerAttempted: false });
      }

      let effectiveClientRequestId = record.providerClientRequestId ?? record.clientRequestId;
      let providerRequestId = buildProviderRequestId({
        appId: record.appId,
        sessionId: record.sessionId,
        ownerOpenId: record.ownerOpenId,
        clientRequestId: effectiveClientRequestId,
      });

      // Atomic durable pre-POST claim: blocks cross-instance duplicates, adopts
      // any already-delivered receipt without re-POSTing, and fails closed if
      // durable storage is unavailable or corrupt.
      if (this.ledger) {
        let claim: ClaimInFlightResult;
        try {
          claim = this.ledger.claimInFlight({
            tokenHash,
            payloadDigest: record.payloadDigest,
            ticketExpiresAt: record.expiresAt,
            clientRequestId: effectiveClientRequestId,
            ticketClientRequestId: record.clientRequestId,
            providerUuid: ownerPlatformMessageUuid(providerRequestId),
            operationKey: record.operationKey,
            appId: record.appId,
            sessionId: record.sessionId,
            ownerOpenId: record.ownerOpenId,
            ...(record.ownerUnionId ? { ownerUnionId: record.ownerUnionId } : {}),
            authEpoch: record.authEpoch,
            channel: record.channel,
            mode: record.mode,
            chatId: record.chatId,
            chatMode: record.chatMode,
            ...(record.originRootMessageId ? { originRootMessageId: record.originRootMessageId } : {}),
            ...(record.targetBot ? { targetBot: record.targetBot } : {}),
            createdAt: record.createdAt,
            retentionExpiresAt: record.retentionExpiresAt,
            pid: this.pid,
            instanceId: claimOwnerId,
          }, this.now());
        } catch (err) {
          if (err instanceof NativeOwnerSendLedgerError) {
            if (err.reason === 'capacity_exceeded') {
              throw new NativeOwnerSendError('native_owner_send_ledger_full', 503, {
                providerAttempted: false,
                reason: err.reason,
              });
            }
            throw new NativeOwnerSendError('native_owner_send_ledger_unavailable', 503, {
              providerAttempted: false,
              reason: err.reason,
            });
          }
          throw err;
        }
        if (claim.status === 'already_succeeded') {
          if (!claim.record.messageId) {
            throw new NativeOwnerSendError('native_owner_send_ledger_unavailable', 503, {
              providerAttempted: false,
              reason: 'missing_succeeded_message_id',
            });
          }
          const settled: DurableOwnerSendRecord = claim.record;
          if (this.confirmations.get(parsed.confirmationToken) === record && (stillOwnsRamClaim() || record.state !== 'in_flight')) {
            record.state = 'succeeded';
            record.messageId = settled.messageId;
            record.channel = settled.channel;
            record.providerClientRequestId = settled.clientRequestId;
            clearRamInFlightMeta();
          }
          const ack = record.mode === 'dispatch_group_bot'
            ? await this.observeAck({
                appId: record.appId,
                chatId: record.chatId,
                messageId: settled.messageId!,
                ownerOpenId: record.ownerOpenId,
                ownerUnionId: record.ownerUnionId,
                targetBotId: record.targetBot?.targetBotId,
              targetBotName: record.targetBot?.displayName,
                targetBotAppId: record.targetBot?.localBotAppId,
                signal: options.signal,
                singleShot: true,
              })
            : null;
          return {
            sent: true,
            replayed: true,
            messageId: settled.messageId!,
            channel: settled.channel,
            mode: record.mode,
            clientRequestId: settled.clientRequestId,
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
        if (claim.status === 'in_flight') {
          throw new NativeOwnerSendError('send_in_progress', 409, { providerAttempted: false });
        }
        if (claim.status === 'channel_mismatch') {
          throw new NativeOwnerSendError('channel_switch_blocked_uncertain_operation', 409, {
            providerAttempted: false,
            outcomeUnknown: true,
            existingChannel: claim.record.channel,
            requestedChannel: record.channel,
            clientRequestId: claim.record.clientRequestId,
            retentionExpiresAt: claim.record.retentionExpiresAt,
          });
        }
        effectiveClientRequestId = claim.record.clientRequestId;
        record.providerClientRequestId = effectiveClientRequestId;
        record.createdAt = claim.record.createdAt;
        record.retentionExpiresAt = claim.record.retentionExpiresAt;
        claimedClientRequestId = effectiveClientRequestId;
        claimedPreviousState = claim.previousState;
        providerRequestId = buildProviderRequestId({
          appId: record.appId,
          sessionId: record.sessionId,
          ownerOpenId: record.ownerOpenId,
          clientRequestId: effectiveClientRequestId,
        });
      }

      // Past durable claim (or entering direct provider send): any lease stall
      // from here onward must recover to `uncertain`, never back to `pending`.
      delete record.ramPreClaimRestoreState;
      record.inFlightClaimedAt = this.now();

      const assertLiveAuthorityAndClaim = (): NativeOwnerSendBotConfig => {
        if (!stillOwnsRamClaim()) {
          throw Object.assign(new Error('send_in_progress'), { code: 'send_in_progress' });
        }
        return assertLiveAuthority();
      };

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
            required: true,
          },
          beforeEcho: () => {
            assertLiveAuthorityAndClaim();
          },
          beforeSend: () => {
            assertLiveAuthorityAndClaim();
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
        const dispatchTarget = record.mode === 'dispatch_group_bot' ? record.targetBot : undefined;
        if (dispatchTarget && (!dispatchTarget.platformAppId || !dispatchTarget.platformBotId)) {
          throw new NativeOwnerSendError('target_bot_binding_unavailable', 409, { providerAttempted: false });
        }
        if (
          dispatchTarget
          && (dispatchTarget.platformAppId !== record.appId || dispatchTarget.platformBotId !== dispatchTarget.targetBotId)
        ) {
          throw new NativeOwnerSendError('platform_cross_app_bot_dispatch_unsupported', 409, {
            providerAttempted: false,
            availablePaths: ['private_bot_direct', 'reply_origin_topic', 'copy_draft'],
          });
        }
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
          ...(dispatchTarget ? {
            mentions: [{
              botName: dispatchTarget.displayName,
              name: dispatchTarget.displayName,
              expectedPlatformAppId: dispatchTarget.platformAppId,
              expectedPlatformBotId: dispatchTarget.platformBotId,
            }],
            verifyBotMentions: async ({ platformAppId, resolvedMentions }) => {
              // Post-platform-roster re-verification right before POST: require
              // live grant app === source Bot app (same open_id namespace), exact
              // bot_id match, and live Source Bot roster confirmation.
              if (!platformAppId || platformAppId !== record.appId) {
                throw Object.assign(new Error('platform_cross_app_bot_dispatch_unsupported'), {
                  code: 'platform_cross_app_bot_dispatch_unsupported',
                });
              }
              if (
                platformAppId !== dispatchTarget.platformAppId
                || resolvedMentions.length !== 1
                || resolvedMentions[0]!.platformBotId !== dispatchTarget.targetBotId
              ) {
                throw Object.assign(new Error('mention_bot_identity_mismatch'), {
                  code: 'mention_bot_identity_mismatch',
                });
              }
              const selfBotOpenId = this.resolveSelfBotOpenId();
              if (!selfBotOpenId) {
                throw Object.assign(new Error('self_bot_identity_unknown'), {
                  code: 'self_bot_identity_unknown',
                });
              }
              if (dispatchTarget.targetBotId === selfBotOpenId) {
                throw Object.assign(new Error('target_bot_not_in_chat'), {
                  code: 'target_bot_not_in_chat',
                });
              }
              const liveSource = await this.fetchCompleteSourceBotRoster(record.chatId, options.signal);
              if (!liveSource.ok) {
                throw Object.assign(new Error(liveSource.error), { code: liveSource.error });
              }
              const liveTarget = liveSource.rawItems.find(b => b.botId === dispatchTarget.targetBotId);
              const liveNameMatches = liveSource.rawItems.filter(b => b.botName === dispatchTarget.displayName);
              if (!liveTarget || liveTarget.botName !== dispatchTarget.displayName) {
                throw Object.assign(new Error('target_bot_not_in_chat'), { code: 'target_bot_not_in_chat' });
              }
              if (liveNameMatches.length !== 1) {
                throw Object.assign(new Error('mention_bot_ambiguous'), { code: 'mention_bot_ambiguous' });
              }
            },
          } : {}),
          clientRequestId: providerRequestId,
          echo: {
            chatIds: [record.chatId],
            owner: {
              openId: record.ownerOpenId,
              ...(record.ownerUnionId ? { unionId: record.ownerUnionId } : {}),
            },
            required: true,
          },
          ...(options.signal ? { signal: options.signal } : {}),
          beforeGrant: () => {
            assertLiveAuthorityAndClaim();
          },
          beforeSend: () => {
            assertLiveAuthorityAndClaim();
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

      let keepInMemoryReceipt = true;
      let authoritativeMessageId = messageId;
      let authoritativeChannel: NativeOwnerSendChannel = record.channel;
      if (this.ledger && claimedClientRequestId) {
        const settle = this.ledger.settleSucceeded(
          claimedClientRequestId,
          claimOwnerId,
          messageId,
          openMessageId,
          this.now(),
        );
        if (!settle.settled) {
          if (settle.reason === 'already_succeeded' && settle.authoritativeRecord?.messageId) {
            // Another instance took over and already settled a durable receipt:
            // preserve that authoritative receipt in RAM for all future replays,
            // while still returning this completed call's own messageId.
            authoritativeMessageId = settle.authoritativeRecord.messageId;
            authoritativeChannel = settle.authoritativeRecord.channel;
          } else if (settle.reason === 'storage_error' || settle.reason === 'invalid_record') {
            // Feishu accepted the send and no ownership takeover was observed:
            // retain RAM receipt so same-process retries do not re-POST.
            keepInMemoryReceipt = true;
          } else {
            // Another instance currently holds an active in_flight claim (or our
            // lease was reconciled/pruned): drop this stale RAM entry so subsequent
            // calls consult the authoritative durable ledger instead of preempting it.
            keepInMemoryReceipt = false;
          }
        }
      }
      if (keepInMemoryReceipt) {
        if (this.confirmations.get(parsed.confirmationToken) === record && (stillOwnsRamClaim() || record.state !== 'in_flight')) {
          record.state = 'succeeded';
          record.messageId = authoritativeMessageId;
          record.channel = authoritativeChannel;
          clearRamInFlightMeta();
        }
      } else if (stillOwnsRamClaim()) {
        this.confirmations.delete(parsed.confirmationToken);
      }
      const sentMeta = {
        appId: record.appId,
        chatId: record.chatId,
        ownerOpenId: record.ownerOpenId,
        ...(record.ownerUnionId ? { ownerUnionId: record.ownerUnionId } : {}),
        ...(record.targetBot?.targetBotId ? { targetBotId: record.targetBot.targetBotId } : {}),
        ...(record.targetBot?.displayName ? { targetBotName: record.targetBot.displayName } : {}),
        ...(record.targetBot?.localBotAppId ? { targetBotAppId: record.targetBot.localBotAppId } : {}),
        sentAt: this.now(),
      };
      this.sentMessagesBySession.set(`${record.sessionId}\0${messageId}`, sentMeta);
      if (authoritativeMessageId !== messageId) {
        this.sentMessagesBySession.set(`${record.sessionId}\0${authoritativeMessageId}`, sentMeta);
      }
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
            targetBotId: record.targetBot?.targetBotId,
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
        clientRequestId: record.providerClientRequestId ?? record.clientRequestId,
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
      const ownsRam = stillOwnsRamClaim();
      if (providerAttempted) {
        const settleUncertainRes = this.ledger && claimedClientRequestId
          ? this.ledger.settleUncertain(claimedClientRequestId, claimOwnerId, this.now())
          : { updated: true };
        if (
          !settleUncertainRes.updated
          && settleUncertainRes.authoritativeRecord?.state === 'succeeded'
          && settleUncertainRes.authoritativeRecord.messageId
        ) {
          if (this.confirmations.get(parsed.confirmationToken) === record && (ownsRam || record.state !== 'in_flight')) {
            record.state = 'succeeded';
            record.messageId = settleUncertainRes.authoritativeRecord.messageId;
            record.channel = settleUncertainRes.authoritativeRecord.channel;
            clearRamInFlightMeta();
          }
        } else if (ownsRam) {
          if (!settleUncertainRes.updated && settleUncertainRes.authoritativeRecord?.state === 'in_flight') {
            this.confirmations.delete(parsed.confirmationToken);
          } else {
            record.state = 'uncertain';
            clearRamInFlightMeta();
          }
        }
      } else {
        const code = error instanceof NativeOwnerSendError
          ? error.code
          : (error as { code?: string })?.code ?? 'native_owner_send_failed';
        const terminalAuthority = isTerminalOwnerSendAuthority(code);
        const releaseRes = this.ledger && claimedClientRequestId
          ? this.ledger.releaseNotDelivered(
              claimedClientRequestId,
              tokenHash,
              claimOwnerId,
              claimedPreviousState,
              terminalAuthority,
              this.now(),
            )
          : { updated: true };
        if (
          !releaseRes.updated
          && releaseRes.authoritativeRecord?.state === 'succeeded'
          && releaseRes.authoritativeRecord.messageId
        ) {
          if (this.confirmations.get(parsed.confirmationToken) === record && (ownsRam || record.state !== 'in_flight')) {
            record.state = 'succeeded';
            record.messageId = releaseRes.authoritativeRecord.messageId;
            record.channel = releaseRes.authoritativeRecord.channel;
            clearRamInFlightMeta();
          }
        } else if (ownsRam) {
          if (terminalAuthority) {
            this.confirmations.delete(parsed.confirmationToken);
            this.ledger?.revokeTicket(tokenHash, this.now());
          } else if (!releaseRes.updated && releaseRes.authoritativeRecord?.state === 'in_flight') {
            this.confirmations.delete(parsed.confirmationToken);
          } else if (!releaseRes.updated && releaseRes.authoritativeRecord?.state === 'uncertain') {
            record.state = 'uncertain';
            clearRamInFlightMeta();
          } else {
            record.state = claimedPreviousState === 'uncertain' ? 'uncertain' : previousState;
            clearRamInFlightMeta();
          }
        }
      }
      if (error instanceof NativeOwnerSendError) {
        if (
          (previousState === 'uncertain' || claimedPreviousState === 'uncertain')
          && !providerAttempted
          && !isTerminalOwnerSendAuthority(error.code)
        ) {
          // The previous provider attempt is still uncertain even if this
          // pre-POST retry failed. Preserve that fact so the UI keeps the
          // same-request-key retry instead of misreporting a fresh hard failure.
          throw new NativeOwnerSendError(error.code, error.status, {
            ...error.details,
            outcomeUnknown: true,
            retryHint: 'reuse_confirmation',
          });
        }
        throw error;
      }
      const code = (error as { code?: string })?.code ?? 'native_owner_send_failed';
      const keepUncertain = providerAttempted
        || ((previousState === 'uncertain' || claimedPreviousState === 'uncertain') && !isTerminalOwnerSendAuthority(code));
      throw new NativeOwnerSendError(code, mapSendFailureStatus(code, providerAttempted), {
        providerAttempted,
        ...(keepUncertain ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
      });
    }
  }

  /** Read-only ACK refresh for a message sent from this session. */
  async queryMessageAck(
    sessionId: string,
    messageId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ messageId: string; ack: StewardAckResult }> {
    if (!isValidNativeOwnerSendSessionId(sessionId)) {
      throw new NativeOwnerSendError('invalid_session_id', 400);
    }
    const cleanId = nonEmptyString(messageId);
    if (!cleanId || !MESSAGE_ID_RE.test(cleanId)) {
      throw new NativeOwnerSendError('invalid_message_id', 400);
    }
    let sent = this.sentMessagesBySession.get(`${sessionId}\0${cleanId}`);
    if (!sent && this.ledger) {
      const persisted = this.ledger.findSucceededByMessage(sessionId, cleanId, this.now());
      if (persisted) {
        sent = {
          appId: persisted.appId,
          chatId: persisted.chatId,
          ownerOpenId: persisted.ownerOpenId,
          ...(persisted.ownerUnionId ? { ownerUnionId: persisted.ownerUnionId } : {}),
          ...(persisted.targetBot?.targetBotId ? { targetBotId: persisted.targetBot.targetBotId } : {}),
          ...(persisted.targetBot?.displayName ? { targetBotName: persisted.targetBot.displayName } : {}),
          ...(persisted.targetBot?.localBotAppId ? { targetBotAppId: persisted.targetBot.localBotAppId } : {}),
          sentAt: persisted.updatedAt,
        };
      }
    }
    if (!sent) {
      throw new NativeOwnerSendError('message_not_found_in_session', 404);
    }
    const ack = await this.observeAck({
      appId: sent.appId,
      chatId: sent.chatId,
      messageId: cleanId,
      ownerOpenId: sent.ownerOpenId,
      ownerUnionId: sent.ownerUnionId,
      targetBotId: sent.targetBotId,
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
    targetBotId?: string;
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
    let targetBotAppId = input.targetBotAppId;
    if (input.targetBotName) {
      // Every ACK path, including successful replay fast paths, must use the
      // current roster. A name without immutable target ID is never sufficient.
      targetBotAppId = undefined;
      const liveBot = input.targetBotId ? this.deps.readBot() : undefined;
      if (liveBot?.larkAppId === input.appId && input.targetBotId) {
        const roster = await this.listVerifiedGroupBots(
          liveBot,
          input.chatId,
          { state: 'resolved', openId: input.ownerOpenId, unionId: input.ownerUnionId },
          input.signal,
        );
        if (roster.ok) {
          const match = roster.bots.find(candidate => candidate.targetBotId === input.targetBotId);
          if (match?.displayName === input.targetBotName) targetBotAppId = match.localBotAppId;
        }
      }
    }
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
      // Strict ACK identity binding: only attribute local ACK when the target
      // Bot was uniquely bound to a concrete `localBotAppId`. Never fall back
      // to display-name or chat-wide matching, which could borrow another
      // same-name local daemon's receipt.
      if (!targetBotAppId) {
        const hasSameNameLocalDaemon = Boolean(
          input.targetBotName
          && sameOwner.some(daemon => daemon.botName?.trim() === input.targetBotName),
        );
        return {
          ...base,
          status: hasSameNameLocalDaemon ? 'unconfirmed_timeout' : 'no_local_daemon',
          ...(hasSameNameLocalDaemon ? { reason: 'target_bot_unbound' } : {}),
          waitedMs: Math.max(0, this.now() - startedAt),
          checkedDaemons: 0,
        };
      }
      const targets = sameOwner.filter(daemon => daemon.botAppId === targetBotAppId);
      checkedDaemons = targets.length;
      if (targets.length !== 1) {
        return {
          ...base,
          status: targets.length === 0 ? 'no_local_daemon' : 'unconfirmed_timeout',
          waitedMs: Math.max(0, this.now() - startedAt),
          checkedDaemons: 0,
        };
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
