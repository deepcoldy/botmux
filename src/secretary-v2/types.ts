/**
 * Secretary v2 core types & error taxonomy (SPEC r6, SHA-256 503253ed).
 */

export const SECRETARY_V2_VERSION = 1 as const;
export const MAX_TREE_DEPTH = 16;
export const MAX_TASK_LOG_ENTRIES = 20;
export const MAX_TASK_LOG_TEXT_CHARS = 500;
export const MAX_RECENT_REQUESTS = 200;
export const MAX_BOARD_INJECTION_CHARS = 6000;
export const AUTO_COMPLETE_DELAY_MS = 24 * 60 * 60 * 1000;
export const IDLE_NODE_ARCHIVE_MS = 14 * 24 * 60 * 60 * 1000;

export type BindingStatus = 'on' | 'off';

export interface SecretaryBinding {
  secretaryAppId: string;
  ownerUnionId: string;
  ownerOpenId: string;
  dmChatId: string;
  status: BindingStatus;
  revision: number;
  enabledAt: string;
  updatedAt: string;
}

export interface BindingsFile {
  version: 1;
  bindings: Record<string, SecretaryBinding>;
}

export type NodeKind = 'dm' | 'group' | 'topic';

export type ActiveTaskStatus = 'doing' | 'waiting_you' | 'delivered';
export type TerminalTaskStatus = 'done' | 'failed' | 'cancelled';
export type TaskStatus = ActiveTaskStatus | TerminalTaskStatus;

export const ACTIVE_TASK_STATUSES: readonly ActiveTaskStatus[] = [
  'doing',
  'waiting_you',
  'delivered',
] as const;

export const TERMINAL_TASK_STATUSES: readonly TerminalTaskStatus[] = [
  'done',
  'failed',
  'cancelled',
] as const;

export function isActiveTaskStatus(status: string): status is ActiveTaskStatus {
  return (ACTIVE_TASK_STATUSES as readonly string[]).includes(status);
}

