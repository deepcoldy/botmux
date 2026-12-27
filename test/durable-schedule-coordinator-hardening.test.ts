import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { DurableAuxiliaryStateRecord, DurableCoordinationStore, DurableJson } from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  createDurableScheduleCoordinator,
  durableScheduleFireKey,
  durableScheduleRepeatStateKey,
  durableUntilDoneTerminalKey,
  parseDurableScheduleFireRecord,
  scheduleOccurrenceKey,
} from '../src/services/durable-schedule-coordinator.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_sched_hardening';

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-hardening-01',
    workingDir: tmpdir(),
    name: 'Hardening Schedule',
    prompt: 'run hardening check',
    schedule: '30 1 * * *',
    parsed: { kind: 'cron', expr: '30 1 * * *', display: '01:30' },
    chatId: 'oc_chat_hardening',
    chatType: 'group',
    larkAppId: APP,
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    nextRunAt: '2027-11-07T06:30:00.000Z',
    ...overrides,
  };
}

async function seedAuxiliaryRecord(
  store: DurableCoordinationStore,
  key: string,
  value: DurableJson,
  ownerId = 'seed-owner',
): Promise<void> {
  const lease = await store.acquireSessionLease({
    sessionKey: key,
    ownerId,
    leaseDurationMs: 15_000,
  });
  if (lease.kind !== 'acquired') throw new Error(`failed to acquire seed lease for ${key}`);
  try {
    const written = await store.writeAuxiliaryState({
      lease: lease.lease,
      expectedRevision: null,
      value,
    });
    if (written.kind !== 'written') throw new Error(`failed to seed ${key}: ${written.kind}`);
  } finally {
    await store.releaseSessionLease(lease.lease);
  }
}

