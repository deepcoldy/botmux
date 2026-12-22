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
  const session = 'session' in value ? value.session : value as ProtectedSessionMutationState;
  const reasons = protectedSessionMutationReasons(value);
  if (reasons.length === 0) return false;
  // A bare start reservation or an unpromoted tail has no live proof observer to
  // replay. Only a real activation head may use the operator replay exemption.
  if (session.queuedActivationPending !== true) return true;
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
  return reasons.some(reason => !ACTIVATION_REPLAY_OWNERSHIP.has(reason)
    && !(reason === 'repository_setup' && parkedPicker));
}
