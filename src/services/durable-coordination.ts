/**
 * 多副本运行所需的最小持久协调合同。
 *
 * 这里刻意只描述语义，不绑定数据库、消息平台或部署系统。调用方负责把平台事件
 * 规范化为 JSON payload；实现负责幂等、租约、fencing 和可恢复状态迁移。
 *
 * 所有时间戳均为 Unix epoch 毫秒。租约判断必须使用 store 自己的权威时钟：本地实现
 * 使用注入时钟，远程数据库实现应在事务内使用数据库时间，不能信任不同 worker 的墙钟。
 */

export const DURABLE_COORDINATION_CONTRACT_VERSION = 5 as const;
export const DURABLE_INBOX_LANE_LARK_MESSAGE = 'lark-message' as const;
export const DURABLE_INBOX_LANE_SESSION_CONTROL = 'session-control' as const;

export type DurableJson =
  | null
  | boolean
  | number
  | string
  | DurableJson[]
  | { [key: string]: DurableJson };

export type DurableInsertResult =
  | { kind: 'inserted' }
  | { kind: 'duplicate' }
  | { kind: 'conflict' };

export interface SessionLease {
  sessionKey: string;
  ownerId: string;
  /** 同一 session 上单调递增的 fencing token。 */
  epoch: number;
  leaseUntil: number;
}

export type SessionLeaseAcquisition =
  | { kind: 'acquired'; lease: SessionLease }
  | { kind: 'occupied'; ownerId: string; epoch: number; leaseUntil: number };

export interface AcquireSessionLeaseInput {
  sessionKey: string;
  /** 必须能区分 worker boot；进程重启不能复用旧 ownerId。 */
  ownerId: string;
  leaseDurationMs: number;
}

export interface RenewSessionLeaseInput {
  lease: SessionLease;
  leaseDurationMs: number;
}

export type LeaseMutationResult =
  | { kind: 'applied'; lease: SessionLease }
  | { kind: 'stale' };

export interface DurableSessionRecord {
  sessionKey: string;
  revision: number;
  value: DurableJson;
  updatedAt: number;
}

export interface WriteSessionInput {
  lease: SessionLease;
  /** `null` 表示只允许首次创建；数字表示 compare-and-set。 */
  expectedRevision: number | null;
  value: DurableJson;
}

export type WriteSessionResult =
  | { kind: 'written'; record: DurableSessionRecord }
  | { kind: 'conflict'; current?: DurableSessionRecord }
  | { kind: 'stale_lease' };

export interface DeleteSessionInput {
  /** lease.sessionKey 必须与目标 sessionKey 相同。 */
  lease: SessionLease;
  /** 仅当存储当前 revision 精确匹配时才删除，防止误删并发恢复/复活的新记录。 */
  expectedRevision: number;
}

export type DeleteSessionResult =
  | { kind: 'deleted' }
  | { kind: 'not_found' }
  | { kind: 'conflict'; current?: DurableSessionRecord }
  | { kind: 'stale_lease' };

/**
 * 与 canonical Session 分表保存的内部共享状态。
 *
 * 这类状态同样使用 SessionLease 做 fencing，但不能出现在 Session 列表、Dashboard
 * 或 session_count 指标里。典型用途是按 chat 维护的 recall tombstone、无 Session 的
 * 控制游标等。
 */
export interface DurableAuxiliaryStateRecord {
  stateKey: string;
  revision: number;
  value: DurableJson;
  updatedAt: number;
}

export interface WriteAuxiliaryStateInput {
  /** lease.sessionKey 必须与目标 state key 相同。 */
  lease: SessionLease;
  expectedRevision: number | null;
  value: DurableJson;
  /** 可选前置守护键（同一存储事务内校验该键仍处于 PROCESSING 且 runToken 匹配）。 */
  guardKey?: string;
  guardRunToken?: string;
}

export type WriteAuxiliaryStateResult =
  | { kind: 'written'; record: DurableAuxiliaryStateRecord }
  | { kind: 'conflict'; current?: DurableAuxiliaryStateRecord }
  | { kind: 'stale_lease' }
  | { kind: 'fenced' };

