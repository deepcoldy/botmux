import type { TrustedCaller } from '../types.js';

export const READONLY_TASK_CONTINUATION_OUTPUT_LIMIT_CODE = 'codex_output_limit_exceeded';
export const TASK_CONTINUATION_RATE_LIMIT_CODE = 'codex_rate_limited';
export const TASK_CONTINUATION_CONNECTION_CODE = 'codex_connection_failed';
export const TASK_CONTINUATION_UPSTREAM_CODE = 'codex_upstream_error';
export const TASK_CONTINUATION_ENGINE_DEAD_CODE = 'rpc_engine_dead';
export const TASK_CONTINUATION_CLI_EXIT_CODE = 'cli_exit';
export const TASK_CONTINUATION_DAEMON_RESTART_CODE = 'daemon_restart';

export const READONLY_TASK_CONTINUATION_PROMPT = [
  '[BOTMUX_CONTINUATION]',
  '这是同一个长程任务在非业务中断后的受控自动续跑。请读取当前会话与工作区中的过程账本，从最后一个可验证检查点继续；',
  '权限边界与原用户轮次完全相同：不得请求或假定新增权限，不得绕过仍需用户确认的操作。不要重复已经完成的动作；如果外部副作用是否成功不明确，先只读核验，仍无法证明时输出 await_user。',
  '本轮最终输出必须是单个 JSON 对象且不要使用代码块：任务完成时输出 {"status":"completed","content":"给用户的最终结论"}；仍可继续时输出 {"status":"continue"}；需要用户输入时输出 {"status":"await_user","content":"要问用户的问题"}。',
  '不要调用 botmux send，不要用自然语言猜测或声明内部完成状态；daemon 只接受上述严格结构并负责最终投递。',
].join('\n');

export const READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS = 60 * 60_000;
export const READONLY_TASK_CONTINUATION_MAX_TTL_MS = 4 * 60 * 60_000;
export const READONLY_TASK_CONTINUATION_DEFAULT_MAX = 6;
export const READONLY_TASK_CONTINUATION_HARD_MAX = 12;
export const READONLY_TASK_CONTINUATION_WARNING_RETRY_MS = 60_000;
/** Feishu UUID idempotency is guaranteed for one hour. Leave a five-minute
 * margin so a restored daemon never replays an uncertain delivery outside
 * that provider-side dedupe window. */
export const READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS = 55 * 60_000;

export type ReadonlyTaskContinuationStatus =
  | 'active'
  | 'backoff'
  | 'dispatching'
  | 'delivering'
  | 'completed'
  | 'awaiting_user'
  | 'cancelled'
  | 'expired'
  | 'exhausted'
  | 'failed';

export interface ReadonlyTaskContinuationState {
  leaseId: string;
  logicalTurnId: string;
  currentTurnId: string;
  currentDispatchAttempt?: number;
  currentWorkerGeneration?: number;
  createdAt: number;
  expiresAt: number;
  maxContinuations: number;
  continuationsStarted: number;
  /** New leases inherit the exact runtime authority of the originating user
   * turn. Missing means a pre-upgrade read-only lease and is never widened. */
  authorizationMode?: 'inherited';
  /** Automatic leases recover only non-business interruptions on their
   * original user turn. Explicit leases retain the long-task behavior where a
   * clean turn boundary may request another synthetic continuation. Missing
   * is treated as automatic/fail-closed so leases persisted by the affected
   * rollout cannot keep the false-positive behavior after an upgrade. */
  startMode?: 'automatic' | 'explicit';
  /** Daemon-authenticated caller/controller frozen when the originating turn
   * opts in. These are replayed on synthetic turns so MCP/current-actor policy
   * sees the same principal after terminal or worker restart. */
  trustedCaller?: TrustedCaller;
  trustedController?: TrustedCaller;
  status: ReadonlyTaskContinuationStatus;
  nextAttemptAt?: number;
  lastErrorCode?: string;
  completedMessageId?: string;
  pendingDelivery?: {
    kind: 'completed' | 'await_user';
    content: string;
    startedAt: number;
  };
  cancelledByTurnId?: string;
  pendingWarning?: {
    startedAt: number;
    deliveryAttempts: number;
    nextAttemptAt?: number;
  };
  warningDispatched?: boolean;
  warningMessageId?: string;
}

export interface ReadonlyTaskContinuationTerminal {
  turnId: string;
  dispatchAttempt?: number;
  status: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
  errorCode?: string;
  workerGeneration?: number;
}

export interface ReadonlyTaskContinuationDispatch {
  logicalTurnId: string;
  turnId: string;
  dispatchAttempt: number;
  prompt: string;
  continuation: number;
}

export interface ReadonlyTaskContinuationDeps<TTimer = unknown> {
  schedule: (delayMs: number, run: () => void) => TTimer;
  cancel: (timer: TTimer) => void;
  persist: (state: ReadonlyTaskContinuationState) => void;
  /** A restored lease may outlive its worker. Keep the durable backoff pending
   * until the exact worker/RPC proof is ready instead of consuming an attempt. */
  canEnqueue?: () => boolean;
  enqueue: (dispatch: ReadonlyTaskContinuationDispatch) => number | false;
  /** Deliver one already-persisted warning with a stable provider key. */
  warn: (state: ReadonlyTaskContinuationState) => void;
  /** Restore daemon-local attention independently from provider delivery. */
  attend?: (state: ReadonlyTaskContinuationState) => void;
  enabled: () => boolean;
  /** Re-send one already-persisted daemon-owned final with its stable UUID. */
  recoverDelivery?: (state: ReadonlyTaskContinuationState) => void;
  /** Keep a local fail-closed fence when the durable store is unavailable. */
  retain?: (state: ReadonlyTaskContinuationState) => void;
  now?: () => number;
  randomId?: () => string;
  delayMs?: number;
}

export interface ReadonlyTaskContinuationSession {
  sessionId: string;
  readonlyTaskContinuation?: ReadonlyTaskContinuationState;
  turnReplyContexts?: Record<string, unknown>;
  replyTargets?: Record<string, unknown>;
}

export interface StartReadonlyTaskContinuationInput {
  turnId: string;
  workerGeneration: number;
  authorizationMode: 'inherited';
  startMode?: 'automatic' | 'explicit';
  trustedCaller: TrustedCaller;
  trustedController?: TrustedCaller;
  ttlMs?: number;
  maxContinuations?: number;
}

export interface AttachReadonlyTaskContinuationOptions {
  /** The durable row came from an earlier daemon process. An active automatic
   * original turn has no safe replay proof across that boundary. */
  activeTurnInterrupted?: boolean;
}

export function readonlyTaskContinuationNeedsRestartAttention(
  state: ReadonlyTaskContinuationState | undefined,
): boolean {
  return state?.status === 'active' && state.startMode !== 'explicit';
}

