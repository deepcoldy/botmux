import type { StreamStatus } from '../types.js';

export const SESSION_WAIT_REASONS = [
  'host_memory', 'activation', 'previous_turn', 'cli_start', 'workspace',
  'repository', 'model_capacity', 'model_limit', 'tool', 'user_input', 'cli_input',
] as const;
export type SessionWaitReason = typeof SESSION_WAIT_REASONS[number];

/** Actual per-write transport evidence reported after a type-ahead write finishes.
 * `adapter-write` includes PTY/tmux/HC and framed adapter writes; `runner` and
 * `rpc` additionally report whether that exact accepted write steered the active
 * turn. This is deliberately separate from the pre-write `type_ahead_queued`
 * prompt-context observation. */
export type TypeAheadDeliveryReceipt =
  | { channel: 'adapter-write' }
  | { channel: 'runner' | 'rpc'; steer: boolean };

/**
 * Precise delivery projection for a `previous_turn` wait.
 *
 * - `pending`: the target turn has no `type_ahead_delivered` receipt yet; the
 *   pre-write queue observation alone must never count as CLI delivery.
 * - `steer`: the completed write used an active-turn steer/merge path, or an
 *   adapter-write CLI with a verified steer-aware live input pipeline.
 * - `queued`: the completed write entered a serial runner/RPC turn or the
 *   adapter CLI's own per-turn queue.
 *
 * The field is optional on the wire so older daemons / snapshots that only
 * carry `reason: 'previous_turn'` keep rendering the generic copy.
 */
export const WAIT_DISPATCH_STATES = ['pending', 'steer', 'queued'] as const;
export type WaitDispatchState = typeof WAIT_DISPATCH_STATES[number];

export interface WaitDispatchProjection {
  state: WaitDispatchState;
  /** CLI id resolved by the daemon at observation time; renderers map it to a display name. */
  cliId?: string;
}

export interface SessionWaiting {
  reason: SessionWaitReason;
  /** First observation of this reason in this exact turn/generation. */
  sinceMs: number;
  observedAtMs: number;
  elapsedSeconds: number;
  /** Only present for `reason === 'previous_turn'`; see {@link WaitDispatchProjection}. */
  dispatch?: WaitDispatchProjection;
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

function normalizeWaitDispatch(raw: unknown): WaitDispatchProjection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.state !== 'string'
    || !WAIT_DISPATCH_STATES.includes(value.state as WaitDispatchState)) {
    return undefined;
  }
  const dispatch: WaitDispatchProjection = { state: value.state as WaitDispatchState };
  if (typeof value.cliId === 'string' && value.cliId.length > 0) dispatch.cliId = value.cliId;
  return dispatch;
}

/** Cross-process input: validate the evidence and derive durations ourselves. */
export function normalizeSessionWaiting(raw: unknown, nowMs?: number): SessionWaiting | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as SessionWaiting;
  if (!SESSION_WAIT_REASONS.includes(value.reason) || !Number.isFinite(value.sinceMs) || value.sinceMs < 0
    || !Number.isFinite(value.observedAtMs) || value.observedAtMs < value.sinceMs) return undefined;
  const observedAtMs = nowMs !== undefined && Number.isFinite(nowMs)
    ? Math.max(value.observedAtMs, nowMs) : value.observedAtMs;
  const normalized: SessionWaiting = { reason: value.reason, sinceMs: value.sinceMs, observedAtMs,
    elapsedSeconds: Math.floor((observedAtMs - value.sinceMs) / 1000) };
  // A malformed optional projection must never invalidate the whole wait fact;
  // consumers fall back to the generic previous_turn copy.
  const dispatch = normalizeWaitDispatch((value as { dispatch?: unknown }).dispatch);
  if (dispatch) normalized.dispatch = dispatch;
  return normalized;
}
