import type { Locale } from '../i18n/index.js';
import type { Session } from '../types.js';
import { hasUnsettledCodexAppDispatch } from '../utils/codex-app-dispatch-ledger.js';

type ProtectedSessionMutationState = Pick<
  Session,
  | 'codexAppDispatchLedger'
  | 'queued'
  | 'queuedActivationPending'
  | 'queuedActivationInput'
  | 'queuedActivationTurnId'
  | 'queuedActivationToken'
  | 'cliSessionId'
  | 'cliId'
  | 'queuedActivationTail'
  | 'principalLaneQueuedTurns'
  | 'pendingRepoSetup'
  | 'antigravitySharedOpening'
>;

type ProtectedRuntimeMutationState = {
  session: ProtectedSessionMutationState;
  initialStartPending?: boolean;
  cliStartupFailureReason?: string;
  crashDiagnosticParked?: boolean;
  workerReady?: boolean;
  cliReady?: boolean;
};

export type ProtectedSessionMutationReason =
  | 'codex_app_dispatch'
  | 'queued_todo'
  | 'activation_head'
  | 'activation_tail'
  | 'principal_lane_tail'
  | 'repository_setup'
  | 'initial_start';

export function protectedSessionMutationReasons(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
): ProtectedSessionMutationReason[] {
  const ds: ProtectedRuntimeMutationState | undefined = 'session' in value
    ? value
    : undefined;
  const session: ProtectedSessionMutationState = ds
    ? ds.session
    : value as ProtectedSessionMutationState;
  const reasons: ProtectedSessionMutationReason[] = [];
  if (hasUnsettledCodexAppDispatch(session.codexAppDispatchLedger)) reasons.push('codex_app_dispatch');
  if (session.queued === true) reasons.push('queued_todo');
  if (session.queuedActivationPending === true) reasons.push('activation_head');
  if ((session.queuedActivationTail?.length ?? 0) > 0) reasons.push('activation_tail');
  if ((session.principalLaneQueuedTurns?.length ?? 0) > 0) reasons.push('principal_lane_tail');
  if (session.pendingRepoSetup !== undefined) reasons.push('repository_setup');
  if (ds?.initialStartPending === true) reasons.push('initial_start');
  return reasons;
}

/**
 * True while a session owns work that an ordinary config/restart/switch
 * mutation is not authorized to abandon. Explicit close remains the escape
 * hatch. Keep this backend-neutral: the activation journal protects opening
 * submissions just as the Codex App ledger protects accepted dispatches.
 */
export function hasProtectedSessionMutationOwnership(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
): boolean {
  return protectedSessionMutationReasons(value).length > 0;
}

const ACTIVATION_REPLAY_OWNERSHIP: ReadonlySet<ProtectedSessionMutationReason> = new Set([
  'activation_head',
  'activation_tail',
  'initial_start',
]);

/** Activation head/tail is the one protected ownership class that an explicit
 *  general restart may resolve by replaying, rather than abandon. Every other
 *  durable owner keeps the ordinary restart prohibition. */
export function hasNonActivationSessionMutationOwnership(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
): boolean {
  return restartBlockingReasons(value).length > 0;
}

function restartBlockingReasons(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
): ProtectedSessionMutationReason[] {
  const session = 'session' in value ? value.session : value as ProtectedSessionMutationState;
  const reasons = protectedSessionMutationReasons(value);
  if (reasons.length === 0) return [];
  // A bare start reservation or an unpromoted tail has no live proof observer to
  // replay. Only a real activation head may use the operator replay exemption.
  if (session.queuedActivationPending !== true) return reasons;
  // After a failed first launch, the picker journal can still describe the
  // exact opening already owned by the activation head. Only an explicit
  // restart of that parked head may reuse it. Never release a second owner.
  const setup = session.pendingRepoSetup;
  const parkedPicker = 'session' in value && value.crashDiagnosticParked === true
    && !!value.cliStartupFailureReason && value.workerReady === false && !value.cliReady
    && session.cliId === 'codex' && !session.cliSessionId
    && !!session.queuedActivationToken?.trim() && !!session.queuedActivationInput?.content.trim()
    && !!session.queuedActivationTurnId?.trim() && setup?.mode === 'picker'
    && setup.turnId === session.queuedActivationTurnId && !setup.rawInput;
  return reasons.filter(reason => !ACTIVATION_REPLAY_OWNERSHIP.has(reason)
    && !(reason === 'repository_setup' && parkedPicker));
}