type AttachedContinuation = {
  session: ReadonlyTaskContinuationSession;
  coordinator: ReadonlyTaskContinuationCoordinator<any>;
  dispose: () => void;
};

const attachedContinuations = new Map<string, AttachedContinuation>();
const knownAttachedSessions = new WeakSet<object>();

function isLiveStatus(status: ReadonlyTaskContinuationStatus): boolean {
  return status === 'active' || status === 'backoff' || status === 'dispatching'
    || status === 'delivering';
}

function isOpenStatus(status: ReadonlyTaskContinuationStatus): boolean {
  return isLiveStatus(status) || status === 'awaiting_user';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidWorkerGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validInheritedUser(value: unknown): value is TrustedCaller {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const caller = value as TrustedCaller;
  if (!isNonEmptyString(caller.requestLarkAppId)) return false;
  if (caller.requestUserOpenId !== undefined && !isNonEmptyString(caller.requestUserOpenId)) {
    return false;
  }
  if (caller.requestUserUnionId !== undefined && !isNonEmptyString(caller.requestUserUnionId)) {
    return false;
  }
  if (!caller.requestUserOpenId && !caller.requestUserUnionId) return false;
  return caller.senderType === 'user'
    && caller.source === undefined
    && caller.taskId === undefined;
}

function sameTrustedCaller(
  a: TrustedCaller | undefined,
  b: TrustedCaller | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a || !b) return false;
  return a.requestLarkAppId === b.requestLarkAppId
    && a.requestUserOpenId === b.requestUserOpenId
    && a.requestUserUnionId === b.requestUserUnionId
    && a.verifiedEmail === b.verifiedEmail
    && a.senderType === b.senderType
    && a.source === b.source
    && a.taskId === b.taskId
    && a.observedByListener === b.observedByListener
    && a.listenerSourceMessageId === b.listenerSourceMessageId;
}

function normalizeTtlMs(value: number | undefined): number {
  const candidate = typeof value === 'number' && Number.isFinite(value)
    ? Math.floor(value)
    : READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS;
  return Math.min(Math.max(1, candidate), READONLY_TASK_CONTINUATION_MAX_TTL_MS);
}

function normalizeMaxContinuations(value: number | undefined): number {
  const candidate = typeof value === 'number' && Number.isFinite(value)
    ? Math.floor(value)
    : READONLY_TASK_CONTINUATION_DEFAULT_MAX;
  return Math.min(Math.max(1, candidate), READONLY_TASK_CONTINUATION_HARD_MAX);
}

function configuredTtlMs(state: ReadonlyTaskContinuationState): number {
  const span = state.expiresAt - state.createdAt;
  if (!Number.isFinite(span) || span <= 0) {
    return READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS;
  }
  return Math.min(Math.max(1, Math.floor(span)), READONLY_TASK_CONTINUATION_MAX_TTL_MS);
}

function hasCorruptedLiveQuota(state: ReadonlyTaskContinuationState): boolean {
  if (!Number.isFinite(state.createdAt) || !Number.isFinite(state.expiresAt)) return true;
  if (state.expiresAt < state.createdAt) return true;
  if (!Number.isFinite(state.maxContinuations)
    || !Number.isInteger(state.maxContinuations)
    || state.maxContinuations < 1
    || state.maxContinuations > READONLY_TASK_CONTINUATION_HARD_MAX) return true;
  if (!Number.isFinite(state.continuationsStarted)
    || !Number.isInteger(state.continuationsStarted)
    || state.continuationsStarted < 0) return true;
  if (state.nextAttemptAt !== undefined && !Number.isFinite(state.nextAttemptAt)) return true;
  return false;
}

function automaticOriginalTurn(state: ReadonlyTaskContinuationState): boolean {
  return state.startMode !== 'explicit'
    && state.currentTurnId === state.logicalTurnId
    && state.currentDispatchAttempt === undefined
    && state.continuationsStarted === 0;
}

export type ReadonlyContinuationOutput =
  | { status: 'continue' }
  | { status: 'completed' | 'await_user'; content: string };

