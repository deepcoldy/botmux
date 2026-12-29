/**
 * 同机 daemon 的入站消息消费回执（纯内存、只读、有界）。
 *
 * 管家 send-as-owner 经飞书发出后，只能证明「平台接受了发送」；目标 Bot 的
 * daemon 可能在入站缓冲/权限闸等处静默停下。本模块以飞书入站 messageId
 * （om_...）为键记录**不含正文与任何身份隐私**的消费状态，供同机受鉴权 IPC
 * 与 StewardHostService 轮询。
 *
 * 隐私边界：只保存消息/会话/应用 ID 与机器可读的阶段/原因码；严禁保存消息正文、
 * 附件内容、发送者姓名/open_id、token 或任何自由文本。原因码一律走白名单字符集
 * 校验，避免把上游自由文本带入回执。
 */

export const MESSAGE_ACK_MAX_ENTRIES = 512;
export const MESSAGE_ACK_TTL_MS = 10 * 60_000;

export const MESSAGE_ACK_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
export const MESSAGE_ACK_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
export const MESSAGE_ACK_APP_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const MESSAGE_ACK_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
export const MESSAGE_ACK_UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;
export const MESSAGE_ACK_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,125}$/;
const SAFE_CODE_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;

export const MESSAGE_ACK_STATUSES = ['consumed', 'buffered', 'ignored', 'rejected'] as const;
export type MessageAckStatus = (typeof MESSAGE_ACK_STATUSES)[number];

/** 机器可读的消费阶段；consumed 时使用。 */
export const MESSAGE_ACK_STAGES = [
  'enqueued_to_worker',
  'received_by_worker',
  'starting_card_posted',
  'replied',
] as const;

/** 缓冲/忽略/拒绝的精确原因码。新增原因必须在此登记；禁止自由文本。 */
export const MESSAGE_ACK_REASONS = [
  'queued_activation_ack',
  'queued_activation_tail',
  'initial_start_pending',
  'traex_handoff_reclaim',
  'pending_repo',
  'pending_repo_setup',
  'worktree_creating',
  'capacity_waiting',
  'worker_admission_pending',
  'worker_admission_deferred',
  'worker_admission_rejected',
  'principal_lane_queued',
  'xpi_admission_queued',
  'duplicate_delivery',
  'sender_not_allowed',
  'sender_blocked',
  'prompt_submit_gate_denied',
  'assistant_unclaimed',
] as const;

const STAGE_SET = new Set<string>(MESSAGE_ACK_STAGES);
const REASON_SET = new Set<string>(MESSAGE_ACK_REASONS);

export interface MessageAckRecord {
  messageId: string;
  botAppId?: string;
  chatId?: string;
  sessionId?: string;
  status: MessageAckStatus;
  stage?: string;
  reason?: string;
  /** 首次观测到该 messageId 的时间（epoch ms）。 */
  observedAt: number;
  /** 最近一次状态更新时间（epoch ms）；TTL 按它计算。 */
  updatedAt: number;
}

/** 对外（IPC/服务层）投影：白名单字段，多余字段一律不带出。 */
export interface MessageAckView {
  messageId: string;
  botAppId?: string;
  chatId?: string;
  sessionId?: string;
  status: MessageAckStatus;
  stage?: string;
  reason?: string;
  observedAt: number;
  updatedAt: number;
}

export interface MessageAckObservation {
  messageId: string;
  status: MessageAckStatus;
  botAppId?: string;
  chatId?: string;
  sessionId?: string;
  stage?: string;
  reason?: string;
  /** 测试可注入时钟；生产缺省 Date.now()。 */
  now?: number;
}

export interface AckOwnerIdentity {
  /** 调用方所属飞书应用（ou_ 是 app-scoped，跨 app 不能直接比）。 */
  appId?: string;
  openId?: string;
  unionId?: string;
}

/**
 * 状态推进优先级：越靠后的状态越接近「消息已被处理」。
 * consumed 粘性最高；buffered 不会被重复投递的 ignored 覆盖；replayed 审批后的
 * 消息允许从 ignored/rejected 推进到 buffered/consumed。
 */
const STATUS_RANK: Record<MessageAckStatus, number> = {
  ignored: 1,
  rejected: 2,
  buffered: 3,
  consumed: 4,
};

function safeCode(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string') return undefined;
  const code = value.trim();
  // 字符集之外再加枚举白名单：即使未来误传自由文本，也不会被投影/落库。
  if (!SAFE_CODE_RE.test(code) || !allowed.has(code)) return undefined;
  return code;
}

