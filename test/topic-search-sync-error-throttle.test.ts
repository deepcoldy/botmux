import { describe, expect, it, vi } from 'vitest';
import { computeFailureBackoffMs } from '../src/services/topic-search/indexer-scheduler.js';
import {
  DEFAULT_SYNC_ERROR_LOG_INTERVAL_MS,
  SyncErrorLogThrottle,
  TOPIC_INDEX_SYNC_FAILED_PREFIX,
  createTopicIndexSyncLogHandlers,
  formatSyncErrorMessage,
  formatThrottledSyncErrorDetail,
} from '../src/services/topic-search/sync-error-throttle.js';

describe('SyncErrorLogThrottle', () => {
  it('emits immediately on the first error and suppresses identical repeats within the 60s window', () => {
    let clock = 1_000;
    const throttle = new SyncErrorLogThrottle({ now: () => clock });
    const err = new Error('unable to open database file');

    expect(throttle.record(err)).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 0,
    });

    clock += 2_000;
    expect(throttle.record(err)).toEqual({
      emit: false,
      message: 'unable to open database file',
      suppressed: 1,
    });

    clock += 28_000;
    expect(throttle.record(err)).toEqual({
      emit: false,
      message: 'unable to open database file',
      suppressed: 2,
    });

    clock += 29_999; // 59,999ms elapsed since emit
    expect(throttle.record(err)).toEqual({
      emit: false,
      message: 'unable to open database file',
      suppressed: 3,
    });

    clock += 1; // exactly 60,000ms elapsed
    const decision = throttle.record(err);
    expect(decision).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 3,
    });
    expect(formatThrottledSyncErrorDetail(decision)).toBe(
      'unable to open database file (suppressed 3 repeats)',
    );

    // Next emit after another full interval with no intermediate repeats carries suppressed: 0.
    clock += DEFAULT_SYNC_ERROR_LOG_INTERVAL_MS;
    const next = throttle.record(err);
    expect(next).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 0,
    });
    expect(formatThrottledSyncErrorDetail(next)).toBe('unable to open database file');
  });

  it('emits immediately when the error message changes and resets the suppression count', () => {
    let clock = 10_000;
    const throttle = new SyncErrorLogThrottle({ now: () => clock });

    expect(throttle.record(new Error('unable to open database file'))).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 0,
    });

    clock += 5_000;
    expect(throttle.record(new Error('unable to open database file')).emit).toBe(false);

    clock += 5_000;
    expect(throttle.record(new Error('database is locked'))).toEqual({
      emit: true,
      message: 'database is locked',
      suppressed: 0,
    });

    // Returning to the earlier message also emits immediately because signature changed.
    clock += 5_000;
    expect(throttle.record(new Error('unable to open database file'))).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 0,
    });
  });

  it('resets state on recovery so a subsequent identical error emits immediately', () => {
    let clock = 0;
    const throttle = new SyncErrorLogThrottle({ now: () => clock });

    expect(throttle.recordSuccess()).toBeNull();

    throttle.record(new Error('SQLITE_CANTOPEN'));
    clock += 2_000;
    throttle.record(new Error('SQLITE_CANTOPEN'));
    clock += 4_000;
    throttle.record(new Error('SQLITE_CANTOPEN'));

    expect(throttle.recordSuccess()).toEqual({
      message: 'SQLITE_CANTOPEN',
      totalFailures: 3,
      suppressedRepeats: 2,
    });
    expect(throttle.recordSuccess()).toBeNull();

    clock += 1_000;
    expect(throttle.record(new Error('SQLITE_CANTOPEN'))).toEqual({
      emit: true,
      message: 'SQLITE_CANTOPEN',
      suppressed: 0,
    });
  });

  it('keeps the episode suppression total after a window summary so recovery still logs', () => {
    let clock = 0;
    const throttle = new SyncErrorLogThrottle({ now: () => clock });
    const err = new Error('unable to open database file');

    throttle.record(err); // t=0 emit
    clock += 2_000; throttle.record(err); // suppressed #1
    clock += 4_000; throttle.record(err); // suppressed #2
    clock += 56_000; throttle.record(err); // t=62 window summary resets the since-emit counter
    clock += 60_000; throttle.record(err); // t=122: one attempt per capped window, no new folds

    const summary = throttle.recordSuccess();
    expect(summary).toEqual({
      message: 'unable to open database file',
      totalFailures: 5,
      suppressedRepeats: 2,
    });
  });

  it('emits one recovery info line after a long outage even when a window summary was emitted', () => {
    let clock = 0;
    const errorSink = vi.fn();
    const infoSink = vi.fn();
    const handlers = createTopicIndexSyncLogHandlers(
      { error: errorSink, info: infoSink },
      { now: () => clock, intervalMs: 60_000 },
    );
    const err = new Error('unable to open database file');

    handlers.onError(err);
    clock += 2_000; handlers.onError(err);
    clock += 4_000; handlers.onError(err);
    clock += 56_000; handlers.onError(err); // window summary
    clock += 60_000; handlers.onError(err);
    expect(errorSink).toHaveBeenCalledTimes(3);

    clock += 1_000;
    handlers.onSuccess();
    expect(infoSink).toHaveBeenCalledTimes(1);
    expect(infoSink).toHaveBeenLastCalledWith(
      '[topic-index] sync recovered after 5 failures (suppressed 2 repeats)',
    );
  });

  it('resets the window and emits immediately when the wall clock moves backwards', () => {
    let clock = 100_000;
    const throttle = new SyncErrorLogThrottle({ now: () => clock });

    expect(throttle.record('unable to open database file')).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 0,
    });

    clock = 105_000;
    expect(throttle.record('unable to open database file').emit).toBe(false);

    // Wall clock steps backwards before lastEmitAt (100_000).
    clock = 50_000;
    expect(throttle.record('unable to open database file')).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 0,
    });

    // Normal throttling resumes from the new anchor (50_000).
    clock = 70_000;
    expect(throttle.record('unable to open database file')).toEqual({
      emit: false,
      message: 'unable to open database file',
      suppressed: 1,
    });
    clock = 110_000;
    expect(throttle.record('unable to open database file')).toEqual({
      emit: true,
      message: 'unable to open database file',
      suppressed: 1,
    });
  });

  it('normalizes non-Error values and empty-message Error instances', () => {
    expect(formatSyncErrorMessage(new Error('disk full'))).toBe('disk full');
    expect(formatSyncErrorMessage(new Error(''))).toBe('Error');
    expect(formatSyncErrorMessage('raw string error')).toBe('raw string error');
    expect(formatSyncErrorMessage(42)).toBe('42');
  });

  it('wires throttled error and recovery info logs through createTopicIndexSyncLogHandlers', () => {
    let clock = 0;
    const errorSink = vi.fn();
    const infoSink = vi.fn();
    const handlers = createTopicIndexSyncLogHandlers(
      { error: errorSink, info: infoSink },
      { now: () => clock, intervalMs: 60_000 },
    );

    // Initial success with no prior errors logs nothing.
    handlers.onSuccess();
    expect(infoSink).not.toHaveBeenCalled();

    // First failure emits immediately.
    handlers.onError(new Error('unable to open database file'));
    expect(errorSink).toHaveBeenCalledTimes(1);
    expect(errorSink).toHaveBeenLastCalledWith(
      TOPIC_INDEX_SYNC_FAILED_PREFIX,
      'unable to open database file',
    );

    // Immediate recovery after single un-suppressed error logs no recovery noise.
    handlers.onSuccess();
    expect(infoSink).not.toHaveBeenCalled();

    // Repeated failures within 60s are folded; recovery logs summary to info.
    clock += 1_000;
    handlers.onError(new Error('unable to open database file'));
    clock += 2_000;
    handlers.onError(new Error('unable to open database file'));
    clock += 4_000;
    handlers.onError(new Error('unable to open database file'));
    expect(errorSink).toHaveBeenCalledTimes(2);

    clock += 8_000;
    handlers.onSuccess();
    expect(infoSink).toHaveBeenCalledTimes(1);
    expect(infoSink).toHaveBeenLastCalledWith(
      '[topic-index] sync recovered after 3 failures (suppressed 2 repeats)',
    );
  });
});

