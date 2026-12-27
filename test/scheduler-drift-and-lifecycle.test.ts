import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import type { DurableScheduleGate } from '../src/services/durable-schedule-coordinator.js';
import type { ScheduledTask } from '../src/types.js';

const APP_ID = 'cli_scheduler_drift_lifecycle';
const START_ISO = '2026-07-01T10:00:00.000Z';
const START_MS = Date.parse(START_ISO);
const MIN_MS = 60_000;

let tempDir: string;
const previousDataDir = config.session.dataDir;

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-1',
    name: 'every-1m-check',
    schedule: 'every 1m',
    parsed: { kind: 'interval', minutes: 1, display: 'every 1m' },
    prompt: 'check status',
    workingDir: tempDir,
    chatId: 'oc_chat',
    larkAppId: APP_ID,
    enabled: true,
    createdAt: START_ISO,
    nextRunAt: new Date(START_MS + MIN_MS).toISOString(),
    owner: { kind: 'ownerless' },
    ...overrides,
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START_ISO));
  tempDir = mkdtempSync(join(tmpdir(), 'scheduler-drift-lifecycle-'));
  config.session.dataDir = join(tempDir, 'data');
  scheduleStore.__resetScheduleStoreForTest();
  scheduleStore.setScheduleScope(APP_ID);
  scheduler.setScheduleAuthorityStore(null);
  scheduler.setDurableScheduleGate(null);
  scheduler.setOwnerFilter(APP_ID, true);
  scheduler.setExecuteCallback(async () => undefined);
});

