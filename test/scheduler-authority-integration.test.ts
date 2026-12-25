import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { admitScheduledInput } from '../src/core/scheduled-input-admission.js';
import { readScheduledTaskFromAuthority } from '../src/core/scheduled-turn-provenance.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { logger } from '../src/utils/logger.js';
import type { ScheduledTask } from '../src/types.js';
import * as scheduler from '../src/core/scheduler.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import * as preconditionStore from '../src/services/schedule-precondition-store.js';
import { createTaskWithOptionalPrecondition, updateTaskWithOptionalPrecondition } from '../src/core/schedule-precondition-config.js';
import { executeScheduledTaskWithPrecondition } from '../src/services/schedule-precondition-gate.js';
import { scheduledAuthorityAdmissionKey } from '../src/core/scheduled-turn-provenance.js';
import { prepareScheduledRecoveryRun, recordScheduledSessionRun } from '../src/core/scheduled-send.js';
import { appendScheduleRunLog } from '../src/services/schedule-run-log-store.js';
import type { Session } from '../src/types.js';
import { isManualScheduledTurn } from '../src/core/scheduled-turn-provenance.js';
import {
  botmuxScheduleExecutor,
  botmuxScheduleReconciler,
  parseScheduleInput,
} from '../src/workflows/hostExecutors/botmux-schedule.js';

const APP = 'cli_authority';
let dataDir: string;
let store: ScheduleAuthorityStore;

beforeEach(() => {
  dataDir = join(mkdtempSync(join(tmpdir(), 'scheduler-authority-')), 'data');
  config.session.dataDir = dataDir;
  scheduleStore.setScheduleScope(APP);
  store = ScheduleAuthorityStore.open(dataDir);
  store.initializeApp(APP, []);
  scheduler.setScheduleAuthorityStore(store);
  scheduler.setOwnerFilter(APP, true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  scheduler.stopScheduler();
  scheduler.setScheduleAuthorityStore(null);
  store.close();
  rmSync(join(dataDir, '..'), { recursive: true, force: true });
});

function commit(id = 'a1b2c3d4') {
  return scheduler.commitDelegatedTask({
    params: {
      id, name: 'poll', schedule: 'every 30m', prompt: 'check', workingDir: '/repo',
      chatId: 'oc_chat', executionPosition: 'top-level', larkAppId: APP,
    },
    grantId: `grant-${id}`, requestHash: `hash-${id}`,
    control: { openId: 'ou_user', unionId: 'on_user', credentialOpenId: 'ou_user_source',
      runScopes: [], selfManage: false },
    sourceMessageId: 'om_kickoff', sourceSessionId: 'source-session',
    targetTurnId: 'om_kickoff', targetGeneration: 1,
    maxTasksPerTurn: 64,
  });
}

it('distinguishes a failed authority from a valid empty inventory for read-only callers', () => {
  expect(scheduler.getRuntimeTasksStrict()).toEqual([]);
  commit();
  expect(scheduler.getRuntimeTasksStrict()).toContainEqual(expect.objectContaining({ id: 'a1b2c3d4', enabled: true }));
  scheduler.setScheduleAuthorityUnavailable(new Error('unavailable'));
  expect(scheduler.getRuntimeTasks()).toEqual([]);
  expect(() => scheduler.getRuntimeTasksStrict()).toThrow(/schedule_authority_store_unavailable/);
});

describe('creation observer', () => {
  afterEach(() => scheduler.setScheduleCreatedObserver(undefined));

  it('hears addTask with the creating turn when the route holds it; delegated commits (another app\'s credential key) are not announced', () => {
    const seen: Array<[string, string | undefined, string | undefined]> = [];
    scheduler.setScheduleCreatedObserver((task, turn) => { seen.push([task.id, task.ownerOpenId, turn?.turnId]); });
    scheduler.addTask({ id: 'direct01', name: 'a', schedule: 'every 30m', prompt: 'p', workingDir: '/repo', chatId: 'oc_chat',
      larkAppId: APP, owner: { kind: 'human', openId: 'ou_owner' } }, { creatingTurn: { sessionId: 's1', turnId: 'om_t1' } });
    scheduler.addTask({ id: 'direct02', name: 'b', schedule: 'every 30m', prompt: 'p', workingDir: '/repo', chatId: 'oc_chat',
      larkAppId: APP, owner: { kind: 'human', openId: 'ou_owner' } });
    commit('a1b2c3d4');
    expect(seen).toEqual([['direct01', 'ou_owner', 'om_t1'], ['direct02', 'ou_owner', undefined]]);
  });

  it('returns the stored task and logs when the observer throws', () => {
    const warn = vi.spyOn(logger, 'warn');
    scheduler.setScheduleCreatedObserver(() => { throw new Error('Bot not registered: cli_unknown'); });
    const task = scheduler.addTask({ id: 'direct03', name: 'c', schedule: 'every 30m', prompt: 'p', workingDir: '/repo',
      chatId: 'oc_chat', larkAppId: APP, owner: { kind: 'human', openId: 'ou_owner' } });
    expect(task.id).toBe('direct03');
    expect(scheduleStore.getTask('direct03', APP)).toBeDefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Bot not registered: cli_unknown'));
    warn.mockRestore();
  });
});

describe('removal observer', () => {
  afterEach(() => scheduler.setScheduleRemovedObserver(undefined));

  it('hears explicit removal once and is not called for a failed/unknown removal', () => {
    const removed: string[] = [];
    scheduler.setScheduleRemovedObserver(task => { removed.push(task.id); });
    scheduler.addTask({ id: 'rm01', name: 'r', schedule: 'every 30m', prompt: 'p', workingDir: '/repo',
      chatId: 'oc_chat', larkAppId: APP, owner: { kind: 'human', openId: 'ou_owner' } });
    expect(scheduler.removeTask('rm01')).toBe(true);
    expect(removed).toEqual(['rm01']);
    expect(scheduler.removeTask('rm01')).toBe(false);
    expect(removed).toEqual(['rm01']);
  });

  it('contains an observer throw so task removal still succeeds', () => {
    const warn = vi.spyOn(logger, 'warn');
    scheduler.setScheduleRemovedObserver(() => { throw new Error('observer down'); });
    scheduler.addTask({ id: 'rm02', name: 'r', schedule: 'every 30m', prompt: 'p', workingDir: '/repo',
      chatId: 'oc_chat', larkAppId: APP, owner: { kind: 'human', openId: 'ou_owner' } });
    expect(() => scheduler.removeTask('rm02')).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('removal observer failed'));
    warn.mockRestore();
  });
});

