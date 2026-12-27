import type { Locale } from '../i18n/index.js';
import {
  addAuthLinkButtons,
  AuthLinkWriteCancelledError,
  authorizationAttemptMayHaveCommitted,
  deliverAuthLink,
  type AuthLinkButton,
  type AuthLinkDelivery,
  type OutOfRangeEscalation,
} from './auth-link-delivery.js';
import { sessionAuthRequests } from './session-auth-requests.js';
import {
  handleCallbackUrlDetailed,
  isCallbackUrl,
  reissueAuthorizationCodeWithLoopback,
  type UserAuthorizationPollResult,
  type UserAuthorizationRequest,
} from '../utils/user-token.js';
import { logger } from '../utils/logger.js';
import { redactAuthorizationLogDetail } from '../utils/authorization-log.js';
import { consumeBoundBotOAuthCallback } from './bound-oauth-callback.js';
import {
  deleteEphemeralCard,
  sendEphemeralCard,
  sendUserMessage,
  updateMessage,
} from '../im/lark/client.js';
import type { CardActionData } from '../im/lark/card-handler.js';
import {
  BOTMUX_CALLBACK_MARKER_KEY,
  isAcceptedBotmuxCallbackMarker,
} from '../im/lark/callback-button-marker.js';
import {
  newUserAuthorizationCardRecoveryId,
  listUserAuthorizationCardRecovery,
  readUserAuthorizationCardRecovery,
  registerUserAuthorizationCardRecoveryHandler,
  userAuthorizationCardRecoveryHandler,
  withUserAuthorizationCardRecoveryLock,
  writeUserAuthorizationCardRecovery,
  type UserAuthorizationCardRecoveryBinding,
  type UserAuthorizationCardRecoveryDescriptor,
  type UserAuthorizationCardRecoveryHandler,
} from './user-authorization-card-recovery.js';

export { registerUserAuthorizationCardRecoveryHandler };
export type { UserAuthorizationCardRecoveryBinding, UserAuthorizationCardRecoveryDescriptor };

export const USER_OAUTH_LOOPBACK_ACTION = 'user_oauth_loopback';
export const USER_OAUTH_SUBMIT_ACTION = 'user_oauth_callback_submit';
export const USER_OAUTH_RESTART_ACTION = 'user_oauth_restart';
export const USER_OAUTH_CALLBACK_FIELD = 'oauth_callback_url';

const TEXT = {
  zh: {
    title: '飞书用户授权', purpose: (bot: string) => `Bot：**${bot}** 请求以你本人的身份访问飞书。`,
    scopes: '本次申请权限', validity: '授权链接 5 分钟内有效，仅可完成一次。',
    authorize: '前往飞书授权', automatic: '点击按钮并在飞书同意后，将自动完成授权，无需复制链接。',
    loopback: '授权后浏览器可能停在无法打开的本机地址，这是预期现象。请复制地址栏完整链接，粘贴到下方表单。',
    loopbackButton: '遇到 20029？改用本机回调授权', loopbackHint: '将签发新的本机回调链接，原链接立即失效。',
    repair: '在 Dashboard 全局设置或会话群标签里点「修复开放平台回调」，即可永久免粘贴。',
    input: '粘贴回调链接', submit: '提交回调链接', retry: '重新发起授权',
    done: '✅ 授权已完成', doneDetail: '凭证已安全保存，等待中的操作会自动继续。',
    expired: '授权链接已过期，请重新发起授权。', failed: '授权未完成',
    mismatch: '实际授权账号与发起人不一致，本次等待不会使用他人的凭证。请本人重新授权。',
    missing: '飞书未授予以下权限', review: '应用新版本仍在企业审核，权限需审核通过后才会生效。',
    denied: '这张授权卡不属于当前账号，或已经失效。', invalid: '请粘贴这张授权卡对应、带 code 和 state 的完整回调链接。',
    submitted: '回调链接已提交', switched: '已改用本机回调，请使用新链接授权。',
    scopeLabels: {
      'im:message:readonly': '读取你收到的消息', offline_access: '保持授权并自动续期',
      'im:chat:read': '读取群聊信息', 'im:chat.members:write_only': '邀请机器人加入你所在的群', 'im:chat': '读取群信息并管理群成员',
      'im:resource': '读取消息中的文件与图片', 'im:message.send_as_user': '以你的身份发送消息（高敏）',
      'docs:document.subscription': '订阅文档评论动态', 'docs:event:subscribe': '订阅云文档事件',
      'docs:document.comment:read': '读取文档评论', 'docs:document.comment:create': '创建和回复文档评论',
      'wiki:wiki:readonly': '读取知识库文档信息',
    } as Record<string, string>,
  },
  en: {
    title: 'Lark user authorization', purpose: (bot: string) => `Bot: **${bot}** requests access to Lark as you.`,
    scopes: 'Requested permissions', validity: 'The authorization link is valid for 5 minutes and can be used once.',
    authorize: 'Authorize in Lark', automatic: 'Approve in Lark and authorization completes automatically — no link copying needed.',
    loopback: 'After approval, the browser may stop at an unreachable local address. That is expected: copy the full address-bar URL into this form.',
    loopbackButton: 'Error 20029? Use local callback', loopbackHint: 'This issues a new loopback link and invalidates the old one.',
    repair: 'To avoid paste-back permanently, use “Fix Open Platform callback” in Dashboard settings or a session-group tag.',
    input: 'Paste callback URL', submit: 'Submit callback URL', retry: 'Start a new authorization',
    done: '✅ Authorization completed', doneDetail: 'Your credential is saved and the waiting operation can continue.',
    expired: 'The authorization link expired. Start a new one.', failed: 'Authorization was not completed',
    mismatch: 'The approving account differs from the requester. This request will never use another person’s credential. Ask the requester to authorize again.',
    missing: 'Lark did not grant these permissions', review: 'The app version is still under tenant review; these permissions become available only after approval.',
    denied: 'This authorization card belongs to another account or is no longer valid.', invalid: 'Paste the complete callback URL for this card, including its matching code and state.',
    submitted: 'Callback URL submitted', switched: 'Switched to loopback. Use the new link to authorize.',
    scopeLabels: {
      'im:message:readonly': 'Read messages sent to you', offline_access: 'Keep authorization and renew it automatically',
      'im:chat:read': 'Read chat information', 'im:chat.members:write_only': 'Invite the bot to groups you belong to', 'im:chat': 'Read chats and manage group members',
      'im:resource': 'Read message files and images', 'im:message.send_as_user': 'Send messages as you (sensitive)',
      'docs:document.subscription': 'Subscribe to document comment updates', 'docs:event:subscribe': 'Subscribe to cloud document events',
      'docs:document.comment:read': 'Read document comments', 'docs:document.comment:create': 'Create and reply to document comments',
      'wiki:wiki:readonly': 'Read wiki document information',
    } as Record<string, string>,
  },
};