export function parseReadonlyContinuationOutput(text: string): ReadonlyContinuationOutput | undefined {
  let value: unknown;
  try { value = JSON.parse(text.trim()); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (record.status === 'continue') {
    return keys.length === 1 && keys[0] === 'status' ? { status: 'continue' } : undefined;
  }
  if (record.status !== 'completed' && record.status !== 'await_user') return undefined;
  if (keys.length !== 2 || keys[0] !== 'content' || keys[1] !== 'status') return undefined;
  if (typeof record.content !== 'string' || !record.content.trim()) return undefined;
  return { status: record.status, content: record.content.trim() };
}

export function readonlyTaskContinuationRecoversTerminal(
  state: ReadonlyTaskContinuationState | undefined,
  terminal: ReadonlyTaskContinuationTerminal,
): boolean {
  if (!state || state.status !== 'active'
    || terminal.turnId !== state.currentTurnId
    || terminal.dispatchAttempt !== state.currentDispatchAttempt
    || terminal.workerGeneration !== state.currentWorkerGeneration) return false;
  if (terminal.status === 'completed') return true;
  // An ambiguous terminal cannot prove which external side effects completed.
  // Never start a write-capable synthetic turn from that state automatically.
  if (terminal.status === 'ambiguous') return false;
  return terminal.status === 'failed' && [
    READONLY_TASK_CONTINUATION_OUTPUT_LIMIT_CODE,
    TASK_CONTINUATION_RATE_LIMIT_CODE,
    TASK_CONTINUATION_CONNECTION_CODE,
    TASK_CONTINUATION_UPSTREAM_CODE,
  ].includes(terminal.errorCode ?? '');
}

function readonlyTaskContinuationAwaitsUserError(errorCode: string | undefined): boolean {
  return [
    TASK_CONTINUATION_ENGINE_DEAD_CODE,
    TASK_CONTINUATION_CLI_EXIT_CODE,
    TASK_CONTINUATION_DAEMON_RESTART_CODE,
  ].includes(errorCode ?? '');
}

function readonlyTaskContinuationAwaitsUserTerminal(
  terminal: ReadonlyTaskContinuationTerminal,
): boolean {
  return terminal.status === 'ambiguous'
    && readonlyTaskContinuationAwaitsUserError(terminal.errorCode);
}

/** A deliberately narrow task lease. It never infers completion from prose:
 * only the daemon-validated strict JSON terminal can complete it. A normal CLI
 * terminal therefore means "continue" while the lease remains live. */
export class ReadonlyTaskContinuationCoordinator<TTimer = unknown> {
  private state: ReadonlyTaskContinuationState | undefined;
  private timer: TTimer | undefined;
  private disposed = false;
  private warningOutboxDurable = true;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly delayMs: number;

  constructor(private readonly deps: ReadonlyTaskContinuationDeps<TTimer>) {
    this.now = deps.now ?? Date.now;
    this.randomId = deps.randomId ?? (() => Math.random().toString(36).slice(2));
    this.delayMs = deps.delayMs ?? 1_000;
  }

  /** Adopt an externally mutated session snapshot without triggering
   * crash-recovery side effects (delivery replay, dispatch interruption, or
   * duplicate warning delivery). */
  syncExternalState(external: ReadonlyTaskContinuationState): void {
    if (this.disposed) return;
    const live = this.state;
    if (live
      && live.leaseId === external.leaseId
      && live.status === external.status
      && live.currentTurnId === external.currentTurnId
      && live.currentDispatchAttempt === external.currentDispatchAttempt
      && live.currentWorkerGeneration === external.currentWorkerGeneration
      && live.startMode === external.startMode
      && live.warningDispatched === external.warningDispatched
      && live.pendingWarning?.startedAt === external.pendingWarning?.startedAt
      && live.pendingWarning?.deliveryAttempts === external.pendingWarning?.deliveryAttempts) {
      return;
    }
    this.cancelTimer();
    this.warningOutboxDurable = true;
    this.state = { ...external };
  }

  restore(state: ReadonlyTaskContinuationState): void {
    if (this.disposed) return;
    this.cancelTimer();
    this.warningOutboxDurable = true;
    this.state = { ...state };
    if (this.state.pendingWarning && this.state.warningDispatched !== true) {
      this.publishAttention(this.state);
      if (!Number.isFinite(this.state.pendingWarning.startedAt)
        || this.now() - this.state.pendingWarning.startedAt >= READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS) {
        this.expireWarningDelivery(this.state);
        return;
      }
      const nextWarningAttempt = this.state.pendingWarning.nextAttemptAt;
      if (typeof nextWarningAttempt === 'number' && Number.isFinite(nextWarningAttempt)
        && nextWarningAttempt > this.now()) {
        this.armWarningRetry();
      } else {
        this.requestWarningDelivery({ ...this.state, pendingWarning: { ...this.state.pendingWarning } });
      }
      return;
    }
    if (this.state.warningDispatched === true) this.publishAttention(this.state);
    if (isLiveStatus(this.state.status) && this.state.authorizationMode !== 'inherited') {
      this.warnOnce({
        ...this.state,
        status: 'failed',
        nextAttemptAt: undefined,
        lastErrorCode: 'continuation_legacy_lease_not_resumed',
      });
      return;
    }
    if (isLiveStatus(this.state.status)
      && (!validInheritedUser(this.state.trustedCaller)
        || (this.state.trustedController !== undefined
          && !validInheritedUser(this.state.trustedController)))) {
      this.warnOnce({
        ...this.state,
        status: 'failed',
        nextAttemptAt: undefined,
        lastErrorCode: 'continuation_authority_not_resumable',
      });
      return;
    }
    if (!this.deps.enabled()) {
      if (isLiveStatus(this.state.status)) {
        this.commit({
          ...this.state,
          status: 'cancelled',
          nextAttemptAt: undefined,
          lastErrorCode: 'readonly_continuation_disabled',
        });
      }
      return;
    }
    if (isLiveStatus(this.state.status) && hasCorruptedLiveQuota(this.state)) {
      this.warnOnce({
        ...this.state,
        status: 'failed',
        nextAttemptAt: undefined,
        pendingDelivery: undefined,
        lastErrorCode: 'readonly_continuation_corrupted_state',
      });
      return;
    }
    if (this.state.status === 'dispatching') {
      this.warnOnce({
        ...this.state,
        status: 'failed',
        lastErrorCode: 'readonly_continuation_dispatch_interrupted',
      });
      return;
    }
    if (this.state.status === 'delivering') {
      const pending = this.state.pendingDelivery;
      if (!pending
        || !Number.isFinite(pending.startedAt)
        || this.now() - pending.startedAt >= READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS
        || !this.deps.recoverDelivery) {
        this.warnOnce({
          ...this.state,
          status: 'failed',
          nextAttemptAt: undefined,
          lastErrorCode: 'readonly_continuation_delivery_recovery_unavailable',
        });
        return;
      }
      try {
        this.deps.recoverDelivery({ ...this.state, pendingDelivery: { ...pending } });
      } catch {
        if (this.disposed) return;
        this.warnOnce({
          ...this.state,
          status: 'failed',
          nextAttemptAt: undefined,
          lastErrorCode: 'readonly_continuation_delivery_recovery_failed',
        });
      }
      return;
    }
    // Older builds persisted runtime/CLI crashes as backoff. Those terminals
    // cannot prove which external side effects completed, so never restore
    // their timer into a write-capable replay after an upgrade.
    if (this.state.status === 'backoff'
      && readonlyTaskContinuationAwaitsUserError(this.state.lastErrorCode)) {
      this.warnOnce({
        ...this.state,
        status: 'awaiting_user',
        nextAttemptAt: undefined,
      });
      return;
    }
    if (isLiveStatus(this.state.status) && this.now() >= this.state.expiresAt
      && !automaticOriginalTurn(this.state)) {
      this.warnOnce({
        ...this.state,
        status: 'expired',
        nextAttemptAt: undefined,
        lastErrorCode: 'readonly_continuation_expired',
      });
      return;
    }
    if (this.state.status === 'backoff') this.armBackoff();
    else if (this.state.status === 'active' && !automaticOriginalTurn(this.state)) this.armExpiry();
  }

  start(input: StartReadonlyTaskContinuationInput): ReadonlyTaskContinuationState {
    if (this.disposed) throw new Error('readonly_continuation_disposed');
    if (!this.deps.enabled()) throw new Error('readonly_continuation_disabled');
    if (!validInheritedUser(input.trustedCaller)
      || (input.trustedController !== undefined && !validInheritedUser(input.trustedController))) {
      throw new Error('continuation_authority_required');
    }
    let current = this.state;
    if (current && !isLiveStatus(current.status)
      && current.pendingWarning && current.warningDispatched !== true) {
      const startedAt = current.pendingWarning.startedAt;
      if (!Number.isFinite(startedAt)
        || this.now() >= startedAt + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS) {
        current = this.expireWarningDelivery(current);
      }
    }
    if (current && (isLiveStatus(current.status)
      || (!!current.pendingWarning && current.warningDispatched !== true))) {
      if (current.currentTurnId === input.turnId && current.logicalTurnId === input.turnId) {
        const promotableStatus = (current.status === 'active' || current.status === 'backoff')
          && !current.pendingWarning;
        if (!promotableStatus) {
          throw new Error('readonly_continuation_already_active');
        }
        if (current.currentWorkerGeneration !== input.workerGeneration
          || !sameTrustedCaller(current.trustedCaller, input.trustedCaller)
          || !sameTrustedCaller(current.trustedController, input.trustedController)) {
          throw new Error('continuation_authority_mismatch');
        }
        if (input.startMode === 'explicit' && current.startMode !== 'explicit') {
          const ttlMs = normalizeTtlMs(input.ttlMs);
          const maxContinuations = normalizeMaxContinuations(input.maxContinuations);
          const promoted = this.commit({
            ...current,
            startMode: 'explicit',
            expiresAt: this.now() + ttlMs,
            maxContinuations,
            lastErrorCode: undefined,
          });
          if (promoted.status === 'backoff') this.armBackoff();
          else if (promoted.status === 'active') this.armExpiry();
          return promoted;
        }
        return current;
      }
      throw new Error('readonly_continuation_already_active');
    }
    const ttlMs = normalizeTtlMs(input.ttlMs);
    const maxContinuations = normalizeMaxContinuations(input.maxContinuations);
    const createdAt = this.now();
    this.cancelTimer();
    this.warningOutboxDurable = true;
    const started = this.commit({
      leaseId: `readonly-${this.randomId()}`,
      logicalTurnId: input.turnId,
      currentTurnId: input.turnId,
      currentWorkerGeneration: input.workerGeneration,
      createdAt,
      expiresAt: createdAt + ttlMs,
      maxContinuations,
      continuationsStarted: 0,
      authorizationMode: input.authorizationMode,
      startMode: input.startMode ?? 'explicit',
      trustedCaller: { ...input.trustedCaller },
      ...(input.trustedController
        ? { trustedController: { ...input.trustedController } }
        : {}),
      status: 'active',
    });
    if (started.startMode === 'explicit') this.armExpiry();
    return started;
  }

  onTerminal(
    current: ReadonlyTaskContinuationState,
    terminal: ReadonlyTaskContinuationTerminal,
  ): ReadonlyTaskContinuationState {
    if (this.disposed) return this.state ?? current;
    const live = this.state;
    if (!live) return current;
    if (live.leaseId !== current.leaseId
      || live.status !== 'active'
      || current.status !== 'active'
      || terminal.turnId !== live.currentTurnId
      || terminal.dispatchAttempt !== live.currentDispatchAttempt
      || terminal.workerGeneration !== live.currentWorkerGeneration
      || terminal.turnId !== current.currentTurnId
      || terminal.dispatchAttempt !== current.currentDispatchAttempt
      || terminal.workerGeneration !== current.currentWorkerGeneration) {
      return live;
    }
    // A clean terminal is proof that an ordinary automatically-covered turn
    // did not suffer a transport/runtime interruption. Do not manufacture a
    // second turn merely because its visible `botmux send` used the default
    // progress marker and therefore produced no transcript final_output.
    // Explicit long-task leases, and every synthetic continuation attempt,
    // keep the existing completed -> continue semantics.
    if (terminal.status === 'completed'
      && live.startMode !== 'explicit'
      && live.currentTurnId === live.logicalTurnId
      && live.currentDispatchAttempt === undefined) {
      return this.completeOriginalBusinessFinal(
        terminal.turnId,
        terminal.workerGeneration!,
      ) ?? live;
    }
    if (readonlyTaskContinuationAwaitsUserTerminal(terminal)) {
      this.cancelTimer();
      const stopped = {
        ...live,
        status: 'awaiting_user' as const,
        nextAttemptAt: undefined,
        lastErrorCode: terminal.errorCode,
      };
      this.warnOnce(stopped);
      return this.state ?? stopped;
    }
    if (!readonlyTaskContinuationRecoversTerminal(live, terminal)) {
      this.cancelTimer();
      const stopped = {
        ...live,
        status: (terminal.status === 'cancelled' ? 'cancelled' : 'failed') as 'cancelled' | 'failed',
        nextAttemptAt: undefined,
        ...(terminal.errorCode ? { lastErrorCode: terminal.errorCode } : {}),
      };
      try { return this.commit(stopped); } catch { this.retain(stopped); return stopped; }
    }
    return this.scheduleContinuation({
      ...live,
      lastErrorCode: terminal.errorCode,
    });
  }

  complete(
    turnId: string,
    dispatchAttempt: number | undefined,
    messageId: string,
    workerGeneration: number,
  ): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || !isLiveStatus(current.status)
      || current.currentTurnId !== turnId
      || current.currentDispatchAttempt !== dispatchAttempt
      || current.currentWorkerGeneration !== workerGeneration) return current;
    this.cancelTimer();
    const settled = {
      ...current,
      status: 'completed' as const,
      nextAttemptAt: undefined,
      completedMessageId: messageId,
      pendingDelivery: undefined,
    };
    try { return this.commit(settled); } catch { this.retain(settled); return settled; }
  }

  completeOriginalBusinessFinal(
    turnId: string,
    workerGeneration: number,
    messageId?: string,
  ): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || current.status !== 'active'
      || current.logicalTurnId !== turnId
      || current.currentTurnId !== turnId
      || current.currentDispatchAttempt !== undefined
      || current.currentWorkerGeneration !== workerGeneration) return current;
    this.cancelTimer();
    const settled = {
      ...current,
      status: 'completed' as const,
      nextAttemptAt: undefined,
      ...(messageId ? { completedMessageId: messageId } : {}),
    };
    try {
      return this.commit(settled);
    } catch (error) {
      this.retain({
        ...current,
        status: 'failed',
        nextAttemptAt: undefined,
        lastErrorCode: 'readonly_continuation_business_final_persist_failed',
      });
      throw error;
    }
  }

  beginDelivery(
    turnId: string,
    dispatchAttempt: number | undefined,
    workerGeneration: number,
    delivery: { kind: 'completed' | 'await_user'; content: string },
  ): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || (current.status !== 'active' && current.status !== 'backoff')
      || current.currentTurnId !== turnId
      || current.currentDispatchAttempt !== dispatchAttempt
      || current.currentWorkerGeneration !== workerGeneration) return current;
    this.cancelTimer();
    try {
      return this.commit({
        ...current,
        status: 'delivering',
        nextAttemptAt: undefined,
        pendingDelivery: { ...delivery, startedAt: this.now() },
      });
    } catch {
      return this.retainFailed(current, 'readonly_continuation_delivery_persist_failed');
    }
  }

  finishAwaitUser(
    turnId: string,
    dispatchAttempt: number | undefined,
    messageId: string,
    workerGeneration: number,
  ): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || current.status !== 'delivering'
      || current.currentTurnId !== turnId
      || current.currentDispatchAttempt !== dispatchAttempt
      || current.currentWorkerGeneration !== workerGeneration
      || current.pendingDelivery?.kind !== 'await_user') return current;
    const settled = {
      ...current,
      status: 'awaiting_user' as const,
      completedMessageId: messageId,
      pendingDelivery: undefined,
    };
    try { return this.commit(settled); } catch { this.retain(settled); return settled; }
  }

  completeWarning(leaseId: string, messageId: string): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || current.leaseId !== leaseId || !current.pendingWarning
      || current.warningDispatched === true) return current;
    const settled = {
      ...current,
      pendingWarning: undefined,
      warningDispatched: true,
      warningMessageId: messageId,
    };
    this.cancelTimer();
    this.warningOutboxDurable = true;
    try { return this.commit(settled); } catch { this.retain(settled); return settled; }
  }

  warningDeliveryFailed(leaseId: string): ReadonlyTaskContinuationState | undefined {
    if (this.disposed) return this.state;
    const current = this.state;
    if (!current || current.leaseId !== leaseId || !current.pendingWarning
      || current.warningDispatched === true) return current;
    const startedAt = current.pendingWarning.startedAt;
    const deadline = startedAt + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS;
    if (!Number.isFinite(startedAt) || this.now() >= deadline) {
      return this.expireWarningDelivery(current);
    }
    const pending = {
      ...current,
      pendingWarning: {
        ...current.pendingWarning,
        deliveryAttempts: current.pendingWarning.deliveryAttempts + 1,
        nextAttemptAt: Math.min(this.now() + READONLY_TASK_CONTINUATION_WARNING_RETRY_MS, deadline),
      },
    };
    try { this.commit(pending); } catch { this.retain(pending); }
    this.armWarningRetry();
    return this.state;
  }

  failVisible(
    turnId: string,
    dispatchAttempt: number | undefined,
    workerGeneration: number,
    errorCode: string,
  ): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || !isLiveStatus(current.status)
      || current.currentTurnId !== turnId
      || current.currentDispatchAttempt !== dispatchAttempt
      || current.currentWorkerGeneration !== workerGeneration) return current;
    this.cancelTimer();
    this.warnOnce({
      ...current,
      status: 'failed',
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
      lastErrorCode: errorCode,
    });
    return this.state;
  }

  awaitUser(turnId: string): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || !isLiveStatus(current.status) || current.currentTurnId !== turnId) return current;
    this.cancelTimer();
    const settled = {
      ...current,
      status: 'awaiting_user' as const,
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
    };
    try { return this.commit(settled); } catch { this.retain(settled); return settled; }
  }

  cancelForUserInput(turnId: string): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || !isOpenStatus(current.status)) return current;
    this.cancelTimer();
    this.warningOutboxDurable = true;
    const cancelled = {
      ...current,
      status: 'cancelled' as const,
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
      pendingWarning: undefined,
      cancelledByTurnId: turnId,
    };
    try {
      return this.commit(cancelled);
    } catch (error) {
      this.retain({
        ...current,
        status: 'failed',
        nextAttemptAt: undefined,
        pendingDelivery: undefined,
        pendingWarning: undefined,
        lastErrorCode: 'readonly_continuation_user_cancel_persist_failed',
      });
      throw error;
    }
  }

  cancelExplicit(turnId: string): ReadonlyTaskContinuationState | undefined {
    const current = this.state;
    if (!current || !isOpenStatus(current.status) || current.currentTurnId !== turnId) return current;
    this.cancelTimer();
    this.warningOutboxDurable = true;
    const cancelled = {
      ...current,
      status: 'cancelled' as const,
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
      pendingWarning: undefined,
      cancelledByTurnId: turnId,
    };
    try {
      return this.commit(cancelled);
    } catch (error) {
      this.retain({
        ...current,
        status: 'failed',
        nextAttemptAt: undefined,
        pendingDelivery: undefined,
        pendingWarning: undefined,
        lastErrorCode: 'readonly_continuation_explicit_cancel_persist_failed',
      });
      throw error;
    }
  }

  private scheduleContinuation(
    current: ReadonlyTaskContinuationState,
  ): ReadonlyTaskContinuationState {
    if (!this.deps.enabled()) {
      const cancelled = {
        ...current,
        status: 'cancelled' as const,
        lastErrorCode: 'readonly_continuation_disabled',
      };
      try { return this.commit(cancelled); } catch { this.retain(cancelled); return cancelled; }
    }
    let recoverable = current;
    if (automaticOriginalTurn(current)) {
      recoverable = {
        ...current,
        expiresAt: this.now() + configuredTtlMs(current),
      };
    }
    if (!Number.isFinite(recoverable.expiresAt) || this.now() >= recoverable.expiresAt) {
      const expired = {
        ...recoverable,
        status: 'expired' as const,
        nextAttemptAt: undefined,
        lastErrorCode: 'readonly_continuation_expired',
      };
      this.warnOnce(expired);
      return this.state ?? expired;
    }
    if (!Number.isFinite(recoverable.maxContinuations)
      || !Number.isFinite(recoverable.continuationsStarted)
      || recoverable.continuationsStarted >= recoverable.maxContinuations) {
      const exhausted = {
        ...recoverable,
        status: 'exhausted' as const,
        nextAttemptAt: undefined,
        lastErrorCode: 'readonly_continuation_exhausted',
      };
      this.warnOnce(exhausted);
      return this.state ?? exhausted;
    }
    let next: ReadonlyTaskContinuationState;
    try {
      next = this.commit({
        ...recoverable,
        status: 'backoff',
        nextAttemptAt: this.now() + this.nextDelayMs(recoverable),
      });
    } catch {
      return this.retainFailed(current, 'readonly_continuation_backoff_persist_failed');
    }
    this.armBackoff();
    return next;
  }

  private armBackoff(): void {
    if (this.disposed) return;
    const current = this.state;
    if (!current || current.status !== 'backoff') return;
    this.cancelTimer();
    const nextAt = current.nextAttemptAt ?? this.now();
    if (!Number.isFinite(current.expiresAt) || !Number.isFinite(nextAt)) {
      this.warnOnce({
        ...current,
        status: 'failed',
        nextAttemptAt: undefined,
        pendingDelivery: undefined,
        lastErrorCode: 'readonly_continuation_corrupted_state',
      });
      return;
    }
    const delayMs = Math.max(0, nextAt - this.now());
    this.timer = this.deps.schedule(delayMs, () => {
      this.timer = undefined;
      if (this.disposed) return;
      const live = this.state;
      if (!live || live.status !== 'backoff') return;
      if (!this.deps.enabled()) {
        const cancelled = {
          ...live,
          status: 'cancelled' as const,
          nextAttemptAt: undefined,
          lastErrorCode: 'readonly_continuation_disabled',
        };
        try { this.commit(cancelled); } catch { this.retain(cancelled); }
        return;
      }
      if (!Number.isFinite(live.expiresAt) || this.now() >= live.expiresAt) {
        this.warnOnce({
          ...live,
          status: 'expired',
          nextAttemptAt: undefined,
          lastErrorCode: 'readonly_continuation_expired',
        });
        return;
      }
      if (this.deps.canEnqueue) {
        const ready = this.deps.canEnqueue();
        if (this.disposed || this.state?.leaseId !== live.leaseId || this.state.status !== 'backoff') {
          return;
        }
        if (!ready) {
          const waiting = {
            ...live,
            nextAttemptAt: Math.min(this.now() + this.delayMs, live.expiresAt),
          };
          try {
            this.commit(waiting);
            this.armBackoff();
          } catch {
            this.retainFailed(live, 'readonly_continuation_readiness_persist_failed');
          }
          return;
        }
      }
      const continuation = live.continuationsStarted + 1;
      const turnId = `bmx-continuation-${this.randomId()}`;
      let dispatching: ReadonlyTaskContinuationState;
      try {
        dispatching = this.commit({
          ...live,
          currentTurnId: turnId,
          currentDispatchAttempt: continuation,
          continuationsStarted: continuation,
          status: 'dispatching',
          nextAttemptAt: undefined,
        });
      } catch {
        this.warnOnce({
          ...live,
          status: 'failed' as const,
          nextAttemptAt: undefined,
          lastErrorCode: 'readonly_continuation_dispatch_persist_failed',
        });
        return;
      }
      let enqueued: number | false = false;
      try {
        enqueued = this.deps.enqueue({
          logicalTurnId: dispatching.logicalTurnId,
          turnId,
          dispatchAttempt: continuation,
          prompt: READONLY_TASK_CONTINUATION_PROMPT,
          continuation,
        });
      } catch {
        enqueued = false;
      }
      if (this.disposed
        || this.state?.leaseId !== dispatching.leaseId
        || this.state.status !== 'dispatching'
        || this.state.currentTurnId !== turnId
        || this.state.currentDispatchAttempt !== continuation) {
        return;
      }
      if (!isValidWorkerGeneration(enqueued)) {
        this.warnOnce({
          ...dispatching,
          status: 'failed',
          lastErrorCode: 'readonly_continuation_enqueue_failed',
        });
        return;
      }
      try {
        this.commit({
          ...dispatching,
          status: 'active',
          currentWorkerGeneration: enqueued,
        });
        this.armExpiry();
      } catch {
        // The child already owns the prompt, so replay is unsafe. Keep the
        // local state failed closed even if the durable store is unavailable.
        // A later daemon restore sees the durable dispatching fence and also
        // refuses replay, so this can never become an automatic duplicate.
        const failed = {
          ...dispatching,
          status: 'failed' as const,
          lastErrorCode: 'readonly_continuation_activation_persist_failed',
        };
        this.retain(failed);
        this.warnOnce(failed);
      }
    });
  }

  private nextDelayMs(state: ReadonlyTaskContinuationState): number {
    if (state.lastErrorCode === TASK_CONTINUATION_RATE_LIMIT_CODE) {
      return Math.max(this.delayMs, Math.min(60_000, 15_000 * (2 ** state.continuationsStarted)));
    }
    if ([
      TASK_CONTINUATION_CONNECTION_CODE,
      TASK_CONTINUATION_UPSTREAM_CODE,
    ].includes(state.lastErrorCode ?? '')) {
      return Math.max(this.delayMs, Math.min(30_000, 5_000 * (2 ** state.continuationsStarted)));
    }
    return this.delayMs;
  }

  private armExpiry(): void {
    if (this.disposed) return;
    const current = this.state;
    if (!current || current.status !== 'active') return;
    this.cancelTimer();
    if (!Number.isFinite(current.expiresAt)) {
      this.warnOnce({
        ...current,
        status: 'failed',
        nextAttemptAt: undefined,
        pendingDelivery: undefined,
        lastErrorCode: 'readonly_continuation_corrupted_state',
      });
      return;
    }
    const delayMs = Math.max(0, current.expiresAt - this.now());
    this.timer = this.deps.schedule(delayMs, () => {
      this.timer = undefined;
      if (this.disposed) return;
      const live = this.state;
      if (!live || live.status !== 'active') return;
      if (!Number.isFinite(live.expiresAt)) {
        this.warnOnce({
          ...live,
          status: 'failed',
          nextAttemptAt: undefined,
          pendingDelivery: undefined,
          lastErrorCode: 'readonly_continuation_corrupted_state',
        });
        return;
      }
      if (this.now() < live.expiresAt) {
        this.armExpiry();
        return;
      }
      this.warnOnce({
        ...live,
        status: 'expired',
        nextAttemptAt: undefined,
        lastErrorCode: 'readonly_continuation_expired',
      });
    });
  }

  private warnOnce(state: ReadonlyTaskContinuationState): void {
    const prior = this.state;
    const alreadyWarned = prior?.warningDispatched === true || state.warningDispatched === true;
    const existingPendingWarning = state.pendingWarning ?? prior?.pendingWarning;
    if (alreadyWarned || existingPendingWarning) {
      const settled: ReadonlyTaskContinuationState = {
        ...state,
        nextAttemptAt: undefined,
        pendingDelivery: undefined,
        ...(alreadyWarned
          ? {
              warningDispatched: true,
              warningMessageId: state.warningMessageId ?? prior?.warningMessageId,
              pendingWarning: undefined,
            }
          : {
              pendingWarning: existingPendingWarning ? { ...existingPendingWarning } : undefined,
            }),
      };
      const changed = !prior
        || prior.status !== settled.status
        || prior.lastErrorCode !== settled.lastErrorCode
        || prior.nextAttemptAt !== settled.nextAttemptAt
        || prior.pendingDelivery !== settled.pendingDelivery;
      if (changed) {
        try { this.commit(settled); } catch { this.retain(settled); }
      }
      return;
    }
    const startedAt = this.now();
    const pending: ReadonlyTaskContinuationState = {
      ...state,
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
      pendingWarning: { startedAt, deliveryAttempts: 0 },
    };
    try {
      this.commit(pending);
      this.warningOutboxDurable = true;
    } catch {
      // A warning is an outbox item: never perform the external send unless the
      // exact payload is durable first. Keep a local fail-closed fence and
      // schedule bounded retries so the session converges cleanly when the
      // store recovers or the delivery window expires.
      this.warningOutboxDurable = false;
      const deadline = startedAt + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS;
      const retained: ReadonlyTaskContinuationState = {
        ...pending,
        pendingWarning: {
          startedAt,
          deliveryAttempts: 0,
          nextAttemptAt: Math.min(startedAt + READONLY_TASK_CONTINUATION_WARNING_RETRY_MS, deadline),
        },
      };
      this.retain(retained);
      this.armWarningRetry();
      return;
    }
    this.publishAttention(pending);
    this.requestWarningDelivery(pending);
  }

  private requestWarningDelivery(state: ReadonlyTaskContinuationState): void {
    try {
      this.deps.warn(state);
    } catch {
      this.warningDeliveryFailed(state.leaseId);
    }
  }

  private publishAttention(state: ReadonlyTaskContinuationState): void {
    try { this.deps.attend?.(state); } catch { /* local projection is best effort */ }
  }

  private armWarningRetry(): void {
    if (this.disposed) return;
    const current = this.state;
    if (!current?.pendingWarning || current.warningDispatched === true) return;
    this.cancelTimer();
    const startedAt = current.pendingWarning.startedAt;
    if (!Number.isFinite(startedAt)) {
      this.expireWarningDelivery(current);
      return;
    }
    const deadline = startedAt + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS;
    const rawRetryAt = current.pendingWarning.nextAttemptAt;
    const retryAt = typeof rawRetryAt === 'number' && Number.isFinite(rawRetryAt)
      ? Math.min(rawRetryAt, deadline)
      : this.now();
    this.timer = this.deps.schedule(Math.max(0, retryAt - this.now()), () => {
      this.timer = undefined;
      if (this.disposed) return;
      const live = this.state;
      if (!live?.pendingWarning || live.warningDispatched === true) return;
      const liveStartedAt = live.pendingWarning.startedAt;
      const liveDeadline = liveStartedAt + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS;
      if (!Number.isFinite(liveStartedAt) || this.now() >= liveDeadline) {
        this.expireWarningDelivery(live);
        return;
      }
      if (!this.warningOutboxDurable) {
        const durableCandidate: ReadonlyTaskContinuationState = {
          ...live,
          pendingWarning: {
            startedAt: liveStartedAt,
            deliveryAttempts: live.pendingWarning.deliveryAttempts,
          },
        };
        try {
          this.commit(durableCandidate);
        } catch {
          const nextRetry: ReadonlyTaskContinuationState = {
            ...live,
            pendingWarning: {
              ...live.pendingWarning,
              deliveryAttempts: live.pendingWarning.deliveryAttempts + 1,
              nextAttemptAt: Math.min(
                this.now() + READONLY_TASK_CONTINUATION_WARNING_RETRY_MS,
                liveDeadline,
              ),
            },
          };
          this.retain(nextRetry);
          this.armWarningRetry();
          return;
        }
        this.warningOutboxDurable = true;
        this.publishAttention(durableCandidate);
        this.requestWarningDelivery({
          ...durableCandidate,
          pendingWarning: { ...durableCandidate.pendingWarning! },
        });
        return;
      }
      this.requestWarningDelivery({ ...live, pendingWarning: { ...live.pendingWarning } });
    });
  }

  private expireWarningDelivery(
    state: ReadonlyTaskContinuationState,
  ): ReadonlyTaskContinuationState {
    this.cancelTimer();
    this.warningOutboxDurable = true;
    const expired = {
      ...state,
      pendingWarning: undefined,
      lastErrorCode: 'readonly_continuation_warning_delivery_expired',
    };
    try { return this.commit(expired); } catch { this.retain(expired); return expired; }
  }

  private retainFailed(
    state: ReadonlyTaskContinuationState,
    errorCode: string,
  ): ReadonlyTaskContinuationState {
    const failed = {
      ...state,
      status: 'failed' as const,
      nextAttemptAt: undefined,
      lastErrorCode: errorCode,
    };
    this.retain(failed);
    this.warnOnce(failed);
    return failed;
  }

  private commit(state: ReadonlyTaskContinuationState): ReadonlyTaskContinuationState {
    const prior = this.state;
    const next = { ...state };
    this.state = next;
    try {
      this.deps.persist(next);
    } catch (err) {
      this.state = prior;
      throw err;
    }
    return next;
  }

  private retain(state: ReadonlyTaskContinuationState): void {
    this.state = { ...state };
    this.deps.retain?.(this.state);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) this.deps.cancel(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }
}