export function isTerminalTaskStatus(status: string): status is TerminalTaskStatus {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

export type TaskArtifactKey = 'repo' | 'branch' | 'commit' | 'deployed' | 'url';

export const TASK_ARTIFACT_KEYS: readonly TaskArtifactKey[] = [
  'repo',
  'branch',
  'commit',
  'deployed',
  'url',
] as const;

export type TaskArtifacts = Partial<Record<TaskArtifactKey, string>>;

export type TaskLogBy =
  | 'owner'
  | 'secretary'
  | `bot:${string}`
  | 'schedule'
  | 'auto';

export interface TaskLogEntry {
  at: string;
  by: TaskLogBy;
  text: string;
  feishuMessageId?: string;
}

export interface TaskAssignee {
  /** Authoritative identity key. Never store cross-app open_id here. */
  appId: string;
  name: string;
}

/** 等主人决定（waiting_you）时 @ 主人的层级：话题 → 群主时间线 → 根私聊。 */
export type EscalationLevel = 'topic' | 'group' | 'dm';

export interface TaskEscalation {
  /** 每次进入 waiting_you 递增，旧代次的发送一律作废。 */
  generation: number;
  /** 这一轮开始等主人的时间。 */
  startedAt: string;
  /** 计时所在层：已发出、已跳过或结果不明都会推进到这一层，下一层从 levelSince 起算。 */
  level: EscalationLevel;
  /** 进入该层的时间，下一层的计时从这里起算。 */
  levelSince: string;
  /**
   * 各层确认送达 @ 主人的时间（起点层记 startedAt，按模型已 @ 处理）。消警只认这里有记录的层，
   * 且主人消息的创建时间不早于该层送达时间；领取中、跳过、结果不明的层没有记录。
   */
  notifiedAt: Partial<Record<EscalationLevel, string>>;
  /**
   * 正在发往下一层的消息。claimId 每次领取或接手都重新生成，越界与结算只认自己的 claimId；claimedAt 表示锁内已领取；crossedAt 在发前复验全部通过、即将调飞书时落盘，
   * 表示已越过发送边界（重启后不重发）；ownerReplyAt 记越过边界后、回执结算前到达的该层主人回复。
   */
  pending: { level: EscalationLevel; claimId: string; uuid: string; claimedAt: string; crossedAt?: string; ownerReplyAt?: string } | null;
}

export type PulseReason = 'no_pickup' | 'interrupted' | 'attention' | 'tui_prompt' | 'pending_repo' | 'limited' | 'stalled' | 'daemon_offline' | 'silent_idle';

export interface TaskExecutionPulse {
  dispatchedAt: number;
  observedAt: number;
  since: number;
  state: 'unobserved' | 'waiting_pickup' | 'working' | 'needs_you' | 'delivered_idle' | 'closed' | 'daemon_offline';
  reason?: PulseReason;
  sessionId?: string;
  turnId?: string;
  lastAlertFingerprint?: string;
  lastAlertAt?: number;
}

export interface SecretaryTask {
  ref: string;
  /** Unique per active lifecycle; regenerated on `task new` and every `reopen`. */
  taskBatchId: string;
  title: string;
  assignee: TaskAssignee;
  status: ActiveTaskStatus;
  deliveryGeneration: number;
  deliveredAt: string | null;
  autoCompleteAfter: string | null;
  lastOwnerObjectionAt: string | null;
  log: TaskLogEntry[];
  artifacts: TaskArtifacts;
  createdAt: string;
  updatedAt: string;
  /** waiting_you 时的升级状态；旧数据没有这两个字段，按未升级处理。 */
  escalation?: TaskEscalation | null;
  escalationGeneration?: number;
  execution?: TaskExecutionPulse;
}

export interface ClosedTaskSnapshot {
  ref: string;
  taskBatchId: string;
  title: string;
  assignee: TaskAssignee;
  status: TerminalTaskStatus;
  deliveryGeneration: number;
  deliveredAt: string | null;
  autoCompleteAfter: string | null;
  lastOwnerObjectionAt: string | null;
  log: TaskLogEntry[];
  artifacts: TaskArtifacts;
  createdAt: string;
  updatedAt: string;
  finishedAt: string;
}

export interface SecretaryNode {
  id: string;
  kind: NodeKind;
  chatId: string;
  topicId?: string;
  parentId: string | null;
  originTopicId?: string;
  name: string;
  summary: string;
  archived: boolean;
  archivedAt?: string;
  updatedAt: string;
  tasks: SecretaryTask[];
}

export interface ArchivedTaskItem {
  ref: string;
  completionId: string;
  taskBatchId: string;
  nodeId: string;
  /** Frozen completion-time minimal audience (immutable across reparent/reopen). */
  chatId: string;
  topicId: string | null;
  nodeName: string;
  parentId: string | null;
  archivedAt: string;
  week: string;
  reopenedAt?: string;
  reopenedBy?: 'owner';
  task: ClosedTaskSnapshot;
}

export interface PendingCloseArchiveOp {
  opId: string;
  kind: 'close';
  ref: string;
  completionId: string;
  week: string;
  item: ArchivedTaskItem;
}

export interface PendingReopenArchiveOp {
  opId: string;
  kind: 'reopen';
  ref: string;
  completionId: string;
  week: string;
  reopenedAt: string;
  reopenedBy: 'owner';
}

export type PendingArchiveOp = PendingCloseArchiveOp | PendingReopenArchiveOp;

export type NudgeIntentState = 'not_attempted' | 'sent_unknown' | 'confirmed';

export interface NudgeAuthSnapshot {
  secretaryAppId: string;
  ownerUnionId: string;
  bindingRevision: number;
  targetChatId: string;
  targetTopicId?: string;
}

export interface PendingNudge {
  requestKey: string;
  turnId: string;
  requestId: string;
  uuid: string;
  requestFingerprint: string;
  ref: string;
  taskBatchId: string;
  targetChatId: string;
  targetTopicId?: string;
  mentionOpenIds: string[];
  bodyDigest: string;
  bodySummary: string;
  by: 'owner' | 'schedule';
  /** 原始登记时间；接管不重置，便于审计。 */
  createdAt: string;
  /** 每次领取/接管的代次与本次领取时间；旧状态没有时不得据此自动接管 sent_unknown。 */
  claimId?: string;
  claimedAt?: string;
  /** 最终 beforeWrite 全部通过、即将越过发送边界时在锁内持久化；之后结果不明绝不重发。 */
  crossedAt?: string;
  state: NudgeIntentState;
  feishuMessageId?: string;
  authSnapshot: NudgeAuthSnapshot;
}

export type NudgeOutcomeKind = 'confirmed' | 'failed' | 'sent_unknown';

export interface NudgeOutcomeRecord {
  requestKey: string;
  turnId: string;
  createdAt: string;
  requestFingerprint: string;
  ref: string;
  taskBatchId: string;
  targetChatId: string;
  targetTopicId?: string;
  outcome: NudgeOutcomeKind;
  feishuMessageId?: string;
  errorCode?: string;
  settledAt: string;
}

export interface RecentRequestRecord {
  turnId: string;
  requestId: string;
  at: string;
  resultRef?: string;
  /** 关单请求的结果批次，重放时据此返回原关单结果。 */
  resultCompletionId?: string;
  resultWeek?: string;
  /** 操作指纹：同 (turnId, requestId) 换了操作内容即幂等冲突（旧记录无此字段时按旧语义放行）。 */
  requestFingerprint?: string;
}

export interface SecretaryStateFile {
  version: 1;
  secretaryAppId: string;
  ownerUnionId: string;
  rootId: string;
  recentRequests: RecentRequestRecord[];
  pendingArchiveOps: PendingArchiveOp[];
  pendingNudges: PendingNudge[];
  /** Durable outcome ledger — never evicted by ordinary `recentRequests` writes. */
  nudgeOutcomes: Record<string, NudgeOutcomeRecord>;
  /** Always null in v2 first release (no outcome pruning). */
  nudgeOutcomeWatermarkAt: string | null;
  nodes: Record<string, SecretaryNode>;
}

export interface WeeklyArchiveFile {
  version: 1;
  secretaryAppId: string;
  ownerUnionId: string;
  week: string;
  items: ArchivedTaskItem[];
}

export interface ArchiveIndexWeekSummary {
  count: number;
  updatedAt: string;
  nodeIds: string[];
}

export interface ArchiveIndexFile {
  version: 1;
  secretaryAppId: string;
  ownerUnionId: string;
  weeks: Record<string, ArchiveIndexWeekSummary>;
}

export type PrincipalKind = 'owner' | 'executor_bot' | 'schedule';
export type TurnScopeKind = 'root_dm' | 'group_main' | 'exact_topic' | 'executor_task';

/** Host-verified live turn token (never reusable messageId + TTL). */
export interface LiveTurnToken {
  secretaryAppId: string;
  ownerUnionId: string;
  inboundChatId: string;
  inboundTopicId?: string;
  sessionId: string;
  turnId: string;
  workerGeneration: number;
  bindingRevision: number;
  principalKind: PrincipalKind;
  /** ownerUnionId for owner/schedule; senderAppId for executor_bot. */
  principalId: string;
}

export interface RollbackNudgeManifest {
  secretaryAppId: string;
  ownerUnionId: string;
  generatedAt: string;
  confirmed: Array<{
    requestKey: string;
    ref: string;
    taskBatchId: string;
    targetChatId: string;
    targetTopicId?: string;
    feishuMessageId: string;
    settledAt: string;
  }>;
  sentUnknown: Array<{
    requestKey: string;
    uuid: string;
    ref: string;
    taskBatchId: string;
    targetChatId: string;
    targetTopicId?: string;
    createdAt: string;
  }>;
  failed: Array<{
    requestKey: string;
    ref: string;
    taskBatchId: string;
    errorCode?: string;
    settledAt: string;
  }>;
}

export type SecretaryV2ErrorCode =
  | 'secretary_unauthorized'
  | 'secretary_binding_off'
  | 'secretary_binding_revision_changed'
  | 'secretary_already_bound_to_other_owner'
  | 'secretary_dm_chat_mismatch'
  | 'secretary_out_of_scope'
  | 'secretary_terminal_owner_only'
  | 'secretary_delivered_locked'
  | 'secretary_tree_cycle'
  | 'secretary_tree_depth_exceeded'
  | 'secretary_topic_cannot_have_children'
  | 'secretary_node_not_found'
  | 'secretary_task_not_found'
  | 'secretary_task_batch_changed'
  | 'secretary_archive_batch_not_found'
  | 'secretary_task_already_active'
  | 'secretary_invalid_status'
  | 'secretary_invalid_artifact_key'
  | 'secretary_invalid_path_segment'
  | 'secretary_state_corrupt'
  | 'secretary_archive_batch_conflict'
  | 'secretary_lock_timeout'
  | 'secretary_turn_stale'
  | 'secretary_membership_revoked'
  | 'secretary_topic_provenance_unverified'
  | 'secretary_idempotency_conflict'
  | 'nudge_idempotency_conflict'
  | 'nudge_request_key_expired'
  | 'nudge_self_mention_forbidden'
  | 'nudge_mention_out_of_scope'
  | 'delivery_unknown'
  | 'nudge_send_failed'
  | 'secretary_migration_target_exists'
  | 'secretary_migration_fingerprint_mismatch'
  | 'secretary_migration_empty';

export class SecretaryV2Error extends Error {
  readonly code: SecretaryV2ErrorCode;
  readonly detail?: Record<string, unknown>;

  constructor(code: SecretaryV2ErrorCode, message?: string, detail?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'SecretaryV2Error';
    this.code = code;
    this.detail = detail;
  }
}

export type FaultPoint =
  | 'before_state_rename'
  | 'after_state_rename'
  | 'before_archive_write'
  | 'after_archive_fsync_before_clear'
  | 'after_not_attempted_before_sent_unknown'
  | 'after_sent_unknown_before_confirm'
  | 'after_confirmed_before_reconcile';

export interface FaultInjector {
  onPoint?(point: FaultPoint): void;
}