export interface DeleteAuxiliaryStateInput {
  /** lease.sessionKey 必须与目标 state key 相同。 */
  lease: SessionLease;
  /** 仅当存储当前 revision 精确匹配时才删除，防止误删并发复活的新记录。 */
  expectedRevision: number;
}

export type DeleteAuxiliaryStateResult =
  | { kind: 'deleted' }
  | { kind: 'not_found' }
  | { kind: 'conflict'; current?: DurableAuxiliaryStateRecord }
  | { kind: 'stale_lease' };

export interface DurableInboxEvent {
  /** 平台稳定事件键。默认同键不同 payload 返回 conflict；Lark receive 事件允许
   *  WS/REST 两种权威快照按 app/message/partition 语义等价，保留 first writer。 */
  eventId: string;
  /** 隔离不同消费者；同一 lane 内才参与 claim 和 partition FIFO。 */
  lane?: string;
  /** 保序分区。它可以是原始 ingress lane，不要求已经解析出逻辑 session。 */
  partitionKey: string;
  payload: DurableJson;
  visibleAt: number;
  createdAt: number;
}

export interface InboxClaim {
  event: DurableInboxEvent;
  workerId: string;
  claimEpoch: number;
  claimUntil: number;
  attempts: number;
}

export interface ClaimInboxInput {
  workerId: string;
  lane?: string;
  /** 只 claim 当前 worker 可执行的分区；空数组表示没有可 claim 的 owner。 */
  partitionKeys?: string[];
  /**
   * Claim any partition whose key starts with this value. Mutually exclusive
   * with `partitionKeys`. Owner-routed consumers use exact keys first, then a
   * bounded application prefix as a failover discovery path.
   */
  partitionKeyPrefix?: string;
  leaseDurationMs: number;
}

export interface RenewInboxClaimInput {
  claim: InboxClaim;
  leaseDurationMs: number;
}

export interface RetryInboxClaimInput {
  claim: InboxClaim;
  visibleAt: number;
}

export type InboxClaimMutationResult =
  | { kind: 'applied'; claim?: InboxClaim }
  | { kind: 'stale' };

export type DurableInboxState = 'queued' | 'claimed' | 'completed';

export interface DurableInboxStatus {
  eventId: string;
  state: DurableInboxState;
  updatedAt: number;
  completedAt?: number;
}

export const DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND = 'lark-close-command' as const;
export type DurableOutboxFifoLane = 'main' | typeof DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND;

export interface DurableOutboxMessage {
  /** 调用方生成的稳定投递键。 */
  messageId: string;
  sessionKey: string;
  payload: DurableJson;
  visibleAt: number;
  /** 仅用于观测和幂等窗口；同 Session FIFO 必须由 store 的插入序号决定。 */
  createdAt: number;
  /** 默认 main。FIFO 仅在相同 sessionKey + fifoLane 内生效；首次插入固定该属性。 */
  fifoLane?: DurableOutboxFifoLane;
}

export type OutboxState =
  | 'pending'
  | 'reserved'
  | 'attempting'
  | 'ambiguous'
  | 'delivered';

export interface DurableOutboxRecord extends DurableOutboxMessage {
  state: OutboxState;
  originEpoch: number;
  attempts: number;
  receipt?: DurableJson;
  lastError?: string;
  updatedAt: number;
}

export interface OutboxReservation {
  record: DurableOutboxRecord;
  workerId: string;
  claimEpoch: number;
  claimUntil: number;
}

export interface OutboxAttempt extends OutboxReservation {
  attempt: number;
}

export interface EnqueueOutboxInput {
  lease: SessionLease;
  message: DurableOutboxMessage;
}

export interface ReserveOutboxInput {
  workerId: string;
  leaseDurationMs: number;
  /**
   * Only reserve rows whose payload belongs to this Lark application. Daemons
   * of different bots share one store; omitted means any application.
   */
  larkAppId?: string;
}

