import { join } from 'node:path';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { scrubSecrets } from '../services/insight/scrub.js';
import { containsTraeLoginSecret } from '../services/trae-login-message.js';
import { logger } from '../utils/logger.js';
import { stripStatusPrefix } from './group-title.js';
import type { RoutingContext } from '../im/lark/event-dispatcher.js';
import { withActiveSessionKeyLock } from '../core/active-session-key-lock.js';
import type { DaemonSession } from '../core/types.js';
import { boardDirFor, getBinding } from './bindings.js';
import { readJsonStrict, sha256Hex, withDirLock, writeJsonAtomic } from './fs-atomic.js';
import type { SecretaryBinding } from './types.js';
import type { SecretaryV2HostDeps } from './host.js';

type DeliveryMention = { selector: string; openId: string; displayName: string };

export interface SecretaryOrigin {
  requestId: string;
  revision: number;
  chatId: string;
  messageId: string;
  threadId?: string;
  topicId?: string;
  createdAt: number;
  allowPublicReply?: true;
  inputDigest?: string;
  deliveryIntent?: DeliveryIntent;
  outbound?: { name: string; selector: string; mentions?: DeliveryMention[]; sourceRequestId?: string };
}

interface Ticket {
  origin: SecretaryOrigin;
  state: 'waiting' | 'working' | 'draft' | 'sending' | 'sent' | 'cancelled' | 'unknown' | 'failed';
  draft?: { text: string; nonce: string };
  reviewId?: string;
  sentAt?: number;
  cardId?: string;
  cardClaimed?: boolean;
  admitted?: boolean;
  writeStarted?: boolean;
  claimedAt?: number;
  publicDigest?: string;
  publicMentions?: DeliveryMention[];
  audience?: 'internal' | 'external';
  resultId?: string;
}

type Access = Pick<SecretaryV2HostDeps, 'isBotInChat' | 'isUserInChat' | 'canOperate' | 'topicRoot' | 'listAuthorizedCandidateChats'>;

function canonicalMentionSelector(selector: string): string {
  return /^ou_[\w-]+:/u.test(selector) ? selector.split(':', 1)[0]! : selector;
}

export type SecretaryDelivery = Access & {
  review?: (chatId: string, card: string, uuid: string, check: () => Promise<void>) => Promise<string>;
  internalGroup?: (chatId: string) => Promise<boolean>;
  selfOpenId?: SecretaryV2HostDeps['selfOpenId'];
  chatBotMembers?: SecretaryV2HostDeps['chatBotMembers'];
  send?: SecretaryV2HostDeps['send'];
  reply: (origin: SecretaryOrigin, text: string, kind: 'interactive' | 'text', uuid: string, check: () => Promise<void>,
    options?: { crossPrincipalAs?: 'independent' | 'suggestion' }) => Promise<string>;
  update: (id: string, card: string, check: () => Promise<void>) => Promise<void>;
};

export type DeliveryIntent = Readonly<{ revision: number; literal?: Readonly<{ selector: string; text: string }> }>;

const deliveryTimeout = 120_000;
const NOTICE_SCAN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DRAFT_TTL_MS = NOTICE_SCAN_MAX_AGE_MS;
const REVIEW_INDEX_FILE = 'review-index.json';
const REVIEW_INDEX_MAX_ENTRIES = 1000;

export function mentionMarkup(openIds: string[]): string {
  return openIds.map(id => `<at user_id="${id}"></at>`).join(' ');
}

function mentionPreview(mentions?: DeliveryMention[]): string {
  return mentions?.map(member => `@${member.displayName} (${member.openId})`).join('、') ?? '';
}

async function resolveDeliveryMentions(selectors: string[], binding: SecretaryBinding, chatId: string, deps: SecretaryDelivery): Promise<DeliveryMention[]> {
  if (!Array.isArray(selectors) || selectors.length > 20 || selectors.some(value => typeof value !== 'string'
    || !value.trim() || value.length > 100 || /[\p{C}<>\u2028\u2029]/u.test(value))) throw new Error('invalid_secretary_field:mentions');
  if (!selectors.length) return [];
  const self = deps.selfOpenId?.();
  if (!self) throw new Error('无法核实秘书身份，未发送。');
  const bots = selectors.some(value => canonicalMentionSelector(value) !== binding.ownerOpenId) ? await deps.chatBotMembers?.(chatId) : [];
  if (!bots) throw new Error('无法核实目标群 Bot 名单，未发送。');
  const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase();
  const seen = new Set<string>();
  return selectors.map(rawSelector => {
    const selector = canonicalMentionSelector(rawSelector);
    const key = normalize(selector);
    if (!key || /^(?:@|all$|所有人$|全体成员$)/u.test(key)) throw new Error('不允许 @ 所有人，请指定在群 Bot 或主人 ID。');
    const matches = selector === binding.ownerOpenId ? [{ openId: selector, displayName: '主人' }]
      : bots.filter(bot => key.startsWith('ou_') ? bot.openId === selector : normalize(bot.displayName) === key);
    if (matches.length !== 1) throw new Error('未找到唯一在群 Bot。请用 secretary read --chat 核对名单并指定唯一 open_id。');
    const { openId, displayName } = matches[0]!;
    if (!/^ou_[\w-]{1,97}$/.test(openId) || openId === self || seen.has(openId)
      || /[\p{C}<>\u2028\u2029]/u.test(displayName) || displayName.length > 100 || scrubSecrets(displayName) !== displayName) {
      throw new Error('无效、重复或指向秘书自身的 @，未发送。');
    }
    seen.add(openId);
    return { selector, openId, displayName: displayName.trim() || openId };
  });
}

const FIRST_PERSON_SELECTORS = new Set(['我', '我们', '俺', '俺们', '本人', '我自己', 'me', 'my', 'myself', 'i', 'we', 'us']);

function deliveryIntent(text: string, revision: number): DeliveryIntent {
  const match = /^\s*(?:请)?(?:告诉|通知|发到|发送到|投送到)[ \t]*([^：:\r\n]{1,120})[：:]([\s\S]+)$/u.exec(text);
  const selector = match?.[1].trim();
  // 正文保留冒号后的原始空白与末尾换行；仅选择器做 trim，语法判断允许前导空白。
  const body = match?.[2];
  if (!selector || !body || !body.trim()) return Object.freeze({ revision });
  if (FIRST_PERSON_SELECTORS.has(selector.normalize('NFKC').trim().toLowerCase())) return Object.freeze({ revision });
  // 即使正文超长也保留字面锁定；deliver 会按长度拒绝，不能降级成可被模型改写的自由 proposal。
  return Object.freeze({ revision, literal: Object.freeze({ selector, text: body }) });
}

async function resolveDeliveryChat(selector: string, binding: SecretaryBinding, deps: Access) {
  if (!deps.listAuthorizedCandidateChats) throw new Error('secretary_group_list_unavailable');
  const chats = await deps.listAuthorizedCandidateChats(AbortSignal.timeout(8000));
  const matches = chats.filter(chat => chat.chatId !== binding.dmChatId && /^oc_[\w-]+$/.test(chat.chatId)
    && (chat.chatMode === 'group' || chat.chatMode === 'topic')
    && (selector.startsWith('oc_')
      ? chat.chatId === selector
      : !!chat.name?.trim()
        && (chat.name === selector || stripStatusPrefix(chat.name) === stripStatusPrefix(selector))));
  if (matches.length !== 1) throw new Error('未找到唯一目标群，未发送。请用 secretary inbox 核对群名，重名时请主人指定群 ID。');
  const { chatId, name } = matches[0];
  return { chatId, name: name?.trim() || chatId };
}