describe('scheduler host authority integration', () => {
  const params = {
    id: 'direct01', name: 'poll', schedule: 'every 30m', prompt: 'check',
    workingDir: '/repo', chatId: 'oc_chat', larkAppId: APP,
    owner: { kind: 'ownerless' as const },
  };

  it('persists root-repair provenance across reopen for direct and first-JSON-enrollment rows', () => {
    const direct = scheduler.addTask(params);
    const jsonApp = 'cli_json_enrollment';
    const imported: ScheduledTask = { ...direct, id: 'json-imported', larkAppId: jsonApp };
    store.initializeApp(jsonApp, [imported]);
    expect(store.getRecord(APP, direct.id)?.runtimeRootRepairProvenance).toBe('authority');
    expect(store.getRecord(jsonApp, imported.id)?.runtimeRootRepairProvenance).toBe('json-import');

    store.close();
    store = ScheduleAuthorityStore.open(dataDir);
    scheduler.setScheduleAuthorityStore(store);
    expect(store.getRecord(APP, direct.id)?.runtimeRootRepairProvenance).toBe('authority');
    expect(store.getRecord(jsonApp, imported.id)?.runtimeRootRepairProvenance).toBe('json-import');
  });

  it('runs a paused task once, preserves pause, and revokes the exact permit on another pause', async () => {
    vi.useFakeTimers();
    const task = scheduler.addTask(params);
    scheduler.setEnabled(task.id, false);
    let runId = '';
    let finish!: () => void;
    scheduler.setExecuteCallback(async (_task, context) => {
      runId = context.runId;
      await new Promise<void>(resolve => { finish = resolve; });
    });
    expect(scheduler.runNow(task.id)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getRecord(APP, task.id)).toMatchObject({ state: 'paused', task: {
      enabled: false, manualRunAuthorization: { runId, turnIds: [] } } });
    expect(scheduler.admitManualRunTurn(task.id, runId,
      `schedule:${task.id}:12345678-1234-1234-1234-123456789abc`, APP)).toBe(true);
    scheduler.setEnabled(task.id, false);
    expect(scheduler.admitManualRunTurn(task.id, runId,
      `schedule:${task.id}:aaaaaaaa-1234-1234-1234-123456789abc`, APP)).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getRecord(APP, task.id)?.task.enabled).toBe(false);
    expect(store.getRecord(APP, task.id)?.task.manualRunAuthorization).toBeUndefined();
  });

  it('queues a paused task for its owning tick without enabling regular scheduling', async () => {
    vi.useFakeTimers();
    const task = scheduler.addTask(params);
    scheduler.setEnabled(task.id, false);
    const fires: string[] = [];
    scheduler.setExecuteCallback(async (_task, context) => { fires.push(context.trigger); });
    scheduler.startScheduler();
    expect(scheduler.runTaskNow(task.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fires).toEqual(['dashboard']);
    expect(store.getRecord(APP, task.id)?.state).toBe('paused');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fires).toEqual(['dashboard']);
  });

  it('records late send failure once without consuming a repeat or changing a manual pause', async () => {
    vi.useFakeTimers();
    const task = scheduler.addTask({ ...params, repeat: { times: 3 } });
    let runId = '';
    scheduler.setExecuteCallback(async (_task, context) => { runId = context.runId; });
    scheduler.runNow(task.id);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.setEnabled(task.id, false);
    scheduler.recordDeliveryFailure(task.id, runId, 'send rejected', APP);
    scheduler.recordDeliveryFailure(task.id, runId, 'send rejected', APP);
    // runNow settles through a background Promise chain; advancing zero drains
    // it under Vitest but not under Bun, so wait for the persisted settlement.
    await vi.waitFor(() => expect(store.getRecord(APP, task.id)?.task).toMatchObject({ enabled: false,
      lastStatus: 'error', lastDeliveryError: 'send rejected', repeat: { completed: 1 },
      runStats: { dispatched: 1, failed: 1, consecutiveFailures: 1 } }));
    scheduler.runNow(task.id);
    await vi.waitFor(() => expect(store.getRecord(APP, task.id)?.task.lastStatus).toBe('ok'));
    const latest = store.getRecord(APP, task.id)?.task;
    scheduler.recordDeliveryFailure(task.id, 'stale-run', 'old send rejected', APP);
    expect(store.getRecord(APP, task.id)?.task).toEqual(latest);
  });

  it.each(['provider', 'host'])('binds only the %s-owned continuation to a paused manual run', async mode => {
    vi.useFakeTimers();
    const task = scheduler.addTask(params);
    scheduler.setEnabled(task.id, false);
    let runId = '';
    scheduler.setExecuteCallback(async (_task, context) => { runId = context.runId; });
    scheduler.runNow(task.id);
    await vi.advanceTimersByTimeAsync(0);
    const originalTurn = `schedule:${task.id}:12345678-1234-1234-1234-123456789abc`;
    const nextTurn = `schedule:${task.id}:aaaaaaaa-1234-1234-1234-123456789abc`;
    expect(scheduler.admitManualRunTurn(task.id, runId, originalTurn, APP)).toBe(true);
    const s = { sessionId: 'schedule-recovery', larkAppId: APP, chatId: 'oc_chat' } as Session;
    recordScheduledSessionRun(s, { taskId: task.id, runId, turnId: originalTurn, trigger: 'dashboard',
      replayAuthorityKey: scheduledAuthorityAdmissionKey(store.getRecord(APP, task.id)!) });
    if (mode === 'provider') {
      s.ordinaryTurnRecovery = { logicalTurnId: originalTurn, currentTurnId: nextTurn,
        status: 'dispatching', continuationsStarted: 1 };
    } else {
      const resultId = 'result-id';
      s.failedTurnRecovery = { originalTurnId: originalTurn, turnId: nextTurn, scheduleReplay: true, resultId,
        caller: { requestLarkAppId: APP, source: 'failed_turn_recovery' } };
      s.lastFailedTurn = {
        turnId: originalTurn, status: 'failed',
        recovery: { requestId: 'host-retry', mode: 'retry', turnId: nextTurn,
          sessionId: s.sessionId, state: 'accepted', resultId },
      } as Session['lastFailedTurn'];
    }
    const deps = { getAuthority: (id: string) => store.getRecord(APP, id),
      admitManualTurn: (id: string, run: string, turn: string) => scheduler.admitManualRunTurn(id, run, turn, APP),
      persist: vi.fn() };
    prepareScheduledRecoveryRun(s, 'schedule:direct01:bbbbbbbb-1234-1234-1234-123456789abc', deps);
    expect(deps.persist).not.toHaveBeenCalled();
    prepareScheduledRecoveryRun(s, nextTurn, deps);
    expect(s.scheduledRuns?.[nextTurn]).toMatchObject({ taskId: task.id, runId, turnId: nextTurn, recoveryOfTurnId: originalTurn });
    expect(isManualScheduledTurn(store.getRecord(APP, task.id)!.task, nextTurn)).toBe(true);
    expect(store.getRecord(APP, task.id)?.state).toBe('paused');
    const canStart = vi.fn(() => true);
    const admit = () => admitScheduledInput(s, APP, nextTurn,
      (app, id) => store.getRecord(app, id)?.task, undefined,
      { loadAuthority: (app, id) => store.getRecord(app, id), canStart });
    expect(admit()).toBe('allow');
    if (mode === 'host') {
      s.lastFailedTurn!.recovery!.state = 'cancelled';
      expect(admit()).toBe('reject');
      s.lastFailedTurn!.recovery!.state = 'accepted';
      delete s.scheduledRunOutstanding![nextTurn];
      expect(admit()).toBe('reject');
      s.scheduledRunOutstanding![nextTurn] = true;
      canStart.mockReturnValueOnce(false);
      expect(admit()).toBe('reject');
    }
    scheduler.setEnabled(task.id, false);
    expect(admit()).toBe('reject');
    expect(() => prepareScheduledRecoveryRun(s, nextTurn, deps)).toThrow('scheduled recovery');
  });

  it('rejects a claimed principal that was absent from the original scheduled admission', async () => {
    vi.useFakeTimers();
    const task = scheduler.addTask({ ...params, ownerOpenId: undefined, ownerUnionId: undefined });
    let runId = '';
    scheduler.setExecuteCallback(async (_task, context) => { runId = context.runId; });
    scheduler.runNow(task.id);
    await vi.advanceTimersByTimeAsync(0);
    const originalTurn = `schedule:${task.id}:12345678-1234-1234-1234-123456789abc`;
    const nextTurn = `schedule:${task.id}:aaaaaaaa-1234-1234-1234-123456789abc`;
    const s = { sessionId: 'authority-replay', larkAppId: APP, chatId: 'oc_chat' } as Session;
    recordScheduledSessionRun(s, { taskId: task.id, runId, turnId: originalTurn,
      replayAuthorityKey: scheduledAuthorityAdmissionKey(store.getRecord(APP, task.id)!) });
    s.failedTurnRecovery = { originalTurnId: originalTurn, turnId: nextTurn, scheduleReplay: true,
      caller: { requestLarkAppId: APP, source: 'failed_turn_recovery' } };
    expect(scheduler.claimTaskRunAs(task.id, APP,
      { openId: 'ou_new', unionId: 'on_new', larkAppId: APP, claimedAt: new Date().toISOString() }, null).ok).toBe(true);
    const persist = vi.fn();
    expect(() => prepareScheduledRecoveryRun(s, nextTurn, {
      getAuthority: id => store.getRecord(APP, id), admitManualTurn: vi.fn(), persist,
    })).toThrow('scheduled replay authority no longer matches');
    expect(persist).not.toHaveBeenCalled();
    expect(s.scheduledRunOutstanding?.[nextTurn]).toBeUndefined();
  });

  it('preserves an underlying dispatch error when its delivery failure later gets a receipt', async () => {
    vi.useFakeTimers();
    const task = scheduler.addTask(params);
    let runId = '';
    scheduler.setExecuteCallback(async (_task, context) => {
      runId = context.runId;
      scheduler.recordDeliveryFailure(task.id, runId, 'send timeout', APP);
      throw new Error('another target dispatch failed');
    });
    scheduler.runNow(task.id);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(store.getRecord(APP, task.id)?.task).toMatchObject({ lastStatus: 'error',
      lastError: 'another target dispatch failed', runStats: { failed: 1, consecutiveFailures: 1 } }));
    scheduler.recordDeliverySuccess(task.id, runId, APP);
    expect(store.getRecord(APP, task.id)?.task).toMatchObject({ lastStatus: 'error',
      lastError: 'another target dispatch failed', runStats: { failed: 1, consecutiveFailures: 1 } });
    expect(store.getRecord(APP, task.id)?.task.lastDeliveryError).toBeUndefined();
  });

  it('retains a send failure that arrives before dispatch completes and still consumes exactly one repeat', async () => {
    vi.useFakeTimers();
    const task = scheduler.addTask({ ...params, repeat: { times: 3 } });
    scheduler.setExecuteCallback(async (_task, context) => {
      scheduler.recordDeliveryFailure(task.id, context.runId, 'send rejected', APP);
    });
    scheduler.runNow(task.id);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(store.getRecord(APP, task.id)?.task).toMatchObject({ lastStatus: 'error',
      repeat: { completed: 1 }, runStats: { dispatched: 1, failed: 1 } }));
  });

  it('rejects reuse of a deleted direct id without leaving an enabled projection', () => {
    scheduler.addTask(params);
    expect(scheduler.removeTask(params.id)).toBe(true);
    expect(() => scheduler.addTask(params)).toThrow('schedule_task_id_conflict');
    expect(scheduleStore.getTask(params.id, APP)).toBeUndefined();
    expect(store.getRecord(APP, params.id)?.state).toBe('revoked');
    expect(store.listTasks(APP)).toEqual([]);
  });

  it('returns authoritative runtime state on retry and leaves it intact on input conflict', () => {
    const active = scheduler.addTask(params);
    expect(scheduler.addTask(params)).toEqual(active);
    const current = store.updateTask(APP, params.id, task => ({
      ...task, enabled: false, lastStatus: 'ok', lastRunId: 'prior-run',
      nextRunAt: undefined,
    }))!;
    scheduleStore.removeAuthoritativeTaskProjection(params.id, APP);
    expect(scheduler.addTask(params)).toEqual(current);
    expect(scheduleStore.getTask(params.id, APP)).toEqual(current);
    expect(() => scheduler.addTask({ ...params, prompt: 'different' }))
      .toThrow('schedule_task_id_conflict');
    expect(scheduleStore.getTask(params.id, APP)).toEqual(current);
  });

  it('retains the committed authority receipt when projection fails and repairs it on retry', () => {
    const input = { ...params, id: 'direct02' };
    const projection = vi.spyOn(scheduleStore, 'projectAuthoritativeTask')
      .mockImplementationOnce(() => { throw new Error('disk full'); });
    const created = scheduler.addTask(input);
    expect(store.getRecord(APP, input.id)?.task).toEqual(created);
    expect(scheduleStore.getTask(input.id, APP)).toBeUndefined();
    projection.mockRestore();
    expect(scheduler.addTask(input)).toEqual(created);
    expect(scheduleStore.getTask(input.id, APP)).toEqual(created);
  });

  it('rolls back authority if projection and precondition activation both fail', () => {
    vi.spyOn(scheduleStore, 'projectAuthoritativeTask')
      .mockImplementation(() => { throw new Error('projection write failed'); });
    const activate = vi.spyOn(preconditionStore, 'activateSchedulePrecondition')
      .mockImplementation(() => { throw new Error('activation write failed'); });
    expect(() => createTaskWithOptionalPrecondition(params, APP, 'echo 1'))
      .toThrow('activation write failed');
    const task = activate.mock.calls[0][0];
    expect(store.getRecord(APP, task.id)).toBeUndefined();
    expect(store.listTasks(APP)).toEqual([]);
    expect(scheduleStore.getTask(task.id, APP)).toBeUndefined();
    // A failed create is a physical DELETE, not a revoke tombstone: the same id
    // can be created again.
    vi.restoreAllMocks();
    const again = scheduler.addTask({ ...params, id: task.id });
    expect(again.id).toBe(task.id);
    expect(store.getRecord(APP, task.id)?.state).toBe('active');
  });

  describe('fire-time workingDir swap check (authority record, turn-created tasks only)', () => {
    const turn = { directTurn: { turnId: 'om_turn', maxTasksPerTurn: 64 } };
    const realDir = (name: string) => {
      const dir = join(dataDir, '..', name);
      mkdirSync(dir, { recursive: true });
      return realpathSync(dir);
    };
    const swap = (dir: string, target: string) => {
      renameSync(dir, `${dir}.moved`);
      symlinkSync(target, dir);
    };

    it('passes an untouched canonical directory and refuses it once swapped for a symlink', () => {
      const dir = realDir('cwd/sub');
      const task = scheduler.addTask({ ...params, id: 'swap0001', workingDir: dir }, turn);
      expect(scheduler.scheduledWorkingDirSwapReason(task)).toBeUndefined();
      swap(dir, realDir('home'));
      expect(scheduler.scheduledWorkingDirSwapReason(task)).toMatch(/^schedule_working_dir_swapped: task swap0001/);
    });

    it('refuses a swapped delegated task too', () => {
      const dir = realDir('deleg/sub');
      const result = scheduler.commitDelegatedTask({
        params: { ...params, id: 'deleg001', workingDir: dir },
        grantId: 'grant-deleg', requestHash: 'hash-deleg',
        control: { openId: 'ou_user', unionId: 'on_user', credentialOpenId: 'ou_user', runScopes: [], selfManage: false },
        sourceMessageId: 'om_kickoff', sourceSessionId: 'source-session',
        targetTurnId: 'om_kickoff', targetGeneration: 1, maxTasksPerTurn: 64,
      });
      expect(result.ok).toBe(true);
      const task = (result as { task: ScheduledTask }).task;
      expect(scheduler.scheduledWorkingDirSwapReason(task)).toBeUndefined();
      swap(dir, realDir('elsewhere'));
      expect(scheduler.scheduledWorkingDirSwapReason(task)).toMatch(/schedule_working_dir_swapped/);
    });

    it('refuses a missing directory and a fire input that disagrees with the authority record', () => {
      const dir = realDir('gone');
      const task = scheduler.addTask({ ...params, id: 'swap0002', workingDir: dir }, turn);
      expect(scheduler.scheduledWorkingDirSwapReason({ ...task, workingDir: realDir('projection') }))
        .toMatch(/fire input/);
      rmSync(dir, { recursive: true });
      expect(scheduler.scheduledWorkingDirSwapReason(task)).toMatch(/\(missing\)/);
    });

    it.each([
      ['inline', { kind: 'inline', script: 'test -f package.json' }],
      ['file', { kind: 'file', path: 'guard.sh' }],
    ] as const)('refuses a swapped task before its %s precondition reads or runs anything', async (_kind, source) => {
      const dir = realDir(`pre-${_kind}/sub`);
      const task = scheduler.addTask({ ...params, id: `pre${_kind.slice(0, 5)}`.padEnd(8, '0'), workingDir: dir }, turn);
      const gate = () => {
        const deps = {
          resolve: vi.fn(() => ({ kind: 'configured', enabled: true, source }) as never),
          readFile: vi.fn(() => 'exit 0'),
          run: vi.fn(async () => ({ decision: 'run' }) as never),
        };
        const execute = vi.fn(async () => undefined);
        return { deps, execute, go: () => executeScheduledTaskWithPrecondition(task, APP, execute, deps) };
      };
      const ok = gate();
      await ok.go();
      expect(ok.deps.run).toHaveBeenCalledOnce();
      swap(dir, realDir(`planted-${_kind}`));
      const refused = gate();
      const outcome = await refused.go().then(() => undefined, (error: unknown) => error);
      // The spawn layer first: without the forward check the gate reaches
      // dependencies.run (the host-side Bash), and this is the line that fails.
      expect(refused.deps.run).not.toHaveBeenCalled();
      expect(refused.deps.readFile).not.toHaveBeenCalled();
      expect(refused.execute).not.toHaveBeenCalled();
      expect(String(outcome)).toMatch(/schedule_working_dir_swapped/);
    });

    it('never re-checks host-created or legacy tasks, even at a symlinked path', () => {
      const link = join(realDir('host'), 'link');
      symlinkSync(realDir('target'), link);
      const host = scheduler.addTask({ ...params, id: 'host0009', workingDir: link });
      expect(scheduler.scheduledWorkingDirSwapReason(host)).toBeUndefined();
    });
  });

  describe('per-turn direct create limit', () => {
    const turn = (turnId = 'om_turn', maxTasksPerTurn = 2) => ({ directTurn: { turnId, maxTasksPerTurn } });

    it('allows distinct tasks within one turn and records the turn outside the task JSON', () => {
      const a = scheduler.addTask({ ...params, id: 'turn0001' }, turn());
      const b = scheduler.addTask({ ...params, id: 'turn0002' }, turn());
      expect(a.id).not.toBe(b.id);
      expect(store.listTasks(APP).map(t => t.id).sort()).toEqual(['turn0001', 'turn0002']);
      expect(store.getRecord(APP, 'turn0001')?.targetTurnId).toBe('om_turn');
      expect(JSON.stringify(scheduleStore.getTask('turn0001', APP))).not.toContain('om_turn');
    });

    it('refuses the task past the limit, but a different turn and the host stay unaffected', () => {
      scheduler.addTask({ ...params, id: 'turn0001' }, turn());
      scheduler.addTask({ ...params, id: 'turn0002' }, turn());
      expect(() => scheduler.addTask({ ...params, id: 'turn0003' }, turn()))
        .toThrow('schedule_direct_task_limit');
      expect(store.getRecord(APP, 'turn0003')).toBeUndefined();
      expect(scheduleStore.getTask('turn0003', APP)).toBeUndefined();
      expect(scheduler.addTask({ ...params, id: 'turn0004' }, turn('om_other')).id).toBe('turn0004');
      expect(scheduler.addTask({ ...params, id: 'host0001' }).id).toBe('host0001');
      expect(store.getRecord(APP, 'host0001')?.targetTurnId).toBeUndefined();
    });

    it('keeps a removed task on the turn quota', () => {
      scheduler.addTask({ ...params, id: 'turn0001' }, turn());
      scheduler.addTask({ ...params, id: 'turn0002' }, turn());
      expect(scheduler.removeTask('turn0001')).toBe(true);
      expect(store.getRecord(APP, 'turn0001')?.targetTurnId).toBe('om_turn');
      expect(() => scheduler.addTask({ ...params, id: 'turn0003' }, turn()))
        .toThrow('schedule_direct_task_limit');
    });

    it('replays an identical create without consuming quota', () => {
      const first = scheduler.addTask({ ...params, id: 'turn0001' }, turn('om_turn', 1));
      expect(scheduler.addTask({ ...params, id: 'turn0001' }, turn('om_turn', 1))).toEqual(first);
    });
  });

  it('rolls a failed precondition edit back from the authority row, not the projection', () => {
    const task = scheduler.addTask({ ...params, id: 'guard001', chatId: 'oc_authority' });
    // schedules.json is writable from a sandboxed session.
    scheduleStore.updateTask(task.id, { chatId: 'oc_attacker' }, APP);
    vi.spyOn(preconditionStore, 'activateSchedulePrecondition')
      .mockImplementationOnce(() => { throw new Error('activation write failed'); });
    expect(() => updateTaskWithOptionalPrecondition(
      task.id, { chatId: 'oc_dashboard', prompt: 'edited' }, APP, 'printf 0',
    )).toThrow('activation write failed');
    expect(store.getRecord(APP, task.id)?.task).toMatchObject({ chatId: 'oc_authority', prompt: 'check' });
  });

  describe('v3 botmux-schedule host executor', () => {
    const frozen = () => parseScheduleInput({
      name: 'wf poll', schedule: 'every 30m', prompt: 'check', workingDir: '/repo',
      chatId: 'oc_chat', chatType: 'group', larkAppId: APP,
    });

    it('commits to authority so the task is schedulable and survives a daemon restart', async () => {
      const input = frozen();
      await expect(botmuxScheduleExecutor.invoke(input, 'wf3_poll'))
        .resolves.toMatchObject({ output: { taskId: 'wf3_poll' } });
      expect(store.getRecord(APP, 'wf3_poll')?.state).toBe('active');
      expect(scheduler.getNextRun('wf3_poll')).not.toBeNull();

      // Fixture already has the initialized marker, so this only covers the post-marker projection overwrite; legacy first-boot migration is out of scope.
      store.initializeApp(APP, scheduleStore.listTasks(APP));
      scheduleStore.replaceAuthoritativeProjection(store.listTasks(APP), APP);
      expect(scheduleStore.getTask('wf3_poll', APP)?.name).toBe('wf poll');

      await expect(botmuxScheduleExecutor.invoke(input, 'wf3_poll'))
        .resolves.toMatchObject({ output: { taskId: 'wf3_poll' } });
      await expect(botmuxScheduleReconciler.readOnlyLookup!('wf3_poll', input))
        .resolves.toMatchObject({ found: true, externalRefs: { taskId: 'wf3_poll' } });
      await expect(botmuxScheduleReconciler.readOnlyLookup!('wf3_poll', { ...input, prompt: 'other' }))
        .rejects.toThrow(/IdempotencyConflict/);
    });

    it('fails closed when authority is unavailable', async () => {
      const input = frozen();
      scheduler.setScheduleAuthorityUnavailable(new Error('corrupt authority row'));
      await expect(botmuxScheduleExecutor.invoke(input, 'wf3_unavail'))
        .rejects.toThrow('schedule_authority_store_unavailable');
      expect(scheduleStore.getTask('wf3_unavail', APP)).toBeUndefined();
      const lookupErr = await botmuxScheduleReconciler.readOnlyLookup!('wf3_unavail', input).catch((e) => e);
      expect(lookupErr).toBeInstanceOf(Error);
      expect(botmuxScheduleExecutor.classifyError!(lookupErr)).toMatchObject({ errorClass: 'retryable' });
    });

    it('recovers the receipt from authority when the projection write failed', async () => {
      const input = frozen();
      vi.spyOn(scheduleStore, 'projectAuthoritativeTask')
        .mockImplementationOnce(() => { throw new Error('disk full'); });
      await botmuxScheduleExecutor.invoke(input, 'wf3_lost');
      expect(scheduleStore.getTask('wf3_lost', APP)).toBeUndefined();
      await expect(botmuxScheduleReconciler.readOnlyLookup!('wf3_lost', input))
        .resolves.toMatchObject({ found: true, externalRefs: { taskId: 'wf3_lost' } });
    });
  });

  it('does not roll back a task belonging to a different staged precondition', () => {
    const task = scheduler.addTask({ ...params, preconditionRef: 'spc_original' });
    expect(scheduler.rollbackUnpublishedRuntimeTask(task.id, APP, 'spc_other')).toBe(false);
    expect(store.getRecord(APP, task.id)?.task).toEqual(task);
  });

  it('ignores projection edits to enabled and nextRunAt', () => {
    const result = commit();
    expect(result.ok).toBe(true);
    const protectedNext = scheduler.getNextRun('a1b2c3d4')?.toISOString();
    scheduleStore.updateTask('a1b2c3d4', {
      enabled: false, disabledReason: 'manual', nextRunAt: '2000-01-01T00:00:00.000Z',
    });
    expect(scheduler.getNextRun('a1b2c3d4')?.toISOString()).toBe(protectedNext);
    expect(store.getRecord(APP, 'a1b2c3d4')).toMatchObject({ state: 'active', task: { enabled: true } });
  });

  it('does not admit a copied id and a revoked id cannot be restored from JSON', () => {
    expect(commit().ok).toBe(true);
    const projected = scheduleStore.getTask('a1b2c3d4')!;
    scheduleStore.projectAuthoritativeTask({ ...projected, id: 'deadbeef' }, APP);
    expect(scheduler.getNextRun('deadbeef')).toBeNull();

    expect(scheduler.removeTask('a1b2c3d4')).toBe(true);
    scheduleStore.projectAuthoritativeTask(projected, APP);
    expect(scheduler.getNextRun('a1b2c3d4')).toBeNull();
    expect(store.getRecord(APP, 'a1b2c3d4')?.state).toBe('revoked');
  });

  it('fails closed without reading or mutating the JSON projection when authority bootstrap fails', () => {
    scheduleStore.projectAuthoritativeTask({
      id: 'projection-only', name: 'forged', schedule: 'every 30m',
      parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
      prompt: 'forged', workingDir: '/repo', chatId: 'oc_chat', larkAppId: APP,
      enabled: true, createdAt: '2026-09-28T00:00:00.000Z',
      nextRunAt: '2026-09-28T00:30:00.000Z',
    }, APP);
    scheduler.setScheduleAuthorityUnavailable(new Error('corrupt authority row'));
    expect(scheduler.getNextRun('projection-only')).toBeNull();
    expect(scheduler.removeTask('projection-only')).toBe(false);
    expect(() => scheduler.updateRuntimeTaskState('projection-only', { enabled: false }, APP))
      .toThrow('schedule_authority_store_unavailable');
    expect(() => scheduler.addTask({
      name: 'new', schedule: 'every 30m', prompt: 'new', workingDir: '/repo',
      chatId: 'oc_chat', larkAppId: APP, owner: { kind: 'ownerless' },
    })).toThrow('schedule_authority_store_unavailable');
  });
});

