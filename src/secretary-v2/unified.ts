import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { scrubSecrets } from '../services/insight/scrub.js';
import type { RoutingContext } from '../im/lark/event-dispatcher.js';
import { withActiveSessionKeyLock } from '../core/active-session-key-lock.js';
import type { DaemonSession } from '../core/types.js';
import { boardDirFor, getBinding } from './bindings.js';
import { readJsonStrict, sha256Hex, withDirLock, writeJsonAtomic } from './fs-atomic.js';
import type { SecretaryBinding } from './types.js';
import type { SecretaryV2HostDeps } from './host.js';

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
}

interface Ticket {
  origin: SecretaryOrigin;
  state: 'waiting' | 'working' | 'draft' | 'sending' | 'sent' | 'cancelled' | 'unknown' | 'failed';
  draft?: { text: string; nonce: string };
  cardId?: string;
  cardClaimed?: boolean;
  admitted?: boolean;
  writeStarted?: boolean;
  claimedAt?: number;
  publicDigest?: string;
  resultId?: string;
}

type Access = Pick<SecretaryV2HostDeps, 'isBotInChat' | 'isUserInChat' | 'canOperate' | 'topicRoot'>;
export type SecretaryDelivery = Access & {
  reply: (origin: SecretaryOrigin, text: string, kind: 'interactive' | 'text', uuid: string, check: () => Promise<void>) => Promise<string>;
  update: (id: string, card: string, check: () => Promise<void>) => Promise<void>;
};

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