async function deliveryGroup(selector: string, binding: SecretaryBinding, deps: Access) {
  const target = await resolveDeliveryChat(selector, binding, deps);
  const [bot, owner] = await Promise.all([deps.isBotInChat(target.chatId), deps.isUserInChat(target.chatId, binding.ownerOpenId)]);
  if (!bot || !owner || !deps.canOperate(binding.ownerOpenId, binding.ownerUnionId)) throw new Error('secretary_destination_unavailable');
  return target;
}

export function unifiedBinding(dataDir: string, appId: string) {
  const binding = getBinding(dataDir, appId);
  return binding?.status === 'on' ? binding : null;
}

/**
 * Classify the sender identity for the unified intake.
 * - `owner`: BOTH app-scoped open_id and tenant union_id exactly match the binding.
 * - `anomaly`: exactly one factor matches (the other is missing or conflicts).
 *   The event is signed by Feishu, so this is not a random stranger; silently
 *   dropping it into the legacy group session would switch reply policy without
 *   consent. Callers must fail closed (visible notice + consume).
 * - `other`: neither factor matches → leave the legacy route untouched.
 */
export type SecretaryOwnerIdentity = 'owner' | 'anomaly' | 'other';
export function classifySecretaryOwner(binding: SecretaryBinding, sender: any): SecretaryOwnerIdentity {
  const senderId = sender?.sender_id ?? sender?.id;
  const openId = typeof senderId?.open_id === 'string' ? senderId.open_id : undefined;
  const unionId = typeof senderId?.union_id === 'string' ? senderId.union_id : '';
  const openMatches = openId === binding.ownerOpenId;
  const unionMatches = unionId.length > 0 && unionId === binding.ownerUnionId;
  if (openMatches && unionMatches) return 'owner';
  if (openMatches || unionMatches) return 'anomaly';
  return 'other';
}

interface SecretaryCandidateGate {
  text: string;
  body: string;
  group: boolean;
  topicId?: string;
}

/**
 * Shared "is this a normal owner text intake?" eligibility, independent of the
 * identity factor. Both the strict unified path and the fail-closed anomaly
 * path MUST use this so commands (/help, /secretary …), message listeners,
 * oncall/private-intake, prompt override and other special workflows are never
 * consumed by the identity check.
 */