afterEach(() => {
  scheduler.stopScheduler();
  scheduler.setDurableScheduleGate(null);
  scheduler.setScheduleAuthorityStore(null);
  scheduler.setExecuteCallback(async () => undefined);
  scheduleStore.__resetScheduleStoreForTest();
  config.session.dataDir = previousDataDir;
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('advanceIntervalNextRun (grid-anchored interval progression)', () => {
  it('advances by one period when fired on time or late within one period', () => {
    expect(scheduler.advanceIntervalNextRun(START_MS, START_MS, MIN_MS)).toBe(START_MS + MIN_MS);
    expect(scheduler.advanceIntervalNextRun(START_MS, START_MS + 15_000, MIN_MS)).toBe(START_MS + MIN_MS);
    expect(scheduler.advanceIntervalNextRun(START_MS, START_MS + 59_999, MIN_MS)).toBe(START_MS + MIN_MS);
  });

  it('skips directly to the next future grid slot across multiple elapsed periods without catch-up storm', () => {
    expect(scheduler.advanceIntervalNextRun(START_MS, START_MS + MIN_MS, MIN_MS)).toBe(START_MS + 2 * MIN_MS);
    expect(scheduler.advanceIntervalNextRun(START_MS, START_MS + 75_000, MIN_MS)).toBe(START_MS + 2 * MIN_MS);
    expect(scheduler.advanceIntervalNextRun(START_MS, START_MS + 5 * MIN_MS + 25_000, MIN_MS)).toBe(
      START_MS + 6 * MIN_MS,
    );
  });

  it('keeps moving forward on the planned grid even if wall clock steps slightly backward', () => {
    expect(scheduler.advanceIntervalNextRun(START_MS + MIN_MS, START_MS + MIN_MS - 5_000, MIN_MS)).toBe(
      START_MS + 2 * MIN_MS,
    );
  });

  it('handles non-finite inputs defensively', () => {
    expect(scheduler.advanceIntervalNextRun(Number.NaN, START_MS, MIN_MS)).toBe(START_MS + MIN_MS);
    expect(Number.isNaN(scheduler.advanceIntervalNextRun(START_MS, START_MS, 0))).toBe(true);
    expect(Number.isNaN(scheduler.advanceIntervalNextRun(START_MS, START_MS, -MIN_MS))).toBe(true);
    expect(Number.isNaN(scheduler.advanceIntervalNextRun(START_MS, Number.NaN, MIN_MS))).toBe(true);
  });
});

describe('computeNextRun corrupted lastRunAt recovery', () => {
  it('falls back to nowMs instead of returning null when lastRunAt is invalid or corrupted', () => {
    const parsed = { kind: 'interval' as const, minutes: 15, display: 'every 15m' };
    expect(scheduler.computeNextRun(parsed, 'corrupted-not-a-timestamp')).toBe(
      new Date(START_MS + 15 * MIN_MS).toISOString(),
    );
    expect(scheduler.computeNextRun(parsed, '2026-99-99T99:99:99Z')).toBe(
      new Date(START_MS + 15 * MIN_MS).toISOString(),
    );
  });

  it('preserves backward-compatible lastRunAt + periodMs semantics for valid timestamps', () => {
    const parsed = { kind: 'interval' as const, minutes: 30, display: 'every 30m' };
    expect(scheduler.computeNextRun(parsed, '2026-07-01T09:00:00.000Z')).toBe('2026-07-01T09:30:00.000Z');
  });

  it('still rejects zero, negative, or overflowing interval minutes', () => {
    expect(scheduler.computeNextRun({ kind: 'interval', minutes: 0, display: 'every 0m' })).toBeNull();
    expect(scheduler.computeNextRun({ kind: 'interval', minutes: -5, display: 'every -5m' })).toBeNull();
    expect(scheduler.computeNextRun({ kind: 'interval', minutes: 143_999_998_560, display: 'overflow' })).toBeNull();
  });
});

describe('interval scheduling drift elimination and recovery in tick()', () => {
  it('eliminates cumulative drift for every-1m tasks under repeated 15s polling lag', async () => {
    const task = makeTask();
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);
    const firedAt: string[] = [];
    scheduler.setExecuteCallback(async (_task, ctx) => {
      firedAt.push(ctx.startedAt);
    });

    for (let cycle = 1; cycle <= 5; cycle += 1) {
      const pollTime = START_MS + cycle * MIN_MS + 15_000;
      vi.setSystemTime(new Date(pollTime));
      await scheduler.runSchedulerTickNow();
      await flushMicrotasks();

      const updated = scheduleStore.getTask(task.id, APP_ID);
      expect(updated?.lastStatus).toBe('ok');
      expect(updated?.nextRunAt).toBe(new Date(START_MS + (cycle + 1) * MIN_MS).toISOString());
    }

    expect(firedAt).toHaveLength(5);
    expect(scheduleStore.getTask(task.id, APP_ID)?.nextRunAt).toBe('2026-07-01T10:06:00.000Z');
  });

  it('skips past elapsed periods inside the grace window without triggering catch-up storms', async () => {
    // every 1m has grace = 120s, so 80s late is still within grace while >1 full period has elapsed.
    const task = makeTask({ nextRunAt: '2026-07-01T10:01:00.000Z' });
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);
    let fires = 0;
    scheduler.setExecuteCallback(async () => {
      fires += 1;
    });

    vi.setSystemTime(new Date('2026-07-01T10:02:20.000Z'));
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();

    expect(fires).toBe(1);
    expect(scheduleStore.getTask(task.id, APP_ID)?.nextRunAt).toBe('2026-07-01T10:03:00.000Z');

    // Polling again before 10:03:00 must not cause a second catch-up execution.
    vi.setSystemTime(new Date('2026-07-01T10:02:50.000Z'));
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();
    expect(fires).toBe(1);
  });

  it('fast-forwards stale runs beyond grace without catch-up storm', async () => {
    const task = makeTask({ nextRunAt: '2026-07-01T10:01:00.000Z' });
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);
    let fires = 0;
    scheduler.setExecuteCallback(async () => {
      fires += 1;
    });

    // 260s late (> 120s grace): fast-forward without firing stale occurrence.
    vi.setSystemTime(new Date('2026-07-01T10:05:20.000Z'));
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();

    const afterFastForward = scheduleStore.getTask(task.id, APP_ID);
    expect(fires).toBe(0);
    expect(afterFastForward?.runStats?.missed).toBe(1);
    expect(Date.parse(afterFastForward!.nextRunAt!)).toBeGreaterThan(Date.parse('2026-07-01T10:05:20.000Z'));

    // Next immediate poll before the fast-forwarded nextRunAt must not fire.
    vi.setSystemTime(new Date('2026-07-01T10:05:50.000Z'));
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();
    expect(fires).toBe(0);
  });

  it('keeps manualRunRequested anchored to nowMs rather than the original planned grid', async () => {
    const task = makeTask({
      schedule: 'every 10m',
      parsed: { kind: 'interval', minutes: 10, display: 'every 10m' },
      nextRunAt: '2026-07-01T10:10:00.000Z',
    });
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);
    const triggers: string[] = [];
    scheduler.setExecuteCallback(async (_task, ctx) => {
      triggers.push(ctx.trigger);
    });

    vi.setSystemTime(new Date('2026-07-01T10:03:20.000Z'));
    scheduleStore.requestRunNow(task.id, undefined, APP_ID);
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();

    expect(triggers).toEqual(['dashboard']);
    expect(scheduleStore.getTask(task.id, APP_ID)?.nextRunAt).toBe('2026-07-01T10:13:20.000Z');
  });

  it('auto-recovers an enabled interval task whose lastRunAt and nextRunAt are corrupted', async () => {
    const task = makeTask({
      schedule: 'every 5m',
      parsed: { kind: 'interval', minutes: 5, display: 'every 5m' },
      lastRunAt: 'corrupted-last-run',
      nextRunAt: 'corrupted-next-run',
    });
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);
    let fires = 0;
    scheduler.setExecuteCallback(async () => {
      fires += 1;
    });

    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();

    expect(fires).toBe(0);
    expect(scheduleStore.getTask(task.id, APP_ID)?.nextRunAt).toBe('2026-07-01T10:05:00.000Z');

    vi.setSystemTime(new Date('2026-07-01T10:05:10.000Z'));
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();

    expect(fires).toBe(1);
    expect(scheduleStore.getTask(task.id, APP_ID)?.nextRunAt).toBe('2026-07-01T10:10:00.000Z');
  });
});