describe('computeFailureBackoffMs', () => {
  it('computes 2s -> 4s -> 8s -> 16s -> 32s -> 60s capped exponential delays', () => {
    expect(computeFailureBackoffMs(0)).toBe(0);
    expect(computeFailureBackoffMs(-1)).toBe(0);
    expect(computeFailureBackoffMs(1)).toBe(2_000);
    expect(computeFailureBackoffMs(2)).toBe(4_000);
    expect(computeFailureBackoffMs(3)).toBe(8_000);
    expect(computeFailureBackoffMs(4)).toBe(16_000);
    expect(computeFailureBackoffMs(5)).toBe(32_000);
    expect(computeFailureBackoffMs(6)).toBe(60_000);
    expect(computeFailureBackoffMs(7)).toBe(60_000);
    expect(computeFailureBackoffMs(1_000)).toBe(60_000);
  });

  it('respects custom base and max limits and sanitizes invalid values', () => {
    expect(computeFailureBackoffMs(1, 5_000, 15_000)).toBe(5_000);
    expect(computeFailureBackoffMs(2, 5_000, 15_000)).toBe(10_000);
    expect(computeFailureBackoffMs(3, 5_000, 15_000)).toBe(15_000);
    expect(computeFailureBackoffMs(2, Number.NaN, -1)).toBe(4_000);
  });
});
