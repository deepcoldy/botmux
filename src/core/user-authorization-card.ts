import type { Locale } from '../i18n/index.js';
import { deliverAuthLink, type AuthLinkDelivery, type OutOfRangeEscalation } from './auth-link-delivery.js';
import { sessionAuthRequests } from './session-auth-requests.js';
import {
  handleCallbackUrlDetailed,
  isCallbackUrl,
  reissueAuthorizationCodeWithLoopback,
  type UserAuthorizationPollResult,
  type UserAuthorizationRequest,
} from '../utils/user-token.js';
import { logger } from '../utils/logger.js';
import { consumeBoundBotOAuthCallback } from './bound-oauth-callback.js';
import {
  deleteEphemeralCard,
  sendEphemeralCard,
  sendUserMessage,
  updateMessage,
} from '../im/lark/client.js';
import type { CardActionData } from '../im/lark/card-handler.js';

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
    scopeLabels: { 'im:message:readonly': '读取你收到的消息', offline_access: '保持授权并自动续期', 'im:chat:read': '读取群聊信息', 'im:resource': '读取消息中的文件与图片' } as Record<string, string>,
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
    scopeLabels: { 'im:message:readonly': 'Read messages sent to you', offline_access: 'Keep authorization and renew it automatically', 'im:chat:read': 'Read chat information', 'im:resource': 'Read message files and images' } as Record<string, string>,
  },
};

type Terminal = { kind: 'success' | 'failed' | 'expired'; detail?: string; missingScopes?: string[]; inReview?: boolean };

function callbackValue(action: string, state: string) {
  return { action, state, card_nonce: `${action}:${state}` };
}

function scopeLabel(scope: string, locale: Locale | undefined): string {
  const en = locale === 'en';
  const known = TEXT[en ? 'en' : 'zh'].scopeLabels[scope];
  if (known) return known;
  if (scope.includes(':readonly') || scope.endsWith(':read')) return en ? 'Read the corresponding Lark data' : '读取对应的飞书数据';
  if (scope.includes(':write') || scope.includes(':create') || scope.includes(':update')) return en ? 'Change the corresponding Lark data' : '修改对应的飞书数据';
  return en ? 'Access the corresponding Lark capability' : '使用对应的飞书能力';
}