type Terminal = { kind: 'success' | 'failed' | 'expired'; detail?: string; missingScopes?: string[]; inReview?: boolean };

function callbackValue(action: string, state: string, cardId?: string) {
  return { action, state, ...(cardId ? { card_id: cardId } : {}), card_nonce: `${action}:${state}` };
}

function scopeLabel(scope: string, locale: Locale | undefined): string {
  const en = locale === 'en';
  const known = TEXT[en ? 'en' : 'zh'].scopeLabels[scope];
  if (known) return known;
  if (scope.includes(':readonly') || scope.endsWith(':read')) return en ? 'Read the corresponding Lark data' : '读取对应的飞书数据';
  if (scope.includes(':write') || scope.includes(':create') || scope.includes(':update')) return en ? 'Change the corresponding Lark data' : '修改对应的飞书数据';
  return en ? 'Access the corresponding Lark capability' : '使用对应的飞书能力';
}

const MAX_CALLBACK_URL_LENGTH = 4096;

function parseRedirectUri(authUrl: string): URL | null {
  try {
    const parsedAuthUrl = new URL(authUrl);
    const rawRedirect = parsedAuthUrl.searchParams.get('redirect_uri');
    if (!rawRedirect) return null;
    return new URL(rawRedirect);
  } catch {
    return null;
  }
}

function parseLoopbackRedirectUri(authUrl: string): URL | null {
  const redirect = parseRedirectUri(authUrl);
  if (!redirect) return null;
  if (redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || !redirect.port) return null;
  if (redirect.username || redirect.password) return null;
  return redirect;
}

function isLoopbackAuthorization(authorization: UserAuthorizationRequest): boolean {
  return authorization.flow === 'authorization_code' && parseLoopbackRedirectUri(authorization.authUrl) !== null;
}

type CallbackUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

function validateSubmittedCallbackUrl(
  pasted: unknown,
  expectedState: string,
  authorization: UserAuthorizationRequest,
): CallbackUrlValidationResult {
  if (typeof pasted !== 'string') return { ok: false, reason: 'callback_url_invalid' };
  const trimmed = pasted.trim();
  if (!trimmed || trimmed.length > MAX_CALLBACK_URL_LENGTH || !isCallbackUrl(trimmed)) {
    return { ok: false, reason: 'callback_url_invalid' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'callback_url_invalid' };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    return { ok: false, reason: 'callback_url_invalid' };
  }
  const states = parsed.searchParams.getAll('state');
  const codes = parsed.searchParams.getAll('code');
  if (states.length !== 1 || codes.length !== 1 || !codes[0]?.trim()) {
    return { ok: false, reason: 'callback_params_invalid' };
  }
  if (states[0] !== expectedState) {
    return { ok: false, reason: 'callback_state_mismatch' };
  }
  const expectedLoopback = parseLoopbackRedirectUri(authorization.authUrl);
  if (expectedLoopback && (parsed.origin !== expectedLoopback.origin || parsed.pathname !== expectedLoopback.pathname)) {
    return { ok: false, reason: 'callback_origin_mismatch' };
  }
  return { ok: true, url: trimmed };
}