export interface BeginOutboxAttemptInput {
  reservation: OutboxReservation;
}

export interface CompleteOutboxAttemptInput {
  attempt: OutboxAttempt;
  receipt: DurableJson;
}

export interface RetryOutboxAttemptInput {
  attempt: OutboxAttempt;
  visibleAt: number;
  error: string;
}

export interface MarkOutboxAmbiguousInput {
  attempt: OutboxAttempt;
  error: string;
}

export interface ReserveAmbiguousOutboxInput {
  workerId: string;
  leaseDurationMs: number;
  /** Leave a fresh ambiguous row alone so a delayed receipt of the same
   * attempt can still settle it. */
  minAmbiguousAgeMs: number;
  /** Same as `ReserveOutboxInput.larkAppId`. */
  larkAppId?: string;
}

export interface RequeueAmbiguousOutboxInput {
  reservation: OutboxReservation;
  error: string;
}

export interface AbandonAmbiguousOutboxInput {
  reservation: OutboxReservation;
  receipt: DurableJson;
  error: string;
}

export type OutboxMutationResult =
  | { kind: 'applied'; record: DurableOutboxRecord }
  | { kind: 'stale' };

export type BeginOutboxAttemptResult =
  | { kind: 'applied'; record: DurableOutboxRecord; attempt: OutboxAttempt }
  | { kind: 'stale' };

/**
 * 会改变 Session 生命周期的外部副作用记录。
 *
 * `operationId` 是调用方为一次语义动作生成的稳定键。重投同一动作必须复用它；
 * 同键不同 session/payload 会被实现拒绝为 conflict。`pending` 尚未越过副作用
 * 边界，可以安全开始或重试；`attempting` 表示 provider 调用可能已经发生；
 * `ambiguous` 绝不能盲重放；`completed` 保存可供 canonical Session 提交使用的结果。
 */
export interface DurableControlOperation {
  operationId: string;
  sessionKey: string;
  payload: DurableJson;
  createdAt: number;
}

export type ControlOperationState =
  | 'pending'
  | 'attempting'
  | 'ambiguous'
  | 'completed';

export interface DurableControlOperationRecord extends DurableControlOperation {
  state: ControlOperationState;
  originEpoch: number;
  attempts: number;
  /** Exact Session-lease identity that began the current attempt. Used to bind a
   *  close effect fence to the precise attempt generation (not just its number). */
  attemptOwnerId?: string;
  attemptEpoch?: number;
  result?: DurableJson;
  /** 最近一次 backend 对账的结论与证据。 */
  reconciliation?: DurableJson;
  lastError?: string;
  updatedAt: number;
}

export interface EnqueueControlOperationInput {
  lease: SessionLease;
  operation: DurableControlOperation;
}

/**
 * 精确标识一次已经越过副作用边界的尝试。Session lease 后续失效时，只有这个
 * exact token 的迟到成功回执仍可把 attempting/ambiguous 结算为 completed。
 */
export interface ControlOperationAttempt {
  operationId: string;
  sessionKey: string;
  ownerId: string;
  leaseEpoch: number;
  attempt: number;
}

export interface BeginControlOperationAttemptInput {
  lease: SessionLease;
  operationId: string;
}

export type BeginControlOperationAttemptResult =
  | {
      kind: 'applied';
      record: DurableControlOperationRecord;
      attempt: ControlOperationAttempt;
    }
  | { kind: 'not_found' }
  | { kind: 'not_pending'; record: DurableControlOperationRecord }
  | { kind: 'stale_lease' };

export interface CompleteControlOperationAttemptInput {
  attempt: ControlOperationAttempt;
  result: DurableJson;
}

export interface RetryControlOperationAttemptInput {
  attempt: ControlOperationAttempt;
  /** 仅当 provider 明确证明请求未越过副作用边界时才允许 safe retry。 */
  error: string;
}

export interface MarkControlOperationAmbiguousInput {
  attempt: ControlOperationAttempt;
  error: string;
}

