import { describe, expect, it } from 'vitest';
import { isRecentlyActiveObserveSession, normalizeSessionRow } from '../src/services/session-observe.js';

const now = 1_800_000_000_000;
const capacity = { phase: 'waiting_for_capacity', pendingInputs: 1, queuedAt: now - 600_000,
  queuePosition: 4, initiator: 'private-creator', token: undefined };
const row = { sessionId: 'waiting', status: 'dormant', queued: false, lastMessageAt: now - 86_400_000,
  executionCapacity: capacity };

describe('execution capacity visibility in observe', () => {
  it('shows capacity waiting separately from legacy parked queue flags', () => {
    const result = normalizeSessionRow(row, { observedAt: now });
    expect(result.executionCapacity).toEqual({ phase: 'waiting_for_capacity', held: false,
      pendingInputs: 1, queuedAt: now - 600_000, enqueuePosition: 4 });
    expect(result.queued).toBe(false);
    expect(result.liveness).toBe('not_running');
    expect(isRecentlyActiveObserveSession(result, now - 60_000)).toBe(true);
  });

  it('retains occupied responsibility even when the main turn is idle or dormant', () => {
    for (const status of ['idle', 'dormant']) {
      const result = normalizeSessionRow({ ...row, status, executionCapacity: {
        ...capacity, phase: 'reconciliation_required', token: 'private-owner-token', reason: 'backing_process_unreconciled',
      } }, { observedAt: now });
      expect(result.executionCapacity).toMatchObject({ phase: 'reconciliation_required', held: true,
        reason: 'backing_process_unreconciled' });
      expect(result.executionCapacity).not.toHaveProperty('token');
      expect(result.executionCapacity).not.toHaveProperty('initiator');
      expect(result.executionCapacity).not.toHaveProperty('enqueuePosition');
      expect(isRecentlyActiveObserveSession(result, now - 60_000)).toBe(true);
    }
  });

  it('does not expose an old enqueue position as a current queue rank after completion', () => {
    const result = normalizeSessionRow({ ...row, executionCapacity: { ...capacity, phase: 'idle', pendingInputs: 0 } }, { observedAt: now });
    expect(result.executionCapacity).toEqual({ phase: 'idle', held: false, pendingInputs: 0 });
    expect(isRecentlyActiveObserveSession(result, now - 60_000)).toBe(false);
  });

  it('does not turn a failed probe into evidence of live capacity state', () => {
    const result = normalizeSessionRow(row, { observedAt: now, probe: { status: 'unreachable', source: 'daemon-ipc' } });
    expect(result.executionCapacity).toBeUndefined();
    expect(isRecentlyActiveObserveSession(result, now - 60_000)).toBe(false);
  });

  it('keeps closed sessions excluded from active listing', () => {
    const result = normalizeSessionRow({ ...row, status: 'closed', executionCapacity: { ...capacity, token: 'owner' } }, { observedAt: now });
    expect(isRecentlyActiveObserveSession(result, now - 60_000)).toBe(false);
  });

  it('leaves absent and malformed capacity state unknown', () => {
    for (const executionCapacity of [undefined, null, {}, { ...capacity, phase: 'invalid' },
      { ...capacity, pendingInputs: -1 }, { ...capacity, pendingInputs: 1.5 }]) {
      expect(normalizeSessionRow({ ...row, executionCapacity }, { observedAt: now }).executionCapacity).toBeUndefined();
    }
  });
});
