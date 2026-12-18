import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { startWecomSchedules } from '../src/im/wecom/gateway/schedules.js';
import type { WecomScheduleRequest } from '../src/im/wecom/contract/gateway-control.js';
import { WecomDeliveryUncertainError } from '../src/im/wecom/protocol/types.js';
import { getScheduleScope, scheduleFilePathFor } from '../src/services/schedule-store.js';
import { appendScheduleRunLog, queryScheduleRunLogs, scheduleRunLogPath } from '../src/services/schedule-run-log-store.js';
import { scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

const minute = 60_000;
const definition = { name: '项目动态', prompt: '用一句话总结项目进度', chatId: 'room-a', schedule: '0 9 * * *' };
const original = config.session.dataDir;
let root: string;
let bridge: WecomBridge;
let runtime: ReturnType<typeof startWecomSchedules>;
let connected: boolean;
const send = vi.fn(async (_chat: string, _text: string) => {});
const close = vi.fn(async (_sessionId: string) => ({ ok: true }));
const trigger = vi.fn(async (input: TriggerRequest) => ({
  ok: true, target: { kind: 'turn' as const, sessionId: 's-' + input.source.requestId }, triggerId: input.source.requestId,
}));
const result = vi.fn(async (): Promise<TriggerResponse> => ({ ok: true, state: 'completed', output: { content: '测试结果' } }));

function boot(botId = 'test-bot') {
  bridge = new WecomBridge({
    botId, coreIdentity: 'core', connectionId: 'test-connection', stateFile: join(root, botId + '.json'),
    allowedUsers: ['operator'], policy: () => ({ allowedUsers: ['operator'], workingDirectory: root }),
    transport: { send, reply: async () => {} }, core: { trigger, result, close, interrupt: async () => {} },
  });
  runtime = startWecomSchedules(bridge, root, () => connected);
}

function message(messageId: string, chat: string, text = '/help') {
  return bridge.receive({ chatType: 'group', conversationId: chat, userId: 'operator', attachments: [],
    messageId, text, replyContext: { requestId: messageId } });
}

function request(input: WecomScheduleRequest) {
  const response = runtime.request(input);
  if (!response.ok) throw new Error(response.error);
  return response;
}

const draft = (schedule = definition.schedule) => ({
  action: 'create' as const, createRequestId: randomUUID().replaceAll('-', ''), ...definition, schedule,
});
const create = (schedule = definition.schedule) => request(draft(schedule)).task!;
const list = () => request({ action: 'list' }).tasks!;
const runNow = (id: string) => ({ action: 'run' as const, id, expectedRevision: list().find(t => t.id === id)!.revision });
const logs = (id: string) => request({ action: 'logs', id }).logs!;
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  // The Bun timer shim drains only one promise turn. Let the HTTP-shaped
  // mock responses, transport ACK and scheduler settlement finish as well.
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-07T00:59:00Z'));
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'Asia/Shanghai');
  root = mkdtempSync(join(tmpdir(), 'wc-scheduler-'));
  config.session.dataDir = join(root, 'data');
  connected = true;
  boot();
  await message('1', definition.chatId);
  vi.clearAllMocks();
});

