import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import {
  createIndexerScheduler,
  type IndexerSchedulerOptions,
} from '../src/services/topic-search/indexer-scheduler.js';
import {
  TOPIC_INDEX_SYNC_FAILED_PREFIX,
  createTopicIndexSyncLogHandlers,
} from '../src/services/topic-search/sync-error-throttle.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
function fixture(
  sync = vi.fn<IndexerSchedulerOptions['sync']>().mockResolvedValue(undefined),
  overrides: Partial<Pick<IndexerSchedulerOptions, 'now' | 'backoffBaseMs' | 'backoffMaxMs' | 'onError' | 'onSuccess'>> = {},
) {
  const changes = new Map<string,(name?: string) => void>();
  const failures = new Map<string,() => void>();
  const closed = new Set<string>();
  const watchCalls: string[] = [];
  const available = new Set(['','queues','turn-sends','group-context','output-delivery-journals','session-stores']);
  const errors = vi.fn();
  const successes = vi.fn();
  const parent = { pid: 42 };
  const parentLost = vi.fn();
  const scheduler = createIndexerScheduler({
    clock: { setTimeout: (callback,delay) => setTimeout(callback,delay),clearTimeout: timer => clearTimeout(timer) },
    watch(path,changed,failed) {
      if (!available.has(path)) return undefined;
      watchCalls.push(path);
      changes.set(path,changed); failures.set(path,failed);
      return { close: () => { closed.add(path); changes.delete(path); failures.delete(path); } };
    },
    listDirectories(path) {
      if (path !== 'session-stores') return [];
      const prefix = 'session-stores/';
      return [...available].filter(directory => directory.startsWith(prefix)).map(directory => directory.slice(prefix.length));
    },
    sync,
    onError: overrides.onError ?? errors,
    onSuccess: overrides.onSuccess ?? successes,
    now: overrides.now,
    backoffBaseMs: overrides.backoffBaseMs,
    backoffMaxMs: overrides.backoffMaxMs,
    parentPid: 42,
    readParentPid: () => parent.pid,
    onParentLost: parentLost,
  });
  return { scheduler,sync,changes,failures,closed,watchCalls,available,errors,successes,parent,parentLost };
}

