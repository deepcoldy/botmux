/**
 * scheduler-add-follow-active.test.ts
 *
 * The add→store seam for `--follow-active`: scheduler.addTask must forward
 * followActive into schedule-store.createTask so the flag is on the task the
 * next fire reads back. (The CLI-side and store-side tests each passed while
 * this seam dropped the flag.)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/services/hook-runner.js', () => ({ emitHookEvent: vi.fn() }));
vi.mock('../src/core/dashboard-events.js', () => ({ dashboardEventBus: { publish: vi.fn() } }));

import * as scheduleStore from '../src/services/schedule-store.js';
import * as schedulerMod from '../src/core/scheduler.js';

const TEST_APP = 'cli_testapp0000000001';

const PARAMS = {
  name: 'sentinel',
  schedule: '*/30 * * * *',
  parsed: { kind: 'cron' as const, expr: '*/30 * * * *', display: '*/30 * * * *' },
  prompt: 'check',
  workingDir: '/workspace/project',
  chatId: 'oc_test_chat',
  rootMessageId: 'om_origin',
  executionPosition: 'topic' as const,
  larkAppId: TEST_APP,
  owner: { kind: 'ownerless' as const },
};

async function freshImport() {
  scheduleStore.__resetScheduleStoreForTest();
  scheduleStore.setScheduleScope(TEST_APP);
  return { store: scheduleStore, scheduler: schedulerMod };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'scheduler-add-follow-active-'));
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
});