export type SessionMutationBlockAction =
  | 'restart'
  | 'switch_working_dir'
  | 'switch_repo'
  | 'switch_native_thread'
  | 'adopt_external'
  | 'import_external'
  | 'switch_antigravity_shared';

const ACTION_CLAUSES: Record<SessionMutationBlockAction, { verb: string; close: string }> = {
  restart: { verb: '暂不能重启', close: '关闭会话' },
  switch_working_dir: { verb: '暂不能切换工作目录', close: '关闭会话' },
  switch_repo: { verb: '暂不能切换仓库', close: '关闭会话' },
  switch_native_thread: { verb: '不能切换原生 thread', close: '先关闭会话' },
  adopt_external: { verb: '不能切换到外部会话', close: '先关闭会话' },
  import_external: { verb: '不能导入外部会话', close: '先关闭会话' },
  switch_antigravity_shared: { verb: '不能切换 Antigravity 共享对话', close: '先关闭会话' },
};

const ACTION_CLAUSES_EN: Record<SessionMutationBlockAction, { verb: string; close: string }> = {
  restart: { verb: 'cannot restart yet', close: 'close the session' },
  switch_working_dir: { verb: 'cannot switch working directory yet', close: 'close the session' },
  switch_repo: { verb: 'cannot switch repository yet', close: 'close the session' },
  switch_native_thread: { verb: 'cannot switch native thread yet', close: 'close the session first' },
  adopt_external: { verb: 'cannot switch to an external session yet', close: 'close the session first' },
  import_external: { verb: 'cannot import an external session yet', close: 'close the session first' },
  switch_antigravity_shared: { verb: 'cannot switch to an Antigravity shared conversation yet', close: 'close the session first' },
};

function formatBlockedMessage(
  reason: ProtectedSessionMutationReason | undefined,
  session: ProtectedSessionMutationState,
  action: SessionMutationBlockAction,
  loc: Locale,
): string {
  if (loc === 'en') {
    const { verb, close } = ACTION_CLAUSES_EN[action];
    const neutral = `This session still has an unsettled turn, so it ${verb}. Wait for the current turn to finish or ${close}.`;
    if (!reason) return neutral;
    if (reason === 'codex_app_dispatch') {
      if (session.cliId !== 'codex-app') return neutral;
      return `Codex App still has an unsettled turn, so it ${verb}. Wait for the current turn to finish or ${close}.`;
    }
    switch (reason) {
      case 'queued_todo':
        return `This session still has a queued backlog turn, so it ${verb}. Wait for it to finish or ${close}.`;
      case 'activation_head':
        return `This session still has a pending opening message, so it ${verb}. Wait for it to finish or ${close}.`;
      case 'activation_tail':
        return `This session still has queued opening messages, so it ${verb}. Wait for them to finish or ${close}.`;
      case 'principal_lane_tail':
        return `This session still has queued messages, so it ${verb}. Wait for them to finish or ${close}.`;
      case 'repository_setup':
        return `This session is waiting for repository selection, so it ${verb}. Complete repository selection or ${close}.`;
      case 'initial_start':
        return `This session is completing its initial startup, so it ${verb}. Wait for startup to finish or ${close}.`;
    }
  }
  const { verb, close } = ACTION_CLAUSES[action];
  const neutral = `当前会话仍有未结算消息，${verb}；请等待本轮完成或${close}。`;
  if (!reason) return neutral;
  if (reason === 'codex_app_dispatch') {
    if (session.cliId !== 'codex-app') return neutral;
    return `当前 Codex App 仍有未结算消息，${verb}；请等待本轮完成或${close}。`;
  }
  switch (reason) {
    case 'queued_todo':
      return `当前会话仍有排队中的待办消息，${verb}；请等待其处理完成或${close}。`;
    case 'activation_head':
      return `当前会话仍有待启动的首条消息，${verb}；请等待其处理完成或${close}。`;
    case 'activation_tail':
      return `当前会话仍有待启动的排队消息，${verb}；请等待其处理完成或${close}。`;
    case 'principal_lane_tail':
      return `当前会话仍有排队中的消息，${verb}；请等待其处理完成或${close}。`;
    case 'repository_setup':
      return `当前会话正在等待仓库选择，${verb}；请先完成仓库选择或${close}。`;
    case 'initial_start':
      return `当前会话正在首次启动，${verb}；请等待启动完成或${close}。`;
  }
}