describe('durable schedule coordinator hardening', () => {
  describe('DST fold-pair ownership, same-second guard, and cross-wall-time conflict', () => {
    it('transfers ownership, runId, and fresh timestamps when finalizing a crashed pending fold pair', async () => {
      let now = 10_000;
      const retentionMs = 5_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const firstAt = '2027-11-07T05:30:00.000Z';
        const secondAt = '2027-11-07T06:30:00.000Z';
        const plannedNext = '2027-11-08T06:30:00.000Z';
        const cronWallTime = Date.UTC(2027, 10, 7, 1, 30, 0);
        const task = makeTask({ nextRunAt: secondAt });

        const firstOcc = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: firstAt });
        const secondOcc = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: secondAt });
        const firstKey = durableScheduleFireKey(APP, task.id, firstOcc);
        const secondKey = durableScheduleFireKey(APP, task.id, secondOcc);

        // Simulate replica A crashing after writing secondKey(pending) + firstKey, before finalization.
        await seedAuxiliaryRecord(store, secondKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: secondOcc,
          ownerReplicaId: 'pod-a',
          runId: 'run-a-crashed',
          claimedAt: 10_000,
          expiresAt: 15_000,
          occurrenceRunAt: secondAt,
          cronWallTime,
          plannedNextRunAt: plannedNext,
          foldPairPending: true,
        });
        await seedAuxiliaryRecord(store, firstKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: firstOcc,
          ownerReplicaId: 'pod-a',
          runId: 'run-a-crashed',
          claimedAt: 10_000,
          expiresAt: 15_000,
          occurrenceRunAt: secondAt,
          cronWallTime,
          plannedNextRunAt: plannedNext,
        });

        now = 14_000;
        const coordB = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-b',
          ownerId: 'sched-b',
          now: () => now,
          retentionMs,
        });
        const coordC = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-c',
          ownerId: 'sched-c',
          now: () => now,
          retentionMs,
        });

        const takeover = await coordB.claimOccurrence({
          task,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: secondAt,
          firstFoldAt: firstAt,
          cronWallTime,
          plannedNextRunAt: plannedNext,
          runId: 'run-b-adopter',
        });
        expect(takeover.kind).toBe('claimed');
        if (takeover.kind !== 'claimed') throw new Error('expected takeover claim');
        expect(takeover.record).toMatchObject({
          ownerReplicaId: 'pod-b',
          runId: 'run-b-adopter',
          claimedAt: 14_000,
          expiresAt: 14_000 + retentionMs,
          plannedNextRunAt: plannedNext,
          occurrenceRunAt: secondAt,
          cronWallTime,
        });
        expect(takeover.record.foldPairPending).toBeUndefined();

        // First-fold fence metadata stays aligned with the adopting replica and runId.
        const syncedFirst = parseDurableScheduleFireRecord((await store.readAuxiliaryState(firstKey))!.value);
        expect(syncedFirst).toMatchObject({
          ownerReplicaId: 'pod-b',
          runId: 'run-b-adopter',
          claimedAt: 14_000,
          expiresAt: 14_000 + retentionMs,
        });

        // Downstream admit & settle with adopter's runId succeed; old runId is fenced out.
        const admitted = await coordB.admitOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-b-adopter',
          occurrenceKey: secondOcc,
        });
        expect(admitted.kind).toBe('admitted');

        const oldSettle = await coordB.settleOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-a-crashed',
          occurrenceKey: secondOcc,
          settlement: {
            outcome: 'ok',
            settledAt: 14_500,
            repeat: { completed: 1, exhausted: false },
          },
        });
        expect(oldSettle).toEqual({ kind: 'unavailable', reason: 'run_mismatch' });

        const settled = await coordB.settleOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-b-adopter',
          occurrenceKey: secondOcc,
          settlement: {
            outcome: 'ok',
            settledAt: 14_500,
            repeat: { completed: 1, exhausted: false },
          },
        });
        expect(settled.kind).toBe('settled');

        // Any third replica observing the same fold pair gets already_claimed with pod-b's identity.
        const peerResult = await coordC.claimOccurrence({
          task,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: secondAt,
          firstFoldAt: firstAt,
          cronWallTime,
          plannedNextRunAt: plannedNext,
          runId: 'run-c-observer',
        });
        expect(peerResult).toMatchObject({
          kind: 'already_claimed',
          record: { ownerReplicaId: 'pod-b', runId: 'run-b-adopter' },
        });
      } finally {
        await store.close();
      }
    });

    it('refuses to promote a pending fold pair when called with stale: true', async () => {
      const now = 20_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const firstAt = '2027-11-07T05:30:00.000Z';
        const secondAt = '2027-11-07T06:30:00.000Z';
        const cronWallTime = Date.UTC(2027, 10, 7, 1, 30, 0);
        const task = makeTask({ nextRunAt: secondAt });

        const firstOcc = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: firstAt });
        const secondOcc = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: secondAt });
        const firstKey = durableScheduleFireKey(APP, task.id, firstOcc);
        const secondKey = durableScheduleFireKey(APP, task.id, secondOcc);

        await seedAuxiliaryRecord(store, secondKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: secondOcc,
          ownerReplicaId: 'pod-a',
          runId: 'run-a-pending',
          claimedAt: 10_000,
          expiresAt: 60_000,
          occurrenceRunAt: secondAt,
          cronWallTime,
          foldPairPending: true,
        });
        await seedAuxiliaryRecord(store, firstKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: firstOcc,
          ownerReplicaId: 'pod-a',
          runId: 'run-a-pending',
          claimedAt: 10_000,
          expiresAt: 60_000,
          occurrenceRunAt: secondAt,
          cronWallTime,
        });

        const coordB = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-b',
          ownerId: 'sched-b',
          now: () => now,
        });
        const staleResult = await coordB.claimOccurrence({
          task,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: secondAt,
          firstFoldAt: firstAt,
          cronWallTime,
          stale: true,
          runId: 'run-b-stale',
        });
        expect(staleResult).toEqual({ kind: 'stale', reason: 'stale_unclaimed' });

        const stillPending = parseDurableScheduleFireRecord((await store.readAuxiliaryState(secondKey))!.value);
        expect(stillPending.foldPairPending).toBe(true);
        expect(stillPending.runId).toBe('run-a-pending');
      } finally {
        await store.close();
      }
    });

    it('falls back to standard single-key claim without self-locking when firstFoldAt and nextRunAt share the same UTC second', async () => {
      const now = 30_000;
      const base = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      // Wrap with strict non-reentrant lease semantics so nested locking on the same key returns occupied.
      const heldKeys = new Set<string>();
      const strictStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        acquireSessionLease: async (arg: Parameters<DurableCoordinationStore['acquireSessionLease']>[0]) => {
          if (heldKeys.has(arg.sessionKey)) {
            return {
              kind: 'occupied' as const,
              holder: {
                sessionKey: arg.sessionKey,
                ownerId: arg.ownerId,
                epoch: 1,
                leaseUntil: now + arg.leaseDurationMs,
              },
            };
          }
          const res = await base.acquireSessionLease(arg);
          if (res.kind === 'acquired') heldKeys.add(arg.sessionKey);
          return res;
        },
        releaseSessionLease: async (lease: Parameters<DurableCoordinationStore['releaseSessionLease']>[0]) => {
          heldKeys.delete(lease.sessionKey);
          return base.releaseSessionLease(lease);
        },
      }) as DurableCoordinationStore;

      try {
        const task = makeTask({ nextRunAt: '2027-11-07T06:30:00.900Z' });
        const coord = createDurableScheduleCoordinator({
          store: strictStore,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });
        const res = await coord.claimOccurrence({
          task,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: '2027-11-07T06:30:00.900Z',
          firstFoldAt: '2027-11-07T06:30:00.100Z',
          cronWallTime: Date.UTC(2027, 10, 7, 1, 30, 0),
          plannedNextRunAt: '2027-11-08T06:30:00.000Z',
          runId: 'run-same-sec',
        });
        expect(res.kind).toBe('claimed');
        if (res.kind === 'claimed') {
          expect(res.record.runId).toBe('run-same-sec');
          expect(res.record.foldPairPending).toBeUndefined();
        }
        expect(heldKeys.size).toBe(0);
      } finally {
        await base.close();
      }
    });

    it('finalizes secondKey as claimed when firstKey write conflicts with a different cronWallTime', async () => {
      const now = 40_000;
      const base = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const firstAt = '2027-04-04T02:30:00.000Z';
      const secondAt = '2027-04-04T03:30:00.000Z';
      const task = makeTask({ nextRunAt: secondAt });
      const firstOcc = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: firstAt });
      const secondOcc = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: secondAt });
      const firstKey = durableScheduleFireKey(APP, task.id, firstOcc);
      const secondKey = durableScheduleFireKey(APP, task.id, secondOcc);

      const differentWallPeer: DurableAuxiliaryStateRecord = {
        stateKey: firstKey,
        revision: 1,
        updatedAt: now,
        value: {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: firstOcc,
          ownerReplicaId: 'pod-other',
          runId: 'run-different-wall',
          claimedAt: now - 1_000,
          expiresAt: now + 60_000,
          occurrenceRunAt: firstAt,
          cronWallTime: Date.UTC(2027, 3, 3, 22, 30, 0),
          plannedNextRunAt: '2027-04-04T04:30:00.000Z',
        },
      };

      const conflictStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        writeAuxiliaryState: async (arg: Parameters<DurableCoordinationStore['writeAuxiliaryState']>[0]) => {
          if (arg.lease.sessionKey === firstKey) {
            return { kind: 'conflict' as const, current: differentWallPeer };
          }
          return base.writeAuxiliaryState(arg);
        },
      }) as DurableCoordinationStore;

      try {
        const coord = createDurableScheduleCoordinator({
          store: conflictStore,
          replicaId: 'pod-b',
          ownerId: 'sched-b',
          now: () => now,
        });
        const res = await coord.claimOccurrence({
          task,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: secondAt,
          firstFoldAt: firstAt,
          cronWallTime: Date.UTC(2027, 3, 3, 23, 30, 0),
          plannedNextRunAt: '2027-04-05T03:30:00.000Z',
          runId: 'run-second-valid',
        });
        expect(res.kind).toBe('claimed');
        if (res.kind === 'claimed') {
          expect(res.record.runId).toBe('run-second-valid');
          expect(res.record.foldPairPending).toBeUndefined();
        }
        const storedSecond = parseDurableScheduleFireRecord((await base.readAuxiliaryState(secondKey))!.value);
        expect(storedSecond.foldPairPending).toBeUndefined();
        expect(storedSecond.runId).toBe('run-second-valid');
      } finally {
        await base.close();
      }
    });
  });

  describe('clock-skew monotonic repeat-state progression', () => {
    it('advances repeat-state even when the higher-progress replica has a slower wall clock and prevents over-execution', async () => {
      let storeNow = 20_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => storeNow });
      try {
        const baseTask = makeTask({
          id: 'task-repeat-skew',
          parsed: { kind: 'interval', minutes: 1, display: '1m' },
          createdAt: '2026-12-02T12:00:00.000Z',
          repeat: { times: 2, completed: 0 },
        });
        const occ1At = '2026-12-02T12:01:00.000Z';
        const occ2At = '2026-12-02T12:02:00.000Z';
        const occ3At = '2026-12-02T12:03:00.000Z';

        const coordFast = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-fast',
          ownerId: 'sched-fast',
          now: () => 20_000,
        });
        const coordSlow = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-slow',
          ownerId: 'sched-slow',
          now: () => 18_000,
        });
        const coordThird = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-third',
          ownerId: 'sched-third',
          now: () => 21_000,
        });

        // Replica A (fast clock: 20_000) executes occurrence 1 and publishes completed=1, exhausted=false.
        const claim1 = await coordFast.claimOccurrence({
          task: { ...baseTask, nextRunAt: occ1At, repeat: { times: 2, completed: 0 } },
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: occ1At,
          plannedNextRunAt: occ2At,
          runId: 'run-repeat-1',
        });
        expect(claim1.kind).toBe('claimed');
        if (claim1.kind !== 'claimed') throw new Error('expected claim1');
        const settle1 = await coordFast.settleOccurrence({
          task: { ...baseTask, nextRunAt: occ1At, repeat: { times: 2, completed: 0 } },
          larkAppId: APP,
          runId: 'run-repeat-1',
          occurrenceKey: claim1.record.occurrenceKey,
          settlement: {
            outcome: 'ok',
            settledAt: 20_000,
            repeat: { completed: 1, exhausted: false },
          },
        });
        expect(settle1.kind).toBe('settled');

        // Replica B (slow clock: 18_000, 2s behind A) executes final occurrence 2 and publishes completed=2, exhausted=true.
        const claim2 = await coordSlow.claimOccurrence({
          task: { ...baseTask, nextRunAt: occ2At, repeat: { times: 2, completed: 1 } },
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: occ2At,
          plannedNextRunAt: occ3At,
          runId: 'run-repeat-2',
        });
        expect(claim2.kind).toBe('claimed');
        if (claim2.kind !== 'claimed') throw new Error('expected claim2');
        const settle2 = await coordSlow.settleOccurrence({
          task: { ...baseTask, nextRunAt: occ2At, repeat: { times: 2, completed: 1 } },
          larkAppId: APP,
          runId: 'run-repeat-2',
          occurrenceKey: claim2.record.occurrenceKey,
          settlement: {
            outcome: 'ok',
            settledAt: 18_000,
            repeat: { completed: 2, exhausted: true },
          },
        });
        expect(settle2.kind).toBe('settled');

        // Stored repeat-state must reflect completed=2, exhausted=true with non-decreasing settledAt.
        const stateRaw = await store.readAuxiliaryState(durableScheduleRepeatStateKey(APP, baseTask.id));
        expect(stateRaw?.value).toMatchObject({
          completed: 2,
          exhausted: true,
          settledAt: 20_000,
        });

        // Replica C attempting a 3rd run must be blocked by repeat_state(exhausted: true).
        storeNow = 21_000;
        const claim3 = await coordThird.claimOccurrence({
          task: { ...baseTask, nextRunAt: occ3At, repeat: { times: 2, completed: 1 } },
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: occ3At,
          runId: 'run-repeat-3',
        });
        expect(claim3).toMatchObject({
          kind: 'repeat_state',
          state: { completed: 2, exhausted: true },
        });
      } finally {
        await store.close();
      }
    });

    it('advances exhausted false->true at equal completed under clock skew and never regresses completed or exhausted', async () => {
      const now = 50_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const repeatTask = makeTask({
          id: 'task-repeat-mono',
          parsed: { kind: 'interval', minutes: 1, display: '1m' },
          createdAt: '2026-12-02T12:00:00.000Z',
          repeat: { times: 2, completed: 0 },
        });
        const coord = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });

        // Seed existing repeat-state at completed=2, exhausted=false, settledAt=30_000.
        await seedAuxiliaryRecord(store, durableScheduleRepeatStateKey(APP, repeatTask.id), {
          version: 1,
          type: 'botmux.schedule-repeat-state',
          larkAppId: APP,
          taskId: repeatTask.id,
          completed: 2,
          exhausted: false,
          settledAt: 30_000,
        });

        // Same completed=2 but advancing exhausted=true with slower clock settledAt=25_000 must succeed.
        const occA = '2026-12-02T12:05:00.000Z';
        const claimA = await coord.claimOccurrence({
          task: { ...repeatTask, nextRunAt: occA, repeat: { times: 2, completed: 2 } },
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: occA,
          runId: 'run-exhaust',
        });
        expect(claimA.kind).toBe('claimed');
        if (claimA.kind !== 'claimed') throw new Error('expected claimA');
        const settleExhaust = await coord.settleOccurrence({
          task: repeatTask,
          larkAppId: APP,
          runId: 'run-exhaust',
          occurrenceKey: claimA.record.occurrenceKey,
          settlement: {
            outcome: 'ok',
            settledAt: 25_000,
            repeat: { completed: 2, exhausted: true },
          },
        });
        expect(settleExhaust.kind).toBe('settled');
        expect((await store.readAuxiliaryState(durableScheduleRepeatStateKey(APP, repeatTask.id)))?.value)
          .toMatchObject({ completed: 2, exhausted: true, settledAt: 30_000 });

        // Lower-progress settlement with a much newer clock must NOT regress completed or exhausted.
        const occLate = 'due:1900000000';
        const lateKey = durableScheduleFireKey(APP, repeatTask.id, occLate);
        await seedAuxiliaryRecord(store, lateKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: repeatTask.id,
          occurrenceKey: occLate,
          ownerReplicaId: 'pod-a',
          runId: 'run-late-lower',
          claimedAt: 40_000,
          expiresAt: 100_000,
          lifecycle: 'repeat',
        });
        const settleLower = await coord.settleOccurrence({
          task: repeatTask,
          larkAppId: APP,
          runId: 'run-late-lower',
          occurrenceKey: occLate,
          settlement: {
            outcome: 'ok',
            settledAt: 99_000,
            repeat: { completed: 1, exhausted: false },
          },
        });
        expect(settleLower.kind).toBe('settled');
        expect((await store.readAuxiliaryState(durableScheduleRepeatStateKey(APP, repeatTask.id)))?.value)
          .toMatchObject({ completed: 2, exhausted: true, settledAt: 30_000 });

        // Equal completed with exhausted=false and newer clock must NOT un-exhaust.
        const occUnexhaust = 'due:1900000060';
        await seedAuxiliaryRecord(store, durableScheduleFireKey(APP, repeatTask.id, occUnexhaust), {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: repeatTask.id,
          occurrenceKey: occUnexhaust,
          ownerReplicaId: 'pod-a',
          runId: 'run-late-unexhaust',
          claimedAt: 40_000,
          expiresAt: 100_000,
          lifecycle: 'repeat',
        });
        await coord.settleOccurrence({
          task: repeatTask,
          larkAppId: APP,
          runId: 'run-late-unexhaust',
          occurrenceKey: occUnexhaust,
          settlement: {
            outcome: 'ok',
            settledAt: 99_000,
            repeat: { completed: 2, exhausted: false },
          },
        });
        expect((await store.readAuxiliaryState(durableScheduleRepeatStateKey(APP, repeatTask.id)))?.value)
          .toMatchObject({ completed: 2, exhausted: true, settledAt: 30_000 });
      } finally {
        await store.close();
      }
    });
  });

  describe('stale semantics, epoch-0 admission, foldPairPending fence, and terminal immutability', () => {
    it('never turns an expired unadmitted finite-repeat occurrence into a late execution when stale: true', async () => {
      let now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const repeatTask = makeTask({
          id: 'task-stale-unadmitted',
          parsed: { kind: 'interval', minutes: 1, display: '1m' },
          createdAt: '2026-12-02T12:00:00.000Z',
          nextRunAt: '2026-12-02T12:01:00.000Z',
          repeat: { times: 3, completed: 0 },
        });
        const coordA = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
          unadmittedTimeoutMs: 5_000,
        });
        const coordB = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-b',
          ownerId: 'sched-b',
          now: () => now,
          unadmittedTimeoutMs: 5_000,
        });

        const first = await coordA.claimOccurrence({
          task: repeatTask,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: repeatTask.nextRunAt,
          runId: 'run-a-unadmitted',
        });
        expect(first.kind).toBe('claimed');
        if (first.kind !== 'claimed') throw new Error('expected first claim');

        // Advance well past unadmittedTimeoutMs; replica B arrives with stale: true.
        now = 20_000;
        const staleObs = await coordB.claimOccurrence({
          task: repeatTask,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: repeatTask.nextRunAt,
          stale: true,
          runId: 'run-b-stale',
        });
        expect(staleObs).toEqual({ kind: 'stale', reason: 'stale_unclaimed' });

        // Underlying claim was not overwritten by the stale observer.
        const fireKey = durableScheduleFireKey(APP, repeatTask.id, first.record.occurrenceKey);
        const stored = parseDurableScheduleFireRecord((await store.readAuxiliaryState(fireKey))!.value);
        expect(stored.ownerReplicaId).toBe('pod-a');
        expect(stored.runId).toBe('run-a-unadmitted');
      } finally {
        await store.close();
      }
    });

    it('treats admittedAt === 0 as durably admitted and prevents timeout preemption', async () => {
      let now = 0;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const repeatTask = makeTask({
          id: 'task-epoch-zero',
          parsed: { kind: 'interval', minutes: 1, display: '1m' },
          createdAt: '2026-12-02T12:00:00.000Z',
          nextRunAt: '2026-12-02T12:01:00.000Z',
          repeat: { times: 2, completed: 0 },
        });
        const coordA = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
          unadmittedTimeoutMs: 5_000,
        });
        const coordB = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-b',
          ownerId: 'sched-b',
          now: () => now,
          unadmittedTimeoutMs: 5_000,
        });

        const claimA = await coordA.claimOccurrence({
          task: repeatTask,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: repeatTask.nextRunAt,
          runId: 'run-epoch-0',
        });
        expect(claimA.kind).toBe('claimed');
        if (claimA.kind !== 'claimed') throw new Error('expected claimA');

        const admit1 = await coordA.admitOccurrence({
          task: repeatTask,
          larkAppId: APP,
          runId: 'run-epoch-0',
          occurrenceKey: claimA.record.occurrenceKey,
        });
        expect(admit1).toMatchObject({ kind: 'admitted', record: { admittedAt: 0 } });

        // Re-admitting later must preserve admittedAt === 0 idempotently.
        now = 2_000;
        const admit2 = await coordA.admitOccurrence({
          task: repeatTask,
          larkAppId: APP,
          runId: 'run-epoch-0',
          occurrenceKey: claimA.record.occurrenceKey,
        });
        expect(admit2).toMatchObject({ kind: 'admitted', record: { admittedAt: 0 } });

        // Even well past unadmittedTimeoutMs, replica B must NOT preempt the admitted claim.
        now = 60_000;
        const claimB = await coordB.claimOccurrence({
          task: repeatTask,
          larkAppId: APP,
          deadlineDue: false,
          nextRunAt: repeatTask.nextRunAt,
          runId: 'run-b-preempt',
        });
        expect(claimB).toMatchObject({
          kind: 'already_claimed',
          record: { ownerReplicaId: 'pod-a', runId: 'run-epoch-0', admittedAt: 0 },
        });
      } finally {
        await store.close();
      }
    });

    it('blocks admitOccurrence and settleOccurrence on records with foldPairPending: true', async () => {
      const now = 10_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const task = makeTask({ id: 'task-pending-fence' });
        const occKey = scheduleOccurrenceKey({ task, deadlineDue: false, nextRunAt: task.nextRunAt });
        const fireKey = durableScheduleFireKey(APP, task.id, occKey);
        await seedAuxiliaryRecord(store, fireKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: occKey,
          ownerReplicaId: 'pod-a',
          runId: 'run-pending',
          claimedAt: now,
          expiresAt: now + 60_000,
          foldPairPending: true,
        });

        const coord = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });

        expect(await coord.admitOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-pending',
          occurrenceKey: occKey,
        })).toEqual({ kind: 'unavailable', reason: 'fold_pair_pending' });

        expect(await coord.settleOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-pending',
          occurrenceKey: occKey,
          settlement: {
            outcome: 'ok',
            settledAt: now + 100,
            repeat: { completed: 1, exhausted: false },
          },
        })).toEqual({ kind: 'unavailable', reason: 'fold_pair_pending' });
      } finally {
        await store.close();
      }
    });

    it('aligns fire settlement to authoritative operator done and rejects terminal-to-open or conflicting overwrites', async () => {
      let now = 100_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const deadlineIso = '2026-12-02T18:00:00.000Z';
        const untilDoneTask = makeTask({
          id: 'task-until-done-immut',
          parsed: { kind: 'interval', minutes: 1, display: '1m' },
          nextRunAt: '2026-12-02T18:00:05.000Z',
          untilDone: { status: 'open', attempts: 2, deadline: deadlineIso },
        });
        const coord = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });

        const claimed = await coord.claimOccurrence({
          task: untilDoneTask,
          larkAppId: APP,
          deadlineDue: true,
          nextRunAt: untilDoneTask.nextRunAt,
          runId: 'run-closing-1',
        });
        expect(claimed.kind).toBe('claimed');
        if (claimed.kind !== 'claimed') throw new Error('expected closing claim');

        // Human operator marks the task done before the closing run finishes.
        const doneState = {
          status: 'done' as const,
          attempts: 2,
          deadline: deadlineIso,
          doneAt: '2026-12-02T18:00:10.000Z',
          doneNote: 'operator confirmed',
        };
        const published = await coord.publishUntilDoneTerminal({
          task: untilDoneTask,
          larkAppId: APP,
          untilDone: doneState,
        });
        expect(published).toEqual({ kind: 'published' });

        // Closing run completes with automatic expired: both keys must converge to authoritative done.
        now = 105_000;
        const settled = await coord.settleOccurrence({
          task: untilDoneTask,
          larkAppId: APP,
          runId: 'run-closing-1',
          occurrenceKey: claimed.record.occurrenceKey,
          settlement: {
            outcome: 'ok',
            settledAt: now,
            untilDone: {
              status: 'expired',
              attempts: 2,
              deadline: deadlineIso,
              expiredAt: '2026-12-02T18:00:15.000Z',
            },
          },
        });
        expect(settled.kind).toBe('settled');
        if (settled.kind !== 'settled') throw new Error('expected settled');
        expect(settled.record.settlement?.untilDone).toMatchObject({
          status: 'done',
          doneNote: 'operator confirmed',
        });

        const terminalKey = durableUntilDoneTerminalKey(APP, untilDoneTask.id);
        const fireKey = durableScheduleFireKey(APP, untilDoneTask.id, claimed.record.occurrenceKey);
        expect((await store.readAuxiliaryState(terminalKey))?.value).toMatchObject({
          untilDone: { status: 'done', doneNote: 'operator confirmed' },
        });
        expect((await store.readAuxiliaryState(fireKey))?.value).toMatchObject({
          settlement: { untilDone: { status: 'done', doneNote: 'operator confirmed' } },
        });

        // Late out-of-order retry attempting to regress terminal done back to open is rejected.
        const regressOpen = await coord.settleOccurrence({
          task: untilDoneTask,
          larkAppId: APP,
          runId: 'run-closing-1',
          occurrenceKey: claimed.record.occurrenceKey,
          settlement: {
            outcome: 'skipped',
            settledAt: now + 100,
            untilDone: { status: 'open', attempts: 2, deadline: deadlineIso },
          },
        });
        expect(regressOpen).toEqual({ kind: 'unavailable', reason: 'already_settled' });

        // Conflicting terminal status or outcome is also rejected, while exact idempotent replay succeeds.
        const overwriteExpired = await coord.settleOccurrence({
          task: untilDoneTask,
          larkAppId: APP,
          runId: 'run-closing-1',
          occurrenceKey: claimed.record.occurrenceKey,
          settlement: {
            outcome: 'ok',
            settledAt: now + 200,
            untilDone: {
              status: 'expired',
              attempts: 2,
              deadline: deadlineIso,
              expiredAt: '2026-12-02T18:00:20.000Z',
            },
          },
        });
        expect(overwriteExpired).toEqual({ kind: 'unavailable', reason: 'already_settled' });

        const idempotentDone = await coord.settleOccurrence({
          task: untilDoneTask,
          larkAppId: APP,
          runId: 'run-closing-1',
          occurrenceKey: claimed.record.occurrenceKey,
          settlement: {
            outcome: 'ok',
            settledAt: now + 300,
            untilDone: doneState,
          },
        });
        expect(idempotentDone.kind).toBe('settled');

        // Stored fire record remains untouched at done.
        expect((await store.readAuxiliaryState(fireKey))?.value).toMatchObject({
          settlement: { outcome: 'ok', untilDone: { status: 'done', doneNote: 'operator confirmed' } },
        });
      } finally {
        await store.close();
      }
    });

    it('re-checks until-done terminal after acquiring lease in admitOccurrence to close concurrent race', async () => {
      const now = 100_000;
      const base = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      const deadlineIso = '2026-12-02T18:00:00.000Z';
      const task = makeTask({
        id: 'task-admit-terminal-race',
        parsed: { kind: 'interval', minutes: 1, display: '1m' },
        nextRunAt: '2026-12-02T18:00:05.000Z',
        untilDone: { status: 'open', attempts: 1, deadline: deadlineIso },
      });

      try {
        const setupCoord = createDurableScheduleCoordinator({
          store: base,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });
        const claim = await setupCoord.claimOccurrence({
          task,
          larkAppId: APP,
          deadlineDue: true,
          nextRunAt: task.nextRunAt,
          runId: 'run-race-admit',
        });
        expect(claim.kind).toBe('claimed');
        if (claim.kind !== 'claimed') throw new Error('expected claim');

        const fireKey = durableScheduleFireKey(APP, task.id, claim.record.occurrenceKey);
        let injected = false;
        const racingStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
          acquireSessionLease: async (arg: Parameters<DurableCoordinationStore['acquireSessionLease']>[0]) => {
            const acquired = await base.acquireSessionLease(arg);
            if (!injected && arg.sessionKey === fireKey) {
              injected = true;
              // Operator publishes terminal done right after pre-check, while fireKey lease is acquired.
              await setupCoord.publishUntilDoneTerminal({
                task,
                larkAppId: APP,
                untilDone: {
                  status: 'done',
                  attempts: 1,
                  deadline: deadlineIso,
                  doneAt: '2026-12-02T18:00:06.000Z',
                },
              });
            }
            return acquired;
          },
        }) as DurableCoordinationStore;

        const racingCoord = createDurableScheduleCoordinator({
          store: racingStore,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });
        const admitted = await racingCoord.admitOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-race-admit',
          occurrenceKey: claim.record.occurrenceKey,
        });
        expect(admitted).toEqual({ kind: 'unavailable', reason: 'already_terminated' });

        const fireRecord = parseDurableScheduleFireRecord((await base.readAuxiliaryState(fireKey))!.value);
        expect(fireRecord.admittedAt).toBeUndefined();
      } finally {
        await base.close();
      }
    });
  });

  describe('parameter bounds, GC lease stop-loss, and cross-tenant consistency', () => {
    it('rejects invalid leaseDurationMs and invalid pruneExpiredClaims pagination/delete limits', async () => {
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 10_000 });
      try {
        for (const badLease of [0, -100, 500, 999, Number.NaN, Number.POSITIVE_INFINITY, 1_500.5]) {
          expect(() => createDurableScheduleCoordinator({
            store,
            replicaId: 'pod-a',
            ownerId: 'sched-a',
            leaseDurationMs: badLease,
          })).toThrow(/leaseDurationMs/);
        }

        const coord = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => 10_000,
        });
        for (const badOpt of [
          { maxDeletesPerPass: 0 },
          { maxDeletesPerPass: -1 },
          { maxDeletesPerPass: Number.NaN },
          { pageLimit: 0 },
          { pageLimit: 1.5 },
          { maxPages: 0 },
          { maxPages: -5 },
        ]) {
          await expect(coord.pruneExpiredClaims(badOpt)).rejects.toThrow(/positive safe integer/);
        }
      } finally {
        await store.close();
      }
    });

    it('aborts pruneExpiredClaims immediately when gcLease expires between pages or mid-page', async () => {
      let now = 10_000;
      const base = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const seedCoord = createDurableScheduleCoordinator({
          store: base,
          replicaId: 'pod-seed',
          ownerId: 'sched-seed',
          now: () => now,
          retentionMs: 2_000,
        });
        for (let i = 1; i <= 4; i += 1) {
          const nextRunAt = `2026-12-02T0${i}:00:00.000Z`;
          await seedCoord.claimOccurrence({
            task: makeTask({ id: `task-gc-exp-${i}`, nextRunAt }),
            larkAppId: APP,
            deadlineDue: false,
            nextRunAt,
            runId: `run-exp-${i}`,
          });
        }

        // Advance past retentionMs so all 4 claims are expired.
        now = 20_000;
        const deletedKeys: string[] = [];
        let listCalls = 0;
        const slowStore = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
          listAuxiliaryStates: async (arg: Parameters<NonNullable<DurableCoordinationStore['listAuxiliaryStates']>>[0]) => {
            listCalls += 1;
            const res = await base.listAuxiliaryStates(arg);
            return res;
          },
          deleteAuxiliaryState: async (arg: { lease: { sessionKey: string }; expectedRevision: number }) => {
            deletedKeys.push(arg.lease.sessionKey);
            // Simulate severe GC pause right after the 1st deletion pushing clock past gcLease (30s).
            if (deletedKeys.length === 1) {
              now += 35_000;
            }
            return { kind: 'deleted' };
          },
        }) as DurableCoordinationStore;

        const gcCoord = createDurableScheduleCoordinator({
          store: slowStore,
          replicaId: 'pod-gc',
          ownerId: 'sched-gc',
          now: () => now,
          retentionMs: 2_000,
          leaseDurationMs: 15_000,
        });
        const pruned = await gcCoord.pruneExpiredClaims({
          pageLimit: 2,
          maxPages: 10,
          maxDeletesPerPass: 10,
        });
        expect(pruned.supported).toBe(true);
        // Must stop right after the 1st deletion once clock crosses gcLease.lease.leaseUntil:
        // never deletes the 2nd item on page 1 and never fetches page 2.
        expect(deletedKeys).toHaveLength(1);
        expect(pruned.deleted).toBe(1);
        expect(listCalls).toBe(1);
      } finally {
        await base.close();
      }
    });

    it('rejects cross-tenant until-done-terminal mismatch in inspectOccurrence and admitOccurrence, and checks occurrenceKey payload match', async () => {
      const now = 50_000;
      const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
      try {
        const deadlineIso = '2026-12-02T18:00:00.000Z';
        const task = makeTask({
          id: 'task-tenant-guard',
          parsed: { kind: 'interval', minutes: 1, display: '1m' },
          nextRunAt: '2026-12-02T18:00:05.000Z',
          untilDone: { status: 'open', attempts: 1, deadline: deadlineIso },
        });
        const occKey = scheduleOccurrenceKey({ task, deadlineDue: true });
        const fireKey = durableScheduleFireKey(APP, task.id, occKey);
        const terminalKey = durableUntilDoneTerminalKey(APP, task.id);

        await seedAuxiliaryRecord(store, fireKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: task.id,
          occurrenceKey: occKey,
          ownerReplicaId: 'pod-a',
          runId: 'run-tenant-1',
          claimedAt: now,
          expiresAt: now + 60_000,
          lifecycle: 'until_done',
        });
        // Seed terminal record under APP's key but carrying another tenant's larkAppId.
        await seedAuxiliaryRecord(store, terminalKey, {
          version: 1,
          type: 'botmux.schedule-until-done-terminal',
          larkAppId: 'cli_foreign_tenant',
          taskId: task.id,
          terminatedAt: now,
          untilDone: {
            status: 'done',
            attempts: 1,
            deadline: deadlineIso,
            doneAt: '2026-12-02T18:00:06.000Z',
          },
        });

        const coord = createDurableScheduleCoordinator({
          store,
          replicaId: 'pod-a',
          ownerId: 'sched-a',
          now: () => now,
        });

        expect(await coord.inspectOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-tenant-1',
        })).toEqual({ kind: 'unavailable', reason: 'terminal_mismatch' });

        expect(await coord.admitOccurrence({
          task,
          larkAppId: APP,
          runId: 'run-tenant-1',
          occurrenceKey: occKey,
        })).toEqual({ kind: 'unavailable', reason: 'terminal_mismatch' });

        // OccurrenceKey mismatch between storage locator and payload fails closed in both admit & settle.
        const mismatchTask = makeTask({ id: 'task-occ-mismatch' });
        const expectedOcc = 'due:1800000000';
        const mismatchKey = durableScheduleFireKey(APP, mismatchTask.id, expectedOcc);
        await seedAuxiliaryRecord(store, mismatchKey, {
          version: 1,
          type: 'botmux.schedule-fire',
          larkAppId: APP,
          taskId: mismatchTask.id,
          occurrenceKey: 'due:1999999999',
          ownerReplicaId: 'pod-a',
          runId: 'run-occ-1',
          claimedAt: now,
          expiresAt: now + 60_000,
        });

        const admitMismatch = await coord.admitOccurrence({
          task: mismatchTask,
          larkAppId: APP,
          runId: 'run-occ-1',
          occurrenceKey: expectedOcc,
        });
        expect(admitMismatch).toEqual({ kind: 'unavailable', reason: 'store_error' });

        const settleMismatch = await coord.settleOccurrence({
          task: mismatchTask,
          larkAppId: APP,
          runId: 'run-occ-1',
          occurrenceKey: expectedOcc,
          settlement: {
            outcome: 'ok',
            settledAt: now + 100,
            repeat: { completed: 1, exhausted: false },
          },
        });
        expect(settleMismatch).toEqual({ kind: 'unavailable', reason: 'store_error' });
      } finally {
        await store.close();
      }
    });
  });
});