function safeId(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/** 仅返回白名单字段的脱敏投影；任何非法/多余字段都不会出现在结果里。 */
export function projectMessageAck(record: MessageAckRecord): MessageAckView {
  const view: MessageAckView = {
    messageId: record.messageId,
    status: record.status,
    observedAt: record.observedAt,
    updatedAt: record.updatedAt,
  };
  const botAppId = safeId(record.botAppId, MESSAGE_ACK_APP_ID_RE);
  if (botAppId) view.botAppId = botAppId;
  const chatId = safeId(record.chatId, MESSAGE_ACK_CHAT_ID_RE);
  if (chatId) view.chatId = chatId;
  const sessionId = safeId(record.sessionId, MESSAGE_ACK_SESSION_ID_RE);
  if (sessionId) view.sessionId = sessionId;
  const stage = safeCode(record.stage, STAGE_SET);
  if (stage) view.stage = stage;
  const reason = safeCode(record.reason, REASON_SET);
  if (reason) view.reason = reason;
  return view;
}

/**
 * 跨应用 owner 同一性判定。
 *
 * - union_id（on_）在同一开发商内稳定，是跨 app 的主要证据；
 * - ou_（open_id）只在**同一 app** 内可比，调用方必须同时给出 appId；
 * - 任一证据都缺失时 fail closed（false），绝不默认放行。
 */
export function sameAckOwnerIdentity(local: AckOwnerIdentity, claim: AckOwnerIdentity): boolean {
  const unionMatch = !!local.unionId && !!claim.unionId && local.unionId === claim.unionId;
  const sameApp = !!local.appId && !!claim.appId && local.appId === claim.appId;
  const openMatch = sameApp
    && !!local.openId && !!claim.openId
    && local.openId === claim.openId;
  return unionMatch || openMatch;
}

export interface MessageAckRegistryOptions {
  maxEntries?: number;
  ttlMs?: number;
}

/**
 * 有界、TTL 淘汰的消费回执缓存。Map 的插入顺序即 LRU 近似顺序：更新不重排，
 * 容量压力下淘汰最旧键；回执只在内存中存活，进程重启即清空。
 */
export class MessageAckRegistry {
  private readonly entries = new Map<string, MessageAckRecord>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options: MessageAckRegistryOptions = {}) {
    this.maxEntries = options.maxEntries ?? MESSAGE_ACK_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? MESSAGE_ACK_TTL_MS;
  }

  size(now: number = Date.now()): number {
    this.sweep(now);
    return this.entries.size;
  }

  /** 删除过期条目；返回删除数量。 */
  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const [key, record] of this.entries) {
      if (now - record.updatedAt > this.ttlMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * 记录一次观测。非法 messageId / status 一律忽略（返回 undefined），
   * 绝不抛异常影响入站主链路。
   */
  record(observation: MessageAckObservation): MessageAckView | undefined {
    const now = observation.now ?? Date.now();
    const messageId = safeId(observation.messageId, MESSAGE_ACK_ID_RE);
    if (!messageId) return undefined;
    if (!(MESSAGE_ACK_STATUSES as readonly string[]).includes(observation.status)) return undefined;

    this.sweep(now);
    const existing = this.entries.get(messageId);
    // A Feishu duplicate is only a delivery observation. It must not erase an
    // already-known terminal ignored reason and turn it into a non-terminal
    // duplicate wait. The reverse transition remains allowed below.
    if (existing?.status === 'ignored' && existing.reason !== 'duplicate_delivery'
      && observation.status === 'ignored' && observation.reason === 'duplicate_delivery') {
      return projectMessageAck(existing);
    }
    const admissionRejection = existing?.status === 'buffered'
      && (existing.reason === 'worker_admission_pending' || existing.reason === 'worker_admission_deferred')
      && observation.status === 'rejected' && observation.reason === 'worker_admission_rejected';
    if (existing && STATUS_RANK[existing.status] > STATUS_RANK[observation.status] && !admissionRejection) {
      // 更靠后状态优先：重复投递的 ignored 不能覆盖 buffered/consumed。
      // 唯一例外是 worker admission 的等待态收到自己的终态拒绝。
      return projectMessageAck(existing);
    }

    const record: MessageAckRecord = existing
      ? { ...existing, status: observation.status, updatedAt: now }
      : { messageId, status: observation.status, observedAt: now, updatedAt: now };

    const botAppId = safeId(observation.botAppId, MESSAGE_ACK_APP_ID_RE);
    if (botAppId) record.botAppId = botAppId;
    const chatId = safeId(observation.chatId, MESSAGE_ACK_CHAT_ID_RE);
    if (chatId) record.chatId = chatId;
    const sessionId = safeId(observation.sessionId, MESSAGE_ACK_SESSION_ID_RE);
    if (sessionId) record.sessionId = sessionId;
    const stage = safeCode(observation.stage, STAGE_SET);
    if (stage) record.stage = stage;
    const reason = safeCode(observation.reason, REASON_SET);
    if (reason) record.reason = reason;
    // 状态切换时清掉与新状态不匹配的字段，避免 buffered reason 残留到 consumed。
    if (observation.status === 'consumed') {
      delete record.reason;
      if (!record.stage) record.stage = 'enqueued_to_worker';
    } else {
      delete record.stage;
    }

    if (!existing) {
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    } else {
      // 真 LRU：更新把键移到最新，避免繁忙 daemon 上旧目标在轮询窗口内被淘汰。
      this.entries.delete(messageId);
    }
    this.entries.set(messageId, record);
    return projectMessageAck(record);
  }

  /** 读取单条回执；过期或不存在返回 undefined。读取即刷新 LRU 位置。 */
  get(messageId: string, now: number = Date.now()): MessageAckView | undefined {
    const id = safeId(messageId, MESSAGE_ACK_ID_RE);
    if (!id) return undefined;
    const record = this.entries.get(id);
    if (!record) return undefined;
    if (now - record.updatedAt > this.ttlMs) {
      this.entries.delete(id);
      return undefined;
    }
    this.entries.delete(id);
    this.entries.set(id, record);
    return projectMessageAck(record);
  }

  /** 测试/巡检用：当前有效条目的脱敏视图（不暴露内部 Map）。 */
  list(now: number = Date.now()): MessageAckView[] {
    this.sweep(now);
    return [...this.entries.values()].map(projectMessageAck);
  }

  clear(): void {
    this.entries.clear();
  }
}

/** daemon 进程内单例；IPC 路由与入站埋点共享同一份内存状态。 */
export const messageAckRegistry = new MessageAckRegistry();