function getAttached(
  session: ReadonlyTaskContinuationSession,
): AttachedContinuation | undefined {
  const attached = attachedContinuations.get(session.sessionId);
  if (!attached || attached.session !== session) return undefined;
  return attached;
}

export function attachReadonlyTaskContinuation<TTimer>(
  session: ReadonlyTaskContinuationSession,
  deps: ReadonlyTaskContinuationDeps<TTimer>,
  options: AttachReadonlyTaskContinuationOptions = {},
): void {
  const previous = attachedContinuations.get(session.sessionId);
  if (previous?.session === session) return;
  if (previous) {
    previous.dispose();
    attachedContinuations.delete(session.sessionId);
  }
  knownAttachedSessions.add(session);
  let coordinator!: ReadonlyTaskContinuationCoordinator<TTimer>;
  const wrapped: ReadonlyTaskContinuationDeps<TTimer> = {
    ...deps,
    persist: state => {
      const prior = session.readonlyTaskContinuation;
      session.readonlyTaskContinuation = structuredClone(state);
      try {
        deps.persist(state);
      } catch (err) {
        session.readonlyTaskContinuation = prior;
        throw err;
      }
    },
    retain: state => {
      session.readonlyTaskContinuation = structuredClone(state);
      deps.retain?.(state);
    },
    enqueue: dispatch => {
      const hadContextsContainer = session.turnReplyContexts !== undefined;
      const hadContextKey = session.turnReplyContexts !== undefined
        && Object.prototype.hasOwnProperty.call(session.turnReplyContexts, dispatch.turnId);
      const priorContextValue = hadContextKey
        ? session.turnReplyContexts![dispatch.turnId]
        : undefined;
      const hadTargetsContainer = session.replyTargets !== undefined;
      const hadTargetKey = session.replyTargets !== undefined
        && Object.prototype.hasOwnProperty.call(session.replyTargets, dispatch.turnId);
      const priorTargetValue = hadTargetKey
        ? session.replyTargets![dispatch.turnId]
        : undefined;

      let wroteContextKey = false;
      let wroteTargetKey = false;
      let persistedCopiedContext = false;

      const sourceContext = session.turnReplyContexts?.[dispatch.logicalTurnId];
      if (sourceContext !== undefined) {
        session.turnReplyContexts = {
          ...(session.turnReplyContexts ?? {}),
          [dispatch.turnId]: structuredClone(sourceContext),
        };
        wroteContextKey = true;
      }
      const sourceTarget = session.replyTargets?.[dispatch.logicalTurnId];
      if (sourceTarget !== undefined) {
        session.replyTargets = {
          ...(session.replyTargets ?? {}),
          [dispatch.turnId]: structuredClone(sourceTarget),
        };
        wroteTargetKey = true;
      }
      const contextCopied = wroteContextKey || wroteTargetKey;

      const rollbackCopiedRouting = (): void => {
        if (wroteContextKey && session.turnReplyContexts) {
          const nextContexts = { ...session.turnReplyContexts };
          if (hadContextKey) nextContexts[dispatch.turnId] = priorContextValue;
          else delete nextContexts[dispatch.turnId];
          session.turnReplyContexts = !hadContextsContainer && Object.keys(nextContexts).length === 0
            ? undefined
            : nextContexts;
        }
        if (wroteTargetKey && session.replyTargets) {
          const nextTargets = { ...session.replyTargets };
          if (hadTargetKey) nextTargets[dispatch.turnId] = priorTargetValue;
          else delete nextTargets[dispatch.turnId];
          session.replyTargets = !hadTargetsContainer && Object.keys(nextTargets).length === 0
            ? undefined
            : nextTargets;
        }
        if (persistedCopiedContext && session.readonlyTaskContinuation) {
          try {
            deps.persist(session.readonlyTaskContinuation);
          } catch {
            /* best-effort cleanup; failure state machine proceeds */
          }
        }
      };

      try {
        if (contextCopied && session.readonlyTaskContinuation) {
          deps.persist(session.readonlyTaskContinuation);
          persistedCopiedContext = true;
        }
        const result = deps.enqueue(dispatch);
        if (!isValidWorkerGeneration(result)) {
          rollbackCopiedRouting();
          return false;
        }
        return result;
      } catch (err) {
        rollbackCopiedRouting();
        throw err;
      }
    },
  };
  coordinator = new ReadonlyTaskContinuationCoordinator(wrapped);
  attachedContinuations.set(session.sessionId, {
    session,
    coordinator,
    dispose: () => coordinator.dispose(),
  });
  const restored = session.readonlyTaskContinuation;
  if (restored) {
    if (options.activeTurnInterrupted
      && readonlyTaskContinuationNeedsRestartAttention(restored)) {
      coordinator.restore({
        ...restored,
        status: 'backoff',
        nextAttemptAt: undefined,
        lastErrorCode: TASK_CONTINUATION_DAEMON_RESTART_CODE,
      });
    } else {
      coordinator.restore(restored);
    }
  }
}