export type ControlOperationMutationResult =
  | { kind: 'applied'; record: DurableControlOperationRecord }
  | { kind: 'stale' };

export type ControlOperationReconciliationOutcome =
  | {
      kind: 'completed';
      result: DurableJson;
      /** backend 按稳定 operationId 回读出的非空、可审计证据。 */
      evidence: DurableJson;
    }
  | {
      kind: 'not_applied';
      /**
       * 必须证明旧 attempt 已终止且未来也不会生效；“暂时没查到”不是该证据。
       */
      evidence: DurableJson;
      error: string;
    };

export interface ReconcileControlOperationInput {
  lease: SessionLease;
  operationId: string;
  /** 防止旧对账结果覆盖后来已经开始的新 attempt。 */
  expectedAttempt: number;
  outcome: ControlOperationReconciliationOutcome;
}

export interface CommitControlOperationCanonicalInput {
  lease: SessionLease;
  operationId: string;
  /** CAS anchor for both the canonical value and its permanent operation proof. */
  expectedRevision: number;
  value: DurableJson;
  /** Idempotent user-visible output committed in the same transaction. */
  outbox: DurableOutboxMessage[];
}

export type CommitControlOperationCanonicalResult =
  | { kind: 'written'; record: DurableSessionRecord }
  | { kind: 'conflict'; current?: DurableSessionRecord }
  | { kind: 'stale_lease' }
  | { kind: 'outbox_conflict'; messageId: string };

export type ReconcileControlOperationResult =
  | { kind: 'applied'; record: DurableControlOperationRecord }
  | { kind: 'stale' }
  | { kind: 'stale_lease' };

/**
 * 合同刻意把 inbox claim 与 session lease 分开：inbox 的 partitionKey 保护原始
 * ingress 顺序，lane 隔离消息入口与 owner-routed control 等消费者，SessionLease 则保护
 * 解析后的逻辑 session 状态与输出。实现可以把它们放在同一数据库中，但调用方不能把
 * inbox claim 当作 session fencing token；control consumer 仍需单独验证 SessionLease。
 */
export interface DurableSessionLeaseStore {
  /** Current authoritative store time in Unix epoch milliseconds. Optional so old
   * providers can be supported through a leaseUntil-derived time anchor. */
  readStoreTime?(): Promise<number>;
  /** Advisory only: return an unexpired lease using the store clock, without touching its epoch or TTL. */
  readSessionLease?(sessionKey: string): Promise<SessionLease | undefined>;
  acquireSessionLease(input: AcquireSessionLeaseInput): Promise<SessionLeaseAcquisition>;
  renewSessionLease(input: RenewSessionLeaseInput): Promise<LeaseMutationResult>;
  releaseSessionLease(lease: SessionLease): Promise<LeaseMutationResult>;
}

export interface DurableSessionStateStore {
  readSession(sessionKey: string): Promise<DurableSessionRecord | undefined>;
  /** 按稳定键的 UTF-8 字节顺序分页读取 canonical 状态；可选以兼容旧 provider。 */
  listSessions?(input: {
    afterSessionKey?: string;
    limit: number;
  } & DurableSessionListHints): Promise<{
    records: DurableSessionRecord[];
    nextSessionKey?: string;
  }>;
  writeSession(input: WriteSessionInput): Promise<WriteSessionResult>;
  /**
   * 按租约与 revision CAS 安全删除 canonical Session 记录；可选以兼容旧 provider。
   * 实现必须保证同一 sessionKey 删除后重建时不会复用历史 revision（revision 单调递增），
   * 以防止过期 GC 持有旧 expectedRevision 误删新 incarnation（ABA）。
   */
  deleteSession?(input: DeleteSessionInput): Promise<DeleteSessionResult>;
}

/**
 * listSessions 的收窄提示，只为减少传输量：provider 可以照做，也可以忽略；
 * 调用方拿到记录后必须按同样的规则自己再过滤一遍。
 */
