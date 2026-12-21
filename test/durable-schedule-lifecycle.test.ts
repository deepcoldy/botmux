import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import * as scheduler from '../src/core/scheduler.js';
import {
  createDurableScheduleCoordinator,
  durableUntilDoneTerminalKey,
  durableScheduleFireKey,
  scheduleOccurrenceKey,
  parseDurableScheduleFireRecord,
} from '../src/services/durable-schedule-coordinator.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { workCalendarPath } from '../src/services/work-calendar.js';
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
    vi.unstubAllEnvs();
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

  it.each(['observed', 'during observation', 'offline', 'unclaimed'])('checks the peer claim at the second 01:30 (%s)', async mode => {
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    const schedule = '30 1 * * *';
    const first = '2027-11-07T05:30:00.000Z';
    installBoth(task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: first,
      nextRunTimeZone: 'America/New_York' }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.setSystemTime(Date.parse(first) + 1000);
    if (mode !== 'unclaimed') await tick('a');
    if (mode === 'observed') await tick('b');
    if (mode === 'during observation') {
      const claim = coords.b.gate.claimOccurrence;
      coords.b.gate.claimOccurrence = async input => {
        const result = await claim(input);
        vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/Panama');
        return result;
      };
      await tick('b');
      coords.b.gate.claimOccurrence = claim;
    }
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/Panama');
    vi.setSystemTime(Date.parse('2027-11-07T05:35:00Z'));
    await tick('b');
    expect(local('b')?.nextRunAt).toBe('2027-11-07T06:30:00.000Z');
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    vi.setSystemTime(Date.parse('2027-11-07T06:30:05Z'));
    scheduler.startScheduler();
    if (mode === 'observed' || mode === 'during observation') {
      expect(local('b')?.nextRunAt).toBe('2027-11-08T06:30:00.000Z');
    }
    await tick('b');
    expect(local('b')?.nextRunAt).toBe('2027-11-08T06:30:00.000Z');
    expect(executions).toEqual([mode === 'unclaimed' ? 'b' : 'a']);
  });

  it('fences a second fold claim against a late first claim inserted after its empty peer read', async () => {
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    const schedule = '30 1 * * *';
    const firstAt = '2027-11-07T05:30:00.000Z';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const firstTask = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: firstAt });
    const secondTask = { ...firstTask, nextRunAt: secondAt };
    const firstKey = durableScheduleFireKey(APP, firstTask.id, scheduleOccurrenceKey({
      task: firstTask, deadlineDue: false, nextRunAt: firstAt,
    }));
    const cronWallTime = Date.UTC(2027, 10, 7, 1, 30, 0);
    vi.setSystemTime(Date.parse(secondAt) + 1000);

    // B observes no first-pass claim. Before its current-key write, A recovers
    // inside the daily catch-up window and claims that first pass with a fresh lease.
    const read = store.readAuxiliaryState.bind(store);
    const peerRead = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<void>();
    let intercepted = false;
    const spy = vi.spyOn(store, 'readAuxiliaryState').mockImplementation(async key => {
      const result = await read(key);
      if (!intercepted && key === firstKey) {
        intercepted = true;
        peerRead.resolve();
        await finishRead.promise;
      }
      return result;
    });
    try {
      const pendingSecond = coords.b.claimOccurrence({
        task: secondTask, larkAppId: APP, deadlineDue: false, nextRunAt: secondAt,
        firstFoldAt: firstAt, cronWallTime, plannedNextRunAt: '2027-11-08T06:30:00.000Z', runId: 'run-b',
      });
      await peerRead.promise;
      const first = await coords.a.claimOccurrence({
        task: firstTask, larkAppId: APP, deadlineDue: false, nextRunAt: firstAt,
        cronWallTime, plannedNextRunAt: secondAt, runId: 'run-a',
      });
      finishRead.resolve();
      const second = await pendingSecond;
      expect(first.kind).toBe('claimed');
      // Only A may own the repeated wall time. B's inner re-read detects the
      // same cron wall time and never writes or executes the second UTC key.
      expect(second.kind).toBe('fold_claimed');
      const secondKey = durableScheduleFireKey(APP, secondTask.id, scheduleOccurrenceKey({
        task: secondTask, deadlineDue: false, nextRunAt: secondAt,
      }));
      expect(await store.readAuxiliaryState(secondKey)).toBeUndefined();
    } finally {
      finishRead.resolve();
      spy.mockRestore();
    }
  });

  it('honors an old second-pass record before creating a new fold fence', async () => {
    const schedule = '30 1 * * *';
    const firstAt = '2027-11-07T05:30:00.000Z';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const value = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt });
    const firstOccurrence = scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: firstAt });
    const secondOccurrence = scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: secondAt });
    const firstKey = durableScheduleFireKey(APP, value.id, firstOccurrence);
    const secondKey = durableScheduleFireKey(APP, value.id, secondOccurrence);
    const oldRecord = parseDurableScheduleFireRecord({
      version: 1, type: 'botmux.schedule-fire', larkAppId: APP, taskId: value.id,
      occurrenceKey: secondOccurrence, ownerReplicaId: 'old-replica', runId: 'run-old-second',
      claimedAt: Date.now(), expiresAt: Date.now() + 60_000,
      occurrenceRunAt: secondAt, cronWallTime: Date.UTC(2027, 10, 7, 1, 30),
      plannedNextRunAt: '2027-11-08T06:30:00.000Z',
    });
    const lease = await store.acquireSessionLease({ sessionKey: secondKey, ownerId: 'legacy-writer', leaseDurationMs: 15_000 });
    if (lease.kind !== 'acquired') throw new Error('legacy fixture lease unavailable');
    try {
      const written = await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value: oldRecord as any });
      expect(written.kind).toBe('written');
    } finally {
      await store.releaseSessionLease(lease.lease);
    }
    const result = await coords.b.claimOccurrence({
      task: value, larkAppId: APP, deadlineDue: false, nextRunAt: secondAt,
      firstFoldAt: firstAt, cronWallTime: Date.UTC(2027, 10, 7, 1, 30),
      plannedNextRunAt: '2027-11-08T06:30:00.000Z', runId: 'run-new-second',
    });
    expect(result).toMatchObject({ kind: 'already_claimed', record: { runId: 'run-old-second' } });
    expect(await store.readAuxiliaryState(firstKey)).toBeUndefined();
  });

  it('defers to an in-flight legacy second claim and never writes a competing first fence', async () => {
    const schedule = '30 1 * * *';
    const firstAt = '2027-11-07T05:30:00.000Z';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const value = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt });
    const firstKey = durableScheduleFireKey(APP, value.id,
      scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: firstAt }));
    const secondKey = durableScheduleFireKey(APP, value.id,
      scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: secondAt }));
    const lease = await store.acquireSessionLease({ sessionKey: secondKey, ownerId: 'legacy-inflight', leaseDurationMs: 15_000 });
    if (lease.kind !== 'acquired') throw new Error('legacy in-flight fixture lease unavailable');
    const input = (runId: string) => ({
      task: value, larkAppId: APP, deadlineDue: false, nextRunAt: secondAt,
      firstFoldAt: firstAt, cronWallTime: Date.UTC(2027, 10, 7, 1, 30),
      plannedNextRunAt: '2027-11-08T06:30:00.000Z', runId,
    });
    try {
      // The new replica cannot acquire the old writer's second lease, so it does
      // not publish a first fence or run while the old write is in flight.
      expect((await coords.b.claimOccurrence(input('run-new-inflight'))).kind).toBe('unavailable');
      expect(await store.readAuxiliaryState(firstKey)).toBeUndefined();
      const oldRecord = parseDurableScheduleFireRecord({
        version: 1, type: 'botmux.schedule-fire', larkAppId: APP, taskId: value.id,
        occurrenceKey: scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: secondAt }),
        ownerReplicaId: 'legacy-inflight', runId: 'run-old-inflight',
        claimedAt: Date.now(), expiresAt: Date.now() + 60_000,
        occurrenceRunAt: secondAt, cronWallTime: Date.UTC(2027, 10, 7, 1, 30),
        plannedNextRunAt: '2027-11-08T06:30:00.000Z',
      });
      expect((await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value: oldRecord as any })).kind)
        .toBe('written');
    } finally {
      await store.releaseSessionLease(lease.lease);
    }
    expect(await coords.b.claimOccurrence(input('run-new-after-old')))
      .toMatchObject({ kind: 'already_claimed', record: { runId: 'run-old-inflight' } });
    expect(await store.readAuxiliaryState(firstKey)).toBeUndefined();
  });

  it('recovers a pending fold pair after the first fence write fails', async () => {
    const schedule = '30 1 * * *';
    const firstAt = '2027-11-07T05:30:00.000Z';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const value = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt });
    const firstOccurrence = scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: firstAt });
    const firstKey = durableScheduleFireKey(APP, value.id, firstOccurrence);
    const input = (runId: string) => ({
      task: value, larkAppId: APP, deadlineDue: false, nextRunAt: secondAt,
      firstFoldAt: firstAt, cronWallTime: Date.UTC(2027, 10, 7, 1, 30),
      plannedNextRunAt: '2027-11-08T06:30:00.000Z', runId,
    });
    const write = store.writeAuxiliaryState.bind(store);
    let failFirstFence = true;
    const spy = vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async input => {
      if (failFirstFence && input.lease.sessionKey === firstKey) {
        failFirstFence = false;
        throw new Error('first fence unavailable');
      }
      return write(input);
    });
    try {
      expect((await coords.b.claimOccurrence(input('run-first-attempt'))).kind).toBe('unavailable');
      const secondKey = durableScheduleFireKey(APP, value.id,
        scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: secondAt }));
      const pending = parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value);
      expect(pending.foldPairPending).toBe(true);
      const recovered = await coords.b.claimOccurrence(input('run-recovered'));
      expect(recovered).toMatchObject({ kind: 'claimed', record: { runId: 'run-recovered' } });
      const first = parseDurableScheduleFireRecord((await store.readAuxiliaryState(firstKey))!.value);
      expect(first.runId).toBe('run-recovered');
    } finally {
      spy.mockRestore();
    }
  });

  it('clears a fresh pair pending marker before a later tick can execute it again', async () => {
    const schedule = '30 1 * * *';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const value = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt,
      nextRunTimeZone: 'America/New_York' });
    const secondKey = durableScheduleFireKey(APP, value.id, scheduleOccurrenceKey({
      task: value, deadlineDue: false, nextRunAt: secondAt,
    }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    installBoth(value);
    vi.setSystemTime(Date.parse(secondAt) + 1000);
    await tick('b');
    expect(executions).toEqual(['b']);
    expect(parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value).foldPairPending)
      .toBeUndefined();
    vi.setSystemTime(Date.parse(secondAt) + 2000);
    await tick('b');
    expect(executions).toEqual(['b']);
    expect(local('b')?.nextRunAt).toBe('2027-11-08T06:30:00.000Z');
  });

  it('finalizes a committed-first/lost-response pair exactly once on the next tick', async () => {
    const schedule = '30 1 * * *';
    const firstAt = '2027-11-07T05:30:00.000Z';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const value = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt,
      nextRunTimeZone: 'America/New_York' });
    const firstKey = durableScheduleFireKey(APP, value.id,
      scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: firstAt }));
    const secondKey = durableScheduleFireKey(APP, value.id,
      scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: secondAt }));
    const write = store.writeAuxiliaryState.bind(store);
    let loseFirstResponse = true;
    const spy = vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async input => {
      const result = await write(input);
      if (loseFirstResponse && input.lease.sessionKey === firstKey) {
        loseFirstResponse = false;
        throw new Error('first fence response lost after commit');
      }
      return result;
    });
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    installBoth(value);
    vi.setSystemTime(Date.parse(secondAt) + 1000);
    try {
      await tick('b');
      expect(executions).toEqual([]);
      expect(await store.readAuxiliaryState(firstKey)).toBeDefined();
      expect(parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value).foldPairPending)
        .toBe(true);
      expect(local('b')?.nextRunAt).toBe(secondAt);

      vi.setSystemTime(Date.parse(secondAt) + 2000);
      await tick('b');
      expect(executions).toEqual(['b']);
      const first = parseDurableScheduleFireRecord((await store.readAuxiliaryState(firstKey))!.value);
      const second = parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value);
      expect(second.foldPairPending).toBeUndefined();
      expect(second.runId).toBe(first.runId);
      expect(local('b')?.nextRunAt).toBe('2027-11-08T06:30:00.000Z');
    } finally {
      spy.mockRestore();
    }
  });

  it('contains a finalization storage fault to its task and recovers it next tick', async () => {
    const schedule = '30 1 * * *';
    const secondAt = '2027-11-07T06:30:00.000Z';
    const failed = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt,
      nextRunTimeZone: 'America/New_York' });
    const other = task({ id: 'task-other', name: 'other', schedule: 'every 1m',
      parsed: { kind: 'interval', minutes: 1 }, nextRunAt: secondAt });
    const secondOccurrence = scheduleOccurrenceKey({ task: failed, deadlineDue: false, nextRunAt: secondAt });
    const firstOccurrence = scheduleOccurrenceKey({ task: failed, deadlineDue: false,
      nextRunAt: '2027-11-07T05:30:00.000Z' });
    const secondKey = durableScheduleFireKey(APP, failed.id, secondOccurrence);
    const firstKey = durableScheduleFireKey(APP, failed.id, firstOccurrence);
    vi.setSystemTime(Date.parse(secondAt) + 1000);
    for (const [occurrenceKey, key, foldPairPending] of [
      [firstOccurrence, firstKey, undefined], [secondOccurrence, secondKey, true],
    ] as const) {
      const record = parseDurableScheduleFireRecord({
        version: 1, type: 'botmux.schedule-fire', larkAppId: APP, taskId: failed.id,
        occurrenceKey, ownerReplicaId: 'fixture', runId: 'run-pending', claimedAt: Date.now(),
        expiresAt: Date.now() + 60_000, occurrenceRunAt: secondAt,
        cronWallTime: Date.UTC(2027, 10, 7, 1, 30), foldPairPending,
        plannedNextRunAt: '2027-11-08T06:30:00.000Z',
      });
      const lease = await store.acquireSessionLease({ sessionKey: key, ownerId: 'fixture', leaseDurationMs: 15_000 });
      if (lease.kind !== 'acquired') throw new Error('pending fixture lease unavailable');
      try {
        expect((await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value: record as any })).kind)
          .toBe('written');
      } finally {
        await store.releaseSessionLease(lease.lease);
      }
    }
    for (const side of ['a', 'b'] as const) {
      useReplica(side);
      scheduleStore.importTasks(APP, [[failed.id, failed], [other.id, other]]);
    }
    const executions: string[] = [];
    scheduler.setExecuteCallback(async current => { executions.push(current.id); });
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    let failFinalization = true;
    const write = store.writeAuxiliaryState.bind(store);
    const spy = vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async input => {
      if (failFinalization && input.lease.sessionKey === secondKey
        && (input.value as any).foldPairPending === undefined) {
        failFinalization = false;
        throw new Error('finalization unavailable before commit');
      }
      return write(input);
    });
    try {
      // A rejected helper promise must not escape claimOccurrence and abort the
      // whole tick: the unrelated due task still runs, and failed stays pending.
      await tick('b');
      expect(executions).toEqual([other.id]);
      expect(parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value).foldPairPending)
        .toBe(true);
      vi.setSystemTime(Date.parse(secondAt) + 2000);
      await tick('b');
      expect(executions).toEqual([other.id, failed.id]);
      expect(parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value).foldPairPending)
        .toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('executes a different wall time after a real first-fold insertion instead of treating it as a duplicate', async () => {
    const schedule = '30 0,22,23 * * *';
    const firstAt = '2027-04-04T02:30:00.000Z'; // New York 22:30
    const secondAt = '2027-04-04T03:30:00.000Z'; // Santiago's second 23:30
    const value = task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: secondAt,
      nextRunTimeZone: 'America/Santiago' });
    const firstKey = durableScheduleFireKey(APP, value.id,
      scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: firstAt }));
    const read = store.readAuxiliaryState.bind(store);
    const peerRead = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<void>();
    let intercepted = false;
    const spy = vi.spyOn(store, 'readAuxiliaryState').mockImplementation(async key => {
      const result = await read(key);
      if (!intercepted && key === firstKey) {
        intercepted = true;
        peerRead.resolve();
        await finishRead.promise;
      }
      return result;
    });
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/Santiago');
    installBoth(value);
    vi.setSystemTime(Date.parse(secondAt) + 1000);
    try {
      const pendingSecond = tick('b');
      await peerRead.promise;
      const first = await coords.a.claimOccurrence({
        task: { ...value, nextRunAt: firstAt }, larkAppId: APP, deadlineDue: false, nextRunAt: firstAt,
        cronWallTime: Date.UTC(2027, 3, 3, 22, 30), plannedNextRunAt: '2027-04-04T04:30:00.000Z', runId: 'run-new-york',
      });
      expect(first.kind).toBe('claimed');
      finishRead.resolve();
      await pendingSecond;
      expect(executions).toEqual(['b']);
      const secondKey = durableScheduleFireKey(APP, value.id,
        scheduleOccurrenceKey({ task: value, deadlineDue: false, nextRunAt: secondAt }));
      expect(parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value))
        .toMatchObject({ occurrenceRunAt: secondAt, cronWallTime: Date.UTC(2027, 3, 3, 23, 30) });
    } finally {
      finishRead.resolve();
      spy.mockRestore();
    }
  });

  it('distinguishes Panama 00:00 from New York 01:00 even with an intervening half-hour claim', async () => {
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/Panama');
    const schedule = '0,30 0,1 * * *';
    installBoth(task({ schedule, parsed: scheduler.parseSchedule(schedule), nextRunAt: '2027-11-07T05:00:00.000Z',
      nextRunTimeZone: 'America/Panama' }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    for (const at of ['2027-11-07T05:00:01Z', '2027-11-07T05:30:01Z']) {
      vi.setSystemTime(Date.parse(at));
      await tick('a');
      await tick('b');
    }
    expect(local('b')?.nextRunAt).toBe('2027-11-07T06:00:00.000Z');
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
    vi.setSystemTime(Date.parse('2027-11-07T06:00:05Z'));
    scheduler.startScheduler();
    await tick('b');
    await tick('b');
    expect(executions).toEqual(['a', 'a', 'b']);
  });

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
    expect(local('b')).toMatchObject({ enabled: false, repeat: { completed: 2 } });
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
    expect(local('a')).toMatchObject({ enabled: false, repeat: { completed: 3 } });
    expect(executions).toEqual(['a', 'a', 'a']);

    // Resume well past every grace window. The task-level repeat cursor must
    // synchronize the latest count/terminal state before any new claim is legal.
    draining.b = false;
    vi.setSystemTime(START + 310_000);
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: false, repeat: { completed: 3 }, nextRunAt: undefined });
    await tick('b');
    await tick('b');
    await tick('b');
    expect(executions).toEqual(['a', 'a', 'a']);
  });

  it('preserves pending repeat observations across manual pause and resume', async () => {
    installBoth(task({ repeat: { times: 3, completed: 0 } }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    useReplica('b');
    expect(scheduler.disableTask('task-lifecycle')).toBe(true);

    for (const at of [START + 60_000, START + 120_000, START + 180_000]) {
      vi.setSystemTime(at);
      await tick('a');
    }
    expect(executions).toEqual(['a', 'a', 'a']);
    useReplica('b');
    expect(scheduler.enableTask('task-lifecycle')).toBe(true);
    expect(local('b')?.nextRunAt).toBe(new Date(START + 60_000).toISOString());

    vi.setSystemTime(START + 310_000);
    await tick('b');
    await tick('b');
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: false, repeat: { completed: 3 } });
    expect(scheduler.enableTask('task-lifecycle')).toBe(false);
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

  it('does not consume finite repeat for a legacy calendar skip', async () => {
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'Asia/Shanghai');
    const now = Date.parse('2028-01-04T01:00:00.000Z');
    const value = task({
      createdAt: '2027-01-01T00:00:00.000Z',
      nextRunAt: new Date(now).toISOString(),
      calendar: 'demo',
      repeat: { times: 1, completed: 0 },
    });
    installBoth(value);
    // Non-source fixture: supply the real work-calendar parser input for both stores.
    const fixture = readFileSync(new URL('./fixtures/work-calendar/demo.json', import.meta.url), 'utf8');
    for (const side of ['a', 'b'] as const) {
      useReplica(side);
      mkdirSync(dirname(workCalendarPath(APP)), { recursive: true });
      writeFileSync(workCalendarPath(APP), fixture);
    }
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.setSystemTime(now);

    await tick('a');
    expect(local('a')).toMatchObject({ lastStatus: 'skipped', repeat: { completed: 0 } });
    await tick('b');
    expect(local('b')).toMatchObject({
      enabled: true,
      repeat: { completed: 0 },
      nextRunAt: new Date(now + 60_000).toISOString(),
    });
    expect(executions).toEqual([]);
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

  it('publishes operator done across a pending closing retry window', async () => {
    installBoth(task({
      nextRunAt: new Date(START - 2_000).toISOString(),
      untilDone: { status: 'open', attempts: 2, deadline: new Date(START - 5_000).toISOString() },
    }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => {
      executions.push(currentSide);
      if (currentSide === 'a') throw new Error('closing failed');
    });
    await tick('a');
    const retryAt = local('a')!.untilDone!.finalRetryAt!;
    await tick('b');

    useReplica('a');
    expect(scheduler.completeTask('task-lifecycle', 'operator confirmed')).toEqual({ ok: true, replay: false });
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    vi.setSystemTime(retryAt);
    await tick('b');
    expect(executions).toEqual(['a']);
    expect(local('b')).toMatchObject({ enabled: false, untilDone: { status: 'done' }, nextRunAt: undefined });
  });

  it('retains a legacy terminal tombstone to recover a failed shared settlement after restart', async () => {
    installBoth(task({ repeat: { times: 1, completed: 0 } }));
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    vi.setSystemTime(START + 60_000);
    useReplica('a');
    scheduler.setDurableScheduleGate({
      claimOccurrence: input => coords.a.claimOccurrence(input),
      admitOccurrence: input => coords.a.admitOccurrence(input),
      settleOccurrence: async () => ({ kind: 'unavailable', reason: 'injected_shared_failure' }),
    });
    await scheduler.runSchedulerTickNow();
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    expect(local('a')).toMatchObject({ enabled: false, repeat: { completed: 1 }, nextRunAt: undefined });

    // Drop memory-only pending state before any successful shared write.
    scheduler.setDurableScheduleGate(null);
    useReplica('a');
    scheduler.startScheduler();
    scheduler.stopScheduler();
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    await tick('b');
    await tick('b');
    expect(executions).toEqual(['a']);
    expect(local('b')).toMatchObject({ enabled: false, repeat: { completed: 1 }, nextRunAt: undefined });
  });

  it('never garbage-collects an unsettled lifecycle claim', async () => {
    let now = START;
    const base = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const db = (base as unknown as { db: any }).db;
    const capable = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      deleteAuxiliaryState: async (arg: { lease: { sessionKey: string }; expectedRevision: number }) => {
        const result = db.prepare('DELETE FROM durable_auxiliary_state WHERE state_key = ? AND revision = ?')
          .run(arg.lease.sessionKey, arg.expectedRevision);
        return { kind: Number(result.changes) === 1 ? 'deleted' : 'conflict' };
      },
    });
    const a = createDurableScheduleCoordinator({ store: capable, replicaId: 'gc-a', ownerId: 'gc-a', now: () => now, retentionMs: 1_000 });
    const b = createDurableScheduleCoordinator({ store: capable, replicaId: 'gc-b', ownerId: 'gc-b', now: () => now, retentionMs: 1_000 });
    const value = task({
      nextRunAt: new Date(START - 2_000).toISOString(),
      untilDone: { status: 'open', attempts: 1, deadline: new Date(START - 5_000).toISOString() },
    });
    const first = await a.claimOccurrence({ task: value, larkAppId: APP, deadlineDue: true, nextRunAt: value.nextRunAt, runId: 'gc-old' });
    expect(first.kind).toBe('claimed');
    now += 2_000;
    expect((await a.pruneExpiredClaims()).deleted).toBe(0);
    expect((await b.claimOccurrence({ task: value, larkAppId: APP, deadlineDue: true, nextRunAt: value.nextRunAt, runId: 'gc-new' })).kind).toBe('already_claimed');
    await base.close();
  });

  it('times out only unadmitted lifecycle claims and fences the old runId', async () => {
    const admittedTask = task({ repeat: { times: 2, completed: 0 } });
    const admitted = await coords.a.claimOccurrence({
      task: admittedTask, larkAppId: APP, deadlineDue: false, nextRunAt: admittedTask.nextRunAt, runId: 'admitted-old',
    });
    expect(admitted.kind).toBe('claimed');
    if (admitted.kind !== 'claimed') throw new Error('expected claim');
    expect((await coords.a.admitOccurrence({
      task: admittedTask, larkAppId: APP, runId: 'admitted-old', occurrenceKey: admitted.record.occurrenceKey,
    })).kind).toBe('admitted');
    vi.setSystemTime(START + 61_000);
    expect((await coords.b.claimOccurrence({
      task: admittedTask, larkAppId: APP, deadlineDue: false, nextRunAt: admittedTask.nextRunAt, runId: 'admitted-peer',
    })).kind).toBe('already_claimed');

    const unadmittedTask = task({ id: 'task-unadmitted-timeout', repeat: { times: 2, completed: 0 } });
    const old = await coords.a.claimOccurrence({
      task: unadmittedTask, larkAppId: APP, deadlineDue: false, nextRunAt: unadmittedTask.nextRunAt, runId: 'unadmitted-old',
    });
    expect(old.kind).toBe('claimed');
    vi.setSystemTime(START + 122_000);
    expect((await coords.b.claimOccurrence({
      task: unadmittedTask, larkAppId: APP, deadlineDue: false, nextRunAt: unadmittedTask.nextRunAt, runId: 'unadmitted-new',
    })).kind).toBe('claimed');
    if (old.kind === 'claimed') {
      expect((await coords.a.admitOccurrence({
        task: unadmittedTask, larkAppId: APP, runId: 'unadmitted-old', occurrenceKey: old.record.occurrenceKey,
      }))).toMatchObject({ kind: 'unavailable', reason: 'run_mismatch' });
    }
  });

  it('keeps a manual pause when an in-flight repeat cursor responds', async () => {
    installBoth(task({ repeat: { times: 2, completed: 0 } }));
    vi.setSystemTime(START + 60_000);
    const plannedNext = new Date(START + 120_000).toISOString();
    let release!: () => void;
    let claimCalls = 0;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    useReplica('a');
    scheduler.setDurableScheduleGate({
      claimOccurrence: async () => {
        claimCalls += 1;
        markEntered();
        await held;
        return {
          kind: 'repeat_state',
          state: {
            version: 1, type: 'botmux.schedule-repeat-state', larkAppId: APP, taskId: 'task-lifecycle',
            completed: 1, exhausted: false, settledAt: START + 60_000, plannedNextRunAt: plannedNext,
          },
        };
      },
      settleOccurrence: input => coords.a.settleOccurrence(input),
    });
    const ticking = scheduler.runSchedulerTickNow();
    await entered;
    expect(scheduler.disableTask('task-lifecycle')).toBe(true);
    release();
    await ticking;
    expect(claimCalls).toBe(1);
    expect(local('a')).toMatchObject({
      enabled: false,
      disabledReason: 'manual',
      repeat: { completed: 1 },
      nextRunAt: plannedNext,
    });
    vi.setSystemTime(plannedNext);
    await tick('a');
    expect(local('a')).toMatchObject({ enabled: false, disabledReason: 'manual' });
  });

  it('accepts a repeat cursor after a newer manual skip that consumed no count', async () => {
    installBoth(task({ repeat: { times: 2, completed: 0 } }));
    const triggers: string[] = [];
    scheduler.setExecuteCallback(async (_fired, context) => {
      triggers.push(context.trigger);
      if (context.trigger === 'dashboard') return 'skipped';
    });
    vi.setSystemTime(START + 60_000);
    await tick('a');

    vi.setSystemTime(START + 90_000);
    useReplica('b');
    expect(scheduler.runNow('task-lifecycle')).toEqual({ ok: true });
    await vi.waitFor(() => { expect(local('b')?.lastStatus).toBe('skipped'); });
    expect(local('b')).toMatchObject({ repeat: { completed: 0 }, nextRunAt: new Date(START + 150_000).toISOString() });

    vi.setSystemTime(START + 150_000);
    await tick('b');
    expect(local('b')).toMatchObject({ repeat: { completed: 1 }, nextRunAt: new Date(START + 150_000).toISOString() });
    expect(triggers).toEqual(['scheduler', 'dashboard']);
    await tick('b');
    expect(local('b')).toMatchObject({ enabled: false, repeat: { completed: 2 } });
    expect(triggers).toEqual(['scheduler', 'dashboard', 'scheduler']);
  });

  it('publishes a newer operator done behind an in-flight expired write', async () => {
    const expired = task({
      enabled: false,
      disabledReason: 'once_completed',
      nextRunAt: undefined,
      untilDone: {
        status: 'expired', attempts: 1, deadline: new Date(START - 5_000).toISOString(),
        expiredAt: new Date(START).toISOString(),
      },
    });
    installBoth(expired);
    let calls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    useReplica('a');
    scheduler.setDurableScheduleGate({
      claimOccurrence: input => coords.a.claimOccurrence(input),
      settleOccurrence: input => coords.a.settleOccurrence(input),
      publishUntilDoneTerminal: async input => {
        calls += 1;
        if (calls === 1) { markStarted(); await held; }
        return coords.a.publishUntilDoneTerminal(input);
      },
    });
    scheduler.startScheduler();
    await started;
    scheduler.stopScheduler();
    expect(scheduler.completeTask('task-lifecycle', 'newer operator completion')).toEqual({ ok: true, replay: false });
    release();
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    expect(calls).toBe(2);
    const terminal = await store.readAuxiliaryState(durableUntilDoneTerminalKey(APP, 'task-lifecycle'));
    expect(terminal?.value).toMatchObject({ untilDone: { status: 'done', doneNote: 'newer operator completion' } });
  });

  it('recovers a released closing compensation after admission response loss and restart', async () => {
    const value = task({
      nextRunAt: new Date(START - 2_000).toISOString(),
      untilDone: { status: 'open', attempts: 1, deadline: new Date(START - 5_000).toISOString() },
    });
    installBoth(value);
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    let occurrenceKey = '';
    useReplica('a');
    scheduler.setDurableScheduleGate({
      claimOccurrence: input => coords.a.claimOccurrence(input),
      admitOccurrence: async input => {
        occurrenceKey = input.occurrenceKey;
        await coords.a.admitOccurrence(input); // committed, but the response is lost
        return { kind: 'unavailable', reason: 'injected_response_loss' };
      },
      settleOccurrence: async () => ({ kind: 'unavailable', reason: 'injected_settlement_failure' }),
    });
    await scheduler.runSchedulerTickNow();
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    expect(local('a')).toMatchObject({ lastStatus: 'skipped', untilDone: { status: 'open' } });
    const admittedRecord = await store.readAuxiliaryState(durableScheduleFireKey(APP, 'task-lifecycle', occurrenceKey));
    expect(admittedRecord?.value).toHaveProperty('admittedAt', expect.any(Number));

    scheduler.setDurableScheduleGate(null);
    useReplica('a');
    scheduler.startScheduler();
    scheduler.stopScheduler();
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    await tick('b');
    expect(executions).toEqual(['b']);
    expect(local('b')).toMatchObject({ enabled: false, untilDone: { status: 'expired' } });
  });

  it('rolls back an unadmitted local running row during restart recovery without consuming repeat', async () => {
    const value = task({ repeat: { times: 2, completed: 0 } });
    installBoth(value);
    vi.setSystemTime(START + 60_000);
    const startedAt = new Date(START + 60_000).toISOString();
    const plannedNext = scheduler.computeNextRun(value.parsed, startedAt)!;
    const runId = 'restart-unadmitted';
    const shared = await coords.a.claimOccurrence({
      task: value, larkAppId: APP, deadlineDue: false, nextRunAt: value.nextRunAt,
      plannedNextRunAt: plannedNext, runId,
    });
    expect(shared.kind).toBe('claimed');
    useReplica('a');
    expect(scheduleStore.claimRun(value.id, {
      lastRunAt: startedAt, nextRunAt: plannedNext, lastRunId: runId,
    }, APP)).toMatchObject({ ok: true });
    scheduler.startScheduler();
    scheduler.stopScheduler();
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });

    await tick('a');
    expect(local('a')).toMatchObject({
      enabled: true,
      lastStatus: 'skipped',
      nextRunAt: value.nextRunAt,
      repeat: { completed: 0 },
    });
    expect(local('a')?.lastRunId).toBeUndefined();
    expect(executions).toEqual([]);

    vi.setSystemTime(START + 121_000);
    await tick('b');
    expect(executions).toEqual(['b']);
    const peerNext = local('b')?.nextRunAt;
    await tick('a');
    expect(local('a')).toMatchObject({ repeat: { completed: 1 }, nextRunAt: peerNext });
  });

  it('compensates an authority claim paused between shared and local admission', async () => {
    const initial = task({ nextRunAt: new Date(START).toISOString(), repeat: { times: 1, completed: 0 } });
    const authority = {
      a: ScheduleAuthorityStore.open(join(root, 'a', 'data')),
      b: ScheduleAuthorityStore.open(join(root, 'b', 'data')),
    };
    authority.a.initializeApp(APP, [structuredClone(initial)]);
    authority.b.initializeApp(APP, [structuredClone(initial)]);
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    let markClaim!: () => void;
    const claimed = new Promise<void>(resolve => { markClaim = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    try {
      useReplica('a');
      scheduler.setScheduleAuthorityStore(authority.a);
      scheduler.setDurableScheduleGate({
        claimOccurrence: async input => {
          const result = await coords.a.claimOccurrence(input);
          if (result.kind === 'claimed') { markClaim(); await held; }
          return result;
        },
        admitOccurrence: input => coords.a.admitOccurrence(input),
        settleOccurrence: input => coords.a.settleOccurrence(input),
      });
      const ticking = scheduler.runSchedulerTickNow();
      await claimed;
      expect(scheduler.setEnabled(initial.id, false)).toEqual({ ok: true });
      release();
      await ticking;
      await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
      expect(authority.a.getRecord(APP, initial.id)?.task).toMatchObject({ enabled: false });
      expect(authority.a.getRecord(APP, initial.id)?.task.lastRunId).toBeUndefined();
      expect(executions).toEqual([]);

      useReplica('b');
      scheduler.setScheduleAuthorityStore(authority.b);
      await scheduler.runSchedulerTickNow();
      await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
      expect(authority.b.getRecord(APP, initial.id)?.task).toMatchObject({
        enabled: true,
        repeat: { completed: 0 },
        nextRunAt: new Date(START + 60_000).toISOString(),
      });
      vi.setSystemTime(START + 60_000);
      await scheduler.runSchedulerTickNow();
      await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
      expect(executions).toEqual(['b']);
      expect(authority.b.getRecord(APP, initial.id)?.task).toMatchObject({ enabled: false, repeat: { completed: 1 } });
    } finally {
      scheduler.setScheduleAuthorityStore(null);
      authority.a.close();
      authority.b.close();
    }
  });

  it('compensates a legacy claim paused between shared and local admission', async () => {
    installBoth(task({ repeat: { times: 1, completed: 0 } }));
    vi.setSystemTime(START + 60_000);
    const executions: Side[] = [];
    scheduler.setExecuteCallback(async () => { executions.push(currentSide); });
    let markClaim!: () => void;
    const claimed = new Promise<void>(resolve => { markClaim = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    useReplica('a');
    scheduler.setDurableScheduleGate({
      claimOccurrence: async input => {
        const result = await coords.a.claimOccurrence(input);
        if (result.kind === 'claimed') { markClaim(); await held; }
        return result;
      },
      admitOccurrence: input => coords.a.admitOccurrence(input),
      settleOccurrence: input => coords.a.settleOccurrence(input),
    });
    const ticking = scheduler.runSchedulerTickNow();
    await claimed;
    expect(scheduler.disableTask('task-lifecycle')).toBe(true);
    release();
    await ticking;
    await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
    expect(executions).toEqual([]);

    await tick('b');
    expect(local('b')).toMatchObject({ enabled: true, repeat: { completed: 0 }, nextRunAt: new Date(START + 120_000).toISOString() });
    vi.setSystemTime(START + 120_000);
    await tick('b');
    expect(executions).toEqual(['b']);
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
