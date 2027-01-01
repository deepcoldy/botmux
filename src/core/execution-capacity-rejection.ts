export type ExecutionCapacityRejectionNoticeKey =
  | 'worker.execution_capacity_rejected.reconciliation_required'
  | 'worker.execution_capacity_rejected.reconciliation_required_contact_admin'
  | 'worker.execution_capacity_rejected.queue_full'
  | 'worker.execution_capacity_rejected.disabled_by_limit'
  | 'worker.execution_capacity_rejected.input_too_large';

export type PrincipalLaneTerminalRejectionNoticeKey =
  | 'worker.execution_capacity_rejected.principal_lane_terminal'
  | 'worker.execution_capacity_rejected.principal_lane_terminal_contact_admin';

export interface ExecutionCapacityRejection {
  reason: string;
  /** Only conditions that can change without rewriting the input or session
   * identity are retryable. Unknown/structural refusals fail closed. */
  retryable: boolean;
}

/** Return true when the caller owns the user-facing capacity rejection notice. */
export type ExecutionCapacityRejectedCallback = (
  rejection: ExecutionCapacityRejection,
) => boolean | void;

const RETRYABLE_REJECTION_REASONS = new Set([
  'capacity_queue_full',
  'session_input_queue_full',
  'execution_disabled_by_limit',
]);

export function classifyExecutionCapacityRejection(reason: string): ExecutionCapacityRejection {
  return { reason, retryable: RETRYABLE_REJECTION_REASONS.has(reason) };
}

export function executionCapacityRejectionNoticeKey(
  reason: string,
  opts?: { canClose?: boolean },
): ExecutionCapacityRejectionNoticeKey | undefined {
  switch (reason) {
    case 'submission_requires_reconciliation':
      return opts?.canClose === false
        ? 'worker.execution_capacity_rejected.reconciliation_required_contact_admin'
        : 'worker.execution_capacity_rejected.reconciliation_required';
    case 'capacity_queue_full':
    case 'session_input_queue_full':
      return 'worker.execution_capacity_rejected.queue_full';
    case 'execution_disabled_by_limit':
      return 'worker.execution_capacity_rejected.disabled_by_limit';
    case 'input_too_large':
      return 'worker.execution_capacity_rejected.input_too_large';
    default:
      return undefined;
  }
}

export function principalLaneTerminalRejectionNoticeKey(
  opts?: { canClose?: boolean },
): PrincipalLaneTerminalRejectionNoticeKey {
  return opts?.canClose === false
    ? 'worker.execution_capacity_rejected.principal_lane_terminal_contact_admin'
    : 'worker.execution_capacity_rejected.principal_lane_terminal';
}
