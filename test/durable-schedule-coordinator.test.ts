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
    name: 'Daily Report',
    prompt: 'generate daily report',
    schedule: 'every day at 09:00',
    parsed: { kind: 'cron', expr: '0 9 * * *' },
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
      parsed: { kind: 'once', runAt: '2026-12-02T10:30:00.000Z' },
      nextRunAt: '2026-12-02T10:30:00.000Z',
    });
    expect(scheduleOccurrenceKey({ task: onceTask, deadlineDue: false }))
      .toBe(`once:${Math.floor(Date.parse('2026-12-02T10:30:00.000Z') / 1_000)}`);

    const deadlineTask = makeTask({
      untilDone: { status: 'open', deadline: '2026-12-02T18:00:00.000Z' },
    });
    expect(scheduleOccurrenceKey({ task: deadlineTask, deadlineDue: true }))
      .toBe(`deadline:${Math.floor(Date.parse('2026-12-02T18:00:00.000Z') / 1_000)}`);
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
    const coordNoDelete = createDurableScheduleCoordinator({
      store,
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
        name: 'One-shot migration check',
        prompt: 'check once',
        schedule: 'once',
        parsed: { kind: 'once', runAt: dueIso },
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
      scheduleStore.requestRunNow(task.id, 'cli_sched_e2e');
      await scheduler.runSchedulerTickNow();
      expect(executedOn).toEqual(['pod-a:task-once-e2e']);

      await coordStore.close();
    } finally {
      config.session.dataDir = prevDataDir;
      if (prevScope) scheduleStore.setScheduleScope(prevScope);
    }
  });
});