describe('scheduler lifecycle generation fence and zero timer leaks', () => {
  it('clears prior timers on repeated startScheduler() calls and leaves zero timers after stopScheduler()', async () => {
    const task = makeTask({ nextRunAt: START_ISO });
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);

    let claimCalls = 0;
    const gate: DurableScheduleGate = {
      claimOccurrence: async () => {
        claimCalls += 1;
        return { kind: 'yielded', reason: 'probe' };
      },
      settleOccurrence: async () => ({ kind: 'settled' }),
    };
    scheduler.setDurableScheduleGate(gate);

    scheduler.startScheduler();
    const countAfterFirstStart = vi.getTimerCount();
    expect(countAfterFirstStart).toBe(2);

    scheduler.startScheduler();
    scheduler.startScheduler();
    expect(vi.getTimerCount()).toBe(2);

    // At +5s only the latest generation's initial timer should fire once (not 3x).
    await vi.advanceTimersByTimeAsync(5_000);
    expect(claimCalls).toBe(1);

    // At +30s only the single active interval timer fires once (not 3x).
    await vi.advanceTimersByTimeAsync(25_000);
    expect(claimCalls).toBe(2);

    scheduler.stopScheduler();
    expect(vi.getTimerCount()).toBe(0);

    // Advancing well past several intervals must trigger zero further ticks.
    await vi.advanceTimersByTimeAsync(5 * MIN_MS);
    expect(claimCalls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fences an in-flight async tick when stopScheduler() runs during claimOccurrence', async () => {
    const taskA = makeTask({ id: 'task-a', name: 'A', nextRunAt: START_ISO });
    const taskB = makeTask({ id: 'task-b', name: 'B', nextRunAt: START_ISO });
    scheduleStore.importTasks(APP_ID, [
      [taskA.id, taskA],
      [taskB.id, taskB],
    ]);

    const dispatched: string[] = [];
    scheduler.setExecuteCallback(async task => {
      dispatched.push(task.id);
    });

    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    let releaseClaim!: () => void;
    const held = new Promise<void>(resolve => { releaseClaim = resolve; });
    const claimedTaskIds: string[] = [];

    scheduler.setDurableScheduleGate({
      claimOccurrence: async input => {
        claimedTaskIds.push(input.task.id);
        markEntered();
        await held;
        return {
          kind: 'claimed',
          record: {
            version: 1,
            type: 'botmux.schedule-fire',
            occurrenceKey: `occ:${input.task.id}`,
            larkAppId: input.larkAppId,
            taskId: input.task.id,
            runId: input.runId,
            ownerReplicaId: 'pod-test',
            claimedAt: Date.now(),
            occurrenceRunAt: input.nextRunAt,
            plannedNextRunAt: input.plannedNextRunAt,
          },
        };
      },
      settleOccurrence: async () => ({ kind: 'settled' }),
    });

    scheduler.startScheduler();
    expect(vi.getTimerCount()).toBe(2);

    const tickPromise = scheduler.runSchedulerTickNow();
    await entered;
    expect(claimedTaskIds).toEqual(['task-a']);

    // Stop scheduler while async tick is mid-flight.
    scheduler.stopScheduler();
    expect(vi.getTimerCount()).toBe(0);

    // Resolve the pending async claim after shutdown.
    releaseClaim();
    await tickPromise;
    await flushMicrotasks();

    // Neither task-a nor task-b may be dispatched, and no timers may be re-armed.
    expect(dispatched).toEqual([]);
    expect(claimedTaskIds).toEqual(['task-a']);
    expect(scheduleStore.getTask('task-a', APP_ID)?.lastRunId).toBeUndefined();
    expect(scheduleStore.getTask('task-b', APP_ID)?.lastRunId).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(2 * MIN_MS);
    expect(dispatched).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fences an in-flight async tick when stopScheduler() runs during admitOccurrence', async () => {
    const taskA = makeTask({
      id: 'task-admit-a',
      name: 'Admit A',
      nextRunAt: START_ISO,
      repeat: { times: 2, completed: 0 },
    });
    const taskB = makeTask({
      id: 'task-admit-b',
      name: 'Admit B',
      nextRunAt: START_ISO,
    });
    scheduleStore.importTasks(APP_ID, [
      [taskA.id, taskA],
      [taskB.id, taskB],
    ]);

    const dispatched: string[] = [];
    scheduler.setExecuteCallback(async task => {
      dispatched.push(task.id);
    });

    let markAdmitEntered!: () => void;
    const admitEntered = new Promise<void>(resolve => { markAdmitEntered = resolve; });
    let releaseAdmit!: () => void;
    const admitHeld = new Promise<void>(resolve => { releaseAdmit = resolve; });

    scheduler.setDurableScheduleGate({
      claimOccurrence: async input => ({
        kind: 'claimed',
        record: {
          version: 1,
          type: 'botmux.schedule-fire',
          occurrenceKey: `occ:${input.task.id}`,
          larkAppId: input.larkAppId,
          taskId: input.task.id,
          runId: input.runId,
          ownerReplicaId: 'pod-test',
          claimedAt: Date.now(),
          occurrenceRunAt: input.nextRunAt,
          plannedNextRunAt: input.plannedNextRunAt,
        },
      }),
      admitOccurrence: async () => {
        markAdmitEntered();
        await admitHeld;
        return { kind: 'admitted' };
      },
      settleOccurrence: async () => ({ kind: 'settled' }),
    });

    scheduler.startScheduler();
    const tickPromise = scheduler.runSchedulerTickNow();
    await admitEntered;

    scheduler.stopScheduler();
    expect(vi.getTimerCount()).toBe(0);

    releaseAdmit();
    await tickPromise;
    await flushMicrotasks();

    expect(dispatched).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows a restarted generation to tick cleanly while an older generation promise settles later', async () => {
    const task = makeTask({ id: 'task-restart', nextRunAt: START_ISO });
    scheduleStore.importTasks(APP_ID, [[task.id, task]]);

    const dispatchedRunIds: string[] = [];
    scheduler.setExecuteCallback(async (_task, ctx) => {
      dispatchedRunIds.push(ctx.runId);
    });

    let callIndex = 0;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
    const claimedRunIds: string[] = [];

    scheduler.setDurableScheduleGate({
      claimOccurrence: async input => {
        callIndex += 1;
        claimedRunIds.push(input.runId);
        if (callIndex === 1) {
          markFirstEntered();
          await firstHeld;
        }
        return {
          kind: 'claimed',
          record: {
            version: 1,
            type: 'botmux.schedule-fire',
            occurrenceKey: `occ:${callIndex}`,
            larkAppId: input.larkAppId,
            taskId: input.task.id,
            runId: input.runId,
            ownerReplicaId: 'pod-test',
            claimedAt: Date.now(),
            occurrenceRunAt: input.nextRunAt,
            plannedNextRunAt: input.plannedNextRunAt,
          },
        };
      },
      settleOccurrence: async () => ({ kind: 'settled' }),
    });

    scheduler.startScheduler();
    const oldTick = scheduler.runSchedulerTickNow();
    await firstEntered;

    // Restart while oldTick is still awaiting claimOccurrence.
    scheduler.stopScheduler();
    scheduler.startScheduler();

    // New generation runs without waiting on stale tickInFlight.
    await scheduler.runSchedulerTickNow();
    await flushMicrotasks();
    expect(claimedRunIds).toHaveLength(2);
    expect(dispatchedRunIds).toEqual([claimedRunIds[1]]);

    // Old generation finishes later and is silently ignored.
    releaseFirst();
    await oldTick;
    await flushMicrotasks();
    expect(dispatchedRunIds).toEqual([claimedRunIds[1]]);
  });
});