export interface DurableSessionListHints {
  /** 只要 `value.session.larkAppId` 等于它的记录。 */
  larkAppId?: string;
  /** 只要 `value.session.status` 等于它的记录。 */
  status?: 'active' | 'closed';
  /** 只要 `value.session.sessionId` 等于它的记录。 */
  sessionId?: string;
  /** 去掉信封里的准入、控制历史（`admissions`、`controls`、`control`），保留 `admission`。 */
  omitHistory?: boolean;
  /** ISO-8601 UTC；已关闭且 `session.closedAt` 早于它的不要。 */
  closedSince?: string;
  /** ISO-8601 UTC；只要已关闭且 `session.closedAt` 早于它的。 */
  closedBefore?: string;
}

export interface DurableAuxiliaryStateStore {
  readAuxiliaryState(stateKey: string): Promise<DurableAuxiliaryStateRecord | undefined>;
  /** 按稳定键前缀分页读取辅助状态；可选以兼容旧 provider。 */
  listAuxiliaryStates?(input: {
    prefix: string;
    afterStateKey?: string;
    limit: number;
  }): Promise<{
    records: DurableAuxiliaryStateRecord[];
    nextStateKey?: string;
  }>;
  writeAuxiliaryState(input: WriteAuxiliaryStateInput): Promise<WriteAuxiliaryStateResult>;
  /**
   * Atomically write an auxiliary row at `stateKey` while validating a
   * *different* lease (`lease.sessionKey`, e.g. the real Session lease) inside
   * the same transaction. This linearizes the generation/lease check with the
   * commit so a read-then-write TOCTOU cannot let a stale attempt write a
   * fence after takeover. Optional capability: stores without it use the
   * best-effort snapshot path and rely on reconcile identity/timeout safety.
   */
  writeAuxiliaryStateConditionalOnLease?(input: {
    lease: SessionLease;
    stateKey: string;
    expectedRevision: number | null;
    value: DurableJson;
  }): Promise<WriteAuxiliaryStateResult>;
  /**
   * 按租约与 revision CAS 安全删除辅助状态；可选以兼容旧 provider。
   * 实现必须保证同一 stateKey 删除后重建时不会复用历史 revision（revision 单调递增），
   * 以防止过期 GC 持有旧 expectedRevision 误删新 incarnation（ABA）。
   */
  deleteAuxiliaryState?(input: DeleteAuxiliaryStateInput): Promise<DeleteAuxiliaryStateResult>;
}

export interface DurableInboxStore {
  enqueueInbox(event: DurableInboxEvent): Promise<DurableInsertResult>;
  claimNextInbox(input: ClaimInboxInput): Promise<InboxClaim | undefined>;
  renewInboxClaim(input: RenewInboxClaimInput): Promise<InboxClaimMutationResult>;
  completeInboxClaim(claim: InboxClaim): Promise<InboxClaimMutationResult>;
  retryInboxClaim(input: RetryInboxClaimInput): Promise<InboxClaimMutationResult>;
  /** The ordering key a stored row was enqueued with (`null` for a barrier row),
   *  or `undefined` when there is no such row. `partitionKey` optionally exposes
   *  the receive partition for chatless recall routing; legacy providers may omit it.
   *  Optional: a store without it leaves every row that needs it a barrier. */
  readInboxOrderingKey?(eventId: string): Promise<{ orderingKey: string | null; partitionKey?: string } | undefined>;
  /**
   * Optional read-only status probe for an Inbox row, used by admission-evidence
   * TTL GC to verify that the corresponding Inbox event is terminal (`completed`)
   * before pruning its auxiliary evidence record. Returns `undefined` when no
   * Inbox row exists for `eventId`.
   */
  readInboxStatus?(eventId: string): Promise<DurableInboxStatus | undefined>;
}

export interface DurableFencedInboxStore extends DurableInboxStore {
  /** Atomically validate the ingress lease and insert the event. */
  enqueueInboxWithLease(input: {
    lease: SessionLease;
    event: DurableInboxEvent;
  }): Promise<DurableInsertResult | { kind: 'stale_lease' }>;
}