function needsPrivateReview(text: string): boolean {
  if (!text.trim() || Buffer.byteLength(text) > 16_000) return true;
  const normalized = text.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '');
  return scrubSecrets(text) !== text || scrubSecrets(normalized) !== normalized
    || /私聊|私信|其他群|其它群|别的群|另一个群|隔壁群|跨群|外群|保密|别外传|不要公开|内部资料|隐私|预算|薪资|工资|密码|口令|密钥|验证码|身份证|银行卡|手机号|代号|暗号|确认发送|取消发送|秘书请求|来源不明|privatechat|othergroup|confidential|password|apikey|bearer|secretkey|directmessage/i.test(normalized)
    || /(?:\b(?:om|oc|ou|on|cli)_[\w-]{8,}|\d{11,}|[\w.+-]+@[\w.-]+\.\w+|<at\b|```|^\s*\/)/i.test(text);
}

export function secretaryInput(binding: SecretaryBinding, data: any, ctx: RoutingContext, mentioned: boolean) {
  const gate = secretaryCandidateGate(binding, data, ctx, mentioned);
  if (!gate) return null;
  // 双因子必须全部匹配；任一因子缺失/冲突由 secretaryIdentityAnomaly 走 fail-closed。
  if (classifySecretaryOwner(binding, data?.sender) !== 'owner') return null;
  const { text, body, group, topicId } = gate;
  const origin: SecretaryOrigin = {
    requestId: sha256Hex(JSON.stringify([ctx.larkAppId, binding.revision, ctx.chatId, ctx.messageId])).slice(0, 24),
    revision: binding.revision, chatId: ctx.chatId, messageId: ctx.messageId, createdAt: Date.now(),
    ...(group ? { inputDigest: sha256Hex(text) } : {}),
    ...(group && !needsPrivateReview(body)
      ? { allowPublicReply: true as const } : {}),
    ...(topicId ? { topicId, threadId: data?.message?.thread_id } : {}),
  };
  const turnId = group ? `secretary_${origin.requestId}` : ctx.messageId;
  const target: RoutingContext = {
    larkAppId: ctx.larkAppId, chatId: binding.dmChatId, chatType: 'p2p', scope: 'chat', anchor: binding.dmChatId,
    messageId: turnId, secretaryOrigin: origin, ingressAdmission: ctx.ingressAdmission ??= { admitted: false },
    durablePrimaryDispatch: ctx.durablePrimaryDispatch, turnSourceRef: ctx.turnSourceRef,
  };
  const projected = group ? { ...data, message: {
    message_id: turnId, chat_type: 'p2p', chat_id: binding.dmChatId, message_type: 'text',
    content: data.message.content, mentions: data.message.mentions, create_time: data.message.create_time,
  } } : data;
  return { target, projected, origin, group, text: text.trim() };
}

export function secretaryLabel(origin: SecretaryOrigin, dmChatId: string): string {
  const audience = origin.chatId === dmChatId ? '主人私聊，仅主人可见' : `群 ${origin.chatId}${origin.topicId ? ` 话题 ${origin.topicId}` : ''}，群内可见`;
  const policy = origin.chatId === dmChatId ? '' : (origin.allowPublicReply
    ? `普通回复（仅依据本群当前可见信息、公开知识或本次可公开的工作结果）用 botmux send --response-kind final --no-mention --secretary-public ${origin.requestId} 直接回复原位置。涉及私聊、他群、敏感内容、来源或可见性不明确时，必须去掉 --secretary-public 和编号，` : '仅')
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
  const lookup = !group && /^(查看秘书请求|撤销秘书回信) ([0-9a-f]{24})$/.exec(text);
  if (lookup) {
    validate();
    target.ingressAdmission!.admitted = true;
    const result = await requests.inspect(lookup[2], lookup[1] === '撤销秘书回信', deps)
      .catch(() => '无法查看该请求，请检查编号、绑定和群权限。');
    await deps.notify(binding.dmChatId, result);
    return true;
  }
  return withActiveSessionKeyLock(deps.sessions, `secretary:${binding.secretaryAppId}:${binding.dmChatId}`, async () => {
    validate();
    const decision = !group && /^(确认|取消)发送 ([0-9a-f]{24}) ([0-9a-f]{16})$/.exec(text);
    if (decision) {
      target.ingressAdmission!.admitted = true;
      const result = await requests.decide(decision[2], decision[3], decision[1] === '确认', deps)
        .then(id => id === 'cancelled' ? '已取消发送。' : `已回复原位置，消息编号：${id}`)
        .catch(() => '未取得新的发送回执。请核对草稿、原消息和权限，不要重复发送。');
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
  });
}

function token(ticket: Ticket): string {
  return sha256Hex(JSON.stringify([ticket.origin, ticket.draft?.nonce, ticket.draft?.text])).slice(0, 16);
}

const cardWrites = new Map<string, Promise<void>>();
const statuses = { waiting: '排队中', working: '处理中', draft: '待确认', sending: '发送中', sent: '已回复', cancelled: '已取消', unknown: '待核实', failed: '未完成' };

export class SecretaryRequests {
  private readonly dir: string;
  constructor(private readonly dataDir: string, private readonly binding: SecretaryBinding) {
    this.dir = join(boardDirFor(dataDir, binding.secretaryAppId, binding.ownerUnionId), 'requests');
  }

  private current(revision: number): void {
    const live = getBinding(this.dataDir, this.binding.secretaryAppId);
    if (live?.status !== 'on' || live.revision !== revision || live.ownerUnionId !== this.binding.ownerUnionId
      || live.ownerOpenId !== this.binding.ownerOpenId || live.dmChatId !== this.binding.dmChatId) throw new Error('secretary_binding_changed');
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
      if (ticket.state === 'sending' && Date.now() - (ticket.claimedAt ?? ticket.origin.createdAt) >= 120_000) {
        ticket.state = 'unknown';
      }
      edit(ticket, !!existing);
      if (before !== JSON.stringify(ticket)) writeJsonAtomic(path, ticket, { mode: 0o600, fsyncParentDir: true });
      return ticket;
    });
  }

  async verify(origin: SecretaryOrigin, deps: Access): Promise<void> {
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

  publicTarget(requestId: string, text: string): SecretaryOrigin | undefined {
    const ticket = this.change(requestId, () => undefined);
    if (ticket.state === 'sent' && ticket.resultId && ticket.publicDigest === sha256Hex(text)) return ticket.origin;
    if (!['waiting', 'working'].includes(ticket.state) || ticket.writeStarted || ticket.draft) throw new Error('secretary_request_closed');
    if (!ticket.origin.allowPublicReply || ticket.origin.chatId === this.binding.dmChatId || needsPrivateReview(text)) return;
    return ticket.origin;
  }

  async publish(requestId: string, text: string, deps: SecretaryDelivery, isLive: () => boolean): Promise<string> {
    const checkLive = () => {
      if (!isLive()) throw new Error('secretary_public_turn_invalid');
    };
    checkLive();
    const origin = this.publicTarget(requestId, text);
    if (!origin) throw new Error('secretary_public_review_required');
    const ticket = this.change(requestId, current => {
      if (!['waiting', 'working'].includes(current.state) || current.draft || current.writeStarted
        || JSON.stringify(current.origin) !== JSON.stringify(origin)) throw new Error('secretary_request_closed');
      current.state = 'sending';
      current.claimedAt = Date.now();
      current.publicDigest = sha256Hex(text);
    });
    return this.sendClaimed(ticket, text, deps, checkLive);
  }

  matchesSource(turnId: string, record: { chatId: string; topicId?: string; openId?: string; unionId?: string; senderType?: string }): boolean {
    if (!/^secretary_[0-9a-f]{24}$/.test(turnId) || record.senderType !== 'user'
      || record.openId !== this.binding.ownerOpenId || record.unionId !== this.binding.ownerUnionId
      || record.chatId === this.binding.dmChatId) return false;
    const requestId = turnId.slice('secretary_'.length);
    const ticket = readJsonStrict<Ticket>(join(this.dir, `${requestId}.json`));
    return !!ticket && ticket.origin.requestId === requestId && ticket.origin.revision === this.binding.revision
      && ticket.origin.chatId === record.chatId && ticket.origin.topicId === record.topicId
      && !['cancelled', 'failed', 'unknown'].includes(ticket.state);
  }

  preview(requestId: string, text: string): string {
    if (!text.trim() || Buffer.byteLength(text) > 16_000) throw new Error('secretary_text_required');
    const ticket = this.change(requestId, current => {
      if (!['waiting', 'working', 'draft'].includes(current.state)) throw new Error('secretary_request_closed');
      if (current.state === 'draft' && current.draft?.text === text) return;
      current.state = 'draft';
      current.draft = { text, nonce: randomBytes(16).toString('hex') };
    });
    return this.describe(ticket);
  }

  private describe(ticket: Ticket): string {
    const { chatId, topicId, messageId, requestId } = ticket.origin;
    const header = `${statuses[ticket.state]} · 群 ${chatId}${topicId ? ` / 话题 ${topicId}` : ''} / 原消息 ${messageId}`;
    if (ticket.state !== 'draft' || !ticket.draft) return `${header}\n请求 ${requestId}${ticket.resultId ? ` · 回执 ${ticket.resultId}` : ''}`;
    return `${header}\n仅发送以下正文：\n\`\`\`text\n${ticket.draft.text}\n\`\`\`\n\n私聊回复「确认发送 ${requestId} ${token(ticket)}」或「取消发送 ${requestId} ${token(ticket)}」。`;
  }

  private peek(requestId: string): Ticket {
    if (!/^[0-9a-f]{24}$/.test(requestId)) throw new Error('secretary_request_invalid');
    return withDirLock(this.dir, () => {
      const ticket = readJsonStrict<Ticket>(join(this.dir, `${requestId}.json`));
      if (!ticket || ticket.origin.requestId !== requestId) throw new Error('secretary_request_missing');
      this.current(ticket.origin.revision);
      return ticket;
    });
  }

  async inspect(requestId: string, revoke: boolean, deps: SecretaryDelivery): Promise<string> {
    const initial = this.peek(requestId);
    await this.verify(initial.origin, deps);
    let revoked = false;
    const ticket = this.change(requestId, current => {
      if (revoke && !current.writeStarted && ['waiting', 'working', 'draft', 'sending'].includes(current.state)) {
        current.state = 'cancelled';
        delete current.draft;
        revoked = true;
      }
    });
    if (revoked) void this.refresh(ticket, deps).catch(() => undefined);
    return this.describe(ticket);
  }

  private card(ticket: Ticket): string {
    const status = statuses[ticket.state];
    const elapsed = Math.floor((Date.now() - ticket.origin.createdAt) / 1000);
    return JSON.stringify({ elements: [{ tag: 'div', text: { tag: 'plain_text', content: `秘书任务 · ${status} · ${elapsed} 秒` } }] });
  }

  private async refresh(ticket: Ticket, deps: SecretaryDelivery): Promise<void> {
    const id = ticket.cardId;
    if (!id) return;
    const key = `${this.dir}:${id}`;
    const previous = cardWrites.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => deps.update(id, this.card(ticket), async () => {
      await this.verify(ticket.origin, deps);
      this.change(ticket.origin.requestId, current => {
        if (current.state !== ticket.state || current.cardId !== id) throw new Error('secretary_card_stale');
      });
    }));
    cardWrites.set(key, next);
    try { await next; } finally { if (cardWrites.get(key) === next) cardWrites.delete(key); }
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

  async decide(requestId: string, proof: string, publish: boolean, deps: SecretaryDelivery): Promise<string> {
    const ticket = this.change(requestId, current => {
      if (current.state !== 'draft' || !current.draft || token(current) !== proof) throw new Error('secretary_draft_invalid');
      current.state = publish ? 'sending' : 'cancelled';
      if (publish) current.claimedAt = Date.now();
      if (!publish) delete current.draft;
    });
    if (publish) return this.sendClaimed(ticket, ticket.draft!.text, deps, () => undefined);
    await this.refresh(ticket, deps).catch(() => undefined);
    return 'cancelled';
  }

  private async sendClaimed(ticket: Ticket, text: string, deps: SecretaryDelivery, checkLive: () => void): Promise<string> {
    const { requestId } = ticket.origin;
    const check = async () => {
      await this.verify(ticket.origin, deps);
      withDirLock(boardDirFor(this.dataDir, this.binding.secretaryAppId, this.binding.ownerUnionId), () => {
        this.change(requestId, current => {
          checkLive();
          if (current.state !== 'sending' || token(current) !== token(ticket) || current.writeStarted) throw new Error('secretary_delivery_stale');
          current.writeStarted = true;
        });
      });
    };
    let id: string;
    try {
      id = await deps.reply(ticket.origin, text, 'text', `reply-${requestId}`, check);
      if (!id) throw new Error('secretary_no_receipt');
    } catch (error) {
      const uncertain = this.change(requestId, current => {
        if (current.state === 'sending') current.state = current.writeStarted ? 'unknown' : 'failed';
      }, undefined, true);
      void this.refresh(uncertain, deps).catch(() => undefined);
      throw error;
    }
    const latest = this.change(requestId, current => {
      current.state = 'sent'; current.resultId = id; delete current.draft;
    }, undefined, true);
    void this.refresh(latest, deps).catch(() => undefined);
    return id;
  }
}
