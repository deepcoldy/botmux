/**
 * Compare-and-set guard for the four `/schedule` management verbs.
 *
 * The handler authorizes a task generation (async member/talk checks) and then
 * calls the synchronous mutator with the authorization fingerprint. The
 * mutator must re-read the live task and refuse to write when the generation
 * moved (owner/claim/app/chat) in the gap. Runs against the real authority
 * store + scheduler; only the fingerprint is scripted.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import {
  ScheduleTaskGenerationConflictError,
  scheduleTaskAuthorizationFingerprint,
} from '../src/core/schedule-task-generation.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_cas';
const CHAT = 'oc_cas';
let dataDir: string;
let store: ScheduleAuthorityStore;
let seq = 0;

beforeEach(() => {
  dataDir = join(mkdtempSync(join(tmpdir(), 'schedule-cas-')), 'data');
  config.session.dataDir = dataDir;
  scheduleStore.setScheduleScope(APP);
  store = ScheduleAuthorityStore.open(dataDir);
  store.initializeApp(APP, []);
  scheduler.setScheduleAuthorityStore(store);
  scheduler.setOwnerFilter(APP, true);
});

afterEach(() => {
  scheduler.stopScheduler();
  scheduler.setScheduleAuthorityStore(null);
  store.close();
  rmSync(join(dataDir, '..'), { recursive: true, force: true });
});

function addTask(owner: 'alice' | 'bob' = 'alice'): ScheduledTask {
  const id = `cas_${++seq}`;
  return scheduler.addTask({
    id,
    name: `cas ${id}`,
    schedule: 'every 30m',
    prompt: 'ping',
    workingDir: '/repo',
    chatId: CHAT,
    larkAppId: APP,
    executionPosition: 'top-level',
    owner: owner === 'alice'
      ? { kind: 'human', openId: 'ou_alice', unionId: 'on_alice' }
      : { kind: 'human', openId: 'ou_bob', unionId: 'on_bob' },
  });
}

describe('schedule authorization fingerprint', () => {
  it('changes only when authorization-relevant fields move', () => {
    const a = addTask();
    const fp = scheduleTaskAuthorizationFingerprint(a);
    expect(fp).toBe(scheduleTaskAuthorizationFingerprint(store.getRecord(APP, a.id)!.task));
    const ownerChanged = store.getRecord(APP, a.id)!.task;
    // Simulate an ownership move by deriving a changed snapshot.
    const moved: ScheduledTask = { ...ownerChanged, ownerOpenId: 'ou_bob', ownerUnionId: 'on_bob' };
    expect(scheduleTaskAuthorizationFingerprint(moved)).not.toBe(fp);
    const statusOnly: ScheduledTask = { ...ownerChanged, enabled: false, lastStatus: 'ok' };
    expect(scheduleTaskAuthorizationFingerprint(statusOnly)).toBe(fp);
  });
});

describe('management verb generation CAS', () => {
  it('removeTask refuses a stale fingerprint and still works with the current one', () => {
    const task = addTask();
    const fp = scheduleTaskAuthorizationFingerprint(task);
    expect(() => scheduler.removeTask(task.id, 'stale-generation')).toThrow(ScheduleTaskGenerationConflictError);
    expect(scheduler.getRuntimeTask(task.id, APP)).toBeDefined();
    expect(scheduler.removeTask(task.id, fp)).toBe(true);
    expect(scheduler.getRuntimeTask(task.id, APP)).toBeUndefined();
  });

  it('disableTask refuses a stale fingerprint without changing enabled', () => {
    const task = addTask();
    expect(task.enabled).toBe(true);
    expect(() => scheduler.disableTask(task.id, 'stale-generation')).toThrow(ScheduleTaskGenerationConflictError);
    expect(scheduler.getRuntimeTask(task.id, APP)?.enabled).toBe(true);
    const fp = scheduleTaskAuthorizationFingerprint(scheduler.getRuntimeTask(task.id, APP)!);
    expect(scheduler.disableTask(task.id, fp)).toBe(true);
    expect(scheduler.getRuntimeTask(task.id, APP)?.enabled).toBe(false);
  });

  it('enableTask refuses a stale fingerprint and works with the current one', () => {
    const task = addTask();
    scheduler.disableTask(task.id);
    expect(scheduler.getRuntimeTask(task.id, APP)?.enabled).toBe(false);
    const fp = scheduleTaskAuthorizationFingerprint(scheduler.getRuntimeTask(task.id, APP)!);
    // Disable does not change the fingerprint (enabled excluded), so the same fp is current.
    expect(() => scheduler.enableTask(task.id, 'stale-generation')).toThrow(ScheduleTaskGenerationConflictError);
    expect(scheduler.getRuntimeTask(task.id, APP)?.enabled).toBe(false);
    expect(scheduler.enableTask(task.id, fp)).toBe(true);
    expect(scheduler.getRuntimeTask(task.id, APP)?.enabled).toBe(true);
  });

  it('runTaskNow refuses a stale fingerprint without requesting a run', () => {
    const task = addTask();
    expect(() => scheduler.runTaskNow(task.id, 'stale-generation')).toThrow(ScheduleTaskGenerationConflictError);
    const current = scheduler.getRuntimeTask(task.id, APP)!;
    expect(current.manualRunRequested).toBeFalsy();
    const fp = scheduleTaskAuthorizationFingerprint(current);
    expect(scheduler.runTaskNow(task.id, fp)).toBe(true);
  });

  it('does not enforce CAS when no fingerprint is supplied (legacy callers)', () => {
    const task = addTask();
    expect(scheduler.disableTask(task.id)).toBe(true);
  });
});