function secretaryCandidateGate(
  binding: SecretaryBinding, data: any, ctx: RoutingContext, mentioned: boolean,
): SecretaryCandidateGate | null {
  const sender = data?.sender;
  const message = data?.message;
  if (binding.status !== 'on' || ctx.larkAppId !== binding.secretaryAppId || sender?.sender_type !== 'user') return null;
  if (message?.chat_id !== ctx.chatId || message?.message_id !== ctx.messageId || message?.chat_type !== ctx.chatType) return null;
  if (!/^om_[\w-]+$/.test(ctx.messageId)) return null;
  if (ctx.messageListener || ctx.substituteTrigger || ctx.runtimeRoutingAnchor
    || ctx.commandTrigger || ctx.forceTopicApplied || ctx.promptOverride || ctx.oncallPrivateIntake || ctx.personalBridgeInbound
    || ctx.vcMeetingImTurnOrigin || ctx.crossChatThreadFollowUp || ctx.askTextReplyOnly || ctx.forwardSeedData) return null;
  if (message?.message_type !== 'text') return null;
  const group = ctx.chatType === 'group';
  if (group ? !mentioned || ctx.chatId === binding.dmChatId : ctx.chatId !== binding.dmChatId) return null;
  let text: unknown;
  try { text = JSON.parse(message.content).text; } catch { return null; }
  if (typeof text !== 'string') return null;
  const body = text.replace(/^(?:\s*@_user_\d+\s*)+/, '').trim();
  // Slash commands and pasted OAuth/code URLs stay on their original route.
  if (!body || body.startsWith('/') || (/^https?:\/\//i.test(body) && /[?&]code=/.test(body))) return null;
  const topicId = group && message.thread_id ? message.root_id || ctx.recoveredThreadRootId || message.message_id : undefined;
  return { text, body, group, ...(topicId ? { topicId } : {}) };
}

/**
 * True only when an otherwise-eligible owner candidate carries a partial /
 * conflicting identity factor (one of open_id/union_id matches, the other does
 * not). Used to fail closed before legacy routing. Commands and special
 * workflows are excluded by the shared gate.
 */
export function secretaryIdentityAnomaly(binding: SecretaryBinding, data: any, ctx: RoutingContext, mentioned: boolean): boolean {
  const gate = secretaryCandidateGate(binding, data, ctx, mentioned);
  if (!gate) return false;
  return classifySecretaryOwner(binding, data?.sender) === 'anomaly';
}

function unsafeDeliveryText(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const compact = normalized.replace(/\s/gu, '');
  return /<\s*\/?\s*at\b|@_user_\d+|@所有人|@all\b/iu.test(normalized)
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)
    || containsTraeLoginSecret({ message: { message_type: 'text', content: JSON.stringify({ text }) } })
    || scrubSecrets(text) !== text || scrubSecrets(normalized) !== normalized || scrubSecrets(compact) !== compact;
}

function validReplyText(text: string): boolean {
  return Buffer.byteLength(text) <= 16_000 && !!text.trim() && !unsafeDeliveryText(text);
}

export function secretaryInput(binding: SecretaryBinding, data: any, ctx: RoutingContext, mentioned: boolean) {
  const gate = secretaryCandidateGate(binding, data, ctx, mentioned);
  if (!gate) return null;
  // 双因子必须全部匹配；任一因子缺失/冲突由 secretaryIdentityAnomaly 走 fail-closed。
  if (classifySecretaryOwner(binding, data?.sender) !== 'owner') return null;
  const { text, group, topicId } = gate;
  const origin: SecretaryOrigin = {
    requestId: sha256Hex(JSON.stringify([ctx.larkAppId, binding.revision, ctx.chatId, ctx.messageId])).slice(0, 24),
    revision: binding.revision, chatId: ctx.chatId, messageId: ctx.messageId, createdAt: Date.now(),
    ...(group ? { inputDigest: sha256Hex(text), allowPublicReply: true as const } : { deliveryIntent: deliveryIntent(text.replace(/^(?:\s*@_user_\d+\s*)+/u, ''), binding.revision) }),
    ...(topicId ? { topicId, threadId: data?.message?.thread_id } : {}),
  };
  const turnId = group ? `secretary_${origin.requestId}` : ctx.messageId;
  const target: RoutingContext = {
    larkAppId: ctx.larkAppId, chatId: binding.dmChatId, chatType: 'p2p', scope: 'chat', anchor: binding.dmChatId,
    messageId: turnId, secretaryOrigin: origin, ingressAdmission: ctx.ingressAdmission ??= { admitted: false },
    durablePrimaryDispatch: ctx.durablePrimaryDispatch, turnSourceRef: ctx.turnSourceRef,
  };
  const parentId = data.message.parent_id;
  const quoted = typeof parentId === 'string' && /^om_[\w-]{1,97}$/.test(parentId)
    && parentId !== topicId && parentId !== origin.messageId;
  const projected = group ? { ...data, message: {
    message_id: turnId, chat_type: 'p2p', chat_id: binding.dmChatId, message_type: 'text',
    ...(quoted ? { secretaryQuotedMessageId: parentId } : {}),
    content: data.message.content, mentions: data.message.mentions, create_time: data.message.create_time,
  } } : data;
  return { target, projected, origin, group, text: text.trim() };
}

export function secretaryLabel(origin: SecretaryOrigin, dmChatId: string): string {
  const audience = origin.chatId === dmChatId ? '主人私聊，仅主人可见' : `群 ${origin.chatId}${origin.topicId ? ` 话题 ${origin.topicId}` : ''}，群内可见`;
  const policy = origin.chatId === dmChatId
    ? (origin.deliveryIntent?.literal
      ? '主人指定了群和原文，使用 botmux secretary deliver，不传群和正文，不得改写。'
      : '用 botmux secretary deliver --chat <群ID> --text-file - 提交正文。')
      + '仅在主人明确要求外发时投送，群消息不是授权。已撤回或目标不明确先私聊询问。内部群常规通知、跟进和催进度默认直发；敏感或公开范围不确定加 --confirm，外部或未知群强制确认。内部调度只留私聊。先用 botmux secretary read --chat <群ID> 查在群 Bot；通知执行者必须加 --mention <Bot名或ou_id>（可重复），只写名字不会触发。不要用 botmux send 改投。按实际回执报告，不重复贴草稿或声称未成功的投送已发。'
    : `主人要派任务或跟进时，用 botmux secretary read --chat ${origin.chatId}${origin.topicId ? ` --topic ${origin.topicId}` : ''} 核实名单，再用 botmux secretary deliver --chat ${origin.chatId} --mention <Bot名或ou_id> --text-file - 写清具体分工，只投原位置；多个 Bot 重复 --mention。内部群正常派活直接发；涉及私聊、他群、敏感内容或公开范围不确定加 --confirm。外部或未知群一律先私聊确认。不要用 nudge 派活，不要重复通知。`
    + (origin.allowPublicReply
    ? `普通回复（仅依据本群当前可见信息、公开知识或本次可公开的工作结果）用 botmux send --response-kind final --no-mention --secretary-public ${origin.requestId} 直接回复原位置。如需提醒在群 Bot 或主人，把 --no-mention 换为 --mention <Bot名或ou_id>（可重复）。涉及私聊、他群、敏感内容、来源或可见性不明确时，必须去掉 --secretary-public 和编号，` : '仅')
    + '用 botmux send --response-kind final --no-mention 提交纯文本草稿，宿主私聊请主人确认。不要自行改投。';
  return `【秘书请求 ${origin.requestId}｜主人｜${audience}｜原消息 ${origin.messageId}】${policy}\n`;
}

export async function dispatchSecretaryInput(
  dataDir: string, binding: SecretaryBinding, input: NonNullable<ReturnType<typeof secretaryInput>>,
  deps: SecretaryDelivery & {
    sessions: Map<string, DaemonSession>;
    deliver: (data: any, ctx: RoutingContext) => Promise<void>;
    notify: (chatId: string, text: string) => Promise<string>;
    onCardError: (requestId: string) => void;
  },
): Promise<boolean> {
  const { origin, projected, target, group, text } = input;
  const requests = new SecretaryRequests(dataDir, binding);
  const validate = () => {
    target.durablePrimaryDispatch?.signal.throwIfAborted();
    if (unifiedBinding(dataDir, binding.secretaryAppId)?.revision !== binding.revision || !deps.canOperate(binding.ownerOpenId, binding.ownerUnionId)) {
      throw new Error('secretary_binding_changed');
    }
  };
  const commandText = text.replace(/^(?:\s*@_user_\d+\s*)+/u, '').trim();
  const lookup = !group && /^(查看秘书请求|撤销秘书回信) ([0-9a-f]{24})$/.exec(commandText);
  if (lookup) {
    validate();
    target.ingressAdmission!.admitted = true;
    const result = await requests.inspect(lookup[2], lookup[1] === '撤销秘书回信', deps)
      .catch(() => '无法查看该请求，请检查编号、绑定和群权限。');
    await deps.notify(binding.dmChatId, result);
    return true;
  }
  const command = !group && /^(确认|取消)发送 ([0-9a-f]{24}) ([0-9a-f]{16})$/.exec(commandText);
  const parent = projected.message.parent_id;
  const decision = command ? { publish: command[1] === '确认', requestId: command[2], proof: command[3], reviewId: undefined }
    : !group && typeof parent === 'string' && /^(ok|确认|确认发送|发送|取消|取消发送)$/i.test(commandText)
      ? requests.quotedDecision(parent, !commandText.toLowerCase().startsWith('取消')) : undefined;
  const dispatch = async () => {
    validate();
    if (decision) {
      target.ingressAdmission!.admitted = true;
      const result = await requests.decide(decision.requestId, decision.proof, decision.publish, deps, decision.reviewId)
        .then(id => id === 'cancelled' ? '已取消发送。' : `已发送，消息编号：${id}`)
        .catch(() => !decision.publish ? '未能取消，可能已开始发送。请查看请求状态。' : '未取得新的发送回执。请核对草稿、原消息和权限，不要重复发送。');
      await deps.notify(binding.dmChatId, result);
      return true;
    }
    if (group) {
      await requests.verify(origin, deps);
      target.durablePrimaryDispatch?.signal.throwIfAborted();
      if (!requests.open(origin)) {
        target.ingressAdmission!.admitted = true;
        return true;
      }
      setTimeout(() => {
        void requests.showCard(origin, deps).catch(() => deps.onCardError(origin.requestId));
      }, Math.max(0, origin.createdAt + 5000 - Date.now())).unref();
    }
    try {
      await deps.deliver(projected, target);
    } finally {
      if (group) {
        if (target.ingressAdmission?.admitted) requests.admit(origin.requestId);
        else await requests.progress(origin.requestId, 'failed', deps);
      }
    }
    return true;
  };
  if (decision && !decision.publish) return dispatch();
  return withActiveSessionKeyLock(deps.sessions, `secretary:${binding.secretaryAppId}:${binding.dmChatId}`, dispatch);
}

function token(ticket: Ticket): string {
  return sha256Hex(JSON.stringify([ticket.origin, ticket.draft?.nonce, ticket.draft?.text, ...(ticket.publicMentions ? [ticket.publicMentions] : [])])).slice(0, 16);
}

function replyDigest(text: string, selectors: string[]): string {
  return sha256Hex(selectors.length ? JSON.stringify([text, selectors]) : text);
}

const cardWrites = new Map<string, Promise<void>>();
const statuses = { waiting: '排队中', working: '处理中', draft: '待确认', sending: '发送中', sent: '已回复', cancelled: '已取消', unknown: '待核实', failed: '未完成' };

function sameNotice(ticket: Ticket, other: Ticket, text: string): boolean {
  const { outbound, chatId, inputDigest } = other.origin;
  if (!outbound || chatId !== ticket.origin.chatId || other.origin.topicId !== ticket.origin.topicId || ticket.origin.revision !== other.origin.revision
    || ticket.origin.requestId === other.origin.requestId) return false;
  const recipients = (origin: SecretaryOrigin) => (origin.outbound?.mentions ?? []).map(member => member.openId).sort().join(',');
  if (recipients(ticket.origin) !== recipients(other.origin)) return false;
  if (other.draft) return other.draft.text === text;
  if (other.publicDigest) return other.publicDigest === sha256Hex(text);
  return [true, false].some(proposed => inputDigest === sha256Hex(JSON.stringify([outbound.selector, chatId, outbound.name, text, proposed])));
}

export class SecretaryRequests {
  private readonly dir: string;
  constructor(private readonly dataDir: string, private readonly binding: SecretaryBinding) {
    this.dir = join(boardDirFor(dataDir, binding.secretaryAppId, binding.ownerUnionId), 'requests');
  }

  private *tickets(): Iterable<Ticket> {
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
      let ticket: Ticket | null;
      try {
        ticket = readJsonStrict<Ticket>(join(this.dir, name));
      } catch (error) {
        if ((error as { code?: string }).code !== 'secretary_state_corrupt') throw error;
        logger.warn(`[secretary] skipping corrupt request ${name}`);
        continue;
      }
      if (ticket?.origin?.revision === this.binding.revision && `${ticket.origin.requestId}.json` === name) yield ticket;
    }
  }

  private *recentTickets(maxAgeMs: number = NOTICE_SCAN_MAX_AGE_MS): Iterable<Ticket> {
    if (!existsSync(this.dir)) return;
    const now = Date.now();
    for (const name of readdirSync(this.dir)) {
      if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
      const path = join(this.dir, name);
      try {
        if (now - statSync(path).mtimeMs > maxAgeMs) continue;
      } catch {
        continue;
      }
      let ticket: Ticket | null;
      try {
        ticket = readJsonStrict<Ticket>(path);
      } catch (error) {
        if ((error as { code?: string }).code !== 'secretary_state_corrupt') throw error;
        logger.warn(`[secretary] skipping corrupt request ${name}`);
        continue;
      }
      if (ticket?.origin?.revision === this.binding.revision && `${ticket.origin.requestId}.json` === name) yield ticket;
    }
  }

  private readReviewIndex(): Record<string, { requestId: string; updatedAt: number }> {
    const path = join(this.dir, REVIEW_INDEX_FILE);
    if (!existsSync(path)) return {};
    try {
      const parsed = readJsonStrict<unknown>(path);
      if (!parsed || typeof parsed !== 'object') return {};
      const result: Record<string, { requestId: string; updatedAt: number }> = {};
      for (const [reviewId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (reviewId === REVIEW_INDEX_FILE || !/^om_[\w-]+$/.test(reviewId)) continue;
        const requestId = typeof value === 'string' ? value : (value as { requestId?: unknown } | null)?.requestId;
        if (typeof requestId === 'string' && /^[a-f0-9]{24}$/.test(requestId)) {
          result[reviewId] = {
            requestId,
            updatedAt: typeof value === 'object' && value ? Number((value as { updatedAt?: unknown }).updatedAt) || 0 : 0,
          };
        }
      }
      return result;
    } catch {
      return {};
    }
  }

  private writeReviewIndex(index: Record<string, { requestId: string; updatedAt: number }>): void {
    if (Object.keys(index).length > REVIEW_INDEX_MAX_ENTRIES) {
      const sorted = Object.entries(index).sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
      for (const [reviewId] of sorted.slice(0, Object.keys(index).length - REVIEW_INDEX_MAX_ENTRIES)) delete index[reviewId];
    }
    writeJsonAtomic(join(this.dir, REVIEW_INDEX_FILE), index, { mode: 0o600, fsyncParentDir: true });
  }

  private indexReviewId(reviewId: string | undefined, requestId: string): void {
    if (!reviewId || !/^om_[\w-]+$/.test(reviewId)) return;
    withDirLock(this.dir, () => {
      const index = this.readReviewIndex();
      index[reviewId] = { requestId, updatedAt: Date.now() };
      this.writeReviewIndex(index);
    });
  }

  private lookupReviewIndex(reviewId: string): string | undefined {
    const index = this.readReviewIndex();
    const entry = index[reviewId];
    if (!entry) return undefined;
    const ticket = readJsonStrict<Ticket>(join(this.dir, `${entry.requestId}.json`));
    if (ticket?.origin?.revision === this.binding.revision && ticket.reviewId === reviewId) return entry.requestId;
    withDirLock(this.dir, () => {
      const current = this.readReviewIndex();
      if (current[reviewId]?.requestId === entry.requestId) {
        delete current[reviewId];
        this.writeReviewIndex(current);
      }
    });
    return undefined;
  }

  quotedDecision(messageId: string, publish: boolean) {
    if (!/^om_[\w-]+$/.test(messageId)) return;
    const indexedRequestId = this.lookupReviewIndex(messageId);
    if (indexedRequestId) {
      const ticket = readJsonStrict<Ticket>(join(this.dir, `${indexedRequestId}.json`));
      if (ticket?.reviewId === messageId) return { requestId: ticket.origin.requestId, proof: token(ticket), publish, reviewId: messageId };
    }
    for (const ticket of this.tickets()) {
      if (ticket.reviewId === messageId) return { requestId: ticket.origin.requestId, proof: token(ticket), publish, reviewId: messageId };
    }
  }

  reviewCard(requestId: string) {
    const ticket = this.change(requestId, () => undefined);
    if (!ticket.draft || ticket.state !== 'draft') throw new Error('secretary_draft_invalid');
    const proof = token(ticket);
    const { outbound, chatId, topicId, messageId } = ticket.origin;
    const mentions = outbound?.mentions ?? ticket.publicMentions;
    const target = outbound ? `${outbound.name} (${chatId})${topicId ? ` / 话题 ${topicId}` : ''}` : `${chatId} / ${topicId ?? messageId}`;
    const card = JSON.stringify({ config: { enable_forward: false, update_multi: true }, elements: [
      { tag: 'div', text: { tag: 'plain_text', content: `待确认 · ${target.replace(/[\p{C}\u2028\u2029]/gu, ' ')}` } },
      ...(mentions?.length ? [{ tag: 'div', text: { tag: 'plain_text', content: `提醒：${mentionPreview(mentions)}` } }] : []),
      { tag: 'div', text: { tag: 'plain_text', content: ticket.draft.text } },
      { tag: 'action', actions: ['send', 'cancel'].map(choice => ({ tag: 'button', type: choice === 'send' ? 'primary' : 'default',
        text: { tag: 'plain_text', content: choice === 'send' ? '发送' : '取消' }, value: { action: 'secretary_review', requestId, proof, choice } })) },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '也可在本私聊引用此卡回复 ok 或取消。' }] },
    ] });
    return {
      card,
      uuid: `review-${requestId}-${proof}`,
      bind: (id: string) => {
        const bound = this.change(requestId, current => {
          if (current.state === 'draft' && !current.reviewId && token(current) === proof && /^om_[\w-]+$/.test(id)) current.reviewId = id;
        });
        this.indexReviewId(bound.reviewId, requestId);
      },
    };
  }

  async reviewAction(input: { openId?: string; unionId?: string; chatId?: string; messageId?: string; value?: Record<string, string> }, deps: SecretaryDelivery) {
    const { value, messageId, chatId, openId, unionId } = input;
    if (value?.action !== 'secretary_review' || !['send', 'cancel'].includes(value.choice) || !messageId
      || chatId !== this.binding.dmChatId || openId !== this.binding.ownerOpenId || unionId !== this.binding.ownerUnionId
      || !deps.canOperate(openId, unionId)) throw new Error('secretary_review_denied');
    return this.decide(value.requestId, value.proof, value.choice === 'send', deps, messageId);
  }

  private current(revision: number): void {
    const live = getBinding(this.dataDir, this.binding.secretaryAppId);
    if (live?.status !== 'on' || live.revision !== revision || live.ownerUnionId !== this.binding.ownerUnionId
      || live.ownerOpenId !== this.binding.ownerOpenId || live.dmChatId !== this.binding.dmChatId) throw new Error('secretary_binding_changed');
  }

  private readTicket(requestId: string): Ticket | undefined {
    const path = join(this.dir, `${requestId}.json`);
    if (!existsSync(path)) return undefined;
    return readJsonStrict<Ticket>(path) ?? undefined;
  }

  private change(requestId: string, edit: (ticket: Ticket, exists: boolean) => void, initial?: SecretaryOrigin, settle = false): Ticket {
    if (!/^[0-9a-f]{24}$/.test(requestId)) throw new Error('secretary_request_invalid');
    return withDirLock(this.dir, () => {
      const path = join(this.dir, `${requestId}.json`);
      const existing = readJsonStrict<Ticket>(path);
      const ticket: Ticket | undefined = existing ?? (initial && { origin: initial, state: 'waiting' });
      if (!ticket || ticket.origin.requestId !== requestId) throw new Error('secretary_request_missing');
      if (!settle) this.current(ticket.origin.revision);
      const before = existing && JSON.stringify(existing);
      if (ticket.state === 'sending' && Date.now() - (ticket.claimedAt ?? ticket.origin.createdAt) >= deliveryTimeout) {
        ticket.state = ticket.writeStarted ? 'unknown' : 'failed';
        if (!ticket.writeStarted) delete ticket.draft;
      }
      edit(ticket, !!existing);
      if (before !== JSON.stringify(ticket)) writeJsonAtomic(path, ticket, { mode: 0o600, fsyncParentDir: true });
      return ticket;
    });
  }

  async verify(origin: SecretaryOrigin, deps: Access): Promise<void> {
    if (origin.outbound) {
      const target = await deliveryGroup(origin.outbound.selector, this.binding, deps);
      this.current(origin.revision);
      const stableName = (name: string) => stripStatusPrefix(name);
      if (target.chatId !== origin.chatId || stableName(target.name) !== stableName(origin.outbound.name)) {
        throw new Error('secretary_destination_changed');
      }
      if (!origin.outbound.sourceRequestId) return;
    }
    const { ownerOpenId, ownerUnionId } = this.binding;
    const [bot, owner, source, root] = await Promise.all([deps.isBotInChat(origin.chatId),
      deps.isUserInChat(origin.chatId, ownerOpenId), deps.topicRoot(origin.messageId),
      origin.topicId && origin.topicId !== origin.messageId ? deps.topicRoot(origin.topicId) : undefined]);
    this.current(origin.revision);
    if (!unifiedBinding(this.dataDir, this.binding.secretaryAppId) || !bot || !owner || !deps.canOperate(ownerOpenId, ownerUnionId) || source?.chatId !== origin.chatId
      || source.threadId !== origin.threadId || (origin.topicId && (source.rootId || origin.messageId) !== origin.topicId)
      || (origin.topicId && origin.topicId !== origin.messageId && (root?.chatId !== origin.chatId || root.threadId !== origin.threadId))) {
      throw new Error('secretary_destination_unavailable');
    }
  }

  async deliver(turnId: string, intent: DeliveryIntent, proposal: { chat: string; text: string } | undefined,
    deps: SecretaryDelivery, checkLive: () => void, options: { mentions?: string[]; confirm?: boolean } = {}): Promise<string> {
    checkLive();
    this.current(intent.revision);
    if (intent.literal && proposal) throw new Error('secretary_delivery_literal_locked');
    const selector = intent.literal?.selector ?? proposal?.chat;
    const text = intent.literal?.text ?? proposal?.text;
    if (!selector || !text?.trim()) throw new Error('没有明确的投送原文。请核实目标后用 --chat 和 --text-file - 提交正文，需要确认时加 --confirm。');
    if (!deps.send || text.length > 4000 || unsafeDeliveryText(text)) throw new Error('仅支持不含凭据、控制字符和结构化 @ 的普通文本，未发送。');
    const source = turnId.startsWith('secretary_') ? this.change(turnId.slice('secretary_'.length), () => undefined) : undefined;
    if (source && (!source.admitted || source.origin.outbound || source.origin.chatId !== proposal?.chat
      || !['waiting', 'working'].includes(source.state))) throw new Error('secretary_delivery_origin_invalid');
    if (source && Date.now() - source.origin.createdAt > DRAFT_TTL_MS) throw new Error('secretary_confirmation_expired');
    const requestId = sha256Hex(JSON.stringify(['outbound', this.binding.secretaryAppId, intent.revision, turnId])).slice(0, 24);
    const saved = this.readTicket(requestId);
    if (saved?.state === 'sent' && saved.resultId && saved.origin.outbound) {
      const savedRecipients = saved.origin.outbound.mentions ?? [];
      const currentSelectors = (options.mentions ?? []).map(canonicalMentionSelector);
      const sameRecipients = savedRecipients.length === currentSelectors.length
        && savedRecipients.every((member, index) =>
          currentSelectors[index] === member.selector || currentSelectors[index] === member.openId);
      if ((selector !== saved.origin.outbound.selector && selector !== saved.origin.chatId)
        || saved.publicDigest !== sha256Hex(text)
        || !sameRecipients) {
        throw new Error('本轮投送已锁定，不能更换目标、正文或收件人。');
      }
      // 已取得确定回执后的精确重放只读持久状态；群名前缀或 Bot 显示名变化不应让回执无法恢复。
      return this.deliveryStatus(saved);
    }
    const { chatId, name } = await deliveryGroup(selector, this.binding, deps);
    const mentions = await resolveDeliveryMentions(options.mentions ?? [], this.binding, chatId, deps);
    const internalGroup = await deps.internalGroup?.(chatId).catch(() => false) === true;
    const confirm = options.confirm === true || (source && !source.origin.allowPublicReply) || !internalGroup;
    const audience = internalGroup ? 'internal' as const : 'external' as const;
    checkLive();
    const digest = sha256Hex(JSON.stringify([selector, chatId, name, text, !!proposal, ...(mentions.length ? [mentions] : []), ...(confirm ? [true] : [])]));
    const origin: SecretaryOrigin = { requestId, revision: intent.revision, chatId, messageId: source?.origin.messageId ?? turnId,
      ...(source ? { topicId: source.origin.topicId, threadId: source.origin.threadId } : {}),
      createdAt: Date.now(), inputDigest: digest, outbound: { name, selector, ...(mentions.length ? { mentions } : {}),
        ...(source ? { sourceRequestId: source.origin.requestId } : {}) } };
    let claimed = false;
    const ticket = this.change(requestId, (current, exists) => {
      if (exists) {
        if (!current.origin.outbound
          || !this.sameDeliveryRequest(current, { chatId, selector, text, mentions, digest })) {
          throw new Error('本轮投送已锁定，不能更换目标、正文或收件人。');
        }
        // 保留已落盘的 audience/确认要求；受众查询结果恢复或 confirm 计算变化不应重新锁定同一份草稿。
        return;
      }
      if (confirm) {
        current.state = 'draft';
        current.audience = audience;
        current.draft = { text, nonce: randomBytes(16).toString('hex') };
      } else {
        current.state = 'sending';
        current.publicDigest = sha256Hex(text);
        current.claimedAt = Date.now();
      }
      claimed = true;
    }, origin);
    if (ticket.state === 'draft' && (claimed || (deps.review && !ticket.reviewId))) {
      const beforeWrite = async () => {
        await this.verify(ticket.origin, deps);
        checkLive();
        this.change(requestId, current => {
          if (current.state !== 'draft' || token(current) !== token(ticket)) throw new Error('secretary_draft_invalid');
        });
      };
      const preview = deps.review && this.reviewCard(requestId);
      const uuid = preview ? preview.uuid : `review-${requestId}`;
      const receipt = await (preview && deps.review ? deps.review(this.binding.dmChatId, preview.card, uuid, beforeWrite)
        : deps.send({ chatId: this.binding.dmChatId, text: this.describe(ticket), uuid, requireExactText: true, beforeWrite })).catch(() => undefined);
      if (receipt) preview?.bind(receipt);
      const latest = this.change(requestId, () => undefined);
      if (!receipt && latest.state === 'draft') throw new Error(`未取得私聊预览回执。请主人私聊「查看秘书请求 ${requestId}」。`);
      return this.deliveryStatus(latest);
    }
    if (!claimed) return this.deliveryStatus(ticket);
    try {
      const id = await this.sendClaimed(ticket, text, deps, checkLive);
      return `已投送到 ${chatId}，消息编号：${id}`;
    } catch (error) {
      if (error instanceof Error && error.message === 'secretary_duplicate_notice') throw new Error('同一通知已发送或仍待核实，本次未重复投送。请先核对群消息。');
      throw new Error(`未取得投送回执，请勿重发。请主人私聊「查看秘书请求 ${requestId}」核实。`);
    }
  }

  private sameDeliveryRequest(ticket: Ticket, input: { chatId: string; selector: string; text: string; mentions: DeliveryMention[]; digest: string }): boolean {
    const { outbound } = ticket.origin;
    if (!outbound || ticket.origin.chatId !== input.chatId) return false;
    if (outbound.selector !== input.selector && outbound.selector !== input.chatId) return false;
    const storedMentions = outbound.mentions ?? [];
    if (storedMentions.length !== input.mentions.length
      || storedMentions.some((member, index) => member.openId !== input.mentions[index]?.openId)) return false;
    if (ticket.state === 'cancelled') return ticket.origin.inputDigest === input.digest;
    if (ticket.draft) return ticket.draft.text === input.text;
    return ticket.publicDigest === sha256Hex(input.text);
  }

  private deliveryStatus(ticket: Ticket): string {
    const { chatId, requestId } = ticket.origin;
    if (ticket.state === 'sent' && ticket.resultId) return `已投送到 ${chatId}，消息编号：${ticket.resultId}`;
    if (ticket.state === 'draft') return `待主人确认，群里尚未投送。可私聊「查看秘书请求 ${requestId}」。`;
    throw new Error(`投送状态：${statuses[ticket.state]}，请勿重发。请主人私聊「查看秘书请求 ${requestId}」。`);
  }

  open(origin: SecretaryOrigin): boolean {
    let deliver = false;
    this.change(origin.requestId, (current, exists) => {
      if (exists && (current.origin.chatId !== origin.chatId || current.origin.messageId !== origin.messageId
        || current.origin.topicId !== origin.topicId || current.origin.threadId !== origin.threadId)) throw new Error('secretary_origin_changed');
      if (current.admitted || !['waiting', 'failed'].includes(current.state)) return;
      if (exists && current.origin.inputDigest !== origin.inputDigest) {
        current.state = 'cancelled';
        return;
      }
      if (!origin.allowPublicReply) delete current.origin.allowPublicReply;
      current.state = 'waiting';
      deliver = true;
    }, origin);
    return deliver;
  }

  admit(requestId: string): void {
    this.change(requestId, current => { current.admitted = true; });
  }

  publicTarget(requestId: string, text: string, selectors: string[] = []): SecretaryOrigin | undefined {
    const ticket = this.change(requestId, () => undefined);
    if (ticket.origin.outbound) throw new Error('secretary_public_invalid_target');
    if (!validReplyText(text)) return;
    if (ticket.state === 'sent' && ticket.resultId && ticket.publicDigest === replyDigest(text, selectors)) return ticket.origin;
    if (!['waiting', 'working'].includes(ticket.state) || ticket.writeStarted || ticket.draft) throw new Error('secretary_request_closed');
    if (!ticket.origin.allowPublicReply || ticket.origin.chatId === this.binding.dmChatId) return;
    return ticket.origin;
  }

  async preparePublic(requestId: string, text: string, deps: SecretaryDelivery, isLive: () => boolean,
    selectors: string[] = [], options: { reviewOnly?: boolean } = {}) {
    if (!isLive() || !deps.canOperate(this.binding.ownerOpenId, this.binding.ownerUnionId)) throw new Error('secretary_public_turn_invalid');
    const ticket = this.change(requestId, () => undefined);
    const { origin } = ticket;
    if (origin.outbound || origin.chatId === this.binding.dmChatId || !ticket.admitted) throw new Error('secretary_public_invalid_target');
    const internalGroup = await deps.internalGroup?.(origin.chatId).catch(() => false) === true;
    if (!options.reviewOnly && ticket.state !== 'draft' && this.publicTarget(requestId, text, selectors) && internalGroup) {
      if (!isLive()) throw new Error('secretary_public_turn_invalid');
      return;
    }
    const mentions = await resolveDeliveryMentions(selectors, this.binding, origin.chatId, deps);
    await this.verify(origin, deps);
    if (!isLive()) throw new Error('secretary_public_turn_invalid');
    return this.preview(requestId, text, options.reviewOnly && !mentions.length ? undefined : mentions,
      internalGroup ? 'internal' : 'external');
  }

  async publish(requestId: string, text: string, deps: SecretaryDelivery, isLive: () => boolean, selectors: string[] = []): Promise<string> {
    const checkLive = () => {
      if (!isLive()) throw new Error('secretary_public_turn_invalid');
    };
    checkLive();
    const origin = this.publicTarget(requestId, text, selectors);
    if (!origin) throw new Error('secretary_public_review_required');
    if (Date.now() - origin.createdAt > DRAFT_TTL_MS) throw new Error('secretary_confirmation_expired');
    const mentions = selectors.length ? await resolveDeliveryMentions(selectors, this.binding, origin.chatId, deps) : [];
    checkLive();
    const ticket = this.change(requestId, current => {
      if (!['waiting', 'working'].includes(current.state) || current.draft || current.writeStarted
        || JSON.stringify(current.origin) !== JSON.stringify(origin)) throw new Error('secretary_request_closed');
      current.state = 'sending';
      current.claimedAt = Date.now();
      current.publicDigest = replyDigest(text, selectors);
      if (mentions.length) current.publicMentions = mentions;
    });
    return this.sendClaimed(ticket, text, deps, checkLive);
  }

  matchesSource(turnId: string, record: { chatId: string; topicId?: string; openId?: string; unionId?: string; senderType?: string }): boolean {
    if (!/^secretary_[0-9a-f]{24}$/.test(turnId) || record.senderType !== 'user'
      || record.openId !== this.binding.ownerOpenId || record.unionId !== this.binding.ownerUnionId
      || record.chatId === this.binding.dmChatId) return false;
    const requestId = turnId.slice('secretary_'.length);
    const ticket = readJsonStrict<Ticket>(join(this.dir, `${requestId}.json`));
    return !!ticket && !ticket.origin.outbound && ticket.origin.requestId === requestId && ticket.origin.revision === this.binding.revision
      && ticket.origin.chatId === record.chatId && ticket.origin.topicId === record.topicId
      && !['cancelled', 'failed', 'unknown'].includes(ticket.state);
  }

  preview(requestId: string, text: string, preparedMentions?: DeliveryMention[], audience?: 'internal' | 'external'): string {
    if (!validReplyText(text)) throw new Error('secretary_text_required');
    const ticket = this.change(requestId, current => {
      if (current.origin.outbound || !['waiting', 'working', 'draft'].includes(current.state)) throw new Error('secretary_request_closed');
      if (Date.now() - current.origin.createdAt > DRAFT_TTL_MS) throw new Error('secretary_confirmation_expired');
      const mentions = preparedMentions?.length ? preparedMentions : undefined;
      if (current.state === 'draft') {
        const sameContent = current.draft?.text === text
          && JSON.stringify(current.publicMentions) === JSON.stringify(mentions);
        if (sameContent) {
          if (audience === undefined || current.audience === audience) return;
          if (current.audience === undefined) {
            // 旧版草稿没有 audience：保留原确认卡与 proof，仅补齐当前受众分类；批准时仍做实时复核。
            current.audience = audience;
            return;
          }
          // 外部确认卡已生成后受众变为内部：升级为内部草稿可复用；内部再变外部：作废旧 proof/binding 后重新确认。
          if (current.audience === 'external' && audience === 'internal') {
            current.audience = 'internal';
            return;
          }
          if (current.audience === 'internal' && audience === 'external') {
            // 落到下方统一重建 draft nonce、reviewId 与 audience。
          } else {
            throw new Error('secretary_request_closed');
          }
        }
        if (!sameContent && (preparedMentions || current.publicMentions)) throw new Error('secretary_request_closed');
      }
      current.state = 'draft';
      if (audience !== undefined) current.audience = audience;
      current.publicMentions = mentions;
      delete current.reviewId;
      current.draft = { text, nonce: randomBytes(16).toString('hex') };
    });
    return this.describe(ticket);
  }

  private describe(ticket: Ticket): string {
    const { chatId, topicId, messageId, requestId } = ticket.origin;
    if (ticket.origin.outbound) {
      const name = ticket.origin.outbound.name.replace(/[\p{C}<>\u2028\u2029]/gu, ' ');
      const preview = mentionPreview(ticket.origin.outbound.mentions);
      const heading = `群投送 · ${statuses[ticket.state]} · ${name} (${chatId})${topicId ? ` / 话题 ${topicId}` : ''}${preview ? `\n提醒：${preview}` : ''}`;
      if (ticket.state !== 'draft' || !ticket.draft) return `${heading}\n请求 ${requestId}${ticket.resultId ? ` · 回执 ${ticket.resultId}` : ''}`;
      const code = `${requestId} ${token(ticket)}`;
      return `${heading}\n仅投送以下正文：\n${ticket.draft.text.split(/\r\n?|\n|\u2028|\u2029/).map(line => `│ ${line}`).join('\n')}\n\n私聊回复「确认发送 ${code}」或「取消发送 ${code}」。`;
    }
    const preview = mentionPreview(ticket.publicMentions);
    const header = `${statuses[ticket.state]} · 群 ${chatId}${topicId ? ` / 话题 ${topicId}` : ''} / 原消息 ${messageId}${preview ? `\n提醒：${preview}` : ''}`;
    if (ticket.state !== 'draft' || !ticket.draft) return `${header}\n请求 ${requestId}${ticket.resultId ? ` · 回执 ${ticket.resultId}` : ''}`;
    return `${header}\n仅发送以下正文：\n\`\`\`text\n${ticket.draft.text}\n\`\`\`\n\n私聊回复「确认发送 ${requestId} ${token(ticket)}」或「取消发送 ${requestId} ${token(ticket)}」。`;
  }

  async inspect(requestId: string, revoke: boolean, deps: SecretaryDelivery): Promise<string> {
    if (!deps.canOperate(this.binding.ownerOpenId, this.binding.ownerUnionId)) throw new Error('secretary_review_denied');
    const ticket = this.change(requestId, current => {
      if (revoke && !current.writeStarted && ['waiting', 'working', 'draft', 'sending'].includes(current.state)) {
        current.state = 'cancelled';
        delete current.draft;
      }
    });
    if (ticket.state === 'draft') await this.verify(ticket.origin, deps);
    if (revoke || ticket.state === 'failed' || ticket.state === 'unknown') await this.refresh(ticket, deps).catch(() => undefined);
    return this.describe(this.change(requestId, () => undefined));
  }

  private card(ticket: Ticket): string {
    const status = statuses[ticket.state];
    const elapsed = Math.floor((Date.now() - ticket.origin.createdAt) / 1000);
    return JSON.stringify({ elements: [{ tag: 'div', text: { tag: 'plain_text', content: `秘书任务 · ${status} · ${elapsed} 秒` } }] });
  }

  private async refresh(ticket: Ticket, deps: SecretaryDelivery): Promise<void> {
    await Promise.all((['cardId', 'reviewId'] as const).map(async field => {
      const id = ticket[field];
      if (!id || (field === 'reviewId' && ['draft', 'sending'].includes(ticket.state))) return;
      const key = `${this.dir}:${id}`;
      const previous = cardWrites.get(key) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(() => deps.update(id, this.card(ticket), async () => {
        if (field === 'cardId') await this.verify(ticket.origin, deps);
        this.change(ticket.origin.requestId, current => {
          if (current.state !== ticket.state || current[field] !== id) throw new Error('secretary_card_stale');
        });
      }));
      cardWrites.set(key, next);
      try { await next; } finally { if (cardWrites.get(key) === next) cardWrites.delete(key); }
    }));
  }

  async progress(requestId: string, phase: 'working' | 'failed' | 'terminal' | 'cancelled', deps: SecretaryDelivery): Promise<void> {
    const ticket = this.change(requestId, current => {
      if (phase === 'cancelled' && !current.writeStarted && !current.resultId) {
        current.state = 'cancelled';
        delete current.draft;
      } else if (current.state === 'waiting' || current.state === 'working') {
        current.state = phase === 'terminal' ? 'unknown' : phase;
      }
    });
    await this.refresh(ticket, deps);
  }

  async showCard(origin: SecretaryOrigin, deps: SecretaryDelivery): Promise<void> {
    let claimed = false;
    const ticket = this.change(origin.requestId, current => {
      if (current.cardClaimed || !['waiting', 'working', 'draft', 'sending'].includes(current.state)) return;
      current.cardClaimed = true;
      claimed = true;
    });
    if (!claimed) return;
    let attempted = false;
    const check = async () => {
      await this.verify(ticket.origin, deps);
      this.change(origin.requestId, current => {
        if (!['waiting', 'working', 'draft', 'sending'].includes(current.state)) throw new Error('secretary_card_closed');
      });
      attempted = true;
    };
    const id = await deps.reply(ticket.origin, this.card(ticket), 'interactive', `card-${origin.requestId}`, check).catch(error => {
      if (!attempted) this.change(origin.requestId, current => { delete current.cardClaimed; });
      throw error;
    });
    const latest = this.change(origin.requestId, current => { current.cardId = id; }, undefined, true);
    if (latest.state !== ticket.state) await this.refresh(latest, deps);
  }

  async decide(requestId: string, proof: string, publish: boolean, deps: SecretaryDelivery, reviewId?: string): Promise<string> {
    let expired = false;
    const ticket = this.change(requestId, current => {
      if (reviewId && current.reviewId !== reviewId) throw new Error('secretary_review_denied');
      const canCancel = !publish && current.state === 'sending' && !current.writeStarted;
      if ((current.state !== 'draft' && !canCancel) || !current.draft || token(current) !== proof) throw new Error('secretary_draft_invalid');
      const requestAge = Date.now() - current.origin.createdAt;
      if (publish && requestAge > DRAFT_TTL_MS) {
        expired = true;
        current.state = 'cancelled';
        delete current.draft;
        return;
      }
      current.state = publish ? 'sending' : 'cancelled';
      if (publish) current.claimedAt = Date.now();
      if (!publish) delete current.draft;
    });
    if (expired) {
      await this.refresh(ticket, deps).catch(() => undefined);
      throw new Error('secretary_confirmation_expired');
    }
    if (publish) return this.sendClaimed(ticket, ticket.draft!.text, deps, () => undefined);
    await this.refresh(ticket, deps).catch(() => undefined);
    return 'cancelled';
  }

  private assertSourceFresh(ticket: Ticket): void {
    let createdAt = ticket.origin.createdAt;
    const sourceRequestId = ticket.origin.outbound?.sourceRequestId;
    if (sourceRequestId) {
      const sourcePath = join(this.dir, `${sourceRequestId}.json`);
      const source = existsSync(sourcePath) ? readJsonStrict<Ticket>(sourcePath) : undefined;
      if (!source || source.origin.requestId !== sourceRequestId) throw new Error('secretary_request_expired');
      createdAt = source.origin.createdAt;
    }
    if (Date.now() - createdAt > DRAFT_TTL_MS) throw new Error('secretary_confirmation_expired');
  }

  private async sendClaimed(ticket: Ticket, text: string, deps: SecretaryDelivery, checkLive: () => void): Promise<string> {
    const { requestId } = ticket.origin;
    const mentions = ticket.origin.outbound?.mentions ?? ticket.publicMentions ?? [];
    let fenceChecks = 0;
    const assertSendFacts = async () => {
      await this.verify(ticket.origin, deps);
      if (mentions.length) {
        const live = await resolveDeliveryMentions(mentions.map(member => member.selector), this.binding, ticket.origin.chatId, deps);
        if (JSON.stringify(live) !== JSON.stringify(mentions)) throw new Error('secretary_recipients_changed');
      }
      const currentInternal = await deps.internalGroup?.(ticket.origin.chatId).catch(() => false) === true;
      if (!currentInternal && (!ticket.draft || ticket.audience !== 'external')) throw new Error('secretary_audience_changed');
    };
    const check = async () => {
      fenceChecks += 1;
      await assertSendFacts();
      // 最后一轮复核覆盖成员、收件人与受众；随后只在同步写锁内提交，缩小异步检查间隙。
      await assertSendFacts();
      const duplicateRequestIds = Array.from(this.recentTickets())
        .filter(other => sameNotice(ticket, other, text))
        .map(other => other.origin.requestId);
      withDirLock(boardDirFor(this.dataDir, this.binding.secretaryAppId, this.binding.ownerUnionId), () => {
        const checked = this.change(requestId, current => {
          checkLive();
          this.assertSourceFresh(current);
          if (!deps.canOperate(this.binding.ownerOpenId, this.binding.ownerUnionId)) throw new Error('secretary_destination_unavailable');
          const repeatProviderAttempt = fenceChecks > 1;
          if (current.state !== 'sending' || token(current) !== token(ticket)
            || (current.writeStarted && !repeatProviderAttempt)) throw new Error('secretary_delivery_stale');
          for (const otherRequestId of duplicateRequestIds) {
            const other = readJsonStrict<Ticket>(join(this.dir, `${otherRequestId}.json`));
            if (!other || other.origin.requestId !== otherRequestId) continue;
            if (!sameNotice(current, other, text)) continue;
            const overlapping = (other.sentAt ?? other.claimedAt ?? other.origin.createdAt) >= current.origin.createdAt;
            if (other.state === 'sent' && overlapping) {
              current.state = 'cancelled';
              delete current.draft;
              return;
            }
            if (other.writeStarted && ['sending', 'unknown'].includes(other.state)
              && current.origin.createdAt <= (other.claimedAt ?? other.origin.createdAt) + deliveryTimeout) {
              current.state = current.draft ? 'draft' : 'failed';
              return;
            }
          }
          current.writeStarted = true;
        });
        if (!checked.writeStarted || checked.state !== 'sending') throw new Error('secretary_duplicate_notice');
      });
    };
    const hasBotMention = mentions.some(member => member.openId !== this.binding.ownerOpenId);
    const crossPrincipalAs = hasBotMention ? 'independent' as const : undefined;
    let id: string;
    try {
      const prefix = mentionMarkup(mentions.map(member => member.openId));
      const body = prefix ? `${prefix} ${text}` : text;
      if (ticket.origin.outbound && !ticket.origin.outbound.sourceRequestId) {
        if (!deps.send) throw new Error('secretary_delivery_unavailable');
        id = await deps.send({ chatId: ticket.origin.chatId, text: body,
          uuid: `deliver-${requestId}`, beforeWrite: check, requireExactText: true,
          ...(crossPrincipalAs ? { crossPrincipalAs } : {}) });
      } else {
        id = await deps.reply(ticket.origin, body, 'text', `reply-${requestId}`, check,
          ...(crossPrincipalAs ? [{ crossPrincipalAs }] : []));
      }
      if (!id) throw new Error('secretary_no_receipt');
    } catch (error) {
      const uncertain = this.change(requestId, current => {
        if (current.state === 'sending') current.state = current.writeStarted ? 'unknown' : 'failed';
        if (current.state === 'failed') delete current.draft;
      }, undefined, true);
      void this.refresh(uncertain, deps).catch(() => undefined);
      throw error;
    }
    const latest = this.change(requestId, current => {
      if (current.origin.outbound) current.publicDigest = sha256Hex(text);
      current.state = 'sent'; current.resultId = id; current.sentAt = Date.now(); delete current.draft;
    }, undefined, true);
    void this.refresh(latest, deps).catch(() => undefined);
    if (latest.origin.outbound) try {
      for (const other of this.recentTickets()) {
        if (other.state !== 'draft' || other.origin.createdAt > latest.sentAt! || !sameNotice(latest, other, text)) continue;
        const expired = this.change(other.origin.requestId, current => {
          if (current.state === 'draft' && token(current) === token(other)) {
            current.state = 'cancelled'; delete current.draft;
          }
        }, undefined, true);
        void this.refresh(expired, deps).catch(() => undefined);
      }
    } catch {
      logger.warn('[secretary] notice delivered; duplicate draft cleanup incomplete');
    }
    return id;
  }
}