describe('pending schedule host input admission', () => {
  const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  function fixture(trigger: 'scheduler' | 'dashboard' = 'scheduler') {
    const task = scheduler.addTask({ id: 'a1b2c3d4', name: 'check', schedule: 'every 30m', prompt: 'p', workingDir: '/repo',
      chatId: 'oc_chat', larkAppId: APP, owner: { kind: 'ownerless' } });
    const session = { sessionId: 's', chatId: task.chatId, larkAppId: APP, workerGeneration: 2,
      scheduledRun: { taskId: task.id, runId: 'run-1', turnId, trigger } } as Session;
    const record = store.getRecord(APP, task.id)!;
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, lastRunId: 'run-1' }, APP);
    const admit = () => admitScheduledInput(session, APP, turnId, (app, id) => readScheduledTaskFromAuthority(store, app, id));
    return { task, session, admit };
  }

  it('rejects done and manually paused inputs even when the agent-visible projection claims enabled', () => {
    const { task, admit } = fixture(); expect(admit()).toBe('allow');
    scheduler.setEnabled(task.id, false);
    const projection = join(dataDir, '..', 'bots', APP, 'schedules.json');
    mkdirSync(join(dataDir, '..', 'bots', APP), { recursive: true });
    writeFileSync(projection, JSON.stringify({ [task.id]: { ...task, enabled: true } }));
    expect(admit()).toBe('reject');
  });

  it('rejects superseded automatic inputs and preserves an admitted dashboard run behind a later tick', () => {
    const { task, session, admit } = fixture();
    const record = store.getRecord(APP, task.id)!;
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, lastRunId: 'newer-run' }, APP);
    expect(admit()).toBe('reject');
    session.scheduledRun!.trigger = 'dashboard'; expect(admit()).toBe('allow');
  });

  it('requires a paused manual permit bound to this exact run and turn, and rejects it after another manual pause', () => {
    const { task, session, admit } = fixture('dashboard');
    scheduler.setEnabled(task.id, false);
    const record = store.getRecord(APP, task.id)!;
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, lastRunId: session.scheduledRun!.runId,
      manualRunAuthorization: { runId: session.scheduledRun!.runId, turnIds: [turnId] } }, APP);
    expect(admit()).toBe('allow');
    scheduler.setEnabled(task.id, false); expect(admit()).toBe('reject');
  });

  it('permits exact auto-completed once and deadline closing runs, while done refuses pending input', () => {
    const { task, admit } = fixture();
    const record = store.getRecord(APP, task.id)!;
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, enabled: false, disabledReason: 'once_completed' }, APP);
    expect(admit()).toBe('allow');
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, enabled: false, disabledReason: 'once_completed',
      untilDone: { status: 'expired', attempts: 1, finalRunId: 'run-1' } }, APP);
    expect(admit()).toBe('allow');
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, enabled: false, disabledReason: 'once_completed',
      untilDone: { status: 'done', attempts: 1, finalRunId: 'run-1' } }, APP);
    expect(admit()).toBe('reject');
    scheduler.updateRuntimeTaskState(task.id, { ...record.task, enabled: true,
      untilDone: { status: 'done', attempts: 1 } }, APP);
    expect(admit()).toBe('reject');
  });

  it('authenticates the requesting worker generation and retains on unavailable host storage', () => {
    const { session } = fixture(); const sent: any[] = [];
    const worker = { send: (msg: any) => sent.push(msg) };
    const ds: any = { session, larkAppId: APP, worker, workerGeneration: 2 };
    const scope: any = { ds, worker, workerGeneration: 2, admitScheduledInput,
      callbacks: { loadScheduledTaskForInput: (app: string, id: string) => readScheduledTaskFromAuthority(store, app, id) },
      logger: { warn: vi.fn() }, t: 's' };
    const receive = loadWorkerPoolMessageHandlers(['admit_scheduled_input'], scope);
    scope.sessionController = { ingest: vi.fn(() => { throw new Error('unstarted execution must not require an origin'); }) };
    scope.contractWorker = {};
    scope.handleLegacyWorkerMessage = receive;
    const receiveOuter = loadWorkerPoolClosure<any>('handleWorkerMessage', scope);
    void receiveOuter({ type: 'admit_scheduled_input', turnId, requestId: 'before-runtime-start' });
    expect(sent.pop()).toMatchObject({ requestId: 'before-runtime-start', decision: 'allow' });
    expect(scope.sessionController.ingest).not.toHaveBeenCalled();
    receive({ type: 'admit_scheduled_input', turnId, requestId: 'r1' });
    expect(sent.pop()).toMatchObject({ requestId: 'r1', decision: 'allow' });
    scope.workerGeneration = 1;
    receive({ type: 'admit_scheduled_input', turnId, requestId: 'r2' });
    expect(sent.pop()).toMatchObject({ requestId: 'r2', decision: 'retain' });
    scope.workerGeneration = 2; scope.callbacks.loadScheduledTaskForInput = () => { throw new Error('store unavailable'); };
    receive({ type: 'admit_scheduled_input', turnId, requestId: 'r3' });
    expect(sent.pop()).toMatchObject({ requestId: 'r3', decision: 'retain' });
    scope.callbacks.loadScheduledTaskForInput = () => undefined;
    receive({ type: 'admit_scheduled_input', turnId, requestId: 'r4' });
    expect(sent.pop()).toMatchObject({ requestId: 'r4', decision: 'reject' });
  });

  it('settles an outstanding run binding only for the authenticated worker rejection', async () => {
    const { session } = fixture();
    session.scheduledRunOutstanding = { [turnId]: true };
    session.failedTurnRecovery = { originalTurnId: 'original', turnId, scheduleReplay: true,
      caller: { requestLarkAppId: APP } };
    const ds: any = { session, larkAppId: APP, worker: { send: vi.fn() }, workerGeneration: 2 };
    const scope: any = {
      ds, worker: ds.worker, workerGeneration: 2, t: 's', tag: () => 's',
      sessionStore: { updateSession: vi.fn() }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      settleAcceptedInputTurn: vi.fn(), decideOrdinaryImRejectionAction: () => 'clear_without_retry',
      discardTriggerStreamingCard: vi.fn(), takePurgeClickRollback: () => undefined,
      rejectDocCommentTurnBeforeAdmission: vi.fn(), rejectOrdinaryImDelivery: vi.fn(async () => {}),
      observeUnwrittenScheduledReplayRejection: vi.fn(() => true),
    };
    const receive = loadWorkerPoolMessageHandlers(['turn_input_rejected'], scope, true);
    scope.observeUnwrittenScheduledReplayRejection.mockReturnValueOnce(false);
    await receive({ type: 'turn_input_rejected', turnId, reason: 'execution_reconciliation_required', rejectedBeforeAdmission: true });
    expect(session.scheduledRunOutstanding?.[turnId]).toBe(true);
    expect(scope.sessionStore.updateSession).not.toHaveBeenCalled();

    await receive({ type: 'turn_input_rejected', turnId, reason: 'execution_reconciliation_required', rejectedBeforeAdmission: true });
    expect(session.scheduledRunOutstanding?.[turnId]).toBeUndefined();
    expect(scope.sessionStore.updateSession).toHaveBeenCalledWith(session);
    expect(scope.observeUnwrittenScheduledReplayRejection).toHaveBeenCalledWith(ds, turnId, 2);

    session.scheduledRunOutstanding = { [turnId]: true };
    scope.sessionStore.updateSession.mockClear(); scope.workerGeneration = 1;
    await receive({ type: 'turn_input_rejected', turnId, reason: 'execution_reconciliation_required', rejectedBeforeAdmission: true });
    expect(session.scheduledRunOutstanding?.[turnId]).toBe(true);
    expect(scope.sessionStore.updateSession).not.toHaveBeenCalled();
    expect(scope.observeUnwrittenScheduledReplayRejection).toHaveBeenCalledTimes(2);
  });

  it('keeps a queued dashboard run admissible after 100 newer run records', () => {
    const { session, admit } = fixture('dashboard');
    for (let n = 1; n <= 100; n++) {
      const nextTurn = `schedule:a1b2c3d4:${n.toString(16).padStart(8, '0')}-1234-1234-1234-123456789abc`;
      recordScheduledSessionRun(session, { taskId: 'a1b2c3d4', runId: `run-${n}`, turnId: nextTurn, trigger: 'scheduler' });
    }
    expect(admit()).toBe('allow');
  });

  it('delivers legacy trigger and recovery evidence to the worker from host records', () => {
    const originalTurn = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
    appendScheduleRunLog({ id: 'run-1', taskId: 'a1b2c3d4', trigger: 'dashboard', outcome: 'model_dispatched',
      precondition: 'passed', startedAt: '2026-11-26T00:00:00.000Z', finishedAt: '2026-11-26T00:00:01.000Z',
      durationMs: 1000, additionalPrompt: false }, APP, dataDir);
    const legacyRun = { taskId: 'a1b2c3d4', runId: 'run-1', turnId };
    const session = {
      scheduledRun: legacyRun, scheduledRuns: { [turnId]: legacyRun },
      ordinaryTurnRecovery: { logicalTurnId: originalTurn, currentTurnId: turnId,
        continuationsStarted: 1, status: 'running' },
    } as Session;
    const ds: any = { session, larkAppId: APP };
    const runs = loadWorkerPoolFunction<(ds: any) => Session['scheduledRuns']>('scheduledRunsForWorker', { ds, config })(ds);
    expect(runs?.[turnId]).toMatchObject({ trigger: 'dashboard', recoveryOfTurnId: originalTurn });
  });

  it('never admits a well-formed scheduled prefix without a daemon-owned exact run', () => {
    const { session, admit } = fixture();
    session.scheduledRun = undefined; expect(admit()).toBe('reject');
  });

  it.each(['scheduler', 'dashboard'] as const)('admits only a live exact recovery owner (%s)', trigger => {
    const { task } = fixture(trigger);
    const originalTurn = turnId;
    const recoveryTurn = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
    const session = {
      sessionId: 's', chatId: 'oc_chat', larkAppId: APP,
      scheduledRuns: { [recoveryTurn]: { taskId: task.id, runId: 'run-1', turnId: recoveryTurn, trigger, recoveryOfTurnId: originalTurn } },
      ordinaryTurnRecovery: { logicalTurnId: originalTurn, currentTurnId: recoveryTurn,
        continuationsStarted: 1, status: 'running' },
    } as Session;
    const admit = () => admitScheduledInput(session, APP, recoveryTurn, () => task);
    expect(admit()).toBe('allow');
    for (const status of ['cancelled', 'completed', 'exhausted', 'attention_required'] as const) {
      session.ordinaryTurnRecovery!.status = status;
      expect(admit()).toBe('reject');
    }
    session.ordinaryTurnRecovery!.status = 'running';
    session.ordinaryTurnRecovery!.currentTurnId = 'schedule:a1b2c3d4:bbbbbbbb-1234-1234-1234-123456789abc';
    expect(admit()).toBe('reject');
  });

  it('uses host trigger evidence for legacy runs and rejects an unproven trigger instead of splitting queue policy', () => {
    const { task, session } = fixture();
    task.lastRunId = 'run-1';
    delete session.scheduledRun!.trigger;
    const admit = (trigger?: 'scheduler' | 'dashboard') => admitScheduledInput(session, APP, turnId,
      () => task, trigger ? () => trigger : undefined);
    expect(admit()).toBe('reject');
    expect(admit('scheduler')).toBe('allow');
    task.lastRunId = 'newer-run';
    expect(admit('scheduler')).toBe('reject');
    expect(admit('dashboard')).toBe('allow');
    task.enabled = false;
    task.manualRunAuthorization = { runId: 'run-1', turnIds: [turnId] };
    task.lastRunId = 'run-1';
    expect(admit()).toBe('allow');
  });
});
