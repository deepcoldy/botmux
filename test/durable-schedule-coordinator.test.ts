import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  createDurableScheduleCoordinator,
  durableScheduleFireKey,
  parseDurableScheduleFireRecord,
  scheduleOccurrenceKey,
} from '../src/services/durable-schedule-coordinator.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import * as scheduler from '../src/core/scheduler.js';
import type { ScheduledTask } from '../src/types.js';

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-daily-01',
    workingDir: tmpdir(),
    name: 'Daily Report',
    prompt: 'generate daily report',
    schedule: 'every day at 09:00',
    parsed: { kind: 'cron', expr: '0 9 * * *', display: '09:00' },
    chatId: 'oc_chat_1',
    chatType: 'group',
    larkAppId: 'cli_sched_a',
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    nextRunAt: '2026-12-02T09:00:00.000Z',
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  scheduler.setDurableScheduleGate(null);
  scheduler.setExecuteCallback(null as unknown as Parameters<typeof scheduler.setExecuteCallback>[0]);
  scheduler.setScheduleAuthorityStore(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('durable schedule coordinator', () => {
  it('derives deterministic occurrence keys across replicas for cron, once, and until-done deadlines', () => {
    const cronTask = makeTask({ nextRunAt: '2026-12-02T09:00:00.000Z' });
    const k1 = scheduleOccurrenceKey({ task: cronTask, deadlineDue: false, now: 1_000 });
    const k2 = scheduleOccurrenceKey({ task: cronTask, deadlineDue: false, now: 9_999 });
    expect(k1).toBe(k2);
    expect(k1).toBe(`due:${Math.floor(Date.parse('2026-12-02T09:00:00.000Z') / 1_000)}`);

    const onceTask = makeTask({
      parsed: { kind: 'once', runAt: '2026-12-02T10:30:00.000Z', display: 'once' },
      nextRunAt: '2026-12-02T10:30:00.000Z',
    });
    expect(scheduleOccurrenceKey({ task: onceTask, deadlineDue: false }))
      .toBe(`once:${Math.floor(Date.parse('2026-12-02T10:30:00.000Z') / 1_000)}`);

    const deadlineTask = makeTask({
      untilDone: { status: 'open', attempts: 0, deadline: '2026-12-02T18:00:00.000Z' },
    });
    expect(scheduleOccurrenceKey({ task: deadlineTask, deadlineDue: true }))
      .toBe(`deadline:${Math.floor(Date.parse('2026-12-02T18:00:00.000Z') / 1_000)}`);
    const deadlineRetryTask = makeTask({
      untilDone: { status: 'open', attempts: 0, deadline: '2026-12-02T18:00:00.000Z', finalFailures: 1 },
    });
    expect(scheduleOccurrenceKey({ task: deadlineRetryTask, deadlineDue: true }))
      .toBe(`deadline:${Math.floor(Date.parse('2026-12-02T18:00:00.000Z') / 1_000)}:retry:1`);

    // Interval tasks map to a deterministic anchor-grid slot independent of sub-period phase skew.
    const intervalA = makeTask({
      parsed: { kind: 'interval', minutes: 5, display: '5m' },
      createdAt: '2026-12-02T12:00:00.000Z',
      nextRunAt: '2026-12-02T12:05:05.000Z',
    });
    const intervalB = makeTask({
      parsed: { kind: 'interval', minutes: 5, display: '5m' },
      createdAt: '2026-12-02T12:00:00.000Z',
      nextRunAt: '2026-12-02T12:05:35.000Z',
    });
    expect(scheduleOccurrenceKey({ task: intervalA, deadlineDue: false })).toBe('interval:5:1');
    expect(scheduleOccurrenceKey({ task: intervalB, deadlineDue: false })).toBe('interval:5:1');
  });

  it('deduplicates concurrent multi-replica claims and yields while draining', async () => {
    const now = 50_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    let podADraining = true;

    const coordA = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      shouldYield: () => (podADraining ? { yield: true, reason: 'operator_drain' } : { yield: false }),
    });
    const coordB = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-b',
      ownerId: 'sched-b',
      now: () => now,
      shouldYield: () => ({ yield: false }),
    });
    const coordC = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-c',
      ownerId: 'sched-c',
      now: () => now,
      shouldYield: () => ({ yield: false }),
    });

    const task = makeTask();
    // Draining replica A yields cleanly without writing a claim.
    await expect(coordA.claimOccurrence({
      task, larkAppId: 'cli_sched_a', deadlineDue: false, nextRunAt: task.nextRunAt, runId: 'run-a1',
    })).resolves.toEqual({ kind: 'yielded', reason: 'operator_drain' });

    // Healthy replicas B and C race concurrently -> exactly one wins!
    const [resB, resC] = await Promise.all([
      coordB.claimOccurrence({
        task, larkAppId: 'cli_sched_a', deadlineDue: false, nextRunAt: task.nextRunAt, runId: 'run-b1',
      }),
      coordC.claimOccurrence({
        task, larkAppId: 'cli_sched_a', deadlineDue: false, nextRunAt: task.nextRunAt, runId: 'run-c1',
      }),
    ]);
    const winners = [resB, resC].filter(r => r.kind === 'claimed');
    expect(winners).toHaveLength(1);
    const winnerId = winners[0]!.record.ownerReplicaId;

    // Once pod-a resumes and evaluates the same occurrence, it sees already_claimed with winner's identity.
    podADraining = false;
    const afterResume = await coordA.claimOccurrence({
      task, larkAppId: 'cli_sched_a', deadlineDue: false, nextRunAt: task.nextRunAt, runId: 'run-a2',
    });
    expect(afterResume).toMatchObject({
      kind: 'already_claimed',
      record: { ownerReplicaId: winnerId, taskId: task.id, larkAppId: 'cli_sched_a' },
    });
    await store.close();
  });

  it('fails closed on store errors and corrupt existing records', async () => {
    const now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const warnings: string[] = [];
    const task = makeTask();
    const occKey = scheduleOccurrenceKey({ task, deadlineDue: false });
    const key = durableScheduleFireKey('cli_sched_a', task.id, occKey);

    // Inject corrupt auxiliary record under the exact schedule fire key.
    const lease = await store.acquireSessionLease({ sessionKey: key, ownerId: 'seed', leaseDurationMs: 5_000 });
    if (lease.kind !== 'acquired') throw new Error('expected lease');
    await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value: { corrupt: true } });
    await store.releaseSessionLease(lease.lease);

    const coord = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      onWarn: msg => warnings.push(msg),
    });
    await expect(coord.claimOccurrence({
      task, larkAppId: 'cli_sched_a', deadlineDue: false, nextRunAt: task.nextRunAt, runId: 'run-1',
    })).resolves.toEqual({ kind: 'unavailable', reason: 'corrupt_existing_claim' });
    expect(warnings.length).toBeGreaterThan(0);

    // Store throwing fails closed.
    const brokenStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      acquireSessionLease: async () => { throw new Error('db_down'); },
    });
    const brokenCoord = createDurableScheduleCoordinator({
      store: brokenStore,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      onWarn: msg => warnings.push(msg),
    });
    await expect(brokenCoord.claimOccurrence({
      task, larkAppId: 'cli_sched_a', deadlineDue: false, nextRunAt: task.nextRunAt, runId: 'run-2',
    })).resolves.toEqual({ kind: 'unavailable', reason: 'store_error' });

    expect(() => parseDurableScheduleFireRecord(null)).toThrow();
    await store.close();
  });

  it('prunes expired claims when deleteAuxiliaryState is available and degrades gracefully otherwise', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    // #4316 lands the real deleteAuxiliaryState on the base SQLite store; the
    // degrade-gracefully case must use an explicit capability-less store.
    const storeWithoutDelete = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      deleteAuxiliaryState: undefined,
    }) as SqliteDurableCoordinationStore;
    const coordNoDelete = createDurableScheduleCoordinator({
      store: storeWithoutDelete,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      retentionMs: 5_000,
    });
    await coordNoDelete.claimOccurrence({
      task: makeTask({ id: 'task-old', nextRunAt: '2026-12-02T08:00:00.000Z' }),
      larkAppId: 'cli_sched_a',
      deadlineDue: false,
      nextRunAt: '2026-12-02T08:00:00.000Z',
      runId: 'run-old',
    });
    // Base SqliteDurableCoordinationStore without deleteAuxiliaryState returns supported:false.
    await expect(coordNoDelete.pruneExpiredClaims()).resolves.toMatchObject({ supported: false });

    // With an optional deleteAuxiliaryState capability, expired claims are pruned while fresh ones stay.
    const deletedKeys: string[] = [];
    const storeWithDelete = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      deleteAuxiliaryState: async (arg: { lease: { sessionKey: string }; expectedRevision: number }) => {
        deletedKeys.push(arg.lease.sessionKey);
        return { kind: 'deleted' };
      },
    });
    now = 20_000; // past 10_000 + 5_000
    const coordWithDelete = createDurableScheduleCoordinator({
      store: storeWithDelete,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => now,
      retentionMs: 5_000,
    });
    await coordWithDelete.claimOccurrence({
      task: makeTask({ id: 'task-fresh', nextRunAt: '2026-12-02T09:00:00.000Z' }),
      larkAppId: 'cli_sched_a',
      deadlineDue: false,
      nextRunAt: '2026-12-02T09:00:00.000Z',
      runId: 'run-fresh',
    });
    const pruned = await coordWithDelete.pruneExpiredClaims();
    expect(pruned).toMatchObject({ supported: true, scanned: 2, deleted: 1 });
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]).toContain('task-old');
    await store.close();
  });

  it('integrates with scheduler.runSchedulerTickNow: draining replica yields, peer runs once, resumed replica aligns without refiring', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-sched-coord-'));
    tempDirs.push(dir);
    const prevDataDir = config.session.dataDir;
    const prevScope = scheduleStore.getScheduleScope();
    config.session.dataDir = join(dir, 'data');
    scheduleStore.setScheduleScope('cli_sched_e2e');
    scheduler.setOwnerFilter('cli_sched_e2e', true);

    try {
      const dueIso = new Date(Date.now() - 2_000).toISOString();
      const task: ScheduledTask = {
        id: 'task-once-e2e',
        workingDir: config.session.dataDir,
        name: 'One-shot migration check',
        prompt: 'check once',
        schedule: 'once',
        parsed: { kind: 'once', runAt: dueIso, display: 'once' },
        chatId: 'oc_chat_e2e',
        chatType: 'group',
        larkAppId: 'cli_sched_e2e',
        enabled: true,
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        nextRunAt: dueIso,
      };
      scheduleStore.importTasks('cli_sched_e2e', [[task.id, task]]);

      const coordStore = new SqliteDurableCoordinationStore(':memory:');
      const executedOn: string[] = [];
      let currentReplica = 'pod-a';
      scheduler.setExecuteCallback(async fired => {
        executedOn.push(`${currentReplica}:${fired.id}`);
      });

      // 1. Replica A is draining -> ticks -> yields, does NOT execute, keeps nextRunAt intact.
      let aDraining = true;
      const coordA = createDurableScheduleCoordinator({
        store: coordStore,
        replicaId: 'pod-a',
        ownerId: 'daemon-a',
        shouldYield: () => ({ yield: aDraining, reason: aDraining ? 'operator_drain' : 'none' }),
      });
      scheduler.setDurableScheduleGate(coordA.gate);
      await scheduler.runSchedulerTickNow();
      expect(executedOn).toEqual([]);
      expect(scheduleStore.getTask(task.id, 'cli_sched_e2e')?.nextRunAt).toBe(dueIso);

      // 2. Peer Replica B claims the exact occurrence in the shared store (simulating peer execution).
      const coordB = createDurableScheduleCoordinator({
        store: coordStore,
        replicaId: 'pod-b',
        ownerId: 'daemon-b',
      });
      const peerClaim = await coordB.claimOccurrence({
        task,
        larkAppId: 'cli_sched_e2e',
        deadlineDue: false,
        nextRunAt: dueIso,
        runId: 'peer-run-1',
      });
      expect(peerClaim.kind).toBe('claimed');

      // 3. Replica A resumes -> ticks -> observes already_claimed -> does NOT fire and aligns local task!
      aDraining = false;
      currentReplica = 'pod-a';
      await scheduler.runSchedulerTickNow();
      expect(executedOn).toEqual([]);
      const aligned = scheduleStore.getTask(task.id, 'cli_sched_e2e');
      expect(aligned?.lastRunAt).toBeDefined();
      expect(aligned?.nextRunAt).toBeUndefined();

      // 4. Manual run bypasses automatic occurrence dedupe so operator force-run still works.
      scheduleStore.requestRunNow(task.id, undefined, 'cli_sched_e2e');
      await scheduler.runSchedulerTickNow();
      expect(executedOn).toEqual(['pod-a:task-once-e2e']);

      await coordStore.close();
    } finally {
      config.session.dataDir = prevDataDir;
      if (prevScope) scheduleStore.setScheduleScope(prevScope);
    }
  });

  it('keeps interval replicas phase-locked across multi-period ms boundaries and bootstrap 30s skew', async () => {
    const createdMs = Date.parse('2026-12-02T12:00:00.000Z');
    let coordNow = createdMs + 5 * 60_000 + 1_020; // T1 crosses second boundary relative to T0 (.995)
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => coordNow });
    const coordA = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-a',
      ownerId: 'sched-a',
      now: () => coordNow,
    });
    const coordB = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-b',
      ownerId: 'sched-b',
      now: () => coordNow,
    });

    // Bootstrap skew: Replica A at +0.995s, Replica B 30s out of phase at +30.500s.
    let taskA = makeTask({
      id: 'task-interval-5m',
      parsed: { kind: 'interval', minutes: 5, display: '5m' },
      createdAt: new Date(createdMs).toISOString(),
      nextRunAt: new Date(createdMs + 5 * 60_000 + 995).toISOString(),
    });
    let taskB = makeTask({
      id: 'task-interval-5m',
      parsed: { kind: 'interval', minutes: 5, display: '5m' },
      createdAt: new Date(createdMs).toISOString(),
      nextRunAt: new Date(createdMs + 5 * 60_000 + 30_500).toISOString(),
    });

    for (let cycle = 1; cycle <= 5; cycle += 1) {
      // Winner A starts at T0 with .995ms; coordinator clock T1 is +25ms later (crosses second boundary).
      const startedAtA = taskA.nextRunAt!;
      coordNow = Date.parse(startedAtA) + 25;
      const plannedNextA = scheduler.computeNextRun(taskA.parsed, startedAtA)!;
      const claimA = await coordA.claimOccurrence({
        task: taskA,
        larkAppId: 'cli_sched_a',
        deadlineDue: false,
        nextRunAt: taskA.nextRunAt,
        plannedNextRunAt: plannedNextA,
        runId: `run-a-${cycle}`,
      });
      expect(claimA.kind).toBe('claimed');
      taskA = { ...taskA, lastRunAt: startedAtA, nextRunAt: plannedNextA };

      // Replica B evaluates the same logical cycle (even 30s later on cycle 1) and must hit already_claimed
      // and adopt plannedNextRunAt byte-for-byte.
      coordNow = Math.max(coordNow, Date.parse(taskB.nextRunAt!) + 10);
      const claimB = await coordB.claimOccurrence({
        task: taskB,
        larkAppId: 'cli_sched_a',
        deadlineDue: false,
        nextRunAt: taskB.nextRunAt,
        plannedNextRunAt: scheduler.computeNextRun(taskB.parsed, taskB.nextRunAt!)!,
        runId: `run-b-${cycle}`,
      });
      expect(claimB.kind).toBe('already_claimed');
      if (claimB.kind === 'already_claimed') {
        expect(claimB.record.plannedNextRunAt).toBe(plannedNextA);
        taskB = {
          ...taskB,
          lastRunAt: new Date(claimB.record.claimedAt).toISOString(),
          nextRunAt: claimB.record.plannedNextRunAt,
        };
      }
      expect(taskB.nextRunAt).toBe(taskA.nextRunAt);
    }

    await store.close();
  });

  it('converges losing replica on untilDone deadline claim instead of becoming a zombie emitter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-sched-untildone-'));
    tempDirs.push(dir);
    const prevDataDir = config.session.dataDir;
    const prevScope = scheduleStore.getScheduleScope();
    config.session.dataDir = join(dir, 'data');
    scheduleStore.setScheduleScope('cli_sched_ud');
    scheduler.setOwnerFilter('cli_sched_ud', true);

    try {
      const nowMs = Date.now();
      const deadlineIso = new Date(nowMs - 5_000).toISOString();
      const createdIso = new Date(nowMs - 10 * 60_000).toISOString();
      const task: ScheduledTask = {
        id: 'task-until-done-deadline',
        workingDir: config.session.dataDir,
        name: 'Watch PR until merged',
        prompt: 'check PR status',
        schedule: '1m',
        parsed: { kind: 'interval', minutes: 1, display: '1m' },
        chatId: 'oc_chat_ud',
        chatType: 'group',
        larkAppId: 'cli_sched_ud',
        enabled: true,
        createdAt: createdIso,
        nextRunAt: new Date(nowMs - 2_000).toISOString(),
        untilDone: {
          status: 'open',
          attempts: 3,
          deadline: deadlineIso,
        },
      };
      scheduleStore.importTasks('cli_sched_ud', [[task.id, task]]);

      const coordStore = new SqliteDurableCoordinationStore(':memory:');
      const executed: string[] = [];
      scheduler.setExecuteCallback(async fired => {
        executed.push(fired.id);
      });

      // Winner replica claims the closing deadline occurrence first.
      const winnerCoord = createDurableScheduleCoordinator({
        store: coordStore,
        replicaId: 'pod-winner',
        ownerId: 'daemon-winner',
      });
      const winnerClaim = await winnerCoord.claimOccurrence({
        task,
        larkAppId: 'cli_sched_ud',
        deadlineDue: true,
        nextRunAt: task.nextRunAt,
        runId: 'winner-closing-run',
      });
      expect(winnerClaim.kind).toBe('claimed');
      if (winnerClaim.kind !== 'claimed') throw new Error('expected winner claim');
      const settledAt = Date.now();
      await winnerCoord.settleOccurrence({
        task,
        larkAppId: 'cli_sched_ud',
        runId: 'winner-closing-run',
        occurrenceKey: winnerClaim.record.occurrenceKey,
        settlement: {
          outcome: 'ok',
          settledAt,
          untilDone: {
            ...task.untilDone!,
            status: 'expired',
            expiredAt: new Date(settledAt).toISOString(),
          },
        },
      });

      // Losing replica runs scheduler tick at/after deadline: sees already_claimed and MUST close
      // its local untilDone task cleanly without latching winner's finalRunId or scheduling regular runs.
      const loserCoord = createDurableScheduleCoordinator({
        store: coordStore,
        replicaId: 'pod-loser',
        ownerId: 'daemon-loser',
      });
      scheduler.setDurableScheduleGate(loserCoord.gate);
      await scheduler.runSchedulerTickNow();

      expect(executed).toEqual([]);
      const loserTask = scheduleStore.getTask(task.id, 'cli_sched_ud');
      expect(loserTask).toMatchObject({
        enabled: false,
        disabledReason: 'once_completed',
        untilDone: { status: 'expired' },
      });
      expect(loserTask?.nextRunAt).toBeUndefined();
      expect(loserTask?.untilDone?.finalRunId).toBeUndefined();

      // Subsequent ticks on the losing replica must NEVER dispatch zombie regular runs.
      for (let i = 0; i < 4; i += 1) {
        await scheduler.runSchedulerTickNow();
      }
      expect(executed).toEqual([]);

      await coordStore.close();
    } finally {
      config.session.dataDir = prevDataDir;
      if (prevScope) scheduleStore.setScheduleScope(prevScope);
    }
  });

  it('opportunistically prunes expired claims after gcIntervalMs when deleteAuxiliaryState is available', async () => {
    let now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const deletedKeys: string[] = [];
    const storeWithDelete = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      deleteAuxiliaryState: async (arg: { lease: { sessionKey: string }; expectedRevision: number }) => {
        deletedKeys.push(arg.lease.sessionKey);
        return { kind: 'deleted' };
      },
    });
    const coord = createDurableScheduleCoordinator({
      store: storeWithDelete,
      replicaId: 'pod-gc',
      ownerId: 'sched-gc',
      now: () => now,
      retentionMs: 5_000,
      gcIntervalMs: 10_000,
    });
    await coord.claimOccurrence({
      task: makeTask({ id: 'task-gc-old', nextRunAt: '2026-12-02T08:00:00.000Z' }),
      larkAppId: 'cli_sched_a',
      deadlineDue: false,
      nextRunAt: '2026-12-02T08:00:00.000Z',
      runId: 'run-gc-1',
    });
    expect(deletedKeys).toEqual([]);

    // Advance past both retentionMs and gcIntervalMs: the next claimOccurrence triggers background GC.
    now = 25_000;
    await coord.claimOccurrence({
      task: makeTask({ id: 'task-gc-new', nextRunAt: '2026-12-02T09:00:00.000Z' }),
      larkAppId: 'cli_sched_a',
      deadlineDue: false,
      nextRunAt: '2026-12-02T09:00:00.000Z',
      runId: 'run-gc-2',
    });
    const deadline = Date.now() + 2_000;
    while (deletedKeys.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]).toContain('task-gc-old');
    await store.close();
  });
});