/** Choose the owner whose wording tells the operator what to act on.
 *  - Promotion-to-ACK window: activation is pending and the retained repo setup
 *    is the sole replay-filtered survivor; the repo is already chosen, so name
 *    the pending first message rather than asking for a pick again.
 *  - Pre-activation staging manual picker: the picker and its queued opening are
 *    one unstarted opening; name the actionable repo choice.
 *  - auto_worktree staging and the activation-in-flight/parked cases keep the
 *    canonical first reason (queued wording). Independent live owners stay specific. */
function pickBlockReason(
  reasons: ProtectedSessionMutationReason[],
  session: ProtectedSessionMutationState,
): ProtectedSessionMutationReason | undefined {
  if (reasons.length === 0) return undefined;
  // reasons may be replay-filtered (restart) or full protected reasons. In the
  // promoted pre-ACK state queued is false and activation head/start reasons
  // were filtered out for restart, leaving repository_setup at reasons[0] even
  // though the repo is already chosen.
  if (session.queuedActivationPending === true && reasons[0] === 'repository_setup') {
    return 'activation_head';
  }
  if (
    session.queuedActivationPending !== true
    // Only a manual picker still needs the operator to choose a directory. An
    // auto_worktree setup already chose the repo and is preparing the worktree,
    // so elevating repository_setup here would wrongly ask for a pick again.
    && session.pendingRepoSetup?.mode === 'picker'
    && reasons.includes('repository_setup')
    && !reasons.includes('codex_app_dispatch')
    && !reasons.includes('principal_lane_tail')
  ) {
    return 'repository_setup';
  }
  return reasons[0];
}

/** Refusal wording for the first reason that actually blocks a protected session mutation. */
export function sessionMutationBlockedMessage(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
  action: SessionMutationBlockAction,
  loc: Locale = 'zh',
): string {
  const session = 'session' in value ? value.session : value as ProtectedSessionMutationState;
  if (
    (
      action === 'switch_native_thread'
      || action === 'adopt_external'
      || action === 'import_external'
      || action === 'switch_antigravity_shared'
    )
    && session.antigravitySharedOpening?.phase === 'creating'
  ) {
    if (loc === 'en') {
      const { verb, close } = ACTION_CLAUSES_EN[action];
      return `This session still has an unreconciled Antigravity shared conversation creation record, so it ${verb}. Reconcile it or ${close}.`;
    }
    const { verb, close } = ACTION_CLAUSES[action];
    return `当前会话仍有待对账的 Antigravity 共享对话创建记录，${verb}；请先完成对账或${close}。`;
  }
  const reasons = action === 'restart'
    ? restartBlockingReasons(value)
    : protectedSessionMutationReasons(value);
  const reason = pickBlockReason(reasons, session);
  return formatBlockedMessage(reason, session, action, loc);
}

/** Restart refusal wording for the first reason that actually blocks restart. */
export function restartBlockedMessage(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
  loc: Locale = 'zh',
): string {
  return sessionMutationBlockedMessage(value, 'restart', loc);
}
