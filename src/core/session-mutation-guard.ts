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

const RESTART_BLOCKED_TEXT: Record<ProtectedSessionMutationReason, string> = {
  codex_app_dispatch: '当前 Codex App 仍有未结算消息，暂不能重启；请等待本轮完成或关闭会话。',
  queued_todo: '当前会话仍有排队中的待办消息，暂不能重启；请等待其处理完成或关闭会话。',
  activation_head: '当前会话仍有待启动的首条消息，暂不能重启；请等待其处理完成或关闭会话。',
  activation_tail: '当前会话仍有待启动的排队消息，暂不能重启；请等待其处理完成或关闭会话。',
  principal_lane_tail: '当前会话仍有排队中的消息，暂不能重启；请等待其处理完成或关闭会话。',
  repository_setup: '当前会话正在等待仓库选择，暂不能重启；请先完成仓库选择或关闭会话。',
  initial_start: '当前会话正在首次启动，暂不能重启；请等待启动完成或关闭会话。',
};

/** Choose the owner whose wording tells the operator what to act on.
 *  - Promotion-to-ACK window: activation is pending and the retained repo setup
 *    is the sole replay-filtered survivor; the repo is already chosen, so name
 *    the pending first message rather than asking for a pick again.
 *  - Pre-activation staging manual picker: the picker and its queued opening are
 *    one unstarted opening; name the actionable repo choice.
 *  - auto_worktree staging and the activation-in-flight/parked cases keep the
 *    canonical first reason (queued wording). Independent live owners stay specific. */
function pickRestartBlockReason(
  reasons: ProtectedSessionMutationReason[],
  session: ProtectedSessionMutationState,
): ProtectedSessionMutationReason | undefined {
  if (reasons.length === 0) return undefined;
  // reasons is the replay-filtered blocking list. In the promoted pre-ACK state
  // queued is false and the activation head/start reasons were filtered out, so
  // repository_setup is reasons[0] even though the repo is already chosen.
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

/** Restart refusal wording for the first reason that actually blocks restart. */
export function restartBlockedMessage(
  value: ProtectedRuntimeMutationState | ProtectedSessionMutationState,
): string {
  const session = 'session' in value ? value.session : value as ProtectedSessionMutationState;
  const reason = pickRestartBlockReason(restartBlockingReasons(value), session);
  if (!reason) return '当前会话仍有未结算消息，暂不能重启；请等待本轮完成或关闭会话。';
  if (reason === 'codex_app_dispatch' && session.cliId !== 'codex-app') {
    return '当前会话仍有未结算消息，暂不能重启；请等待本轮完成或关闭会话。';
  }
  return RESTART_BLOCKED_TEXT[reason];
}