afterEach(() => {
  runtime.stop();
  scheduler.setScheduleAuthorityStore(null);
  config.session.dataDir = original;
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it('creates, edits, pauses and resumes in the native zone, delivers only to the selected group and keeps history across restart', async () => {
  expect(request({ action: 'list' })).toMatchObject({
    timeZone: 'Asia/Shanghai', groups: [{ chatId: 'room-a', name: 'room-a' }],
  });
  const { id, nextRunAt, revision } = create();
  expect(nextRunAt).toBe('2026-08-07T01:00:00.000Z');
  request({ action: 'pause', id });
  await advance(minute);
  expect(trigger).not.toHaveBeenCalled();
  await message('2', 'room-b');
  request({ action: 'update', id, expectedRevision: revision, ...definition, name: '巡检', chatId: 'room-b', schedule: '1 9 * * *', prompt: '检查构建' });
  expect(list()[0]).toMatchObject({ id, name: '巡检', enabled: false, chatId: 'room-b' });
  request({ action: 'resume', id });
  // A forged JSON projection can neither move the task nor add a runnable one.
  writeFileSync(scheduleFilePathFor(getScheduleScope()!), JSON.stringify({ extra: { ...list()[0], id: 'extra', chatId: 'room-a' } }));
  runtime.stop();
  boot();
  expect(list().map(row => row.id)).toEqual([id]);
  expect(list()[0].nextRunAt).toBe('2026-08-07T01:01:00.000Z');
  await advance(minute);
  expect(trigger).toHaveBeenCalledTimes(1);
  expect(trigger.mock.calls[0][0].instruction).toContain('检查构建');
  expect(send.mock.calls).toEqual([['room-b', '测试结果']]);
  expect(list()[0]).toMatchObject({ lastStatus: 'ok', nextRunAt: '2026-08-08T01:01:00.000Z' });
  runtime.stop();
  boot();
  expect(logs(id)).toMatchObject([{ outcome: 'model_dispatched', trigger: 'scheduler' }]);
  expect(JSON.stringify(logs(id))).not.toContain('测试结果');
  request({ action: 'delete', id });
  expect(list()).toHaveLength(0);
  expect(runtime.request({ action: 'logs', id }).ok).toBe(false);
});

it('reuses a committed create after a lost response without shifting the first interval or undoing an edit', async () => {
  const input = draft('every 8h');
  const first = request(input).task!;
  runtime.stop();
  await advance(minute);
  boot();
  expect(request(input).task).toMatchObject({ id: first.id, nextRunAt: first.nextRunAt });
  await message('2', 'room-b');
  for (const change of [{ prompt: 'other' }, { schedule: 'every 9h' }, { name: 'renamed' }, { chatId: 'room-b' }]) {
    expect(runtime.request({ ...input, ...change })).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  }
  expect(list()).toHaveLength(1);
  await advance(479 * minute);
  expect(send).toHaveBeenCalledTimes(1);
  request({ action: 'pause', id: first.id });
  expect(request(input).task).toMatchObject({ id: first.id, enabled: false });
  request({ action: 'update', id: first.id, expectedRevision: first.revision, ...definition, name: 'edited' });
  expect(runtime.request(input)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(list()).toMatchObject([{ name: 'edited', enabled: false }]);
});

it('never recreates a deleted task from a retry of its original draft', () => {
  const input = draft();
  const first = request(input).task!;
  request({ action: 'delete', id: first.id });
  runtime.stop();
  boot();
  expect(runtime.request(input)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(list()).toEqual([]);
  expect(create(input.schedule).id).not.toBe(first.id);
});

it('returns the original completed one-shot even after its deadline and never rebinds a replaced grant', async () => {
  const input = draft('2026-08-07T01:00:00Z');
  const first = request(input).task!;
  await advance(2 * minute);
  expect(request(input).task).toMatchObject({ id: first.id, enabled: false, onceFinished: true });
  await message('2', definition.chatId, '/revoke');
  await message('3', definition.chatId);
  expect(runtime.request(input)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('durably records the final ACK before a slow session close and never sends again after restart', async () => {
  const cleanup = Promise.withResolvers<{ ok: boolean }>();
  close.mockReturnValueOnce(cleanup.promise);
  const { id } = create('1m');
  await advance(minute + 6_000);
  expect(close).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(logs(id)).toMatchObject([{ outcome: 'model_dispatched' }]);
  runtime.stop();
  boot();
  cleanup.resolve({ ok: false });
  await advance(minute);
  expect(list()[0]).toMatchObject({ lastStatus: 'ok', enabled: false, runStats: { failed: 0, dispatched: 1 } });
  expect(logs(id)).toMatchObject([{ outcome: 'model_dispatched' }]);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['close', 'stop', 'already-written', 'delete', 'still-unwritable'])(
  'retries only the receipt after a history write fault during cleanup (%s)', async mode => {
    const { id } = create('1m');
    const cleanup = Promise.withResolvers<{ ok: boolean }>();
    close.mockReturnValueOnce(cleanup.promise);
    if (mode === 'stop') send.mockRejectedValueOnce(new Error('rejected'));
    const scope = getScheduleScope()!;
    const path = scheduleRunLogPath(id, scope);
    // An unexpected directory in place of the log file makes appending fail.
    mkdirSync(path, { recursive: true });
    request(runNow(id));
    await advance(0);
    expect(close).toHaveBeenCalledTimes(1);
    const finishedAt = new Date().toISOString();
    const { lastRunId, lastRunAt } = list()[0];
    await advance(6_000);
    if (mode !== 'still-unwritable') rmdirSync(path);
    if (mode === 'already-written') {
      appendScheduleRunLog({ taskId: id, id: lastRunId!, trigger: 'dashboard',
        outcome: 'model_dispatched', startedAt: lastRunAt!, finishedAt,
        durationMs: 0, precondition: 'none', additionalPrompt: false }, scope);
    }
    if (mode === 'delete') request({ action: 'delete', id });
    if (mode === 'stop') {
      runtime.stop();
      boot();
    }
    cleanup.resolve({ ok: true });
    await advance(minute);
    expect(send).toHaveBeenCalledTimes(1);
    if (mode === 'delete') {
      expect(queryScheduleRunLogs(id, {}, scope).logs).toHaveLength(0);
    } else if (mode === 'stop') {
      expect(list()[0]).toMatchObject({ lastStatus: 'error', lastError: 'wecom_schedule_send_failed' });
      expect(logs(id)).toMatchObject([{ id: lastRunId, outcome: 'error', errorCode: 'wecom_schedule_send_failed', finishedAt }]);
    } else {
      expect(list()[0]).toMatchObject({ lastStatus: 'ok', runStats: { dispatched: 1, failed: 0 } });
      if (mode !== 'still-unwritable') {
        expect(logs(id)).toMatchObject([{ id: lastRunId, outcome: 'model_dispatched', finishedAt }]);
      }
    }
  });

it.each(['send_failed', 'execution_failed', 'cancelled', 'delivery_uncertain'])(
  'preserves %s across a restart during temporary session cleanup', async reason => {
    const cleanup = Promise.withResolvers<{ ok: boolean }>();
    close.mockReturnValueOnce(cleanup.promise);
    const { id } = create('1m');
    if (reason === 'cancelled') {
      result.mockImplementationOnce(async () => {
        request({ action: 'pause', id });
        return { ok: true, state: 'completed', output: { content: 'unused' } };
      });
    } else if (reason === 'execution_failed') {
      result.mockResolvedValueOnce({ ok: true, state: 'failed' });
    } else if (reason === 'send_failed') {
      send.mockRejectedValueOnce(new Error('rejected'));
    } else {
      result.mockResolvedValueOnce({ ok: true, state: 'completed', output: { content: '文'.repeat(1500) } });
      const last = Promise.withResolvers<void>();
      send.mockResolvedValueOnce(undefined).mockReturnValueOnce(last.promise);
      await advance(minute);
      expect(send).toHaveBeenCalledTimes(2);
      expect(logs(id)).toHaveLength(0);
      last.reject(new Error('rejected'));
    }
    await advance(minute);
    expect(close).toHaveBeenCalledTimes(1);
    const errorCode = 'wecom_schedule_' + reason;
    expect(logs(id)).toMatchObject([{ outcome: 'error', errorCode }]);
    runtime.stop();
    boot();
    cleanup.resolve({ ok: true });
    await advance(minute);
    expect(list()[0]).toMatchObject({ lastError: errorCode, runStats: { failed: 1 } });
    expect(logs(id)).toMatchObject([{ outcome: 'error', errorCode }]);
    expect(send).toHaveBeenCalledTimes(reason === 'delivery_uncertain' ? 2 : reason === 'send_failed' ? 1 : 0);
  });

it('rejects a stale editor even after restart and sends to the newly selected group', async () => {
  await message('2', 'room-b');
  const { id, revision } = create();
  const oldEditor = { action: 'update' as const, id, expectedRevision: revision, ...definition };
  const edited = request({ ...oldEditor, chatId: 'room-b' }).task!;
  runtime.stop();
  boot();
  expect(runtime.request({ ...oldEditor, name: '改名' })).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(runtime.request({ action: 'update', id, ...definition }).ok).toBe(false);
  const current = { ...oldEditor, expectedRevision: edited.revision, chatId: 'room-b' };
  request({ ...current, name: '改名' });
  expect(runtime.request({ ...current, prompt: '另一个草稿' }).ok).toBe(false);
  await advance(minute);
  expect(send.mock.calls).toEqual([['room-b', '测试结果']]);
  expect(list()[0]).toMatchObject({ name: '改名', chatId: 'room-b', prompt: definition.prompt });
});

it('requires confirmation of the exact uncertain run and rejects replay of a consumed confirmation', async () => {
  const { id } = create('every 1h');
  const run = runNow(id);
  send.mockRejectedValueOnce(new WecomDeliveryUncertainError('lost ACK'));
  await advance(60 * minute);
  const first = list()[0];
  expect(first.lastError).toBe('wecom_schedule_delivery_uncertain');
  const denied = { ok: false, error: 'wecom_schedule_delivery_uncertain' };
  expect(runtime.request(run)).toEqual(denied);
  expect(send).toHaveBeenCalledTimes(1);
  const confirmation = { ...run, confirmRunId: first.lastRunId };
  send.mockRejectedValueOnce(new WecomDeliveryUncertainError('second lost ACK'));
  request(confirmation);
  await advance(0);
  runtime.stop();
  boot();
  expect(runtime.request(confirmation)).toEqual(denied);
  expect(send).toHaveBeenCalledTimes(2);
  const next = { ...run, confirmRunId: list()[0].lastRunId };
  request(next);
  await advance(0);
  expect(list()[0].lastStatus).toBe('ok');
  expect(runtime.request(next).ok).toBe(false);
  await advance(0);
  expect(send).toHaveBeenCalledTimes(3);
  expect(logs(id)).toHaveLength(3);
});

it('cannot apply a previous confirmation to a newly edited recipient', async () => {
  await message('2', 'room-b');
  const { id, revision } = create();
  send.mockRejectedValueOnce(new WecomDeliveryUncertainError('lost ACK'));
  await advance(minute);
  const confirmed = { ...runNow(id), confirmRunId: list()[0].lastRunId };
  request({ action: 'update', id, expectedRevision: revision, ...definition, chatId: 'room-b' });
  expect(runtime.request(confirmed)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(0);
  expect(send.mock.calls).toEqual([['room-a', '测试结果']]);
});

it('rejects missing groups, invalid instants, forged fields, foreign tasks and grants replaced after a revoke', async () => {
  for (const fields of [{ chatId: 'foreign' }, { schedule: '2026-08-07T09:00' }, { schedule: '2026-08-07T00:58:59Z' },
    { schedule: 'every 0m' }, { prompt: ' ' }, { ownerOpenId: 'forged' }]) {
    expect(runtime.request({ ...draft(), ...fields }).ok).toBe(false);
  }
  expect(list()).toHaveLength(0);
  const { id, revision } = create();
  runtime.stop();
  boot('other-bot');
  await message('other', 'room-a');
  expect(list()).toHaveLength(0);
  for (const action of ['logs', 'delete', 'pause', 'run'] as const) {
    expect(runtime.request({ action, id, ...(action === 'run' ? { expectedRevision: revision } : {}) }).ok).toBe(false);
  }
  runtime.stop();
  boot();
  await message('2', 'room-a', '/revoke');
  await message('3', 'room-a');
  expect(runtime.request(runNow(id))).toEqual({ ok: false, error: 'wecom_schedule_group_unavailable' });
  expect(runtime.request({ action: 'update', id, expectedRevision: revision, ...definition, name: '改名' }))
    .toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(minute);
  expect(trigger).not.toHaveBeenCalled();
  expect(list()[0]).toMatchObject({ lastStatus: 'error', lastError: 'wecom_schedule_group_unavailable' });
  const rebind = { action: 'update' as const, id, expectedRevision: list()[0].revision, ...definition };
  request(rebind);
  // Saving the same fields changed the persisted binding. An editor opened
  // while the old grant was still bound may not overwrite that decision.
  expect(runtime.request({ ...rebind, name: '旧草稿' })).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  request(runNow(id));
  await advance(0);
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not overlap a slow turn or send after pause, and never recreates deleted history', async () => {
  const { id } = create('every 1m');
  let release!: () => void;
  const hold = () => new Promise<TriggerResponse>(done => {
    release = () => done({ ok: true, state: 'completed', output: { content: 'stale' } });
  });
  result.mockImplementationOnce(hold);
  await advance(3 * minute + 30_000);
  expect(trigger).toHaveBeenCalledTimes(1);
  expect(runtime.request(runNow(id)).ok).toBe(false);
  expect(runtime.request({ action: 'update', id, expectedRevision: list()[0].revision, ...definition, schedule: 'every 1m', prompt: '新内容' }))
    .toEqual({ ok: false, error: 'wecom_schedule_already_running' });
  request({ action: 'pause', id });
  expect(runtime.request({ action: 'resume', id }).ok).toBe(false);
  release();
  await advance(0);
  expect(list()[0]).toMatchObject({ enabled: false, lastStatus: 'error', lastError: 'wecom_schedule_cancelled' });
  result.mockImplementationOnce(hold);
  request(runNow(id));
  await advance(0);
  expect(trigger).toHaveBeenCalledTimes(2);
  writeFileSync(scheduleFilePathFor(getScheduleScope()!), '{malformed');
  request({ action: 'delete', id });
  release();
  await advance(minute);
  expect(send).not.toHaveBeenCalled();
  expect(list()).toEqual([]);
  expect(queryScheduleRunLogs(id, {}, getScheduleScope()!).logs).toEqual([]);
});

it.each([
  [new Error('raw upstream secret'), 'wecom_schedule_send_failed'],
  [new WecomDeliveryUncertainError('raw upstream secret'), 'wecom_schedule_delivery_uncertain'],
] as const)('consumes a one-shot on transport failure without replay or raw error leakage (%s)', async (error, code) => {
  const { id } = create('1m');
  send.mockRejectedValueOnce(error);
  await advance(minute);
  runtime.stop();
  boot();
  await advance(2 * minute);
  expect(send).toHaveBeenCalledTimes(1);
  expect(list()[0]).toMatchObject({ enabled: false, lastStatus: 'error', lastError: code });
  expect(logs(id)).toMatchObject([{ outcome: 'error', errorCode: code }]);
  expect(JSON.stringify(logs(id))).not.toContain('raw upstream');
  expect(runtime.request({ action: 'resume', id }).ok).toBe(false);
  expect(runtime.request(runNow(id)).ok).toBe(false);
});

it('fails closed before execution if the durable claim cannot commit', async () => {
  const { id } = create('1m');
  const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
  try {
    db.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON schedule_authority_tasks BEGIN SELECT RAISE(ABORT, 'simulated I/O'); END");
    expect(() => request(runNow(id))).toThrow(/simulated I\/O/);
    db.exec('DROP TRIGGER fail_write');
  } finally {
    db.close();
  }
  await advance(0);
  expect(trigger).not.toHaveBeenCalled();
  expect(list()[0].lastStatus).toBeUndefined();
  await advance(minute);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([false, true])('recovers a claimed run after a crash without replay, prior confirmation = %s', async confirmed => {
  const { id } = create('every 1h');
  let finish!: () => void;
  send.mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
  request(runNow(id));
  await advance(0);
  expect(send).toHaveBeenCalledTimes(1);
  const { lastRunId, lastRunAt } = scheduler.getRuntimeTask(id)!;
  const scope = getScheduleScope()!;
  runtime.stop();
  if (confirmed) {
    appendScheduleRunLog({ taskId: id, id: lastRunId!, trigger: 'dashboard',
      outcome: 'model_dispatched', startedAt: lastRunAt!, finishedAt: lastRunAt!,
      durationMs: 0, precondition: 'none', additionalPrompt: false }, scope);
  }
  boot();
  finish();
  await advance(minute);
  expect(send).toHaveBeenCalledTimes(1);
  expect(list()[0].lastStatus).toBe(confirmed ? 'ok' : 'error');
  expect(logs(id)).toMatchObject([{ trigger: 'dashboard', outcome: confirmed ? 'model_dispatched' : 'error' }]);
  await advance(59 * minute);
  expect(send).toHaveBeenCalledTimes(2);
  expect(logs(id)).toHaveLength(2);
});

it('keeps the recovery decision when SQLite is busy and the previous gateway returns a late ACK', async () => {
  const { id } = create('1m');
  const late = Promise.withResolvers<void>();
  send.mockReturnValueOnce(late.promise);
  await advance(minute);
  runtime.stop();
  const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
  try {
    db.exec("CREATE TRIGGER stop_settlement BEFORE UPDATE ON schedule_authority_tasks BEGIN SELECT RAISE(ABORT, 'busy'); END");
    boot();
    expect(logs(id)).toMatchObject([{ errorCode: 'wecom_schedule_delivery_uncertain' }]);
    db.exec('DROP TRIGGER stop_settlement');
  } finally {
    db.close();
  }
  late.resolve();
  await advance(0);
  await advance(minute);
  expect(list()[0]).toMatchObject({ lastError: 'wecom_schedule_delivery_uncertain', runStats: { failed: 1 } });
  expect(logs(id)).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it('records a missed delivery while disconnected and waits for the next period', async () => {
  const { id } = create('every 1m');
  connected = false;
  await advance(minute);
  connected = true;
  expect(list()[0].lastStatus).toBe('error');
  expect(logs(id)).toMatchObject([{ outcome: 'error', errorCode: 'wecom_schedule_unavailable' }]);
  expect(trigger).not.toHaveBeenCalled();
  await advance(minute);
  expect(send).toHaveBeenCalledTimes(1);
});

it('catches up an unclaimed one-shot after downtime only once', async () => {
  const { id } = create('1m');
  runtime.stop();
  await advance(30 * minute);
  boot();
  await advance(minute);
  expect(list()[0]).toMatchObject({ id, enabled: false, lastStatus: 'ok', onceFinished: true });
  runtime.stop();
  boot();
  await advance(minute);
  expect(send).toHaveBeenCalledTimes(1);
  expect(logs(id)).toHaveLength(1);
});

it('refuses a second scheduler in the same gateway process without displacing the first', async () => {
  const { id } = create('1m');
  expect(() => startWecomSchedules(bridge, root, () => true)).toThrow();
  await advance(minute);
  expect(send).toHaveBeenCalledTimes(1);
  expect(logs(id)).toMatchObject([{ outcome: 'model_dispatched' }]);
});

it.each(['dashboard', 'scheduler'] as const)('retries only settlement after SQLite rejects the ACK write (%s)', async source => {
  const { id } = create('5m');
  const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
  try {
    db.exec(`CREATE TRIGGER block_ack BEFORE UPDATE ON schedule_authority_tasks
      WHEN json_extract(NEW.task_json, '$.lastStatus')='ok'
      BEGIN SELECT RAISE(ABORT, 'simulated I/O'); END`);
    if (source === 'dashboard') request(runNow(id));
    await advance(source === 'dashboard' ? 0 : 5 * minute);
    expect(send).toHaveBeenCalledTimes(1);
    expect(list()[0].lastStatus).toBe('running');
    expect(logs(id)).toMatchObject([{ trigger: source, outcome: 'model_dispatched' }]);
    if (source === 'dashboard') {
      runtime.stop();
      boot();
    }
    db.exec('DROP TRIGGER block_ack');
    await advance(minute);
    expect(list()[0]).toMatchObject({ lastStatus: 'ok', enabled: false, runStats: { dispatched: 1, failed: 0 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(logs(id)).toHaveLength(1);
  } finally {
    db.close();
  }
});

it('can schedule a new occurrence after a paused one-shot was run manually', async () => {
  const { id } = create('10m');
  request({ action: 'pause', id });
  request(runNow(id));
  await advance(0);
  expect(list()[0].onceFinished).toBe(true);
  expect(runtime.request({ action: 'resume', id }).ok).toBe(false);
  request({ action: 'update', id, expectedRevision: list()[0].revision, ...definition, schedule: '3m' });
  expect(list()[0].onceFinished).toBe(false);
  request({ action: 'resume', id });
  await advance(3 * minute + 30_000);
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps catch-up and missed-run accounting for cron occurrences still due after a live timezone change', async () => {
  const daily = create('0 9 * * *');
  const hourly = create('0 * * * *');
  const minutely = create('* * * * *');
  // All three were due at 01:00 UTC in Shanghai. Only the hourly occurrence
  // still matches UTC and is inside its catch-up window five minutes later.
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'UTC');
  vi.setSystemTime(new Date('2026-08-07T01:05:00Z'));
  await scheduler.runSchedulerTickNow();
  await advance(0);
  await scheduler.runSchedulerTickNow();
  await advance(0);
  expect(send).toHaveBeenCalledTimes(1);
  expect(logs(hourly.id)).toMatchObject([{ outcome: 'model_dispatched', trigger: 'scheduler' }]);
  const tasks = list();
  expect(tasks.find(t => t.id === hourly.id)?.nextRunAt).toBe('2026-08-07T02:00:00.000Z');
  expect(tasks.find(t => t.id === daily.id)?.nextRunAt).toBe('2026-08-07T09:00:00.000Z');
  expect(tasks.find(t => t.id === minutely.id)?.runStats?.missed).toBe(1);
});

it.each(['UTC', 'Asia/Shanghai'])('on restart catches up a recent occurrence only in the current zone (%s)', async zone => {
  create();
  runtime.stop();
  await advance(minute + 5_000);
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', zone);
  boot();
  await advance(10_000);
  if (zone === 'UTC') {
    expect(send).not.toHaveBeenCalled();
    expect(list()[0].nextRunAt).toBe('2026-08-07T09:00:00.000Z');
    vi.setSystemTime(new Date('2026-08-07T09:00:00Z'));
    await scheduler.runSchedulerTickNow();
    await advance(0);
  }
  expect(send).toHaveBeenCalledTimes(1);
});
