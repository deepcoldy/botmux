/**
 * Persistence lifecycle tests for schedule-store:
 *  - deferred / parked runs (and worker heldTargets ownership across reloads)
 *  - consecutive failure tracking, alert threshold crossing, and legacy counter absorption
 *  - followActive flag persistence and canonical input hash inclusion
 *
 * Uses real temp directories via SESSION_DATA_DIR — no config or fs mocks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import * as scheduleStore from '../src/services/schedule-store.js';

let tempDir: string;

function resetStore(appId: string) {
  scheduleStore.__resetScheduleStoreForTest();
  scheduleStore.setScheduleScope(appId);
  return scheduleStore;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'schedule-store-lifecycle-'));
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
});

afterEach(() => {
  scheduleStore.__resetScheduleStoreForTest();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('legacy schedule-store deferred run', () => {
  const TEST_APP = 'cli_deferred_store';
  const TASK_PARAMS = {
    name: 'handoff',
    schedule: '0 9 * * *',
    parsed: { kind: 'cron' as const, expr: '0 9 * * *', display: '0 9 * * *' },
    prompt: 'check',
    workingDir: '/workspace/project',
    chatId: 'oc_a',
    chatIds: ['oc_a', 'oc_b'],
    owner: { kind: 'human' as const, openId: 'ou_deferred_store' },
  };
  const storeFp = (appId: string = TEST_APP) => join(tempDir, 'bots', appId, 'schedules.json');

  function deferred(runId: string) {
    return {
      runId,
      since: '2026-11-09T00:00:00.000Z',
      reason: 'traex_runtime' as const,
      detail: 'waiting',
      additionalPrompt: 'extra',
      precondition: 'passed' as const,
      retryAt: '2026-11-09T00:00:30.000Z',
      targets: { oc_a: 'dispatched' as const, oc_b: 'waiting' as const },
      targetTurnIds: {
        oc_a: 'schedule:t1:11111111-1111-1111-1111-111111111111',
        oc_b: 'schedule:t1:22222222-2222-2222-2222-222222222222',
        oc_untracked: 'schedule:t1:33333333-3333-3333-3333-333333333333',
      },
    };
  }

  it('persists a deferred run through updateTask and reloads it field-for-field', () => {
    let mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    expect(mod.updateTask(task.id, { deferredRun: deferred('run-1') })).toBe(true);

    const onDisk = JSON.parse(readFileSync(storeFp(), 'utf-8'));
    expect(onDisk[task.id].deferredRun).toMatchObject({
      runId: 'run-1', targets: { oc_a: 'dispatched', oc_b: 'waiting' },
    });

    mod = resetStore(TEST_APP);
    const reloaded = mod.getTask(task.id)!;
    expect(reloaded.deferredRun).toMatchObject({
      runId: 'run-1',
      reason: 'traex_runtime',
      detail: 'waiting',
      additionalPrompt: 'extra',
      precondition: 'passed',
      retryAt: '2026-11-09T00:00:30.000Z',
      targets: { oc_a: 'dispatched', oc_b: 'waiting' },
    });
    expect(reloaded.deferredRun!.targetTurnIds).toEqual({
      oc_a: 'schedule:t1:11111111-1111-1111-1111-111111111111',
      oc_b: 'schedule:t1:22222222-2222-2222-2222-222222222222',
    });
  });

  it('drops a malformed deferred run on reload instead of minting a phantom wait', () => {
    let mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    mod.updateTask(task.id, { deferredRun: { ...deferred('run-bad'), reason: 'other' } as never });

    mod = resetStore(TEST_APP);
    expect(mod.getTask(task.id)!.deferredRun).toBeUndefined();
  });

  it('claims only the exact parked runId and never advances nextRunAt', () => {
    const mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    const nextRunAt = mod.getTask(task.id)!.nextRunAt;
    mod.updateTask(task.id, { deferredRun: deferred('run-1'), lastRunId: 'run-1', lastStatus: 'deferred' });

    expect(mod.claimDeferredRun(task.id, 'wrong')).toEqual({ ok: false, error: 'run_mismatch' });
    const claimed = mod.claimDeferredRun(task.id, 'run-1');
    expect(claimed.ok).toBe(true);
    if (claimed.ok) {
      expect(claimed.task.lastStatus).toBe('running');
      expect(claimed.task.nextRunAt).toBe(nextRunAt);
      expect(claimed.task.deferredRun?.runId).toBe('run-1');
    }
    expect(mod.claimDeferredRun(task.id, 'run-1')).toEqual({ ok: false, error: 'already_running' });
  });

  it('clears the parked run on markRun and markSkipped', () => {
    const mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    mod.updateTask(task.id, { deferredRun: deferred('run-1'), lastRunId: 'run-1', lastStatus: 'deferred' });
    mod.markRun(task.id, true, undefined, undefined, 'run-1');
    expect(mod.getTask(task.id)!.deferredRun).toBeUndefined();

    mod.updateTask(task.id, { deferredRun: deferred('run-2'), lastRunId: 'run-2', lastStatus: 'deferred' });
    mod.markSkipped(task.id, undefined, 'run-2');
    expect(mod.getTask(task.id)!.deferredRun).toBeUndefined();
  });

  it('releases an operator-cancelled closing run without expiring the legacy task', () => {
    const mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    mod.updateTask(task.id, {
      deferredRun: deferred('run-closing'), lastRunId: 'run-closing', lastStatus: 'deferred',
      enabled: false, disabledReason: 'manual',
      untilDone: { status: 'open', attempts: 0, deadline: '2020-01-01T00:00:00.000Z', finalRunId: 'run-closing' },
    });
    mod.markSkipped(task.id, undefined, 'run-closing', { operatorCancel: true });
    expect(mod.getTask(task.id)).toMatchObject({ enabled: false, disabledReason: 'manual' });
    expect(mod.getTask(task.id)?.untilDone?.status).toBe('open');
    expect(mod.getTask(task.id)?.untilDone?.finalRunId).toBeUndefined();
  });

  it('uses settleParked to write a terminal failure instead of re-parking the legacy run', () => {
    const mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    mod.updateTask(task.id, {
      deferredRun: deferred('run-terminal'), lastRunId: 'run-terminal', lastStatus: 'deferred',
    });
    mod.markRun(task.id, false, 'terminal failure', undefined, 'run-terminal', { settleParked: true });
    const settled = mod.getTask(task.id)!;
    expect(settled.deferredRun).toBeUndefined();
    expect(settled.lastStatus).toBe('error');
    expect(settled.lastError).toBe('terminal failure');
    expect(settled.runStats?.consecutiveFailures).toBe(1);
  });

  it('preserves worker heldTargets ownership across a real disk write and fresh reload', () => {
    let mod = resetStore(TEST_APP);
    const task = mod.createTask(TASK_PARAMS);
    const held = {
      ...deferred('run-held'),
      targets: { oc_a: 'held' as const, oc_b: 'waiting' as const },
      heldTargets: { oc_a: 'schedule:t1:11111111-1111-1111-1111-111111111111' },
    };
    expect(mod.updateTask(task.id, { deferredRun: held, lastRunId: held.runId, lastStatus: 'deferred' })).toBe(true);
    mod = resetStore(TEST_APP);
    expect(mod.getTask(task.id)!.deferredRun).toMatchObject({ targets: held.targets, heldTargets: held.heldTargets });
  });
});

describe('markRun consecutive-failure tracking', () => {
  const TEST_APP = 'cli_testapp0000000002';
  const BASE_PARAMS = {
    name: 'Daily report',
    schedule: '0 9 * * *',
    parsed: { kind: 'cron' as const, expr: '0 9 * * *', display: '0 9 * * *' },
    prompt: 'send the report',
    workingDir: '/workspace/project',
    chatId: 'oc_test_chat',
    owner: { kind: 'ownerless' as const },
  };

  it('counts consecutive failures and signals threshold crossing exactly once', () => {
    const { createTask, markRun, getTask, SCHEDULE_FAILURE_ALERT_THRESHOLD } = resetStore(TEST_APP);
    const id = 'wf_failcount';
    createTask({ ...BASE_PARAMS, id });
    const N = SCHEDULE_FAILURE_ALERT_THRESHOLD;

    for (let i = 1; i < N; i += 1) {
      const r = markRun(id, false, 'boom');
      expect(r.crossedFailureThreshold).toBe(false);
      expect(getTask(id)?.runStats?.consecutiveFailures).toBe(i);
      expect(getTask(id)?.failureAlertSent).toBeFalsy();
    }
    const crossed = markRun(id, false, 'boom');
    expect(crossed.crossedFailureThreshold).toBe(true);
    expect(getTask(id)?.failureAlertSent).toBe(true);
    expect(markRun(id, false, 'boom').crossedFailureThreshold).toBe(false);
  });

  it('resets the streak and alert watermark on success', () => {
    const { createTask, markRun, getTask, SCHEDULE_FAILURE_ALERT_THRESHOLD } = resetStore(TEST_APP);
    const id = 'wf_failreset';
    createTask({ ...BASE_PARAMS, id });
    markRun(id, false, 'x');
    markRun(id, false, 'x');
    markRun(id, true);
    const t = getTask(id)!;
    expect(t.runStats?.consecutiveFailures).toBe(0);
    expect(t.failureAlertSent).toBeFalsy();
    expect(t.lastError).toBeUndefined();

    resetStore(TEST_APP);
    for (let i = 0; i < SCHEDULE_FAILURE_ALERT_THRESHOLD - 1; i += 1) markRun(id, false, 'y');
    expect(markRun(id, false, 'y').crossedFailureThreshold).toBe(true);
  });

  it('persists the failure streak across reload', () => {
    const a = resetStore(TEST_APP);
    const id = 'wf_failpersist';
    a.createTask({ ...BASE_PARAMS, id });
    a.markRun(id, false, 'perm');
    a.markRun(id, false, 'perm');

    const b = resetStore(TEST_APP);
    expect(b.getTask(id)?.runStats?.consecutiveFailures).toBe(2);
    expect(b.markRun(id, false, 'perm').crossedFailureThreshold).toBe(true);
  });

  it('advances the shared counter for until-done settlements too (single ledger)', () => {
    const { createTask, markRun, getTask, SCHEDULE_FAILURE_ALERT_THRESHOLD } = resetStore(TEST_APP);
    const id = 'wf_failuntil';
    createTask({
      ...BASE_PARAMS,
      id,
      untilDone: { status: 'open', attempts: 0, deadline: new Date(Date.now() + 3_600_000).toISOString() },
    });
    for (let i = 0; i < SCHEDULE_FAILURE_ALERT_THRESHOLD; i += 1) markRun(id, false, 'late');
    expect(getTask(id)?.runStats?.consecutiveFailures).toBe(SCHEDULE_FAILURE_ALERT_THRESHOLD);
    expect(markRun(id, false, 'late').crossedFailureThreshold).toBe(false);
  });

  it('nextFailureTracking advances ledger streak and crosses alert threshold once', () => {
    const { nextFailureTracking, SCHEDULE_FAILURE_ALERT_THRESHOLD } = resetStore(TEST_APP);
    let current: Parameters<typeof nextFailureTracking>[0] = undefined;
    for (let i = 1; i < SCHEDULE_FAILURE_ALERT_THRESHOLD; i += 1) {
      const r = nextFailureTracking(current, false);
      current = r.runStats;
      expect(r.crossedFailureThreshold).toBe(false);
      expect(r.consecutiveFailures).toBe(i);
    }
    const crossed = nextFailureTracking(current, false);
    expect(crossed.crossedFailureThreshold).toBe(true);
    expect(crossed.consecutiveFailures).toBe(SCHEDULE_FAILURE_ALERT_THRESHOLD);
    expect(nextFailureTracking(crossed.runStats, false).crossedFailureThreshold).toBe(false);
  });

  it('nextFailureTracking clears ledger streak and owner marker on success', () => {
    const { nextFailureTracking } = resetStore(TEST_APP);
    const current = nextFailureTracking(nextFailureTracking(nextFailureTracking(undefined, false).runStats, false).runStats, false);
    expect(current.crossedFailureThreshold).toBe(true);
    const cleared = nextFailureTracking(current.runStats, true);
    expect(cleared.crossedFailureThreshold).toBe(false);
    expect(cleared.consecutiveFailures).toBe(0);
    expect(cleared.runStats.failingNotifiedAt).toBeUndefined();
    expect(nextFailureTracking(nextFailureTracking(nextFailureTracking(cleared.runStats, false).runStats, false).runStats, false).crossedFailureThreshold)
      .toBe(true);
  });

  it('nextFailureTracking treats undefined input as zero streak', () => {
    const { nextFailureTracking } = resetStore(TEST_APP);
    expect(nextFailureTracking(undefined, false).consecutiveFailures).toBe(1);
  });

  it('folds a persisted top-level consecutiveFailures into runStats on reload', () => {
    const a = resetStore(TEST_APP);
    const id = 'wf_failabsorb';
    a.createTask({ ...BASE_PARAMS, id });
    const fp = a.scheduleFilePathFor(TEST_APP);
    const disk = JSON.parse(readFileSync(fp, 'utf-8'));
    disk[id] = { ...disk[id], consecutiveFailures: 2 };
    writeFileSync(fp, JSON.stringify(disk));

    const b = resetStore(TEST_APP);
    const t = b.getTask(id);
    expect(t?.runStats?.consecutiveFailures).toBe(2);
    expect(t?.consecutiveFailures).toBeUndefined();
    expect(b.markRun(id, false, 'boom').crossedFailureThreshold).toBe(true);
  });

  it('max wins: an existing ledger streak is never regressed by the legacy field', () => {
    const a = resetStore(TEST_APP);
    const id = 'wf_failmax';
    a.createTask({ ...BASE_PARAMS, id });
    a.markRun(id, false, 'x');
    a.markRun(id, false, 'x');
    const fp = a.scheduleFilePathFor(TEST_APP);
    const disk = JSON.parse(readFileSync(fp, 'utf-8'));
    disk[id].consecutiveFailures = 1;
    writeFileSync(fp, JSON.stringify(disk));

    const b = resetStore(TEST_APP);
    expect(b.getTask(id)?.runStats?.consecutiveFailures).toBe(2);
  });
});

describe('schedule-store followActive', () => {
  const TEST_APP = 'cli_testapp0000000001';
  const TASK_PARAMS = {
    name: 'sentinel',
    schedule: '*/30 * * * *',
    parsed: { kind: 'cron' as const, expr: '*/30 * * * *', display: '*/30 * * * *' },
    prompt: 'check',
    workingDir: '/workspace/project',
    chatId: 'oc_test_chat',
    rootMessageId: 'om_origin',
    scope: 'thread' as const,
    executionPosition: 'topic' as const,
    owner: { kind: 'ownerless' as const },
  };

  it('createTask persists followActive only as literal true', () => {
    const { createTask } = resetStore(TEST_APP);
    expect(createTask({ ...TASK_PARAMS, followActive: true }).followActive).toBe(true);
    expect(createTask({ ...TASK_PARAMS, followActive: false }).followActive).toBeUndefined();
    expect(createTask({ ...TASK_PARAMS }).followActive).toBeUndefined();
  });

  it('survives a process restart (reload + migrate)', () => {
    const first = resetStore(TEST_APP);
    const id = first.createTask({ ...TASK_PARAMS, followActive: true }).id;
    const second = resetStore(TEST_APP);
    expect(second.getTask(id)?.followActive).toBe(true);
  });

  it('updateTask can set and clear the flag', () => {
    const { createTask, updateTask, getTask } = resetStore(TEST_APP);
    const id = createTask({ ...TASK_PARAMS }).id;
    updateTask(id, { followActive: true });
    expect(getTask(id)?.followActive).toBe(true);
    updateTask(id, { followActive: undefined });
    expect(getTask(id)?.followActive).toBeUndefined();
  });

  it('is part of the canonical input hash', () => {
    const { canonicalScheduleInput } = resetStore(TEST_APP);
    const plain = JSON.stringify(canonicalScheduleInput({ ...TASK_PARAMS }));
    const follow = JSON.stringify(canonicalScheduleInput({ ...TASK_PARAMS, followActive: true }));
    expect(follow).not.toBe(plain);
    expect(JSON.stringify(canonicalScheduleInput({ ...TASK_PARAMS, followActive: false }))).toBe(plain);
  });
});
