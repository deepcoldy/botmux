import type { StreamStatus } from '../types.js';

export const SESSION_WAIT_REASONS = [
  'host_memory', 'activation', 'previous_turn', 'cli_start', 'workspace',
  'repository', 'model_capacity', 'model_limit', 'tool', 'user_input',
] as const;
export type SessionWaitReason = typeof SESSION_WAIT_REASONS[number];
export interface SessionWaiting {
  reason: SessionWaitReason;
  /** First observation of this reason in this exact turn/generation. */
  sinceMs: number;
  observedAtMs: number;
  elapsedSeconds: number;
}

/** Keep the scheduler's eligibility identical to the card's contradiction gate. */
export function sessionWaitingMatchesCardStatus(
  reason: SessionWaitReason,
  status: StreamStatus,
): boolean {
  if (status === 'interrupted' || status === 'stalled') return false;
  if ((reason === 'tool' || reason === 'model_capacity') && status !== 'working') return false;
  if (reason === 'cli_start' && status !== 'starting') return false;
  if (reason === 'model_limit' && status !== 'limited') return false;
  return true;
}

/** Cross-process input: validate the evidence and derive durations ourselves. */
export function normalizeSessionWaiting(raw: unknown, nowMs?: number): SessionWaiting | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as SessionWaiting;
  if (!SESSION_WAIT_REASONS.includes(value.reason) || !Number.isFinite(value.sinceMs) || value.sinceMs < 0
    || !Number.isFinite(value.observedAtMs) || value.observedAtMs < value.sinceMs) return undefined;
  const observedAtMs = nowMs !== undefined && Number.isFinite(nowMs)
    ? Math.max(value.observedAtMs, nowMs) : value.observedAtMs;
  return { reason: value.reason, sinceMs: value.sinceMs, observedAtMs,
    elapsedSeconds: Math.floor((observedAtMs - value.sinceMs) / 1000) };
}
