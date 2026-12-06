import { afterEach, describe, expect, it } from 'vitest';
import {
  REMOTE_RUNNER_STATE_PURGED,
  REMOTE_RUNNER_WORKSPACE_UNAVAILABLE_MARKER,
  RESUME_REFUSED_HISTORY_GONE,
  isHistoryResetStart,
  isLogicalSessionOwnedElsewhere,
  isPermanentRemoteRunnerStartupFailure,
  noteRemoteRunnerStartupFailure,
  permanentStartupFailureCloseOperationId,
  recentRemoteRunnerResumeRefusal,
  recentRemoteRunnerStartupFailure,
  remoteRunnerStartFailedNotice,
  resetRemoteRunnerStartupFailuresForTest,
  workerStartFailedMessageKey,
} from '../src/core/worker-start-failure.js';

afterEach(() => {
  resetRemoteRunnerStartupFailuresForTest();
});

describe('worker start failure classification', () => {
  it('distinguishes state mismatch, retention purge, history gone, and logical session busy', () => {
    expect(workerStartFailedMessageKey('remote state does not match durable state')).toBe('worker.start_failed_state_mismatch');
    expect(workerStartFailedMessageKey(`${REMOTE_RUNNER_STATE_PURGED}: expired after retention`)).toBe('worker.start_failed_state_purged');
    expect(workerStartFailedMessageKey(`${REMOTE_RUNNER_STATE_PURGED}: ${REMOTE_RUNNER_WORKSPACE_UNAVAILABLE_MARKER}`)).toBe('worker.start_failed_history_gone');
    expect(workerStartFailedMessageKey('spawn ENOENT')).toBe('worker.start_failed');

    expect(isLogicalSessionOwnedElsewhere('logical_session_busy: lock held')).toBe(true);
    expect(isLogicalSessionOwnedElsewhere('logical remote session is already owned by another runner')).toBe(true);
    expect(isLogicalSessionOwnedElsewhere('other error')).toBe(false);

    expect(remoteRunnerStartFailedNotice('logical_session_busy: busy')).toEqual({
      key: 'worker.remote_start_failed_busy',
      code: 'REMOTE_SESSION_BUSY',
    });
    expect(remoteRunnerStartFailedNotice(`${REMOTE_RUNNER_STATE_PURGED}: ${REMOTE_RUNNER_WORKSPACE_UNAVAILABLE_MARKER}`, { chatScope: true })).toEqual({
      key: 'worker.start_failed_history_gone_chat',
      code: 'REMOTE_SESSION_HISTORY_GONE',
    });
    expect(remoteRunnerStartFailedNotice(`${REMOTE_RUNNER_STATE_PURGED}: expired`)).toEqual({
      key: 'worker.start_failed_state_purged',
      code: 'REMOTE_SESSION_STATE_PURGED',
    });
    expect(remoteRunnerStartFailedNotice('does not match durable state')).toEqual({
      key: 'worker.remote_start_failed_state_mismatch',
      code: 'REMOTE_SESSION_STATE_MISMATCH',
    });
    expect(remoteRunnerStartFailedNotice('unknown crash')).toEqual({
      key: 'worker.remote_start_failed',
      code: 'REMOTE_SESSION_START_FAILED',
    });
  });

  it('remembers recent purged/history-gone failures with TTL and builds minute-deduped close operation ids', () => {
    const now = 1_700_000_000_000;
    const reason = `${REMOTE_RUNNER_STATE_PURGED}: ${REMOTE_RUNNER_WORKSPACE_UNAVAILABLE_MARKER}`;
    expect(isPermanentRemoteRunnerStartupFailure(reason)).toBe(true);
    noteRemoteRunnerStartupFailure('sess-1', reason, now);
    expect(recentRemoteRunnerStartupFailure('sess-1', now + 1_000)).toBe(REMOTE_RUNNER_STATE_PURGED);
    expect(recentRemoteRunnerResumeRefusal('sess-1', now + 1_000)).toBe(RESUME_REFUSED_HISTORY_GONE);
    expect(recentRemoteRunnerStartupFailure('sess-1', now + 11 * 60_000)).toBeUndefined();

    const opA = permanentStartupFailureCloseOperationId('cli_app', 'sess-1', 120_000);
    const opB = permanentStartupFailureCloseOperationId('cli_app', 'sess-1', 150_000);
    const opC = permanentStartupFailureCloseOperationId('cli_app', 'sess-1', 180_000);
    expect(opA).toBe(opB);
    expect(opC).not.toBe(opA);
  });

  it('detects first-time historyReset transition only once', () => {
    expect(isHistoryResetStart({ providerState: { historyReset: true } }, undefined)).toBe(true);
    expect(isHistoryResetStart({ providerState: { historyReset: true } }, { providerState: { historyReset: true } })).toBe(false);
    expect(isHistoryResetStart({ providerState: {} }, undefined)).toBe(false);
  });
});
