/**
 * Cross-instance concurrency tests for schedule-store.
 *
 * These scenarios simulate TWO independent writer processes: each `freshInstance()`
 * runs `vi.resetModules()` and dynamically imports a fresh schedule-store module
 * with its own in-memory `fileStates` Map. The hook-based `__resetScheduleStoreForTest()`
 * on a single static singleton only simulates a restart (clearing one cache); it
 * cannot produce two coexisting stale snapshots, which is what the lock-internal
 * force-reload transaction (mutateTasks: lock -> readDiskSnapshot(fp, true) ->
 * mutate -> durable replace) exists to protect.
 *
 * This file therefore stays Vitest-only (uses vi.resetModules + dynamic import)
 * and is registered in test/vitest-only-allowlist.json. The rest of
 * schedule-store.test.ts remains Bun-compatible via the reset hook.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const TEST_APP = 'cli_testapp0000000001';

const TASK_PARAMS = {
  name: 'Daily build',
  schedule: '0 9 * * *',
  parsed: { kind: 'cron' as const, expr: '0 9 * * *', display: '0 9 * * *' },
  prompt: 'Run the build pipeline',
  workingDir: '/workspace/project',
  chatId: 'oc_test_chat',
  owner: { kind: 'ownerless' as const },
};

let tempDir: string;

function storeFp(appId: string = TEST_APP): string {
  return join(tempDir, 'bots', appId, 'schedules.json');
}

/** A fresh module instance with private in-memory state, like a new process. */
async function freshInstance() {
  vi.resetModules();
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
  const mod = await import('../src/services/schedule-store.js');
  mod.setScheduleScope(TEST_APP);
  return mod;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'schedule-store-cross-instance-'));
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('schedule-store cross-instance writers (real module isolation)', () => {
  it('keeps the dispatched prompt snapshot and concurrent run state when editing', async () => {
    const editor = await freshInstance();
    const original = editor.createTask({ ...TASK_PARAMS, id: 'editing_running' });
    const runner = await freshInstance();
    const claim = runner.claimRun(original.id, {
      lastRunAt: '2026-09-23T04:00:00.000Z',
      nextRunAt: '2026-09-24T04:00:00.000Z',
      lastRunId: 'in-flight',
    });
    expect(claim.ok).toBe(true);
    if (!claim.ok) throw new Error('expected dispatch claim');
    expect(editor.updateTask(original.id, { prompt: 'replacement' })).toBe(true);
    expect(claim.task.prompt).toBe(original.prompt);
    expect(editor.getTask(original.id)).toMatchObject({
      prompt: 'replacement', lastRunId: 'in-flight', lastStatus: 'running',
      nextRunAt: '2026-09-24T04:00:00.000Z',
    });
    runner.markRun(original.id, true, undefined, undefined, 'in-flight');
    expect(editor.getTask(original.id)).toMatchObject({ prompt: 'replacement', lastStatus: 'ok' });
  });

  it('reports a concurrent deletion instead of recreating or falsely updating a task', async () => {
    const stale = await freshInstance();
    const task = stale.createTask({ ...TASK_PARAMS, id: 'deleted_before_update' });
    const other = await freshInstance();
    other.removeTask(task.id);
    expect(stale.updateTask(task.id, { prompt: 'new' })).toBe(false);
    expect(stale.getTask(task.id)).toBeUndefined();
  });

  it('does not lose updates when a stale module instance mutates later', async () => {
    const store1 = await freshInstance();
    store1.createTask({ ...TASK_PARAMS, id: 'from_store_1_a', name: 'one-a' });

    const store2 = await freshInstance();
    expect(store2.listTasks().map(task => task.id)).toEqual(['from_store_1_a']);

    // store2 now has a stale in-memory map. store1 commits another task,
    // then store2 writes. The lock-internal forced reload must retain both.
    store1.createTask({ ...TASK_PARAMS, id: 'from_store_1_b', name: 'one-b' });
    store2.createTask({ ...TASK_PARAMS, id: 'from_store_2', name: 'two' });

    const persisted = JSON.parse(readFileSync(storeFp(), 'utf-8'));
    expect(Object.keys(persisted).sort()).toEqual([
      'from_store_1_a',
      'from_store_1_b',
      'from_store_2',
    ]);
    expect(store1.listTasks().map(task => task.id).sort()).toEqual([
      'from_store_1_a',
      'from_store_1_b',
      'from_store_2',
    ]);
  });
});