export function startReadonlyTaskContinuation(
  session: ReadonlyTaskContinuationSession,
  input: StartReadonlyTaskContinuationInput,
): ReadonlyTaskContinuationState | undefined {
  const attached = getAttached(session);
  if (!attached) return session.readonlyTaskContinuation;
  if (session.readonlyTaskContinuation) {
    attached.coordinator.syncExternalState(session.readonlyTaskContinuation);
  }
  return attached.coordinator.start(input);
}

export function handleReadonlyTaskContinuationTerminal(
  session: ReadonlyTaskContinuationSession,
  terminal: ReadonlyTaskContinuationTerminal,
): ReadonlyTaskContinuationState | undefined {
  const attached = getAttached(session);
  const current = session.readonlyTaskContinuation;
  if (!attached || !current) return current;
  return attached.coordinator.onTerminal(current, terminal);
}

export function readonlyTaskContinuationHandlesTerminal(
  session: ReadonlyTaskContinuationSession,
  terminal: ReadonlyTaskContinuationTerminal,
): boolean {
  const state = session.readonlyTaskContinuation;
  if (!getAttached(session)
    || !state || state.status !== 'active'
    || terminal.turnId !== state.currentTurnId
    || terminal.dispatchAttempt !== state.currentDispatchAttempt
    || terminal.workerGeneration !== state.currentWorkerGeneration) return false;
  return readonlyTaskContinuationRecoversTerminal(state, terminal)
    || readonlyTaskContinuationAwaitsUserTerminal(terminal);
}