export interface DurableOutboxStore {
  enqueueOutbox(input: EnqueueOutboxInput): Promise<DurableInsertResult | { kind: 'stale_lease' }>;
  reserveNextOutbox(input: ReserveOutboxInput): Promise<OutboxReservation | undefined>;
  beginOutboxAttempt(input: BeginOutboxAttemptInput): Promise<BeginOutboxAttemptResult>;
  /** 精确 attempt 的 delivered receipt 可以结算 attempting 或 ambiguous。 */
  completeOutboxAttempt(input: CompleteOutboxAttemptInput): Promise<OutboxMutationResult>;
  /** 自动 safe-retry 只允许从 attempting 回到 pending；绝不能重开 ambiguous。 */
  retryOutboxAttempt(input: RetryOutboxAttemptInput): Promise<OutboxMutationResult>;
  /** 只有当前 attempting attempt 可以进入 ambiguous。 */
  markOutboxAmbiguous(input: MarkOutboxAmbiguousInput): Promise<OutboxMutationResult>;
  /**
   * 原地认领最早的、位于本 Session 队首且已过 minAmbiguousAgeMs 的 ambiguous 行。
   * 行保持 ambiguous，只写认领字段：认领者在作出决定前崩溃时，行在认领到期后仍是 ambiguous，
   * 普通 FIFO 不会把它当 pending 盲目重投。可选以兼容旧 provider。
   */
  reserveAmbiguousOutbox?(input: ReserveAmbiguousOutboxInput): Promise<OutboxReservation | undefined>;
  /** 调用方能证明目标端幂等（同一 provider UUID 仍在去重窗口内，或 PATCH 本身幂等）时，把认领的行放回 pending 再投。 */
  requeueAmbiguousOutbox?(input: RequeueAmbiguousOutboxInput): Promise<OutboxMutationResult>;
  /** 无法安全再投时，把认领的行以带 abandoned receipt 的 delivered 终态收尾，放行后续行。 */
  abandonAmbiguousOutbox?(input: AbandonAmbiguousOutboxInput): Promise<OutboxMutationResult>;
  readOutbox(messageId: string): Promise<DurableOutboxRecord | undefined>;
}

export interface DurableControlOperationStore {
  enqueueControlOperation(
    input: EnqueueControlOperationInput,
  ): Promise<DurableInsertResult | { kind: 'stale_lease' }>;
  /**
   * 该调用就是副作用边界：调用方必须先完成所有本地 preflight，再调用它，然后
   * 最多执行一次 provider 请求。失去 Session lease 的旧 attempting 会先被冻结为
   * ambiguous，绝不会被新 owner 自动重开。
   */
  beginControlOperationAttempt(
    input: BeginControlOperationAttemptInput,
  ): Promise<BeginControlOperationAttemptResult>;
  completeControlOperationAttempt(
    input: CompleteControlOperationAttemptInput,
  ): Promise<ControlOperationMutationResult>;
  retryControlOperationAttempt(
    input: RetryControlOperationAttemptInput,
  ): Promise<ControlOperationMutationResult>;
  markControlOperationAmbiguous(
    input: MarkControlOperationAmbiguousInput,
  ): Promise<ControlOperationMutationResult>;
  /** ambiguous 只有拿到 backend 的稳定 operationId 对账证据后才能离开。 */
  reconcileControlOperation(
    input: ReconcileControlOperationInput,
  ): Promise<ReconcileControlOperationResult>;
  readControlOperation(operationId: string): Promise<DurableControlOperationRecord | undefined>;
  /** Atomically CAS canonical Session, record its permanent operation proof, and enqueue output. */
  commitControlOperationCanonical?(
    input: CommitControlOperationCanonicalInput,
  ): Promise<CommitControlOperationCanonicalResult>;
}

