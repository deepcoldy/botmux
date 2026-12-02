import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import * as scheduler from '../src/core/scheduler.js';
import {
  createDurableScheduleCoordinator,
  scheduleOccurrenceKey,
} from '../src/services/durable-schedule-coordinator.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_durable_lifecycle';
const START = Date.parse('2026-12-02T12:00:00.000Z');
type Side = 'a' | 'b';

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-lifecycle',
    name: 'shared lifecycle',
    prompt: 'run',
    schedule: 'every 1m',
    parsed: { kind: 'interval', minutes: 1 },
    chatId: 'oc_lifecycle',
    chatType: 'group',
    larkAppId: APP,
    enabled: true,
    createdAt: new Date(START - 10 * 60_000).toISOString(),
    nextRunAt: new Date(START + 60_000).toISOString(),
    ...overrides,
  } as ScheduledTask;
}

describe('durable schedule lifecycle settlement', () => {
  let root: string;
  let previousDataDir: string;
  let previousScope: string | null;
  let store: SqliteDurableCoordinationStore;
  let coords: Record<Side, ReturnType<typeof createDurableScheduleCoordinator>>;
  let draining: Record<Side, boolean>;
  let currentSide: Side;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    root = mkdtempSync(join(tmpdir(), 'botmux-durable-lifecycle-'));
    previousDataDir = config.session.dataDir;
    previousScope = scheduleStore.getScheduleScope();
    draining = { a: false, b: false };
    currentSide = 'a';
    store = new SqliteDurableCoordinationStore(':memory:', { now: () => Date.now() });
    coords = {
      a: createDurableScheduleCoordinator({
        store, replicaId: 'pod-a', ownerId: 'daemon-a', now: () => Date.now(),
        shouldYield: () => ({ yield: draining.a, reason: 'operator_drain' }),
      }),
      b: createDurableScheduleCoordinator({
        store, replicaId: 'pod-b', ownerId: 'daemon-b', now: () => Date.now(),
        shouldYield: () => ({ yield: draining.b, reason: 'operator_drain' }),
      }),
    };
    scheduler.setScheduleAuthorityStore(null);
    scheduler.setOwnerFilter(APP, true);
  });

  afterEach(async () => {
    scheduler.setDurableScheduleGate(null);
    scheduler.setExecuteCallback(null as unknown as Parameters<typeof scheduler.setExecuteCallback>[0]);
    scheduler.setScheduleAuthorityStore(null);
    scheduler.stopScheduler();
    config.session.dataDir = previousDataDir;
    if (previousScope) scheduleStore.setScheduleScope(previousScope);
    await store.close();
    rmSync(root, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function useReplica(side: Side): void {
    currentSide = side;
    config.session.dataDir = join(root, side, 'data');
    scheduleStore.setScheduleScope(APP);
    scheduler.setDurableScheduleGate(coords[side].gate);
  }

  function installBoth(value: ScheduledTask): void {
    for (const side of ['a', 'b'] as const) {
      useReplica(side);
      scheduleStore.importTasks(APP, [[value.id, value]]);
    }
  }

  function local(side: Side): ScheduledTask | undefined {
    useReplica(side);
    return scheduleStore.getTask('task-lifecycle', APP);
  }

  async function tick(side: Side): Promise<void> {
    useReplica(side);
    await scheduler.runSchedulerTickNow();
    // runSchedulerTickNow admits the run; the execute callback settles on its
    // promise continuation before the shared publication barrier is meaningful.
    await Promise.resolve();
    await Promise.resolve();
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
  }

  it('settles finite repeat globally across alternating winners', async () => {
    installBoth(task({ repeat: { times: 2, completed: 0 } }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });

    vi.setSystemTime(START + 60_000);
    await tick('a');
    expect(local('a')?.repeat?.completed).toBe(1);
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: true, repeat: { completed: 1 }, nextRunAt: new Date(START + 120_000).toISOString() });

    vi.setSystemTime(START + 120_000);
    await tick('b');
    expect(local('b')).toBeUndefined(); // legacy terminal rows are removed
    await tick('a');
    expect(local('a')).toMatchObject({
      enabled: false,
      disabledReason: 'once_completed',
      nextRunAt: undefined,
      repeat: { completed: 2 },
    });
    expect(executions).toEqual(['a', 'b']);

    vi.setSystemTime(START + 180_000);
    await tick('a');
    await tick('b');
    expect(executions).toEqual(['a', 'b']);
  });

  it('replays missed repeat settlements after drain without exceeding the global limit', async () => {
    installBoth(task({ repeat: { times: 3, completed: 0 } }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    draining.b = true;

    vi.setSystemTime(START + 60_000);
    await tick('a');
    await tick('b'); // yielded: old nextRunAt and count stay untouched
    expect(local('b')).toMatchObject({ nextRunAt: new Date(START + 60_000).toISOString(), repeat: { completed: 0 } });

    vi.setSystemTime(START + 120_000);
    await tick('a');
    vi.setSystemTime(START + 180_000);
    await tick('a');
    expect(local('a')).toBeUndefined();
    expect(executions).toEqual(['a', 'a', 'a']);

    // Resume well past every grace window. Each stale tick must observe an
    // existing settlement rather than fast-forwarding over its global count.
    draining.b = false;
    vi.setSystemTime(START + 310_000);
    await tick('b');
    expect(local('b')?.repeat?.completed).toBe(1);
    await tick('b');
    expect(local('b')?.repeat?.completed).toBe(2);
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: false, repeat: { completed: 3 }, nextRunAt: undefined });
    await tick('b');
    expect(executions).toEqual(['a', 'a', 'a']);
  });

  it('does not consume finite repeat for a precondition skip', async () => {
    installBoth(task({ repeat: { times: 1, completed: 0 } }));
    const executions: Array<{ side: Side; outcome: string }> = [];
    scheduler.setExecuteCallback(async () => {
      const outcome = executions.length === 0 ? 'skipped' : 'ok';
      executions.push({ side: currentSide, outcome });
      return outcome === 'skipped' ? 'skipped' : undefined;
    });

    vi.setSystemTime(START + 60_000);
    await tick('a');
    expect(local('a')).toMatchObject({ enabled: true, repeat: { completed: 0 } });
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: true, repeat: { completed: 0 } });

    vi.setSystemTime(START + 120_000);
    await tick('b');
    await tick('a');
    expect(local('a')).toMatchObject({ enabled: false, repeat: { completed: 1 } });
    expect(executions).toEqual([{ side: 'a', outcome: 'skipped' }, { side: 'b', outcome: 'ok' }]);
  });

  it('lets a healthy peer take over a failed closing retry after the winner drains', async () => {
    const deadline = new Date(START - 5_000).toISOString();
    installBoth(task({
      nextRunAt: new Date(START - 2_000).toISOString(),
      untilDone: { status: 'open', attempts: 2, deadline },
    }));
    const executions: Array<{ side: Side; runId: string; final: boolean }> = [];
    scheduler.setExecuteCallback(async (_fired, context) => {
      executions.push({ side: currentSide, runId: context.runId, final: true });
      if (currentSide === 'a') throw new Error('closing failed');
    });

    await tick('a');
    const winner = local('a')!;
    expect(winner).toMatchObject({
      enabled: true,
      untilDone: { status: 'open', finalFailures: 1 },
    });
    expect(winner.untilDone?.finalRunId).toBeUndefined();
    const retryAt = winner.untilDone!.finalRetryAt!;
    expect(Date.parse(retryAt)).toBe(START + 60 * 60_000);

    await tick('b');
    expect(local('b')).toMatchObject({
      enabled: true,
      nextRunAt: retryAt,
      untilDone: { status: 'open', finalFailures: 1, finalRetryAt: retryAt },
    });

    draining.a = true;
    vi.setSystemTime(retryAt);
    await tick('a');
    expect(executions).toHaveLength(1);
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: false, untilDone: { status: 'expired' } });

    draining.a = false;
    await tick('a');
    expect(local('a')).toMatchObject({ enabled: false, untilDone: { status: 'expired' }, nextRunAt: undefined });
    expect(executions.map(entry => entry.side)).toEqual(['a', 'b']);
    expect(executions.every(entry => entry.final)).toBe(true);
  });

  it('records an unclaimed stale repeat occurrence as missed without a late execution', async () => {
    const value = task({ repeat: { times: 2, completed: 0 } });
    installBoth(value);
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.setSystemTime(START + 60_000 + 121_000);

    await tick('a');
    expect(executions).toEqual([]);
    expect(local('a')).toMatchObject({
      enabled: true,
      nextRunAt: new Date(START + 60_000 + 121_000 + 60_000).toISOString(),
      repeat: { completed: 0 },
      runStats: { missed: 1 },
    });
  });

  it('recovers a settlement locator by runId and reopens an operator-released closing key', async () => {
    const value = task({
      nextRunAt: new Date(START - 2_000).toISOString(),
      untilDone: { status: 'open', attempts: 1, deadline: new Date(START - 5_000).toISOString() },
    });
    const first = await coords.a.claimOccurrence({
      task: value, larkAppId: APP, deadlineDue: true, nextRunAt: value.nextRunAt, runId: 'closing-release',
    });
    expect(first.kind).toBe('claimed');
    if (first.kind !== 'claimed') throw new Error('expected first claim');
    const wrongRun = await coords.a.settleOccurrence({
      task: value, larkAppId: APP, runId: 'wrong-run', occurrenceKey: first.record.occurrenceKey,
      settlement: { outcome: 'skipped', settledAt: Date.now(), untilDone: value.untilDone! },
    });
    expect(wrongRun).toMatchObject({ kind: 'unavailable', reason: 'run_mismatch' });

    // No occurrenceKey: this is the restart-recovery lookup path.
    const released = await coords.a.settleOccurrence({
      task: value, larkAppId: APP, runId: 'closing-release',
      settlement: { outcome: 'skipped', settledAt: Date.now(), untilDone: value.untilDone! },
    });
    expect(released.kind).toBe('settled');
    const retry = await coords.b.claimOccurrence({
      task: value, larkAppId: APP, deadlineDue: true, nextRunAt: value.nextRunAt, runId: 'closing-retried',
    });
    expect(retry.kind).toBe('claimed');
    if (retry.kind === 'claimed') expect(retry.record.settlement).toBeUndefined();
  });

  it('holds an unsettled closing occurrence without advancing into regular cadence', async () => {
    const value = task({
      nextRunAt: new Date(START - 2_000).toISOString(),
      untilDone: { status: 'open', attempts: 1, deadline: new Date(START - 5_000).toISOString() },
    });
    installBoth(value);
    const claim = await coords.a.claimOccurrence({
      task: value, larkAppId: APP, deadlineDue: true, nextRunAt: value.nextRunAt, runId: 'closing-unsettled',
    });
    expect(claim.kind).toBe('claimed');
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });

    await tick('b');
    expect(executions).toEqual([]);
    expect(local('b')).toMatchObject({
      enabled: true,
      nextRunAt: value.nextRunAt,
      untilDone: { status: 'open' },
    });
    expect(local('b')?.untilDone?.finalRunId).toBeUndefined();
    await tick('b');
    expect(executions).toEqual([]);
  });
});