export function completeReadonlyTaskContinuation(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
  dispatchAttempt: number | undefined,
  messageId: string,
  workerGeneration: number,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.complete(
    turnId,
    dispatchAttempt,
    messageId,
    workerGeneration,
  )
    ?? session.readonlyTaskContinuation;
}

export function completeReadonlyTaskContinuationOriginalBusinessFinal(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
  workerGeneration: number,
  messageId?: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.completeOriginalBusinessFinal(
    turnId, workerGeneration, messageId,
  ) ?? session.readonlyTaskContinuation;
}

export function beginReadonlyTaskContinuationDelivery(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
  dispatchAttempt: number | undefined,
  workerGeneration: number,
  delivery: { kind: 'completed' | 'await_user'; content: string },
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.beginDelivery(
    turnId, dispatchAttempt, workerGeneration, delivery,
  ) ?? session.readonlyTaskContinuation;
}

export function failReadonlyTaskContinuationVisible(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
  dispatchAttempt: number | undefined,
  workerGeneration: number,
  errorCode: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.failVisible(
    turnId, dispatchAttempt, workerGeneration, errorCode,
  ) ?? session.readonlyTaskContinuation;
}

export function completeReadonlyTaskContinuationWarning(
  session: ReadonlyTaskContinuationSession,
  leaseId: string,
  messageId: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.completeWarning(leaseId, messageId)
    ?? session.readonlyTaskContinuation;
}

