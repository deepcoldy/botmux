/**
 * Cross-instance concurrency tests for schedule-store.
 *
 * Each scenario uses two real processes with independent module instances and
 * in-memory `fileStates` Maps. The parent keeps one writer; a long-lived child
 * process keeps the other, so its stale snapshot survives across IPC calls.
 * This exercises the lock-internal force-reload transaction (mutateTasks: lock
 * -> readDiskSnapshot(fp, true) -> mutate -> durable replace) without replacing
 * two coexisting writers by a singleton reset.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import * as scheduleStore from '../src/services/schedule-store.js';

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

type ChildInstance = ReturnType<typeof spawnTsEvalWithRepoImports>;
type PendingCall = { resolve: (value: any) => void; reject: (error: Error) => void };

/**
 * JSON IPC serialises array `undefined` elements as `null`, which would change
 * optional-argument semantics: `markRun(id, true, undefined, undefined, runId)`
 * would reach the child as `markRun(id, true, null, null, runId)` and persist
 * an explicit `lastDeliveryError: null` instead of omitting the field. Tag
 * undefined so the child revives the exact argument list the parent intended.
 */
const UNDEFINED_TAG = '__botmux_ipc_undefined__';
function encodeIpcValue(value: unknown): unknown {
  if (value === undefined) return { [UNDEFINED_TAG]: true };
  if (Array.isArray(value)) return value.map(encodeIpcValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = encodeIpcValue(item);
    }
    return out;
  }
  return value;
}

let tempDir: string;
let activeChild: ChildInstance | undefined;
let childTerminal: Promise<void> | undefined;
let childStderr = '';
let nextCallId = 0;
const pendingCalls = new Map<number, PendingCall>();

function storeFp(appId: string = TEST_APP): string {
  return join(tempDir, 'bots', appId, 'schedules.json');
}

/** Start a real process that retains one private schedule-store instance. */
function startInstance(): ChildInstance {
  childStderr = '';
  const child = spawnTsEvalWithRepoImports(`
    import * as store from './src/services/schedule-store.js';
    const UNDEFINED_TAG = ${JSON.stringify(UNDEFINED_TAG)};
    function revive(value) {
      if (Array.isArray(value)) return value.map(revive);
      if (value !== null && typeof value === 'object') {
        if (value[UNDEFINED_TAG] === true) return undefined;
        for (const key of Object.keys(value)) value[key] = revive(value[key]);
      }
      return value;
    }
    store.setScheduleScope(process.env.SCHEDULE_TEST_APP);
    process.on('message', async msg => {
      if (msg.action === 'close') {
        process.disconnect();
        return;
      }
      try {
        const result = await store[msg.action](...revive(msg.args));
        process.send({ id: msg.id, ok: true, result });
      } catch (error) {
        process.send({ id: msg.id, ok: false, error: String(error?.stack ?? error) });
      }
    });
  `, {
    cwd: process.cwd(),
    env: { ...process.env, SCHEDULE_TEST_APP: TEST_APP },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  activeChild = child;
  let resolveTerminal!: () => void;
  childTerminal = new Promise<void>(resolve => { resolveTerminal = resolve; });
  child.stderr!.on('data', data => { childStderr += String(data); });
  child.on('message', (msg: any) => {
    const pending = pendingCalls.get(msg.id);
    if (!pending) return;
    pendingCalls.delete(msg.id);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(msg.error));
  });
  const rejectPending = (error: Error) => {
    for (const pending of pendingCalls.values()) pending.reject(error);
    pendingCalls.clear();
  };
  // Persistent (not once): a failed spawn emits ENOENT, and the cleanup send on
  // the half-open IPC channel can then emit a second EPIPE error; a consumed
  // once-listener would leave that unhandled and crash the worker.
  child.on('error', error => {
    rejectPending(error);
  });
  // 'close' is the reliable terminal signal: a spawn failure (e.g. ENOENT)
  // emits 'error' then 'close' but never 'exit' on either Node or Bun.
  child.once('close', code => {
    if (pendingCalls.size > 0) {
      rejectPending(new Error(`schedule-store child closed (code=${code}): ${childStderr}`));
    }
    resolveTerminal();
  });
  return child;
}

function callInstance<T>(child: ChildInstance, action: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++nextCallId;
    pendingCalls.set(id, { resolve, reject });
    child.send({ id, action, args: encodeIpcValue(args) });
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'schedule-store-cross-instance-'));
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
  scheduleStore.__resetScheduleStoreForTest();
  scheduleStore.setScheduleScope(TEST_APP);
});

afterEach(async () => {
  const child = activeChild;
  activeChild = undefined;
  if (child) {
    const terminal = childTerminal;
    try {
      if (child.connected) child.send({ action: 'close' });
      else if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      // The channel may already be gone; the close handler settles terminal.
    }
    // Bounded wait so a failed spawn that never emits 'exit' cannot hang the
    // hook and mask the real startup error.
    if (terminal) await Promise.race([terminal, new Promise(resolve => setTimeout(resolve, 5_000))]);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already reaped */ }
      if (terminal) await Promise.race([terminal, new Promise(resolve => setTimeout(resolve, 2_000))]);
    }
  }
  childTerminal = undefined;
  scheduleStore.__resetScheduleStoreForTest();
  pendingCalls.clear();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('schedule-store cross-instance writers (real processes)', () => {
  it('keeps the dispatched prompt snapshot and concurrent run state when editing', async () => {
    const editor = scheduleStore;
    const original = editor.createTask({ ...TASK_PARAMS, id: 'editing_running' });
    const runner = startInstance();
    const claim = await callInstance<ReturnType<typeof editor.claimRun>>(runner, 'claimRun', original.id, {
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
    await callInstance(runner, 'markRun', original.id, true, undefined, undefined, 'in-flight');
    expect(editor.getTask(original.id)).toMatchObject({ prompt: 'replacement', lastStatus: 'ok' });
    // The undefined optional args must survive IPC as absent fields, not become
    // explicit nulls on disk (JSON IPC turns array undefined into null).
    const persistedAfterMarkRun = JSON.parse(readFileSync(storeFp(), 'utf-8'));
    expect(persistedAfterMarkRun['editing_running']).not.toHaveProperty('lastDeliveryError');
  });

  it('reports a concurrent deletion instead of recreating or falsely updating a task', async () => {
    const stale = scheduleStore;
    const task = stale.createTask({ ...TASK_PARAMS, id: 'deleted_before_update' });
    const other = startInstance();
    await callInstance(other, 'removeTask', task.id);
    expect(stale.updateTask(task.id, { prompt: 'new' })).toBe(false);
    expect(stale.getTask(task.id)).toBeUndefined();
  });

  it('does not lose updates when a stale module instance mutates later', async () => {
    const store1 = scheduleStore;
    store1.createTask({ ...TASK_PARAMS, id: 'from_store_1_a', name: 'one-a' });

    const store2 = startInstance();
    const initial = await callInstance<ReturnType<typeof store1.listTasks>>(store2, 'listTasks');
    expect(initial.map(task => task.id)).toEqual(['from_store_1_a']);

    // store2 now has a stale in-memory map. store1 commits another task,
    // then store2 writes. The lock-internal forced reload must retain both.
    store1.createTask({ ...TASK_PARAMS, id: 'from_store_1_b', name: 'one-b' });
    await callInstance(store2, 'createTask', { ...TASK_PARAMS, id: 'from_store_2', name: 'two' });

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