export interface DurableCoordinationQueueStats {
  /** Authoritative store timestamp (Unix ms) when this snapshot was sampled. */
  sampledAt: number;
  inbox: {
    queued: number;
    claimed: number;
    expiredClaims: number;
    completed: number;
    /** Oldest `visibleAt` (Unix ms) among currently claimable (`queued` with visibleAt<=now or expired claim) rows. */
    oldestQueuedAt?: number;
  };
  outbox: {
    pending: number;
    reserved: number;
    attempting: number;
    ambiguous: number;
    delivered: number;
    /**
     * Oldest `visibleAt` (Unix ms) among rows currently deliverable:
     * `pending` with visibleAt<=now, or `reserved` whose claim lease expired
     * (the reclaim predicate in reserveNextOutbox). Expired `attempting` rows
     * are excluded because they must first be reconciled to `ambiguous`.
     */
    oldestPendingAt?: number;
    /** Oldest `updatedAt` (Unix ms) among `ambiguous` rows. */
    oldestAmbiguousAt?: number;
    /**
     * `reserved` rows whose claim lease has expired and are immediately
     * reclaimable. Required by the `readCoordinationQueueStats` capability:
     * a provider that advertises the capability must report the full
     * contract; a missing/partial value is rejected at the protocol boundary
     * instead of being synthesized into a healthy zero.
     */
    expiredReserved: number;
    /**
     * `attempting` rows whose claim lease has expired. The side effect may
     * have happened, so the outcome is unknown; the next reserveNextOutbox
     * reaper moves these to `ambiguous`. Derived read-only so a stopped pump
     * cannot hide them behind a raw `attempting` count. Required for the same
     * reason as `expiredReserved`.
     */
    expiredAttempting: number;
    /** Oldest `updatedAt` (Unix ms) among expired `attempting` rows. */
    oldestExpiredAttemptingAt?: number;
  };
  controlOperations: {
    pending: number;
    attempting: number;
    ambiguous: number;
    completed: number;
    /** Oldest `updatedAt` (Unix ms) among `ambiguous` rows. */
    oldestAmbiguousAt?: number;
  };
}

export interface PruneTerminalCoordinationRecordsInput {
  /** Cluster-wide GC lease fencing this maintenance call (validated inside the store transaction). */
  lease: SessionLease;
  /** Delete `durable_inbox` rows in `completed` state whose `completed_at` and `updated_at` are `<= cutoff`. */
  inboxCompletedBefore?: number;
  /** Bounded maximum candidate deletions per call (1..5000). */
  limitPerTable: number;
}

export type PruneTerminalCoordinationRecordsResult =
  | {
      kind: 'pruned';
      inboxDeleted: number;
      hasMore: boolean;
    }
  | { kind: 'stale_lease' };

export interface DurableCoordinationStore
  extends DurableSessionLeaseStore,
    DurableSessionStateStore,
    DurableAuxiliaryStateStore,
    DurableFencedInboxStore,
    DurableOutboxStore,
    DurableControlOperationStore {
  /**
   * Optional read-only aggregate backlog & health counts across durable_inbox,
   * durable_outbox, and durable_control_operations for cluster observability
   * and Prometheus alerting. Negotiated via external provider `hello.capabilities`.
   */
  readCoordinationQueueStats?(): Promise<DurableCoordinationQueueStats>;
  /**
   * Optional lease-fenced bounded retention compaction for completed rows in
   * `durable_inbox` (plus their order rows). Negotiated via external provider
   * `hello.capabilities`.
   *
   * Implementations MUST atomically retain compact permanent event-ID seen /
   * tombstone evidence when removing a payload row. A later enqueue of that
   * event ID must never return `inserted`; when `readInboxStatus` is supported,
   * the compacted event remains `completed` so auxiliary evidence GC can finish.
   * Payloads may be dropped, but stable event identity cannot be reused.
   *
   * Delivered outbox and completed control rows are intentionally excluded:
   * they remain authoritative idempotency/recovery evidence while any source
   * inbox producer can still replay.
   */
  pruneTerminalCoordinationRecords?(
    input: PruneTerminalCoordinationRecordsInput,
  ): Promise<PruneTerminalCoordinationRecordsResult>;
  close(): Promise<void>;
}