export function failReadonlyTaskContinuationWarningDelivery(
  session: ReadonlyTaskContinuationSession,
  leaseId: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.warningDeliveryFailed(leaseId)
    ?? session.readonlyTaskContinuation;
}

export function finishReadonlyTaskContinuationAwaitUser(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
  dispatchAttempt: number | undefined,
  messageId: string,
  workerGeneration: number,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.finishAwaitUser(
    turnId, dispatchAttempt, messageId, workerGeneration,
  ) ?? session.readonlyTaskContinuation;
}

export function awaitReadonlyTaskContinuationUser(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.awaitUser(turnId)
    ?? session.readonlyTaskContinuation;
}

export function cancelReadonlyTaskContinuationExplicit(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.cancelExplicit(turnId)
    ?? session.readonlyTaskContinuation;
}

export function cancelReadonlyTaskContinuationForUserInput(
  session: ReadonlyTaskContinuationSession,
  turnId: string,
): ReadonlyTaskContinuationState | undefined {
  return getAttached(session)?.coordinator.cancelForUserInput(turnId)
    ?? session.readonlyTaskContinuation;
}

export function disposeReadonlyTaskContinuation(
  session: Pick<ReadonlyTaskContinuationSession, 'sessionId'>,
): void {
  const attached = attachedContinuations.get(session.sessionId);
  if (!attached) return;
  if (attached.session !== session) {
    const isSessionInstance = knownAttachedSessions.has(session)
      || 'readonlyTaskContinuation' in session
      || 'turnReplyContexts' in session
      || 'replyTargets' in session
      || Object.keys(session).length > 1;
    if (isSessionInstance) return;
  }
  attached.dispose();
  attachedContinuations.delete(session.sessionId);
}