export function buildUserAuthorizationCard(input: {
  appId: string;
  botName: string;
  openId: string;
  authorization: UserAuthorizationRequest;
  locale?: Locale;
  /** Why this local Bot-app authorization is being used after a platform refusal. */
  notice?: string;
  /** Override the success hint when the user must retry explicitly. */
  successDetail?: string;
  terminal?: Terminal;
  error?: string;
  canRetry?: boolean;
  /** Durable binding id, present only on explicitly recoverable local cards. */
  cardId?: string;
}): Record<string, unknown> {
  const en = input.locale === 'en';
  const L = TEXT[en ? 'en' : 'zh'];
  const state = input.authorization.state ?? '';
  const loopback = isLoopbackAuthorization(input.authorization);
  const terminal = input.terminal;
  const elements: unknown[] = [
    { tag: 'markdown', content: `${L.purpose(input.botName)}\n\n**${L.scopes}：**\n${input.authorization.scopes.map(scope => `- ${scopeLabel(scope, input.locale)}\n  \`${scope}\``).join('\n')}` },
  ];
  if (input.notice) elements.push({ tag: 'markdown', content: `<font color='grey'>${input.notice}</font>` });
  if (terminal?.kind === 'success') {
    elements.push({ tag: 'markdown', content: `**${L.done}**\n${input.successDetail ?? L.doneDetail}` });
    if (terminal.detail) elements.push({ tag: 'markdown', content: terminal.detail });
  } else {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${L.validity}</font>` });
    if (terminal?.kind === 'expired') elements.push({ tag: 'markdown', content: L.expired });
    if (input.error || terminal?.kind === 'failed') {
      elements.push({ tag: 'markdown', content: `**${L.failed}**：${input.error ?? terminal?.detail ?? ''}` });
    }
    if (terminal?.missingScopes?.length) {
      elements.push({ tag: 'markdown', content: `**${L.missing}：**\n${terminal.missingScopes.map(scope => `- ${scopeLabel(scope, input.locale)} \`${scope}\``).join('\n')}${terminal.inReview ? `\n${L.review}` : ''}` });
    }
    if (!terminal && !input.error) {
      elements.push({ tag: 'button', text: { tag: 'plain_text', content: L.authorize }, type: 'primary', width: 'fill', behaviors: [{ type: 'open_url', default_url: input.authorization.authUrl }] });
      elements.push({ tag: 'markdown', content: loopback ? L.loopback : L.automatic });
      if (loopback) {
        elements.push({
          tag: 'form', name: `oauth_${state.slice(0, 12)}`,
          elements: [
            { tag: 'input', name: USER_OAUTH_CALLBACK_FIELD, input_type: 'text', width: 'fill', required: true, max_length: 1000, placeholder: { tag: 'plain_text', content: L.input } },
            { tag: 'button', name: 'oauth_callback_submit', text: { tag: 'plain_text', content: L.submit }, type: 'primary', width: 'fill', form_action_type: 'submit', behaviors: [{ type: 'callback', value: callbackValue(USER_OAUTH_SUBMIT_ACTION, state, input.cardId) }] },
          ],
        });
      } else if (input.authorization.flow === 'authorization_code') {
        elements.push({ tag: 'button', text: { tag: 'plain_text', content: L.loopbackButton }, type: 'default', width: 'fill', behaviors: [{ type: 'callback', value: callbackValue(USER_OAUTH_LOOPBACK_ACTION, state, input.cardId) }] });
        elements.push({ tag: 'markdown', content: `<font color='grey'>${L.loopbackHint}\n${L.repair}</font>` });
      }
    } else if (input.canRetry && state) {
      elements.push({ tag: 'button', text: { tag: 'plain_text', content: L.retry }, type: 'primary', width: 'fill', behaviors: [{ type: 'callback', value: callbackValue(USER_OAUTH_RESTART_ACTION, state, input.cardId) }] });
    }
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: { title: { tag: 'plain_text', content: terminal?.kind === 'success' ? L.done : L.title }, template: terminal?.kind === 'success' ? 'green' : terminal ? 'orange' : 'blue' },
    body: { direction: 'vertical', elements },
  };
}

interface CardRecord {
  appId: string;
  botName: string;
  openId: string;
  locale?: Locale;
  notice?: string;
  successDetail?: string;
  /** Extra private capabilities rendered beside the primary OAuth button.
   * In-memory only: durable recovery rejects compound cards. */
  additionalLinks?: readonly AuthLinkButton[];
  authorization: UserAuthorizationRequest;
  expiresAt: number;
  delivery: AuthLinkDelivery;
  messageId: string;
  chatId?: string;
  isCurrent?: () => boolean;
  restart?: (previous: UserAuthorizationRequest, delivery: AuthLinkDelivery) => Promise<UserAuthorizationRequest>;
  recoveryId?: string;
  recovery?: UserAuthorizationCardRecoveryDescriptor;
  recoveryHandler?: UserAuthorizationCardRecoveryHandler;
  continuationStatus?: 'pending' | 'done';
  restarting?: Promise<boolean>;
  submitting?: Promise<unknown>;
  loopbacking?: Promise<void>;
  terminal?: Terminal;
  settledAt?: number;
  error?: string;
  timer?: ReturnType<typeof setTimeout>;
  polling?: boolean;
  disposed?: boolean;
}

const cards = new Map<string, CardRecord>();
const activeRecords = new Set<CardRecord>();
const recoveredRecords = new Map<string, Promise<CardRecord>>();
const recoveryCompletions = new Map<string, Promise<void>>();
const RECOVERY_COMPLETION_RETRY_BASE_MS = 1_000;
const RECOVERY_COMPLETION_MAX_ATTEMPTS = 5;
const MAX_TERMINAL_CARD_RECORDS = 500;
const TERMINAL_SUCCESS_TTL_MS = 10 * 60 * 1_000;
const TERMINAL_RETRYABLE_TTL_MS = 24 * 60 * 60 * 1_000;
let resetGeneration = 0;

function pruneTerminalCards(now = Date.now(), preserve?: CardRecord): void {
  const terminalEntries: Array<[string, CardRecord]> = [];
  for (const [key, entry] of cards.entries()) {
    if (!entry.terminal || entry === preserve || entry.restarting || entry.submitting || entry.loopbacking) continue;
    const ttl = entry.terminal.kind === 'success' ? TERMINAL_SUCCESS_TTL_MS : TERMINAL_RETRYABLE_TTL_MS;
    if (entry.settledAt !== undefined && now - entry.settledAt >= ttl) {
      cards.delete(key);
      continue;
    }
    terminalEntries.push([key, entry]);
  }
  const cap = preserve?.terminal ? Math.max(0, MAX_TERMINAL_CARD_RECORDS - 1) : MAX_TERMINAL_CARD_RECORDS;
  if (terminalEntries.length <= cap) return;
  terminalEntries.sort(([, a], [, b]) => {
    const aSuccess = a.terminal?.kind === 'success' ? 0 : 1;
    const bSuccess = b.terminal?.kind === 'success' ? 0 : 1;
    if (aSuccess !== bSuccess) return aSuccess - bSuccess;
    return (a.settledAt ?? 0) - (b.settledAt ?? 0);
  });
  let excess = terminalEntries.length - cap;
  for (const [key] of terminalEntries) {
    if (excess <= 0) break;
    cards.delete(key);
    excess -= 1;
  }
}

function recoveryBinding(record: CardRecord, status: 'active' | 'success' = 'active'): UserAuthorizationCardRecoveryBinding | null {
  if (!record.recoveryId || !record.recovery || !record.authorization.state) return null;
  if (record.delivery !== 'inline' && record.delivery !== 'dm' && record.delivery !== 'ephemeral') return null;
  return {
    version: 1,
    cardId: record.recoveryId,
    state: record.authorization.state,
    status,
    ...(record.continuationStatus ? { continuationStatus: record.continuationStatus } : {}),
    appId: record.appId,
    botName: record.botName,
    openId: record.openId,
    ...(record.locale ? { locale: record.locale } : {}),
    ...(record.notice ? { notice: record.notice } : {}),
    ...(record.successDetail ? { successDetail: record.successDetail } : {}),
    messageId: record.messageId,
    ...(record.chatId ? { chatId: record.chatId } : {}),
    delivery: record.delivery,
    authUrl: record.authorization.authUrl,
    scopes: [...record.authorization.scopes],
    expiresAt: record.expiresAt,
    recovery: record.recovery,
    updatedAt: Date.now(),
  };
}

function persistRecovery(record: CardRecord, status: 'active' | 'success' = 'active'): void {
  if (!record.messageId) return;
  const binding = recoveryBinding(record, status);
  if (!binding) return;
  try { writeUserAuthorizationCardRecovery(binding); }
  catch (error) {
    // A missing/stale durable binding fails closed on the next click. Never turn
    // a completed OAuth grant into a failure merely because its retry metadata
    // could not be updated.
    logger.warn(`[user-oauth-card] recovery binding persist failed: ${redactForLog(error)}`);
  }
}

function runRecoveryCompletion(
  binding: UserAuthorizationCardRecoveryBinding,
  handler: UserAuthorizationCardRecoveryHandler,
  record?: CardRecord,
): Promise<void> {
  const existing = recoveryCompletions.get(binding.cardId);
  if (existing) return existing;
  const generation = resetGeneration;
  const current = () => {
    if (generation !== resetGeneration || record?.disposed) return false;
    try { return handler.isCurrent?.(binding) !== false; }
    catch { return false; }
  };
  const pending = (async () => {
    for (let attempt = 1; attempt <= RECOVERY_COMPLETION_MAX_ATTEMPTS; attempt += 1) {
      if (!current()) return;
      try {
        const outcome = await handler.completed!(binding);
        // A reset/restart or policy revocation during an in-flight continuation
        // leaves the durable phase pending. Only the same live generation may
        // mark the idempotent operation done.
        if (!current() || outcome === 'auth_required') return;
        if (outcome) {
          writeUserAuthorizationCardRecovery({ ...binding, continuationStatus: 'done' });
          if (record) record.continuationStatus = 'done';
          return;
        }
      } catch (error) {
        logger.warn(`[user-oauth-card] completion continuation failed: ${redactForLog(error)}`);
      }
      if (!current() || attempt === RECOVERY_COMPLETION_MAX_ATTEMPTS) return;
      // A terminal success card has no poll watcher left. Keep a short bounded
      // backoff here so transient feed/API failures drain online; the unref'd
      // wait never holds daemon shutdown and durable pending survives a restart.
      const delay = RECOVERY_COMPLETION_RETRY_BASE_MS * 2 ** (attempt - 1);
      await new Promise<void>(resolve => { setTimeout(resolve, delay).unref(); });
    }
  })();
  recoveryCompletions.set(binding.cardId, pending);
  const clear = () => { if (recoveryCompletions.get(binding.cardId) === pending) recoveryCompletions.delete(binding.cardId); };
  void pending.then(clear, clear);
  return pending;
}

function recoveryMatchesRecord(binding: UserAuthorizationCardRecoveryBinding | null, record: CardRecord): boolean {
  return !!binding && binding.status === 'active' && !!record.recoveryId
    && binding.cardId === record.recoveryId && binding.state === record.authorization.state
    && binding.appId === record.appId && binding.openId === record.openId
    && binding.messageId === record.messageId && binding.recovery.kind === record.recovery?.kind;
}

function cardJson(record: CardRecord): string {
  return addAuthLinkButtons(JSON.stringify(buildUserAuthorizationCard({
    appId: record.appId, botName: record.botName, openId: record.openId, locale: record.locale,
    ...(record.notice ? { notice: record.notice } : {}),
    ...(record.successDetail ? { successDetail: record.successDetail } : {}),
    authorization: record.authorization, ...(record.terminal ? { terminal: record.terminal } : {}),
    ...(record.error ? { error: record.error } : {}), canRetry: !!record.restart,
    ...(record.recoveryId ? { cardId: record.recoveryId } : {}),
  })), record.additionalLinks ?? []);
}

async function patchRecord(record: CardRecord): Promise<void> {
  if (record.disposed || !record.messageId) return;
  if (record.delivery === 'ephemeral' && record.chatId) {
    const expectedAuthorization = record.authorization;
    const previousMessageId = record.messageId;
    await deleteEphemeralCard(record.appId, previousMessageId);
    if (record.authorization === expectedAuthorization && record.messageId === previousMessageId) {
      record.messageId = '';
    }
    if (record.disposed || record.authorization !== expectedAuthorization) return;
    const nextMessageId = await sendEphemeralCard(record.appId, record.chatId, record.openId, cardJson(record));
    if (record.disposed || record.authorization !== expectedAuthorization) {
      if (nextMessageId) {
        try { await deleteEphemeralCard(record.appId, nextMessageId); }
        catch (error) { logger.warn(`[user-oauth-card] orphan ephemeral cleanup failed: ${redactForLog(error)}`); }
      }
      return;
    }
    record.messageId = nextMessageId;
  } else if (record.delivery === 'dm' || record.delivery === 'inline') {
    await updateMessage(record.appId, record.messageId, cardJson(record));
  }
}

function stop(record: CardRecord): void {
  if (record.timer) clearTimeout(record.timer);
  record.timer = undefined;
}

function terminalFor(result: Extract<UserAuthorizationPollResult, { status: 'failed' }>): Terminal {
  if (result.error === 'expired_token' || result.error === 'authorization_timeout') return { kind: 'expired' };
  return {
    kind: 'failed',
    ...(result.missingScopes?.length ? { missingScopes: result.missingScopes } : {}),
    ...(result.appVersionReview?.state === 'in_review' ? { inReview: true } : {}),
  };
}

async function settle(record: CardRecord, terminal: Terminal, patch = true): Promise<void> {
  if (record.disposed || record.terminal) return;
  // The patch await can outlive a restart/rebind that reuses this same record
  // for a replacement state. Capture the generation so the stale settle neither
  // persists its old terminal over the new grant nor removes the new watcher's
  // active-membership in finally.
  const settledAuthorization = record.authorization;
  record.terminal = terminal;
  record.settledAt = Date.now();
  record.error = undefined;
  if (terminal.kind === 'success') {
    record.restart = undefined;
    record.isCurrent = undefined;
  }
  stop(record);
  // Keep the record in activeRecords until the terminal patch finishes. A
  // stateless card is absent from `cards`, so deleting it before the patch
  // await would let a reset land during an ephemeral delete/resend and miss
  // marking this record disposed, causing a duplicate replacement card.
  try {
    if (patch) {
      try { await patchRecord(record); }
      catch (error) { logger.warn(`[user-oauth-card] terminal update failed: ${redactForLog(error)}`); }
    }
    if (record.disposed || record.authorization !== settledAuthorization) return;
    persistRecovery(record, terminal.kind === 'success' ? 'success' : 'active');
    const completedBinding = terminal.kind === 'success' ? recoveryBinding(record, 'success') : null;
    if (completedBinding?.continuationStatus === 'pending' && record.recoveryHandler?.completed && !record.disposed) {
      // The OAuth success response is not held open by Lark feed-group calls.
      // `pending` remains durable until every continuation has completed.
      void runRecoveryCompletion(completedBinding, record.recoveryHandler, record);
    }
  } finally {
    if (record.authorization === settledAuthorization) {
      activeRecords.delete(record);
      pruneTerminalCards(Date.now(), record);
    }
  }
}

function schedule(record: CardRecord): void {
  stop(record);
  if (record.disposed || record.terminal) return;
  activeRecords.add(record);
  const tick = async () => {
    const state = record.authorization.state;
    if (record.disposed || record.terminal || !activeRecords.has(record) || (state && cards.get(state) !== record)) return;
    const authorization = record.authorization;
    try {
      const result = await authorization.poll();
      // A 20029 rebind or reset stops timers but cannot cancel an await already
      // in flight. Its late result must neither retire nor reschedule this card.
      if (record.disposed || !activeRecords.has(record) || record.authorization !== authorization) return;
      if (result.status === 'ready') await settle(record, { kind: 'success' });
      else if (result.status === 'failed') await settle(record, terminalFor(result));
    } catch { /* the next tick retries transient local reads */ }
    if (!record.disposed && !record.terminal && activeRecords.has(record) && record.authorization === authorization) {
      record.timer = setTimeout(tick, 1_000).unref();
    }
  };
  record.timer = setTimeout(tick, 1_000).unref();
}

export interface DeliverUserAuthorizationCardInput {
  appId: string;
  botName: string;
  openId: string;
  locale?: Locale;
  notice?: string;
  /** Success action for flows whose original operation must be retried explicitly. */
  successDetail?: string;
  /** Other private authorization capabilities rendered on the same card. */
  additionalLinks?: readonly AuthLinkButton[];
  privateChat: boolean;
  authorization: UserAuthorizationRequest;
  chatId?: string;
  replyText: (text: string) => Promise<unknown>;
  replyCard: (card: string, beforeWrite: () => void | Promise<void>) => Promise<string>;
  outOfRange?: () => OutOfRangeEscalation;
  isCurrent?: () => boolean;
  /** Extra provider-write fence for DM/ephemeral fallback. Inline replyCard owns its transport. */
  beforeWrite?: () => void | Promise<void>;
  /** Private retry command used when every private delivery path fails. */
  privateCommand?: string;
  restart?: (previous: UserAuthorizationRequest, delivery: AuthLinkDelivery) => Promise<UserAuthorizationRequest>;
  /** Opt in to durable restart. The registered feature handler owns policy and scope. */
  recovery?: UserAuthorizationCardRecoveryDescriptor;
}

export async function deliverUserAuthorizationCard(input: DeliverUserAuthorizationCardInput): Promise<{
  delivery: AuthLinkDelivery;
  messageId?: string;
}> {
  const generation = resetGeneration;
  const recoveryHandler = input.recovery
    ? userAuthorizationCardRecoveryHandler(input.recovery.kind)
    : undefined;
  if (input.recovery && (!recoveryHandler || !input.authorization.state)) {
    throw new Error('authorization card recovery is unavailable');
  }
  if (input.recovery && input.additionalLinks?.length) {
    // Recovery deliberately stores no extra provider URLs; never silently drop
    // compound-card buttons on the next restore/PATCH.
    throw new Error('compound authorization card recovery is unavailable');
  }
  const record: CardRecord = {
    appId: input.appId, botName: input.botName, openId: input.openId, ...(input.locale ? { locale: input.locale } : {}),
    ...(input.notice ? { notice: input.notice } : {}),
    ...(input.successDetail ? { successDetail: input.successDetail } : {}),
    ...(input.additionalLinks?.length ? { additionalLinks: input.additionalLinks } : {}),
    authorization: input.authorization, expiresAt: Date.now() + input.authorization.expiresIn * 1_000,
    delivery: input.privateChat ? 'inline' : 'dm', messageId: '',
    ...(input.chatId ? { chatId: input.chatId } : {}), ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
    ...(input.recovery ? {
      recoveryId: newUserAuthorizationCardRecoveryId(), recovery: input.recovery, recoveryHandler,
      ...(recoveryHandler?.completed ? { continuationStatus: 'pending' as const } : {}),
    } : {}),
  };
  if (recoveryHandler?.isCurrent) {
    const originIsCurrent = record.isCurrent;
    record.isCurrent = () => {
      if (originIsCurrent && !originIsCurrent()) return false;
      const binding = recoveryBinding(record);
      return !!binding && recoveryHandler.isCurrent!(binding);
    };
  }
  if (input.restart) record.restart = input.restart;
  else if (recoveryHandler) {
    record.restart = async () => {
      const binding = recoveryBinding(record);
      if (!binding) throw new Error('authorization card recovery binding is unavailable');
      return recoveryHandler.restart(binding);
    };
  }
  const card = cardJson(record);
  const fallbackText = [
    ...(input.notice ? [input.notice] : []),
    TEXT[input.locale === 'en' ? 'en' : 'zh'].title,
    input.authorization.authUrl,
    `${TEXT[input.locale === 'en' ? 'en' : 'zh'].scopes}: ${input.authorization.scopes.join(' ')}`,
    TEXT[input.locale === 'en' ? 'en' : 'zh'].validity,
  ].join('\n');
  let delivery: AuthLinkDelivery | undefined;
  if (input.privateChat) {
    if (input.isCurrent?.() === false) return { delivery: 'cancelled_before_write' };
    try {
      const beforeWrite = async () => {
        if (generation !== resetGeneration || input.isCurrent?.() === false) throw new AuthLinkWriteCancelledError();
        await input.beforeWrite?.();
      };
      record.messageId = await input.replyCard(card, beforeWrite);
      delivery = 'inline';
    } catch (error) {
      if (input.isCurrent?.() === false) {
        return { delivery: authorizationAttemptMayHaveCommitted(error) ? 'dm_failed' : 'cancelled_before_write' };
      }
      // A test reset (or any generation bump) during the inline attempt must
      // not start the DM fallback: that would write cards/hints after teardown.
      if (generation !== resetGeneration) {
        record.disposed = true;
        return { delivery: 'cancelled_before_write' };
      }
      // An inline reply can be unavailable on a restored/malformed session or
      // fail independently of OAuth issuance. Retry the SAME card privately;
      // never mint another grant or expose its URL to the agent.
      logger.warn(`[user-oauth-card] inline delivery failed; trying private DM: ${redactForLog(error)}`);
    }
  }
  if (!delivery) {
    // Fold the reset generation into the shared delivery fence so a reset that
    // lands inside the fallback (after the first send started) cancels later
    // attempts; wrap replyInPlace too because the "sent privately" hint and the
    // final failure notice are issued outside that fence. The generation never
    // changes outside the test-only reset, so production is unaffected.
    const generationCurrent = () => generation === resetGeneration && input.isCurrent?.() !== false;
    const beforeWrite = input.beforeWrite ? async () => {
      if (!generationCurrent()) throw new AuthLinkWriteCancelledError();
      await input.beforeWrite!();
    } : undefined;
    const sendDirectCard = async (openId: string) => {
      record.messageId = beforeWrite
        ? await sendUserMessage(input.appId, openId, card, 'interactive', undefined, undefined, { beforeWrite })
        : await sendUserMessage(input.appId, openId, card, 'interactive');
    };
    delivery = await deliverAuthLink({
      privateChat: false,
      openId: input.openId,
      text: fallbackText,
      card,
      locale: input.locale,
      replyInPlace: async (text: string) => {
        if (generation !== resetGeneration) return;
        return input.replyText(text);
      },
      sendDirect: sendDirectCard,
      sendDirectCard,
      // A text fallback would return a non-PATCHable message id to the polling
      // card lifecycle. Keep the existing same-card DM/ephemeral fallback here.
      allowCardTextFallback: false,
      ...(input.chatId ? { sendEphemeral: async (openId, ephemeralCard) => {
        record.messageId = beforeWrite
          ? await sendEphemeralCard(input.appId, input.chatId!, openId, ephemeralCard, { beforeWrite })
          : await sendEphemeralCard(input.appId, input.chatId!, openId, ephemeralCard);
      } } : {}),
      ...(input.outOfRange ? { outOfRange: input.outOfRange } : {}),
      ...(input.privateCommand ? { privateCommand: input.privateCommand } : {}),
      isCurrent: generationCurrent,
    });
  }
  record.delivery = delivery;
  const deliveredCard = (delivery === 'inline' || delivery === 'dm' || delivery === 'ephemeral') && !!record.messageId;
  // Platform relay is text-only and has no messageId to PATCH, but device-code
  // grants still need their poll loop to exchange and save the eventual token.
  if (deliveredCard || delivery === 'platform_dm') {
    if (generation !== resetGeneration) {
      record.disposed = true;
      return { delivery, ...(record.messageId ? { messageId: record.messageId } : {}) };
    }
    if (input.authorization.state) cards.set(input.authorization.state, record);
    if (deliveredCard) persistRecovery(record);
    schedule(record);
    pruneTerminalCards(Date.now(), record);
  }
  return { delivery, ...(record.messageId ? { messageId: record.messageId } : {}) };
}

function actionData(data: CardActionData): { action: string; state: string; cardId?: string; record?: CardRecord; openId?: string; messageId?: string } {
  const value = data.action?.value ?? {};
  const action = typeof value.action === 'string' ? value.action : '';
  const state = typeof value.state === 'string' ? value.state : '';
  const cardId = typeof value.card_id === 'string' ? value.card_id : undefined;
  return {
    action, state, ...(cardId ? { cardId } : {}), record: cards.get(state), openId: data.operator?.open_id,
    messageId: data.open_message_id ?? data.context?.open_message_id ?? data.message_id,
  };
}

function denied(record?: CardRecord) {
  const en = record?.locale === 'en';
  return { toast: { type: 'error', content: TEXT[en ? 'en' : 'zh'].denied } };
}

/** Business fields allowed on the authorization card callback value. */
const CARD_ACTION_VALUE_KEYS = ['action', 'state', 'card_nonce', 'card_id'] as const;

type ActionValueGate =
  | 'ok'
  | 'unexpected_value_key'
  | 'invalid_marker_value'
  | 'invalid_field_value'
  | 'invalid_nonce';

/**
 * Strict callback-value gate. The egress marker `__bm_cb` is the only extra
 * key botmux itself adds: it is accepted solely with the genuine stamp value
 * (`1` / Feishu-stringified `'1'`, or absent). Every other unknown key
 * (scopes/open_id/app_id/…), malformed field type, or mismatched `card_nonce`
 * is rejected. Self-contained: a non-plain-object / array / null payload is
 * rejected even though the production dispatcher normalizes those away first.
 */
function checkActionValue(value: unknown): ActionValueGate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unexpected_value_key';
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if ((CARD_ACTION_VALUE_KEYS as readonly string[]).includes(key)) continue;
    if (key === BOTMUX_CALLBACK_MARKER_KEY) {
      if (!isAcceptedBotmuxCallbackMarker(record[key])) return 'invalid_marker_value';
      continue;
    }
    return 'unexpected_value_key';
  }
  if (typeof record.action !== 'string' || !record.action.trim() || record.action !== record.action.trim()) {
    return 'invalid_field_value';
  }
  if (typeof record.state !== 'string' || !record.state.trim() || record.state !== record.state.trim()) {
    return 'invalid_field_value';
  }
  if (Object.prototype.hasOwnProperty.call(record, 'card_id')) {
    if (typeof record.card_id !== 'string' || !record.card_id.trim() || record.card_id !== record.card_id.trim()) {
      return 'invalid_field_value';
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, 'card_nonce')) {
    if (typeof record.card_nonce !== 'string' || record.card_nonce !== `${record.action}:${record.state}`) {
      return 'invalid_nonce';
    }
  }
  return 'ok';
}

const redactForLog = redactAuthorizationLogDetail;

/** Structured denial log: app/action/reason only — never state, URL or token. */
function logActionDenied(larkAppId: string, action: string, reason: string): void {
  logger.warn(`[user-oauth-card] callback denied app=${larkAppId} action=${action || 'unknown'} reason=${reason}`);
}

function owns(record: CardRecord | undefined, appId: string, openId: string | undefined, messageId: string | undefined, cardId?: string): record is CardRecord {
  return !!record && record.appId === appId && !!openId && record.openId === openId
    && !!record.messageId && record.messageId === messageId
    && (record.recoveryId ? record.recoveryId === cardId : !cardId);
}

function rebind(record: CardRecord, authorization: UserAuthorizationRequest, rebindSessionRequest = true): void {
  if (record.disposed) return;
  const previous = record.authorization.state;
  // Rebind sessionAuthRequests before stopping the active watcher or mutating
  // `cards`/`record` so a throw leaves the existing authorization intact.
  if (previous && rebindSessionRequest) sessionAuthRequests.rebindAuthorizationState(previous, authorization);
  stop(record);
  if (previous) cards.delete(previous);
  record.authorization = authorization;
  record.expiresAt = Date.now() + authorization.expiresIn * 1_000;
  record.terminal = undefined;
  record.settledAt = undefined;
  record.error = undefined;
  record.submitting = undefined;
  if (authorization.state) cards.set(authorization.state, record);
  persistRecovery(record);
  schedule(record);
  pruneTerminalCards(Date.now(), record);
}

async function loopbackRecord(record: CardRecord, expectedState: string): Promise<void> {
  const previous = record.authorization;
  const issue = async (): Promise<void> => {
    if (record.disposed || record.terminal || record.error || record.authorization !== previous) {
      throw new Error('authorization generation changed');
    }
    if (record.recoveryId) {
      if (!recoveryMatchesRecord(readUserAuthorizationCardRecovery(record.recoveryId), record)) {
        throw new Error('authorization card recovery generation changed');
      }
      if (record.isCurrent?.() === false) {
        throw new Error('authorization origin changed');
      }
    }
    const replacement = reissueAuthorizationCodeWithLoopback(expectedState, record.isCurrent);
    if (record.disposed || record.authorization !== previous) {
      throw new Error('authorization generation changed');
    }
    if (!replacement.state || replacement.state === expectedState) {
      throw new Error('authorization request has invalid state');
    }
    rebind(record, replacement);
  };
  const pending = record.recoveryId
    ? withUserAuthorizationCardRecoveryLock(record.recoveryId, issue)
    : issue();
  record.loopbacking = pending;
  try {
    await pending;
  } finally {
    if (record.loopbacking === pending) record.loopbacking = undefined;
  }
}

function restartRecord(record: CardRecord): Promise<boolean> {
  if (record.restarting) return record.restarting;
  const previous = record.authorization;
  const issue = async (): Promise<boolean> => {
    // A restored card may have completed while the daemon was down. Consume that
    // result before allowing any replacement, including a forged early click in
    // the one-second window before the resumed watcher's first scheduled tick.
    const previousResult = await previous.poll();
    if (record.disposed || record.authorization !== previous) throw new Error('authorization generation changed');
    if (previousResult.status === 'ready') {
      await settle(record, { kind: 'success' });
      return false;
    }
    if (previousResult.status === 'failed') await settle(record, terminalFor(previousResult));
    if (record.disposed || record.authorization !== previous) throw new Error('authorization generation changed');
    // Active cards do not render restart. Keep a direct/forged action from
    // reopening a pending grant; only a terminal or callback error is retryable.
    if (!record.terminal && !record.error) throw new Error('authorization card is not retryable');
    // Durable recovery cards carry a policy-based isCurrent that stays meaningful
    // after the original grant TTL; re-check it before minting. Process-bound
    // IPC cards bind isCurrent to the OLD requestId, which is deliberately false
    // once that request expires: their restart callback mints a fresh grant under
    // restartAuthorizationStillValid (live session/app/policy), so pre-blocking
    // here would break expired-card retry for agent authorization.
    if (record.recoveryId && record.isCurrent?.() === false) throw new Error('authorization origin changed');
    const replacement = await record.restart!(previous, record.delivery);
    if (record.disposed) throw new Error('authorization card disposed');
    if (!replacement.state || replacement.state === previous.state) throw new Error('authorization request has no state');
    if (record.authorization !== previous) throw new Error('authorization generation changed');
    // IPC restart installs a fresh tracker itself: the previous request may
    // already have reached TTL and disappeared. Loopback, by contrast,
    // rebinds the still-pending tracker in place above.
    rebind(record, replacement, false);
    return true;
  };
  const pending = record.recoveryId
    ? withUserAuthorizationCardRecoveryLock(record.recoveryId, async () => {
      // The durable current state arbitrates clicks racing in different daemon
      // processes. Once one rotates it, the other cannot mint another grant.
      if (!recoveryMatchesRecord(readUserAuthorizationCardRecovery(record.recoveryId!), record)) {
        throw new Error('authorization card recovery generation changed');
      }
      return issue();
    })
    : issue();
  record.restarting = pending;
  const clear = () => { if (record.restarting === pending) record.restarting = undefined; };
  // Concurrent clicks share the original-state check and any replacement; no
  // invisible tracker can be left behind by a second completion.
  void pending.then(clear, clear);
  return pending;
}

function recoveryMatchesAction(
  binding: UserAuthorizationCardRecoveryBinding | null,
  input: { cardId: string; state: string; appId: string; openId?: string; messageId?: string },
): binding is UserAuthorizationCardRecoveryBinding {
  return !!binding && binding.status === 'active' && binding.cardId === input.cardId
    && binding.state === input.state && binding.appId === input.appId
    && !!input.openId && binding.openId === input.openId
    && !!input.messageId && binding.messageId === input.messageId;
}

function recordFromRecovery(
  binding: UserAuthorizationCardRecoveryBinding,
  authorization: UserAuthorizationRequest,
  handler: UserAuthorizationCardRecoveryHandler,
  expiresAt: number,
): CardRecord {
  const record: CardRecord = {
    appId: binding.appId, botName: binding.botName, openId: binding.openId,
    ...(binding.locale ? { locale: binding.locale } : {}), ...(binding.notice ? { notice: binding.notice } : {}),
    ...(binding.successDetail ? { successDetail: binding.successDetail } : {}),
    authorization, expiresAt, delivery: binding.delivery, messageId: binding.messageId,
    ...(binding.chatId ? { chatId: binding.chatId } : {}),
    recoveryId: binding.cardId, recovery: binding.recovery, recoveryHandler: handler,
    ...(binding.continuationStatus ? { continuationStatus: binding.continuationStatus } : {}),
  };
  if (handler.isCurrent) {
    record.isCurrent = () => {
      const current = recoveryBinding(record);
      return !record.disposed && !!current && handler.isCurrent!(current);
    };
  }
  record.restart = async () => {
    const current = recoveryBinding(record);
    if (!current) throw new Error('authorization card recovery binding is unavailable');
    return handler.restart(current);
  };
  return record;
}

/** Reattach the original grant; restartRecord alone decides whether it may rotate. */
function recoverRecord(input: { cardId: string; state: string; appId: string; openId?: string; messageId?: string }): Promise<CardRecord> {
  // Even when another click already started recovery, this callback must prove
  // its own operator/app/message/state before sharing the resulting card.
  if (!recoveryMatchesAction(readUserAuthorizationCardRecovery(input.cardId), input)) {
    return Promise.reject(new Error('authorization card recovery denied'));
  }
  const existing = recoveredRecords.get(input.cardId);
  if (existing) return existing;
  const generation = resetGeneration;
  const pending = withUserAuthorizationCardRecoveryLock(input.cardId, async () => {
    const binding = readUserAuthorizationCardRecovery(input.cardId);
    if (!recoveryMatchesAction(binding, input)) throw new Error('authorization card recovery denied');
    if (generation !== resetGeneration) throw new Error('authorization card recovery reset');
    const handler = userAuthorizationCardRecoveryHandler(binding.recovery.kind);
    if (!handler?.resume || handler.isCurrent?.(binding) === false) throw new Error('authorization card recovery handler unavailable');
    const authorization = handler.resume(binding);
    if (generation !== resetGeneration || authorization.state !== binding.state) throw new Error('authorization card recovery reset');
    const record = recordFromRecovery(binding, authorization, handler, binding.expiresAt);
    cards.set(binding.state, record);
    schedule(record);
    pruneTerminalCards(Date.now(), record);
    return record;
  });
  recoveredRecords.set(input.cardId, pending);
  const clear = () => { if (recoveredRecords.get(input.cardId) === pending) recoveredRecords.delete(input.cardId); };
  void pending.then(clear, clear);
  return pending;
}

/** Reattach durable local cards at daemon startup without extending their original expiry. */
export function restoreUserAuthorizationCards(): number {
  const generation = resetGeneration;
  let restored = 0;
  for (const binding of listUserAuthorizationCardRecovery()) {
    const handler = userAuthorizationCardRecoveryHandler(binding.recovery.kind);
    if (!handler) continue;
    if (binding.status === 'success') {
      if (binding.continuationStatus === 'pending' && handler.completed && handler.isCurrent?.(binding) !== false) {
        void runRecoveryCompletion(binding, handler);
        restored += 1;
      }
      continue;
    }
    if (cards.has(binding.state)) continue;
    if (!handler.resume || handler.isCurrent?.(binding) === false) continue;
    try {
      const authorization = handler.resume(binding);
      if (generation !== resetGeneration || authorization.state !== binding.state) continue;
      const record = recordFromRecovery(binding, authorization, handler, binding.expiresAt);
      cards.set(binding.state, record);
      schedule(record);
      pruneTerminalCards(Date.now(), record);
      restored += 1;
    } catch {
      // A stale owner/policy or an unreadable grant remains denied. Other bots'
      // records are intentionally skipped when their app is absent here.
    }
  }
  return restored;
}

export async function handleUserAuthorizationCardAction(data: CardActionData, larkAppId: string): Promise<any> {
  const { action, state, cardId, record, openId, messageId } = actionData(data);
  if (![USER_OAUTH_LOOPBACK_ACTION, USER_OAUTH_SUBMIT_ACTION, USER_OAUTH_RESTART_ACTION].includes(action)) return undefined;
  const value: Record<string, unknown> = (data.action?.value ?? {}) as Record<string, unknown>;
  // Scope/identity are deliberately not card-action inputs. Reject rather than
  // ignore injected fields so a tampered retry can never look successful.
  // The egress marker `__bm_cb` is the one additive key botmux itself stamps;
  // it is accepted only with its exact canonical value (see checkActionValue).
  const valueGate = checkActionValue(value);
  if (valueGate !== 'ok') {
    logActionDenied(larkAppId, action, valueGate);
    return denied(record);
  }
  let current = record;
  if (!owns(current, larkAppId, openId, messageId, cardId)) {
    if (action === USER_OAUTH_RESTART_ACTION && !current && cardId) {
      try { current = await recoverRecord({ cardId, state, appId: larkAppId, openId, messageId }); }
      catch (error) {
        logActionDenied(larkAppId, action, `recovery_failed:${redactForLog(error)}`);
        return denied();
      }
    } else {
      logActionDenied(larkAppId, action, 'ownership_mismatch');
      return denied(current);
    }
  }
  if (!current) {
    logActionDenied(larkAppId, action, 'record_unavailable');
    return denied();
  }
  // A settled card keeps only its restart control alive: the retry button is
  // rendered on expired/failed terminals and must be reachable. Success is
  // terminal with no retry button; reject a forged restart there too.
  if (current.terminal && (action !== USER_OAUTH_RESTART_ACTION || current.terminal.kind === 'success')) {
    logActionDenied(larkAppId, action, 'terminal_action_denied');
    return denied(current);
  }
  const L = TEXT[current.locale === 'en' ? 'en' : 'zh'];
  if (action === USER_OAUTH_LOOPBACK_ACTION) {
    if (current.error) {
      logActionDenied(larkAppId, action, 'card_in_error_state');
      return denied(current);
    }
    if (current.restarting || current.submitting || current.loopbacking) {
      logActionDenied(larkAppId, action, 'action_in_flight');
      return denied(current);
    }
    if (current.authorization.flow !== 'authorization_code') {
      logActionDenied(larkAppId, action, 'loopback_flow_mismatch');
      return denied(current);
    }
    if (isLoopbackAuthorization(current.authorization)) {
      logActionDenied(larkAppId, action, 'already_loopback');
      return denied(current);
    }
    try {
      await loopbackRecord(current, state);
      return { toast: { type: 'success', content: L.switched }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
    } catch (error) {
      logActionDenied(larkAppId, action, `loopback_failed:${redactForLog(error)}`);
      return denied(current);
    }
  }
  if (action === USER_OAUTH_RESTART_ACTION) {
    if (current.loopbacking) {
      logActionDenied(larkAppId, action, 'action_in_flight');
      return denied(current);
    }
    if (!current.restart) {
      logActionDenied(larkAppId, action, 'restart_unavailable');
      return denied(current);
    }
    try {
      await restartRecord(current);
      return { card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
    } catch (error) {
      logActionDenied(larkAppId, action, `restart_failed:${redactForLog(error)}`);
      return denied(current);
    }
  }
  if (current.error) {
    logActionDenied(larkAppId, action, 'card_in_error_state');
    return denied(current);
  }
  if (current.restarting || current.loopbacking || current.submitting) {
    logActionDenied(larkAppId, action, current.submitting ? 'submit_in_flight' : 'action_in_flight');
    return denied(current);
  }
  if (current.authorization.flow !== 'authorization_code') {
    logActionDenied(larkAppId, action, 'submit_flow_mismatch');
    return denied(current);
  }
  const validatedUrl = validateSubmittedCallbackUrl(
    data.action?.form_value?.[USER_OAUTH_CALLBACK_FIELD],
    state,
    current.authorization,
  );
  if (!validatedUrl.ok) {
    logActionDenied(larkAppId, action, validatedUrl.reason);
    return { toast: { type: 'error', content: L.invalid } };
  }
  const submittedAuth = current.authorization;
  const liveTerminal = (): Terminal | undefined => current.terminal;
  const runSubmit = async (): Promise<any> => {
    const result = await consumeBoundBotOAuthCallback(validatedUrl.url, current.appId, handleCallbackUrlDetailed);
    // Reset, rebind, or terminal convergence landed during the callback exchange:
    // never overwrite a newer generation or an already-settled terminal card.
    if (current.disposed || current.authorization !== submittedAuth) {
      logActionDenied(larkAppId, action, current.disposed ? 'card_disposed' : 'authorization_generation_changed');
      return denied(current);
    }
    const terminalAfterExchange = liveTerminal();
    if (terminalAfterExchange) {
      if (terminalAfterExchange.kind === 'success') {
        return { toast: { type: 'success', content: L.submitted }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
      }
      logActionDenied(larkAppId, action, 'terminal_action_denied');
      return denied(current);
    }
    if (!result || !result.message.startsWith('✅')) {
      logActionDenied(larkAppId, action, 'callback_exchange_rejected');
      current.error = result?.message ?? L.invalid;
      return { toast: { type: 'error', content: current.error }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
    }
    const polled = await submittedAuth.poll();
    if (current.disposed || current.authorization !== submittedAuth) {
      logActionDenied(larkAppId, action, current.disposed ? 'card_disposed' : 'authorization_generation_changed');
      return denied(current);
    }
    const terminalAfterPoll = liveTerminal();
    if (terminalAfterPoll) {
      if (terminalAfterPoll.kind === 'success') {
        return { toast: { type: 'success', content: L.submitted }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
      }
      logActionDenied(larkAppId, action, 'terminal_action_denied');
      return denied(current);
    }
    if (polled.status === 'ready') {
      await settle(current, { kind: 'success', ...(result.warning ? { detail: result.warning } : {}) }, false);
    } else if (polled.status === 'failed') {
      await settle(current, terminalFor(polled), false);
    } else {
      await settle(current, { kind: 'failed', detail: L.mismatch }, false);
    }
    if (current.disposed || current.authorization !== submittedAuth) {
      logActionDenied(larkAppId, action, current.disposed ? 'card_disposed' : 'authorization_generation_changed');
      return denied(current);
    }
    return { toast: { type: 'success', content: L.submitted }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
  };
  const pending = runSubmit();
  current.submitting = pending;
  try {
    return await pending;
  } finally {
    if (current.submitting === pending) current.submitting = undefined;
  }
}

/** Test isolation only: stop every card watcher and discard message bindings. */
export function __testOnly_resetUserAuthorizationCards(): void {
  resetGeneration += 1;
  for (const record of activeRecords) {
    record.disposed = true;
    stop(record);
  }
  activeRecords.clear();
  recoveredRecords.clear();
  recoveryCompletions.clear();
  for (const record of cards.values()) {
    record.disposed = true;
    stop(record);
  }
  cards.clear();
}
