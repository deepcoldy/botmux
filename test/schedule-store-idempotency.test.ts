/**
 * Idempotency contract for `schedule-store.createTask` — added by v0.1.2
 * §2.2 (Option A: create-or-return-identical) to support workflow runtime
 * deterministic task ids without leaking attempt mutability into existing
 * tasks.
 *
 * Mirrors the test scaffolding in schedule-store.test.ts (real fs in temp
 * dirs, mocked config/logger).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;

vi.mock('../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import * as scheduleStore from '../src/services/schedule-store.js';
import { readScheduleUpdate } from '../src/cli/schedule-update.js';

const BASE_PARAMS = {
  name: 'Daily build',
  schedule: '0 9 * * *',
  parsed: { kind: 'cron' as const, expr: '0 9 * * *', display: '0 9 * * *' },
  prompt: 'Run the build pipeline',
  workingDir: '/workspace/project',
  chatId: 'oc_test_chat',
  owner: { kind: 'ownerless' as const },
};

const TEST_APP = 'cli_testapp0000000001';

async function freshImport() {
  scheduleStore.__resetScheduleStoreForTest();
  scheduleStore.setScheduleScope(TEST_APP);
  return scheduleStore;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'schedule-store-idem-'));
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
});
afterEach(() => {
  scheduleStore.__resetScheduleStoreForTest();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('createTask — no id (legacy path)', () => {
  it('parses replacement output destinations and an explicit return to the original conversation', () => {
    expect(readScheduleUpdate(['abcdef12', '--result-users', 'ou_b,ou_a']))
      .toEqual({ resultDelivery: { users: ['ou_a', 'ou_b'], chats: [] } });
    expect(readScheduleUpdate(['abcdef12', '--no-result-delivery'])).toEqual({ resultDelivery: null });
  });
  it('assigns randomUUID 8-char id when id omitted', async () => {
    const { createTask } = await freshImport();
    const t = createTask(BASE_PARAMS);
    expect(t.id.length).toBe(8);
    expect(t.id).toMatch(/^[0-9a-f-]{8}$/);
  });
});

describe('createTask — id provided, task absent', () => {
  it('persists multiple result destinations and rejects a retry with changed destinations', async () => {
    const { createTask } = await freshImport();
    const input = { ...BASE_PARAMS, id: 'result_destinations',
      resultDelivery: { users: ['a@example.com', 'ou_a'], chats: [] } };
    createTask(input);
    const reload = await freshImport();
    expect(reload.getTask(input.id)?.resultDelivery).toEqual(input.resultDelivery);
    expect(() => reload.createTask({ ...input, resultDelivery: { users: ['ou_b'], chats: [] } })).toThrow(scheduleStore.IdempotencyConflictError);
  });
  it('creates with the supplied id', async () => {
    const { createTask, getTask } = await freshImport();
    const t = createTask({ ...BASE_PARAMS, id: 'wf_abc12345' });
    expect(t.id).toBe('wf_abc12345');
    expect(getTask('wf_abc12345')?.name).toBe(BASE_PARAMS.name);
  });

  it('persists supplied id to disk', async () => {
    const { createTask } = await freshImport();
    createTask({ ...BASE_PARAMS, id: 'wf_persisted' });
    const reload = await freshImport();
    expect(reload.getTask('wf_persisted')?.name).toBe(BASE_PARAMS.name);
  });
});

describe('createTask — id provided, task exists with identical canonical input', () => {
  it('replays a legacy host group task without adding the historical group chatType', async () => {
    const { createTask, getTask } = await freshImport();
    const id = 'host_group_replay';
    const input = { ...BASE_PARAMS, id, chatId: 'oc_group' };
    createTask(input);
    const replayed = createTask(input);
    expect(replayed.id).toBe(id);
    expect(getTask(id)?.chatType).toBeUndefined();
  });

  it('returns existing task without mutating runtime state', async () => {
    const { createTask, updateTask, getTask } = await freshImport();
    const id = 'wf_returns_existing';
    const first = createTask({ ...BASE_PARAMS, id });

    // Simulate runtime mutation: enable->disable, set lastRunAt
    updateTask(id, { enabled: false, lastRunAt: '2026-05-19T10:00:00Z', lastStatus: 'ok' });

    const second = createTask({ ...BASE_PARAMS, id });
    expect(second.id).toBe(id);
    // Same canonical input → returns the **existing** task,
    // mutated runtime state must be preserved (not reset).
    expect(second.enabled).toBe(false);
    expect(second.lastRunAt).toBe('2026-05-19T10:00:00Z');
    expect(second.lastStatus).toBe('ok');

    // Same object identity (reference equality) — getTask returns same task
    expect(getTask(id)).toBe(second);
  });

  it('treats identical input but different key order as identical', async () => {
    const { createTask } = await freshImport();
    const id = 'wf_keyorder';
    const a = createTask({
      id,
      owner: BASE_PARAMS.owner,
      // Order A: name → schedule → parsed → ...
      name: BASE_PARAMS.name,
      schedule: BASE_PARAMS.schedule,
      parsed: BASE_PARAMS.parsed,
      prompt: BASE_PARAMS.prompt,
      workingDir: BASE_PARAMS.workingDir,
      chatId: BASE_PARAMS.chatId,
    });
    const b = createTask({
      id,
      owner: BASE_PARAMS.owner,
      // Order B: chatId first
      chatId: BASE_PARAMS.chatId,
      workingDir: BASE_PARAMS.workingDir,
      prompt: BASE_PARAMS.prompt,
      parsed: BASE_PARAMS.parsed,
      schedule: BASE_PARAMS.schedule,
      name: BASE_PARAMS.name,
    });
    expect(b.id).toBe(a.id);
  });

  it('ignores repeat.completed mutation (not part of canonical input)', async () => {
    const { createTask, markRun } = await freshImport();
    const id = 'wf_repeat_counter';
    const first = createTask({
      ...BASE_PARAMS,
      id,
      repeat: { times: 5, completed: 0 },
    });
    // Simulate one run completing (advances `completed`)
    markRun(id, true);

    // Re-create with same canonical input: should NOT conflict despite
    // completed having changed.
    const second = createTask({
      ...BASE_PARAMS,
      id,
      repeat: { times: 5, completed: 0 },
    });
    expect(second.id).toBe(first.id);
    expect(second.repeat?.completed).toBe(1);
  });

  it('settles only the run id that currently owns the durable running claim', async () => {
    const { createTask, getTask, markRun, updateTask } = await freshImport();
    const id = 'deadbeef';
    createTask({ ...BASE_PARAMS, id });
    updateTask(id, {
      lastStatus: 'running',
      lastRunId: '11111111-2222-4333-8444-555555555555',
      lastRunAt: '2026-05-19T10:00:00Z',
      nextRunAt: undefined,
    });

    markRun(id, true, undefined, undefined, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(getTask(id)).toMatchObject({
      enabled: true,
      lastStatus: 'running',
      lastRunId: '11111111-2222-4333-8444-555555555555',
    });

    markRun(id, true, undefined, undefined, '11111111-2222-4333-8444-555555555555');
    expect(getTask(id)).toMatchObject({ enabled: true, lastStatus: 'ok' });
  });

  it('atomically rejects a second claim and run-now request while running', async () => {
    const { claimRun, createTask, requestRunNow } = await freshImport();
    const id = 'cafefeed';
    createTask({ ...BASE_PARAMS, id });

    expect(claimRun(id, {
      lastRunAt: '2026-05-19T10:00:00Z',
      nextRunAt: undefined,
      lastRunId: '11111111-2222-4333-8444-555555555555',
    })).toMatchObject({ ok: true });
    expect(claimRun(id, {
      lastRunAt: '2026-05-19T10:00:01Z',
      nextRunAt: undefined,
      lastRunId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    })).toEqual({ ok: false, error: 'already_running' });
    expect(requestRunNow(id)).toEqual({ ok: false, error: 'already_running' });
  });

  it('treats ownerOpenId as part of the canonical input so a re-create with a different creator conflicts', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_owner_identity';
    const first = createTask({ ...BASE_PARAMS, id, owner: { kind: 'human', openId: 'ou_old', unionId: 'on_old' } });
    // The creator open_id is the identity scheduled turns authenticate as, so
    // the same workflow id re-run by a different creator must not silently
    // reuse the existing task; it conflicts instead.
    expect(() => createTask({ ...BASE_PARAMS, id, owner: { kind: 'human', openId: 'ou_new', unionId: 'on_new' } })).toThrow(
      IdempotencyConflictError,
    );
    // Same id + same creator stays idempotent and keeps the stored audit
    // metadata (ownerUnionId is not part of the canonical input).
    const second = createTask({ ...BASE_PARAMS, id, owner: { kind: 'human', openId: 'ou_old', unionId: 'on_new' } });
    expect(second.id).toBe(first.id);
    expect(second.ownerOpenId).toBe('ou_old');
    expect(second.ownerUnionId).toBe('on_old');
  });

  it('rehydrates creator identity from disk (it is rebuilt field-by-field on load)', async () => {
    const { createTask } = await freshImport();
    createTask({ ...BASE_PARAMS, id: 'wf_owner_reload', owner: { kind: 'human', openId: 'ou_creator', unionId: 'on_creator' } });
    // Every read path rebuilds the task from the raw JSON, so a field that is
    // written but not copied there survives only until the next reload. Without
    // this the task silently loses its creator on daemon restart.
    const reload = await freshImport();
    const task = reload.getTask('wf_owner_reload');
    expect(task?.ownerOpenId).toBe('ou_creator');
    expect(task?.ownerUnionId).toBe('on_creator');
  });

  it('rehydrates the talker marker from disk and treats it as canonical', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    createTask({ ...BASE_PARAMS, id: 'wf_talker_reload', ownerAccess: 'talk',
      owner: { kind: 'human', openId: 'ou_talker', unionId: 'on_talker' } });
    const reload = await freshImport();
    expect(reload.getTask('wf_talker_reload')?.ownerAccess).toBe('talk');
    // An administrator-shaped request for the same id is a different schedule.
    expect(() => reload.createTask({ ...BASE_PARAMS, id: 'wf_talker_reload',
      owner: { kind: 'human', openId: 'ou_talker', unionId: 'on_talker' } })).toThrow(reload.IdempotencyConflictError);
    void IdempotencyConflictError;
  });

  it('treats chatType as canonical because it changes future session semantics', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_chattype';
    createTask({ ...BASE_PARAMS, id, chatType: 'group' });
    expect(() => createTask({ ...BASE_PARAMS, id })).toThrow(IdempotencyConflictError);
  });

  it('treats normalized multi-chat order as canonical while ignoring duplicates', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_multi_chat';
    const first = createTask({
      ...BASE_PARAMS,
      id,
      chatIds: ['oc_primary', 'oc_secondary', 'oc_primary'],
    });
    const identical = createTask({
      ...BASE_PARAMS,
      id,
      chatId: 'oc_stale_compat',
      chatIds: [' oc_primary ', 'oc_secondary'],
    });
    expect(identical.id).toBe(first.id);
    expect(identical.chatIds).toEqual(['oc_primary', 'oc_secondary']);
    expect(() => createTask({
      ...BASE_PARAMS,
      id,
      chatIds: ['oc_secondary', 'oc_primary'],
    })).toThrow(IdempotencyConflictError);
  });
});

describe('createTask — id provided, task exists with DIFFERENT canonical input', () => {
  it('throws IdempotencyConflictError when prompt changes', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_conflict_prompt';
    createTask({ ...BASE_PARAMS, id });
    expect(() => createTask({ ...BASE_PARAMS, id, prompt: 'CHANGED' })).toThrow(
      IdempotencyConflictError,
    );
  });

  it.each([
    ['name', { name: 'Other' }],
    ['schedule', { schedule: '0 10 * * *' }],
    ['workingDir', { workingDir: '/other' }],
    ['chatId', { chatId: 'oc_other' }],
    ['rootMessageId', { rootMessageId: 'om_x' }],
    ['scope', { scope: 'chat' as const }],
    ['deliver', { deliver: 'local' as const }],
  ])('throws when %s differs', async (_field, diff) => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_conflict_field';
    createTask({ ...BASE_PARAMS, id });
    expect(() => createTask({ ...BASE_PARAMS, id, ...diff })).toThrow(
      IdempotencyConflictError,
    );
  });

  it('routes a differing larkAppId to that bot\'s own store (no same-store conflict)', async () => {
    // Per-bot stores: larkAppId selects WHICH file the task lands in, so the
    // same wf id addressed at another bot creates independently in that bot's
    // store instead of raising a same-store IdempotencyConflictError. Within
    // one bot's store the conflict contract above is unchanged. (Workflow
    // attempt-immutability for larkAppId is enforced upstream by the frozen
    // input sidecar, not by the store.)
    const { createTask, getTask } = await freshImport();
    const id = 'wf_cross_bot';
    createTask({ ...BASE_PARAMS, id });
    const other = createTask({ ...BASE_PARAMS, id, larkAppId: 'cli_other' });
    expect(other.larkAppId).toBe('cli_other');
    expect(getTask(id)).toBeDefined();                 // bound scope's store
    expect(getTask(id, 'cli_other')).toBeDefined();   // sibling store
    expect(getTask(id)!.larkAppId).toBeUndefined();
  });

  it('throws when repeat.times differs', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_conflict_repeat';
    createTask({ ...BASE_PARAMS, id, repeat: { times: 3, completed: 0 } });
    expect(() =>
      createTask({ ...BASE_PARAMS, id, repeat: { times: 5, completed: 0 } }),
    ).toThrow(IdempotencyConflictError);
  });

  it('IdempotencyConflictError carries useful detail', async () => {
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_detail_check';
    createTask({ ...BASE_PARAMS, id });
    try {
      createTask({ ...BASE_PARAMS, id, prompt: 'X' });
      expect.fail('expected throw');
    } catch (e: any) {
      expect(e).toBeInstanceOf(IdempotencyConflictError);
      expect(e.taskId).toBe(id);
      expect(e.existingInputHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(e.incomingInputHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(e.existingInputHash).not.toBe(e.incomingInputHash);
    }
  });
});

describe('createTask — canonical input includes parsed.runAt (codex round 4)', () => {
  it('returns existing when same raw schedule + same parsed.runAt', async () => {
    const { createTask } = await freshImport();
    const id = 'wf_parsed_match';
    const runAt = '2026-05-19T12:00:00Z';
    const a = createTask({
      ...BASE_PARAMS,
      id,
      schedule: '30m',
      parsed: { kind: 'once', runAt, display: '30 分钟后' },
    });
    const b = createTask({
      ...BASE_PARAMS,
      id,
      schedule: '30m',
      parsed: { kind: 'once', runAt, display: '30 分钟后' },
    });
    expect(b.id).toBe(a.id);
  });

  it('THROWS when same raw schedule but parsed.runAt differs (re-parsed at different time)', async () => {
    // Reproduces the codex round 4 scenario: workflow retry re-parses
    // `30m` and gets a different concrete runAt.  Canonical input must
    // freeze the resolved schedule, otherwise the retry mutates state
    // silently.
    const { createTask, IdempotencyConflictError } = await freshImport();
    const id = 'wf_parsed_drift';
    createTask({
      ...BASE_PARAMS,
      id,
      schedule: '30m',
      parsed: { kind: 'once', runAt: '2026-05-19T12:00:00Z', display: '30 分钟后' },
    });
    expect(() =>
      createTask({
        ...BASE_PARAMS,
        id,
        schedule: '30m',
        parsed: { kind: 'once', runAt: '2026-05-19T13:00:00Z', display: '30 分钟后' },
      }),
    ).toThrow(IdempotencyConflictError);
  });

  it('ignores parsed.display changes (UI string only)', async () => {
    const { createTask } = await freshImport();
    const id = 'wf_display_drift';
    const a = createTask({
      ...BASE_PARAMS,
      id,
      schedule: '30m',
      parsed: { kind: 'once', runAt: '2026-05-19T12:00:00Z', display: '30 分钟后' },
    });
    const b = createTask({
      ...BASE_PARAMS,
      id,
      schedule: '30m',
      // Different display string (e.g. i18n change) shouldn't trigger conflict.
      parsed: { kind: 'once', runAt: '2026-05-19T12:00:00Z', display: 'in 30 min' },
    });
    expect(b.id).toBe(a.id);
  });
});

describe('createTask — id namespace isolation', () => {
  it('wf_ prefixed id and 8-char random id coexist', async () => {
    const { createTask, listTasks } = await freshImport();
    const a = createTask(BASE_PARAMS); // random 8 char
    const b = createTask({ ...BASE_PARAMS, name: 'B', id: 'wf_explicit' });
    expect(a.id).not.toBe(b.id);
    expect(listTasks()).toHaveLength(2);
  });
});

it('calendar binding is canonical input while lastCalendarCheck is runtime state', async () => {
  const { createTask, canonicalScheduleInput } = await freshImport();
  const task = createTask({ ...BASE_PARAMS, id: 'calendar_canonical', calendar: 'demo' });
  expect(() => createTask({ ...BASE_PARAMS, id: task.id })).toThrow();
  expect(() => createTask({ ...BASE_PARAMS, id: task.id, calendar: 'other' })).toThrow();
  expect(() => createTask({ ...BASE_PARAMS, id: task.id, calendar: 'demo', calendarDayType: 'restday' })).toThrow();
  expect(createTask({ ...BASE_PARAMS, id: task.id, calendar: 'demo', calendarDayType: 'workday' }).id).toBe(task.id);
  expect(canonicalScheduleInput({ ...task, lastCalendarCheck: { reason: 'rest_date' } } as any)).toEqual(canonicalScheduleInput(task));
});