describe('topic indexer scheduling', () => {
  it('exits before starting another synchronization after its parent disappears', async () => {
    const f = fixture(); f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    f.parent.pid = 1; f.changes.get('queues')?.('om_after_parent.jsonl');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.parentLost).toHaveBeenCalledTimes(1); expect(f.sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.sync).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    await f.scheduler.stop();
  });
  it('starts with a full check and throttles continuous writes without indefinitely delaying synchronization', async () => {
    const f = fixture(); f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    expect(f.sync.mock.calls[0][0].paths).toBeUndefined();
    for (let i=0;i<6;i++) { f.changes.get('queues')?.('om_root.jsonl'); await vi.advanceTimersByTimeAsync(1000); }
    expect(f.sync.mock.calls.filter(call => call[0].paths?.includes('queues/om_root.jsonl')).length).toBeGreaterThanOrEqual(3);
    await f.scheduler.stop();
  });
  it('throttles pending changes after an active synchronization finishes', async () => {
    let release: (() => void) | undefined;
    const sync = vi.fn<IndexerSchedulerOptions['sync']>().mockResolvedValue(undefined)
      .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const f = fixture(sync); f.scheduler.start();
    f.changes.get('output-delivery-journals')?.('cli_app.db-wal');
    expect(sync).toHaveBeenCalledTimes(1);
    release?.(); await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999); expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[1][0].paths).toEqual(['output-delivery-journals/cli_app.db']);
    await f.scheduler.stop();
  });
  it('checks all sources after a missed event and attaches directories that appear later', async () => {
    const f = fixture(); f.available.delete('group-context');
    f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    expect(f.changes.has('group-context')).toBe(false);
    f.available.add('group-context'); f.changes.get('')?.('group-context');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.changes.has('group-context')).toBe(true);
    await vi.advanceTimersByTimeAsync(58_000);
    expect(f.sync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.sync.mock.calls.at(-1)?.[0].paths).toBeUndefined();
    expect(f.sync).toHaveBeenCalledTimes(3);
    await f.scheduler.stop();
  });
  it('ignores unrelated root events and temporary filenames, but checks all sources without a filename', async () => {
    const f = fixture(); f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    f.changes.get('')?.('botmux-feedback.sqlite-wal');
    f.changes.get('')?.();
    f.changes.get('queues')?.('temporary.tmp');
    f.changes.get('queues')?.('');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.sync).toHaveBeenCalledTimes(1);
    f.changes.get('queues')?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.sync).toHaveBeenCalledTimes(2);
    expect(f.sync.mock.calls[1][0].paths).toBeUndefined();
    await f.scheduler.stop();
  });
  it('reports a failed synchronization and recovers on a later change or fallback', async () => {
    const sync = vi.fn<IndexerSchedulerOptions['sync']>().mockResolvedValue(undefined).mockRejectedValueOnce(new Error('broken source'));
    const f = fixture(sync); f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    expect(f.errors).toHaveBeenCalledTimes(1);
    f.failures.get('queues')?.(); await vi.advanceTimersByTimeAsync(2000);
    expect(sync).toHaveBeenCalledTimes(2);
    await f.scheduler.stop();
  });
  it('closes a deleted app store watch and reattaches when the same directory is recreated', async () => {
    const f = fixture();
    const directory = 'session-stores/app_removed';
    f.available.add(directory);
    f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    expect(f.changes.has(directory)).toBe(true);

    f.available.delete(directory);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.closed.has(directory)).toBe(true);
    expect(f.changes.has(directory)).toBe(false);

    f.closed.delete(directory);
    f.available.add(directory);
    f.changes.get('session-stores')?.('app_removed');
    expect(f.changes.has(directory)).toBe(true);
    expect(f.closed.has(directory)).toBe(false);
    await f.scheduler.stop();
  });
  it('rebinds an app store watch when deletion and same-name recreation arrive together', async () => {
    const f = fixture();
    const directory = 'session-stores/app_same';
    f.available.add(directory);
    f.scheduler.start(); await vi.advanceTimersByTimeAsync(0);
    const oldCallback = f.changes.get(directory);
    expect(oldCallback).toBeDefined();

    f.available.delete(directory);
    f.available.add(directory);
    f.changes.get('session-stores')?.('app_same');
    expect(f.closed.has(directory)).toBe(true);
    expect(f.watchCalls.filter(path => path === directory)).toHaveLength(2);
    expect(f.changes.get(directory)).not.toBe(oldCallback);

    await vi.advanceTimersByTimeAsync(2000);
    f.changes.get(directory)?.('sessions.db');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.sync.mock.calls.at(-1)?.[0].paths).toEqual([`${directory}/sessions.db`]);
    await f.scheduler.stop();
  });
  it('stops watches and timers, asks the current page to stop, and starts no more work after shutdown', async () => {
    let release: (() => void) | undefined;
    const sync = vi.fn<IndexerSchedulerOptions['sync']>().mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const f = fixture(sync); f.scheduler.start();
    const current = sync.mock.calls[0][0]; expect(current.shouldStop()).toBe(false);
    const stopped = f.scheduler.stop(); expect(current.shouldStop()).toBe(true);
    f.changes.get('queues')?.('om_late.jsonl'); release?.(); await stopped;
    expect(f.successes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sync).toHaveBeenCalledTimes(1); expect(f.closed).toEqual(f.available);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('topic indexer failure backoff', () => {
  it('applies exponential backoff (2s -> 4s -> 8s -> 16s -> 32s -> 60s cap) across consecutive sync failures', async () => {
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValue(new Error('unable to open database file'));
    const f = fixture(sync);
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);

    const expectedDelays = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const delay = expectedDelays[i];
      const callsBefore = sync.mock.calls.length;
      f.changes.get('queues')?.(`om_fail_${i}.jsonl`);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sync).toHaveBeenCalledTimes(callsBefore);
      await vi.advanceTimersByTimeAsync(1);
      expect(sync).toHaveBeenCalledTimes(callsBefore + 1);
    }

    expect(f.errors).toHaveBeenCalledTimes(1 + expectedDelays.length);
    await f.scheduler.stop();
  });

  it('coalesces fs changes during backoff without penetrating the cooldown window', async () => {
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockResolvedValue(undefined);
    const f = fixture(sync);
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0); // fail #1 -> 2s backoff
    expect(sync).toHaveBeenCalledTimes(1);

    f.changes.get('queues')?.('om_1.jsonl');
    await vi.advanceTimersByTimeAsync(2_000); // fail #2 -> 4s backoff
    expect(sync).toHaveBeenCalledTimes(2);

    f.changes.get('queues')?.('om_2.jsonl');
    await vi.advanceTimersByTimeAsync(4_000); // fail #3 -> 8s backoff
    expect(sync).toHaveBeenCalledTimes(3);

    // Emit multiple changes across the 8s cooldown window.
    await vi.advanceTimersByTimeAsync(1_000);
    f.changes.get('queues')?.('om_a.jsonl');
    await vi.advanceTimersByTimeAsync(2_000);
    f.changes.get('queues')?.('om_b.jsonl');
    await vi.advanceTimersByTimeAsync(2_000);
    f.changes.get('queues')?.('om_c.jsonl');

    // 7,999ms after fail #3: still within backoff window, must not fire early.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(sync).toHaveBeenCalledTimes(3);

    // Exactly 8,000ms after fail #3: fires once with all merged paths.
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(4);
    expect(sync.mock.calls[3][0].paths).toEqual([
      'queues/om_a.jsonl',
      'queues/om_b.jsonl',
      'queues/om_c.jsonl',
    ]);
    await f.scheduler.stop();
  });

  it('preserves periodic full-check tick without penetrating an active backoff window', async () => {
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockResolvedValue(undefined);
    // Custom 40s base -> fail #1 = 40s, fail #2 = 80s (crosses the 60s full-check tick).
    const f = fixture(sync, { backoffBaseMs: 40_000, backoffMaxMs: 80_000 });
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0); // t=0: fail #1 -> backoffUntil = 40s
    expect(sync).toHaveBeenCalledTimes(1);

    f.changes.get('queues')?.('om_tick.jsonl');
    await vi.advanceTimersByTimeAsync(40_000); // t=40s: fail #2 -> backoffUntil = 120s
    expect(sync).toHaveBeenCalledTimes(2);

    // t=60s: periodic full-check tick fires while backoffUntil is t=120s.
    // Even after tick + 2s normal throttle (t=62s) and up to t=119.999s, sync must wait.
    await vi.advanceTimersByTimeAsync(79_999);
    expect(sync).toHaveBeenCalledTimes(2);

    // t=120s: backoff expires and executes the merged full check (paths === undefined).
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(sync.mock.calls[2][0].paths).toBeUndefined();
    await f.scheduler.stop();
  });

  it('resets backoff immediately on sync success and restores 2s normal throttling', async () => {
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValueOnce(new Error('locked')) // fail #1 (2s)
      .mockRejectedValueOnce(new Error('locked')) // fail #2 (4s)
      .mockRejectedValueOnce(new Error('locked')) // fail #3 (8s)
      .mockRejectedValueOnce(new Error('locked')) // fail #4 (16s)
      .mockResolvedValueOnce(undefined)           // sync #5 succeeds -> resets backoff
      .mockRejectedValueOnce(new Error('locked')) // sync #6 fails -> restarts at 2s (not 32s)
      .mockResolvedValue(undefined);
    const f = fixture(sync);
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);

    for (const delay of [2_000, 4_000, 8_000, 16_000]) {
      const callsBefore = sync.mock.calls.length;
      f.changes.get('queues')?.('om_retry.jsonl');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sync).toHaveBeenCalledTimes(callsBefore);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(sync).toHaveBeenCalledTimes(5);
    expect(f.successes).toHaveBeenCalledTimes(1);

    // Backoff cleared: next change syncs after normal 2s throttle.
    f.changes.get('queues')?.('om_after_recover.jsonl');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sync).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(6);

    // sync #6 failed after recovery, so backoff restarts from 2s rather than 32s.
    f.changes.get('queues')?.('om_fresh_fail.jsonl');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sync).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(7);
    expect(f.successes).toHaveBeenCalledTimes(2);
    await f.scheduler.stop();
  });

  it('clears pending backoff timers on stop() without leaking handles', async () => {
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValue(new Error('unable to open database file'));
    const f = fixture(sync);
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0); // fail #1 -> 2s
    f.changes.get('queues')?.('om_1.jsonl');
    await vi.advanceTimersByTimeAsync(2_000); // fail #2 -> 4s
    f.changes.get('queues')?.('om_2.jsonl');
    await vi.advanceTimersByTimeAsync(4_000); // fail #3 -> 8s

    // Arm an 8s backoff timer then stop immediately.
    f.changes.get('queues')?.('om_pending.jsonl');
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await f.scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it('re-anchors backoff cleanly when wall clock jumps backwards', async () => {
    let wallClock = 1_000_000;
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockResolvedValue(undefined);
    const f = fixture(sync, { now: () => wallClock });
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0); // fail #1 -> 2s

    f.changes.get('queues')?.('om_1.jsonl');
    wallClock += 2_000;
    await vi.advanceTimersByTimeAsync(2_000); // fail #2 -> 4s (lastFailureAt = 1_002_000)
    expect(sync).toHaveBeenCalledTimes(2);

    // Wall clock jumps backwards by 10 hours.
    wallClock -= 36_000_000;
    f.changes.get('queues')?.('om_after_jump.jsonl');

    // Must still retry after the 4s backoff window instead of sleeping 10 hours.
    await vi.advanceTimersByTimeAsync(3_999);
    expect(sync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(3);
    await f.scheduler.stop();
  });

  it('does not report recovery when a retry stops at a shutdown checkpoint', async () => {
    const info = vi.fn();
    const error = vi.fn();
    const handlers = createTopicIndexSyncLogHandlers({ error, info });
    let release!: () => void;
    const checkpoint = new Promise<void>(resolve => { release = resolve; });
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockRejectedValueOnce(new Error('unable to open database file'))
      .mockImplementationOnce(async ({ shouldStop }) => {
        await checkpoint;
        return { stopped: shouldStop() };
      });
    const f = fixture(sync, handlers);
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(error).toHaveBeenCalledOnce();
    f.changes.get('queues')?.('om_retry.jsonl');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sync).toHaveBeenCalledTimes(2);
    f.changes.get('queues')?.('om_retry_again.jsonl');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledOnce(); // second failure was suppressed
    const stopped = f.scheduler.stop();
    release();
    await stopped;
    expect(info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('throttles repeated sync failure logs end-to-end when wired with createTopicIndexSyncLogHandlers', async () => {
    const errorSink = vi.fn();
    const infoSink = vi.fn();
    const handlers = createTopicIndexSyncLogHandlers(
      { error: errorSink, info: infoSink },
      { now: () => Date.now(), intervalMs: 60_000 },
    );
    const sync = vi.fn<IndexerSchedulerOptions['sync']>()
      .mockRejectedValueOnce(new Error('unable to open database file')) // t=0s  (emit)
      .mockRejectedValueOnce(new Error('unable to open database file')) // t=2s  (suppressed #1)
      .mockRejectedValueOnce(new Error('unable to open database file')) // t=6s  (suppressed #2)
      .mockRejectedValueOnce(new Error('unable to open database file')) // t=14s (suppressed #3)
      .mockRejectedValueOnce(new Error('unable to open database file')) // t=30s (suppressed #4)
      .mockRejectedValueOnce(new Error('unable to open database file')) // t=62s (emit w/ suppressed 4)
      .mockResolvedValue(undefined);                                    // t=122s (recover)

    const f = fixture(sync, {
      onError: handlers.onError,
      onSuccess: handlers.onSuccess,
    });
    f.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);

    // Simulate continuous fs writes every 1s for 62s.
    for (let sec = 0; sec < 62; sec += 1) {
      f.changes.get('queues')?.('om_churn.jsonl');
      await vi.advanceTimersByTimeAsync(1_000);
    }

    // 6 total sync attempts during 62s (instead of 32 without backoff),
    // and only 2 error log lines (instead of 32 without log throttling).
    expect(sync).toHaveBeenCalledTimes(6);
    expect(errorSink).toHaveBeenCalledTimes(2);
    expect(errorSink).toHaveBeenNthCalledWith(
      1,
      TOPIC_INDEX_SYNC_FAILED_PREFIX,
      'unable to open database file',
    );
    expect(errorSink).toHaveBeenNthCalledWith(
      2,
      TOPIC_INDEX_SYNC_FAILED_PREFIX,
      'unable to open database file (suppressed 4 repeats)',
    );

    // Advance 60s to reach next retry (which succeeds).
    f.changes.get('queues')?.('om_churn.jsonl');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync).toHaveBeenCalledTimes(7);

    // After recovery, a fresh identical error emits immediately again.
    sync.mockRejectedValueOnce(new Error('unable to open database file'));
    f.changes.get('queues')?.('om_after_recover.jsonl');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(errorSink).toHaveBeenCalledTimes(3);
    expect(errorSink).toHaveBeenNthCalledWith(
      3,
      TOPIC_INDEX_SYNC_FAILED_PREFIX,
      'unable to open database file',
    );
    await f.scheduler.stop();
  });
});
