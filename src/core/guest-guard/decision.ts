/** What the guest guard does with one tool call. */
export type GuestGuardAction = 'allow' | 'ask' | 'deny';

/** Why a call is not simply let through. Codes are stable wire values: the hook
 * sends them to the daemon, which words them for the owner and the model. */
export const GUEST_GUARD_REASONS = [
  'write_file',
  'write_outside_workspace',
  'command',
  'unreadable_command',
  'destructive_command',
  'sensitive_path',
  'environment',
  'network',
  'external_tool',
  'other_chat',
  'botmux_control',
  'protected_state',
  'delegation',
] as const;
export type GuestGuardReason = typeof GUEST_GUARD_REASONS[number];

export interface GuestGuardDecision {
  action: GuestGuardAction;
  /** `high` is always confirmed one call at a time. */
  risk?: 'normal' | 'high';
  reason?: GuestGuardReason;
  /** The path, host or program the reason is about. */
  subject?: string;
  /** Names a narrow family of similar calls (e.g. edits inside the workspace)
   * the owner may allow until the current turn ends. Absent = this call only. */
  scope?: string;
}

export const ALLOW: GuestGuardDecision = Object.freeze({ action: 'allow' });

export function ask(reason: GuestGuardReason, extra: Omit<GuestGuardDecision, 'action' | 'reason'> = {}): GuestGuardDecision {
  return { action: 'ask', risk: 'normal', reason, ...extra };
}

export function askHigh(reason: GuestGuardReason, subject?: string): GuestGuardDecision {
  return { action: 'ask', risk: 'high', reason, ...(subject ? { subject } : {}) };
}

export function deny(reason: GuestGuardReason, subject?: string): GuestGuardDecision {
  return { action: 'deny', reason, ...(subject ? { subject } : {}) };
}

function rank(decision: GuestGuardDecision): number {
  if (decision.action === 'deny') return 3;
  if (decision.action === 'ask') return decision.risk === 'high' ? 2 : 1;
  return 0;
}

/** The strictest decision wins. Several approvable parts keep a turn scope only
 * when they all name the same one. */
export function strictest(decisions: readonly GuestGuardDecision[]): GuestGuardDecision {
  let result = ALLOW;
  for (const decision of decisions) {
    if (rank(decision) > rank(result)) result = decision;
    else if (rank(decision) === 1 && rank(result) === 1 && decision.scope !== result.scope) {
      const { scope: _dropped, ...rest } = result;
      result = rest;
    }
  }
  return result;
}