export function buildUserAuthorizationCard(input: {
  appId: string;
  botName: string;
  openId: string;
  authorization: UserAuthorizationRequest;
  locale?: Locale;
  /** Why this local Bot-app authorization is being used after a platform refusal. */
  notice?: string;
  terminal?: Terminal;
  error?: string;
  canRetry?: boolean;
}): Record<string, unknown> {
  const en = input.locale === 'en';
  const L = TEXT[en ? 'en' : 'zh'];
  const state = input.authorization.state ?? '';
  const redirectUri = new URL(input.authorization.authUrl).searchParams.get('redirect_uri') ?? '';
  const loopback = input.authorization.flow === 'authorization_code' && redirectUri.startsWith('http://127.0.0.1:');
  const terminal = input.terminal;
  const elements: unknown[] = [
    { tag: 'markdown', content: `${L.purpose(input.botName)}\n\n**${L.scopes}：**\n${input.authorization.scopes.map(scope => `- ${scopeLabel(scope, input.locale)}\n  \`${scope}\``).join('\n')}` },
  ];
  if (input.notice) elements.push({ tag: 'markdown', content: `<font color='grey'>${input.notice}</font>` });
  if (terminal?.kind === 'success') {
    elements.push({ tag: 'markdown', content: `**${L.done}**\n${L.doneDetail}` });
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
            { tag: 'input', name: USER_OAUTH_CALLBACK_FIELD, input_type: 'text', width: 'fill', required: true, max_length: 8192, placeholder: { tag: 'plain_text', content: L.input } },
            { tag: 'button', name: 'oauth_callback_submit', text: { tag: 'plain_text', content: L.submit }, type: 'primary', width: 'fill', form_action_type: 'submit', behaviors: [{ type: 'callback', value: callbackValue(USER_OAUTH_SUBMIT_ACTION, state) }] },
          ],
        });
      } else if (input.authorization.flow === 'authorization_code') {
        elements.push({ tag: 'button', text: { tag: 'plain_text', content: L.loopbackButton }, type: 'default', width: 'fill', behaviors: [{ type: 'callback', value: callbackValue(USER_OAUTH_LOOPBACK_ACTION, state) }] });
        elements.push({ tag: 'markdown', content: `<font color='grey'>${L.loopbackHint}\n${L.repair}</font>` });
      }
    } else if (input.canRetry && state) {
      elements.push({ tag: 'button', text: { tag: 'plain_text', content: L.retry }, type: 'primary', width: 'fill', behaviors: [{ type: 'callback', value: callbackValue(USER_OAUTH_RESTART_ACTION, state) }] });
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
  authorization: UserAuthorizationRequest;
  delivery: AuthLinkDelivery;
  messageId: string;
  chatId?: string;
  isCurrent?: () => boolean;
  restart?: (previous: UserAuthorizationRequest, delivery: AuthLinkDelivery) => Promise<UserAuthorizationRequest>;
  restarting?: Promise<UserAuthorizationRequest>;
  terminal?: Terminal;
  error?: string;
  timer?: ReturnType<typeof setTimeout>;
  polling?: boolean;
  disposed?: boolean;
}

const cards = new Map<string, CardRecord>();
const activeRecords = new Set<CardRecord>();
let resetGeneration = 0;

function cardJson(record: CardRecord): string {
  return JSON.stringify(buildUserAuthorizationCard({
    appId: record.appId, botName: record.botName, openId: record.openId, locale: record.locale,
    ...(record.notice ? { notice: record.notice } : {}),
    authorization: record.authorization, ...(record.terminal ? { terminal: record.terminal } : {}),
    ...(record.error ? { error: record.error } : {}), canRetry: !!record.restart,
  }));
}

async function patchRecord(record: CardRecord): Promise<void> {
  if (record.disposed || !record.messageId) return;
  if (record.delivery === 'ephemeral' && record.chatId) {
    await deleteEphemeralCard(record.appId, record.messageId);
    if (record.disposed) return;
    record.messageId = await sendEphemeralCard(record.appId, record.chatId, record.openId, cardJson(record));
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
  record.terminal = terminal;
  record.error = undefined;
  stop(record);
  // Keep the record in activeRecords until the terminal patch finishes. A
  // stateless card is absent from `cards`, so deleting it before the patch
  // await would let a reset land during an ephemeral delete/resend and miss
  // marking this record disposed, causing a duplicate replacement card.
  try {
    if (patch) {
      try { await patchRecord(record); }
      catch (error) { logger.warn(`[user-oauth-card] terminal update failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  } finally {
    activeRecords.delete(record);
  }
}

function schedule(record: CardRecord): void {
  stop(record);
  if (record.disposed || record.terminal || record.delivery === 'platform_dm') return;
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
  privateChat: boolean;
  authorization: UserAuthorizationRequest;
  chatId?: string;
  replyText: (text: string) => Promise<unknown>;
  replyCard: (card: string) => Promise<string>;
  outOfRange?: () => OutOfRangeEscalation;
  isCurrent?: () => boolean;
  restart?: (previous: UserAuthorizationRequest, delivery: AuthLinkDelivery) => Promise<UserAuthorizationRequest>;
}