afterEach(() => {
  scheduleStore.__resetScheduleStoreForTest();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('scheduler.addTask → schedule-store', () => {
  it('creates a personal task without binding any group', async () => {
    const { scheduler } = await freshImport();
    const task = scheduler.addTask({ ...PARAMS, chatId: '', rootMessageId: undefined,
      executionPosition: 'task', resultDelivery: { users: ['ou_a', 'ou_b'], chats: [] } });
    expect(task.chatId).toBe('schedule-private');
    expect(task.chatIds).toBeUndefined();
    expect(task.resultDelivery?.users).toEqual(['ou_a', 'ou_b']);
  });

  it('rejects an existing group topic as the placement of a personal task', async () => {
    const { scheduler } = await freshImport();
    expect(() => scheduler.addTask({ ...PARAMS, resultDelivery: { users: ['ou_a'], chats: [] } }))
      .toThrow('schedule_private_topic_unsupported');
  });

  it('persists followActive: true so the stored task carries it', async () => {
    const { store, scheduler } = await freshImport();
    const task = scheduler.addTask({ ...PARAMS, followActive: true });
    expect(task.followActive).toBe(true);
    expect(store.getTask(task.id, TEST_APP)?.followActive).toBe(true);
  });

  it('control: without the flag the stored task has no followActive', async () => {
    const { store, scheduler } = await freshImport();
    const task = scheduler.addTask({ ...PARAMS });
    expect(task.followActive).toBeUndefined();
    expect(store.getTask(task.id, TEST_APP)?.followActive).toBeUndefined();
  });

  it('a non-true value is not persisted as true', async () => {
    const { store, scheduler } = await freshImport();
    const task = scheduler.addTask({ ...PARAMS, followActive: false });
    expect(store.getTask(task.id, TEST_APP)?.followActive).toBeUndefined();
  });

  it('still refuses followActive off a topic', async () => {
    const { scheduler } = await freshImport();
    expect(() => scheduler.addTask({ ...PARAMS, rootMessageId: undefined, executionPosition: 'top-level', followActive: true }))
      .toThrow('follow_active_requires_topic');
  });
});

describe('scheduler.addTask — task position (dedicated per-task topic)', () => {
  const TASK_PARAMS = {
    name: 'sentinel',
    schedule: '*/30 * * * *',
    parsed: { kind: 'cron' as const, expr: '*/30 * * * *', display: '*/30 * * * *' },
    prompt: 'check',
    workingDir: '/workspace/project',
    chatId: 'oc_test_chat',
    executionPosition: 'task' as const,
    larkAppId: TEST_APP,
    owner: { kind: 'ownerless' as const },
  };

  it('creates a rootless task-position task bound to thread scope without requiring a root', async () => {
    const { store, scheduler } = await freshImport();
    const task = scheduler.addTask({ ...TASK_PARAMS });
    expect(task.executionPosition).toBe('task');
    expect(task.scope).toBe('thread');
    expect(task.rootMessageId).toBeUndefined();
    expect(store.getTask(task.id, TEST_APP)).toMatchObject({
      executionPosition: 'task',
      scope: 'thread',
      rootMessageId: undefined,
    });
  });

  it('refuses a task-position task spanning multiple chats', async () => {
    const { scheduler } = await freshImport();
    expect(() => scheduler.addTask({ ...TASK_PARAMS, chatIds: ['oc_a', 'oc_b'] }))
      .toThrow('multiple_chats_task_unsupported');
  });

  it('control: multiple chats remain rejected for ordinary topic execution too', async () => {
    const { scheduler } = await freshImport();
    expect(() => scheduler.addTask({ ...PARAMS, chatIds: ['oc_a', 'oc_b'] }))
      .toThrow('multiple_chats_topic_unsupported');
  });

  it('never persists a caller-supplied root for a task-position task (the root is first-fire managed)', async () => {
    const { store, scheduler } = await freshImport();
    const task = scheduler.addTask({ ...TASK_PARAMS, rootMessageId: 'om_foreign' });
    expect(task.rootMessageId).toBeUndefined();
    expect(store.getTask(task.id, TEST_APP)?.rootMessageId).toBeUndefined();
  });

  it('refuses followActive for a task-position task exactly like other non-topic positions', async () => {
    const { scheduler } = await freshImport();
    expect(() => scheduler.addTask({ ...TASK_PARAMS, followActive: true }))
      .toThrow('follow_active_requires_topic');
  });

  it('rejects dynamic templates that would make every persisted task fire fail', async () => {
    const { scheduler } = await freshImport();
    expect(() => scheduler.addTask({
      ...TASK_PARAMS,
      silent: true,
      topicTitle: '{{date}} 巡检',
    })).toThrow('topic_title_template_silent_unsupported');
    expect(() => scheduler.addTask({
      ...TASK_PARAMS,
      topicTitle: '{{owner}} 巡检',
    })).toThrow('topic_title_owner_unavailable');
    expect(() => scheduler.addTask({
      ...TASK_PARAMS,
      owner: { kind: 'human', openId: 'ou_owner123' },
      topicTitle: `${'x'.repeat(140)}${'{{owner}}'.repeat(6)}`,
    })).toThrow('topic_title_rendered_too_long');
  });

  it('accepts a 200-code-point template when its normal date expansion fits the delivery budget', async () => {
    const { store, scheduler } = await freshImport();
    const topicTitle = `${'x'.repeat(192)}{{date}}`;
    const task = scheduler.addTask({ ...TASK_PARAMS, topicTitle });
    expect(store.getTask(task.id, TEST_APP)?.topicTitle).toBe(topicTitle);
  });
});

describe('scheduler.resolveTaskExecutionPosition — task position', () => {
  function resolve(overrides: Record<string, unknown>) {
    return schedulerMod.resolveTaskExecutionPosition(
      overrides as Parameters<typeof schedulerMod.resolveTaskExecutionPosition>[0],
    );
  }

  it('stays task while the dedicated topic has not materialized', () => {
    expect(resolve({ executionPosition: 'task', scope: 'thread' })).toBe('task');
  });

  it('resolves a materialized task (root written back) to the topic/thread branch', () => {
    expect(resolve({ executionPosition: 'task', scope: 'thread', rootMessageId: 'om_task_root' })).toBe('topic');
  });
});