export async function deliverUserAuthorizationCard(input: DeliverUserAuthorizationCardInput): Promise<{
  delivery: AuthLinkDelivery;
  messageId?: string;
}> {
  const generation = resetGeneration;
  const record: CardRecord = {
    appId: input.appId, botName: input.botName, openId: input.openId, ...(input.locale ? { locale: input.locale } : {}),
    ...(input.notice ? { notice: input.notice } : {}),
    authorization: input.authorization, delivery: input.privateChat ? 'inline' : 'dm', messageId: '',
    ...(input.chatId ? { chatId: input.chatId } : {}), ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
    ...(input.restart ? { restart: input.restart } : {}),
  };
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
      record.messageId = await input.replyCard(card);
      delivery = 'inline';
    } catch (error) {
      if (input.isCurrent?.() === false) return { delivery: 'cancelled_before_write' };
      // A test reset (or any generation bump) during the inline attempt must
      // not start the DM fallback: that would write cards/hints after teardown.
      if (generation !== resetGeneration) {
        record.disposed = true;
        return { delivery: 'cancelled_before_write' };
      }
      // An inline reply can be unavailable on a restored/malformed session or
      // fail independently of OAuth issuance. Retry the SAME card privately;
      // never mint another grant or expose its URL to the agent.
      logger.warn(`[user-oauth-card] inline delivery failed; trying private DM: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!delivery) {
    // Fold the reset generation into the shared delivery fence so a reset that
    // lands inside the fallback (after the first send started) cancels later
    // attempts; wrap replyInPlace too because the "sent privately" hint and the
    // final failure notice are issued outside that fence. The generation never
    // changes outside the test-only reset, so production is unaffected.
    const generationCurrent = () => generation === resetGeneration && input.isCurrent?.() !== false;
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
      sendDirect: async openId => { record.messageId = await sendUserMessage(input.appId, openId, card, 'interactive'); },
      ...(input.chatId ? { sendEphemeral: async (openId, ephemeralCard) => {
        record.messageId = await sendEphemeralCard(input.appId, input.chatId!, openId, ephemeralCard);
      } } : {}),
      ...(input.outOfRange ? { outOfRange: input.outOfRange } : {}),
      isCurrent: generationCurrent,
    });
  }
  record.delivery = delivery;
  if ((delivery === 'inline' || delivery === 'dm' || delivery === 'ephemeral') && record.messageId) {
    if (generation !== resetGeneration) {
      record.disposed = true;
      return { delivery, ...(record.messageId ? { messageId: record.messageId } : {}) };
    }
    if (input.authorization.state) cards.set(input.authorization.state, record);
    schedule(record);
  }
  return { delivery, ...(record.messageId ? { messageId: record.messageId } : {}) };
}

function actionData(data: CardActionData): { action: string; state: string; record?: CardRecord; openId?: string; messageId?: string } {
  const value = data.action?.value ?? {};
  const action = typeof value.action === 'string' ? value.action : '';
  const state = typeof value.state === 'string' ? value.state : '';
  return {
    action, state, record: cards.get(state), openId: data.operator?.open_id,
    messageId: data.open_message_id ?? data.context?.open_message_id ?? data.message_id,
  };
}

function denied(record?: CardRecord) {
  const en = record?.locale === 'en';
  return { toast: { type: 'error', content: TEXT[en ? 'en' : 'zh'].denied } };
}

function owns(record: CardRecord | undefined, appId: string, openId: string | undefined, messageId: string | undefined): record is CardRecord {
  return !!record && record.appId === appId && !!openId && record.openId === openId
    && !!record.messageId && record.messageId === messageId;
}

function rebind(record: CardRecord, authorization: UserAuthorizationRequest, rebindSessionRequest = true): void {
  if (record.disposed) return;
  const previous = record.authorization.state;
  stop(record);
  if (previous && rebindSessionRequest) sessionAuthRequests.rebindAuthorizationState(previous, authorization);
  if (previous) cards.delete(previous);
  record.authorization = authorization;
  record.terminal = undefined;
  record.error = undefined;
  if (authorization.state) cards.set(authorization.state, record);
  schedule(record);
}

function restartRecord(record: CardRecord): Promise<UserAuthorizationRequest> {
  if (record.restarting) return record.restarting;
  const previous = record.authorization;
  const pending = (async () => {
    const replacement = await record.restart!(previous, record.delivery);
    if (record.disposed) throw new Error('authorization card disposed');
    if (!replacement.state) throw new Error('authorization request has no state');
    if (record.authorization !== previous) throw new Error('authorization generation changed');
    // IPC restart installs a fresh tracker itself: the previous request may
    // already have reached TTL and disappeared. Loopback, by contrast,
    // rebinds the still-pending tracker in place above.
    rebind(record, replacement, false);
    return replacement;
  })();
  record.restarting = pending;
  const clear = () => { if (record.restarting === pending) record.restarting = undefined; };
  // Concurrent clicks share both the provider request and the one card rebind;
  // no invisible tracker can be left behind by a second completion.
  void pending.then(clear, clear);
  return pending;
}

export async function handleUserAuthorizationCardAction(data: CardActionData, larkAppId: string): Promise<any> {
  const { action, state, record, openId, messageId } = actionData(data);
  if (![USER_OAUTH_LOOPBACK_ACTION, USER_OAUTH_SUBMIT_ACTION, USER_OAUTH_RESTART_ACTION].includes(action)) return undefined;
  if (!owns(record, larkAppId, openId, messageId)) return denied(record);
  // A settled card keeps only its restart control alive: the retry button is
  // rendered on expired/failed terminals and must be reachable. Success is
  // terminal with no retry button; reject a forged restart there too.
  if (record.terminal && (action !== USER_OAUTH_RESTART_ACTION || record.terminal.kind === 'success')) {
    return denied(record);
  }
  const current = record;
  const L = TEXT[current.locale === 'en' ? 'en' : 'zh'];
  if (action === USER_OAUTH_LOOPBACK_ACTION) {
    if (current.authorization.flow !== 'authorization_code') return denied(current);
    try {
      const replacement = reissueAuthorizationCodeWithLoopback(state, current.isCurrent);
      rebind(current, replacement);
      return { toast: { type: 'success', content: L.switched }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
    } catch { return denied(current); }
  }
  if (action === USER_OAUTH_RESTART_ACTION) {
    if (!current.restart) return denied(current);
    try {
      await restartRecord(current);
      return { card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
    } catch { return denied(current); }
  }
  const pasted = data.action?.form_value?.[USER_OAUTH_CALLBACK_FIELD];
  if (typeof pasted !== 'string' || !isCallbackUrl(pasted)) {
    return { toast: { type: 'error', content: L.invalid } };
  }
  let pastedState = '';
  try { pastedState = new URL(pasted.trim()).searchParams.get('state') ?? ''; } catch { /* rejected below */ }
  if (pastedState !== state) return { toast: { type: 'error', content: L.invalid } };
  const result = await consumeBoundBotOAuthCallback(pasted.trim(), current.appId, handleCallbackUrlDetailed);
  // Reset landed during the callback exchange: do not run the extra poll (its
  // mock implementation can reconfigure shared mocks) or settle the dead card.
  if (current.disposed) return denied(current);
  if (!result || !result.message.startsWith('✅')) {
    current.error = result?.message ?? L.invalid;
    return { toast: { type: 'error', content: current.error }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
  }
  const polled = await current.authorization.poll();
  if (polled.status === 'ready') {
    await settle(current, { kind: 'success', ...(result.warning ? { detail: result.warning } : {}) }, false);
  } else if (polled.status === 'failed') {
    await settle(current, terminalFor(polled), false);
  } else {
    await settle(current, { kind: 'failed', detail: L.mismatch }, false);
  }
  return { toast: { type: 'success', content: L.submitted }, card: { type: 'raw', data: JSON.parse(cardJson(current)) } };
}

/** Test isolation only: stop every card watcher and discard message bindings. */
export function __testOnly_resetUserAuthorizationCards(): void {
  resetGeneration += 1;
  for (const record of activeRecords) {
    record.disposed = true;
    stop(record);
  }
  activeRecords.clear();
  for (const record of cards.values()) {
    record.disposed = true;
    stop(record);
  }
  cards.clear();
}
