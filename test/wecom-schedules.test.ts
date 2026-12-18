import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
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
import { appendScheduleRunLog, MAX_SCHEDULE_RUN_LOG_ENTRIES, queryScheduleRunLogs, scheduleRunLogPath } from '../src/services/schedule-run-log-store.js';
import { scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';
import { scheduleTransport } from './helpers/wecom-schedule-socket.js';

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
  action: 'create' as const, createRequestId: randomUUID().replaceAll('-', ''), ...definition, schedule, ...selectGroup(definition.chatId),
});
const create = (schedule = definition.schedule) => request(draft(schedule)).task!;
const list = () => request({ action: 'list' }).tasks!;
function selectGroup(chatId: string) {
  const group = request({ action: 'list' }).groups!.find(group => group.chatId === chatId)!;
  return { chatId, expectedGroupRevision: group.revision };
}
const resume = (id: string) => ({ action: 'resume' as const, id, expectedRevision: list().find(t => t.id === id)!.revision });
const remove = (id: string) => ({ action: 'delete' as const, id, expectedRevision: list().find(t => t.id === id)!.revision });
function runNow(id: string) {
  const { revision, lastRunId } = list().find(t => t.id === id)!;
  return { action: 'run' as const, id, expectedRevision: revision, expectedLastRunId: lastRunId ?? null };
}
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
  const { id, nextRunAt } = create();
  expect(nextRunAt).toBe('2026-08-07T01:00:00.000Z');
  const { revision } = request({ action: 'pause', id }).task!;
  await advance(minute);
  expect(trigger).not.toHaveBeenCalled();
  await message('2', 'room-b');
  request({ action: 'update', id, expectedRevision: revision, ...definition, name: '巡检', ...selectGroup('room-b'), schedule: '1 9 * * *', prompt: '检查构建' });
  expect(list()[0]).toMatchObject({ id, name: '巡检', enabled: false, chatId: 'room-b' });
  request(resume(id));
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
  request(remove(id));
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
  for (const change of [{ prompt: 'other' }, { schedule: 'every 9h' }, { name: 'renamed' }, selectGroup('room-b')]) {
    expect(runtime.request({ ...input, ...change })).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  }
  expect(list()).toHaveLength(1);
  await advance(479 * minute);
  expect(send).toHaveBeenCalledTimes(1);
  const paused = request({ action: 'pause', id: first.id }).task!;
  expect(request(input).task).toMatchObject({ id: first.id, enabled: false });
  request({ action: 'update', id: first.id, expectedRevision: paused.revision, ...definition, ...selectGroup(definition.chatId), name: 'edited' });
  expect(runtime.request(input)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(list()).toMatchObject([{ name: 'edited', enabled: false }]);
});

it('refuses to create a draft with an older grant and lets a fresh selection reuse the same key', async () => {
  const input = draft('every 1m');
  await message('2', definition.chatId, '/revoke');
  await message('3', definition.chatId);
  runtime.stop();
  boot();
  expect(runtime.request(input)).toEqual({ ok: false, error: 'wecom_schedule_group_unavailable' });
  await advance(minute);
  expect(list()).toEqual([]);
  expect(trigger).not.toHaveBeenCalled();
  const confirmed = { ...input, ...selectGroup(definition.chatId) };
  const task = request(confirmed).task!;
  expect(request(confirmed).task?.id).toBe(task.id);
  await advance(minute);
  expect(send.mock.calls).toEqual([[definition.chatId, '测试结果']]);
});

it('never recreates a deleted task from a retry of its original draft', () => {
  const input = draft();
  const first = request(input).task!;
  request(remove(first.id));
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
  expect(runtime.request(input)).toEqual({ ok: false, error: 'wecom_schedule_group_unavailable' });
  expect(runtime.request({ ...input, ...selectGroup(definition.chatId) })).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(list()).toMatchObject([{ id: first.id, onceFinished: true }]);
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
    if (mode === 'delete') request(remove(id));
    if (mode === 'stop') {
      runtime.stop();
      boot();
    }
    cleanup.resolve({ ok: true });
    await advance(minute);
    expect(send).toHaveBeenCalledTimes(1);
    if (mode === 'delete') {
      runtime.stop();
      boot();
      expect(queryScheduleRunLogs(id, {}, scope).logs).toHaveLength(0);
    } else if (mode === 'stop') {
      expect(list()[0]).toMatchObject({ lastStatus: 'error', lastError: 'wecom_schedule_send_failed' });
      expect(logs(id)).toMatchObject([{ id: lastRunId, outcome: 'error', errorCode: 'wecom_schedule_send_failed', finishedAt }]);
    } else {
      expect(list()[0]).toMatchObject({ lastStatus: 'ok', runStats: { dispatched: 1, failed: 0 } });
      if (mode === 'still-unwritable') {
        runtime.stop();
        rmdirSync(path);
        boot();
        expect(queryScheduleRunLogs(id, {}, scope).logs).toHaveLength(1);
      }
      expect(logs(id)).toMatchObject([{ id: lastRunId, outcome: 'model_dispatched', finishedAt }]);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

it.each(['ack', 'send_failed', 'delivery_uncertain'])(
  'keeps a %s receipt when history is still blocked through cleanup and restart', async outcome => {
    const { id } = create('1m');
    const path = scheduleRunLogPath(id, getScheduleScope()!);
    mkdirSync(path, { recursive: true });
    const cleanup = Promise.withResolvers<{ ok: boolean }>();
    close.mockReturnValueOnce(cleanup.promise);
    if (outcome === 'send_failed') send.mockRejectedValueOnce(new Error('rejected'));
    if (outcome === 'delivery_uncertain') send.mockRejectedValueOnce(new WecomDeliveryUncertainError('lost ACK'));
    request(runNow(id));
    await advance(0);
    const { lastRunId } = list()[0];
    expect(close).toHaveBeenCalledTimes(1);
    runtime.stop();
    boot();
    cleanup.resolve({ ok: true });
    await advance(2 * minute);
    const errorCode = outcome === 'ack' ? undefined : 'wecom_schedule_' + outcome;
    expect(list()[0]).toMatchObject({ lastStatus: errorCode ? 'error' : 'ok', lastRunId, enabled: false });
    expect(list()[0].lastError).toBe(errorCode);
    expect(runtime.request({ action: 'logs', id }).ok).toBe(false);
    rmdirSync(path);
    const restored = logs(id);
    expect(restored).toMatchObject([{ id: lastRunId, trigger: 'dashboard', outcome: errorCode ? 'error' : 'model_dispatched' }]);
    expect(restored[0].errorCode).toBe(errorCode);
    expect(send).toHaveBeenCalledTimes(1);
  });

it('repairs a multi-run history in order even if SQLite cannot clear the committed batch', async () => {
  const { id } = create('every 1m');
  const scope = getScheduleScope()!;
  const path = scheduleRunLogPath(id, scope);
  mkdirSync(path, { recursive: true });
  request(runNow(id));
  await advance(0);
  const manual = list()[0].lastRunId;
  send.mockRejectedValueOnce(new Error('rejected'));
  await advance(minute);
  const failed = list()[0].lastRunId;
  rmdirSync(path);
  const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
  try {
    db.exec("CREATE TRIGGER fail_clear BEFORE UPDATE ON schedule_authority_tasks BEGIN SELECT RAISE(ABORT, 'busy'); END");
    expect(logs(id)).toMatchObject([{ id: failed, outcome: 'error' }, { id: manual, outcome: 'model_dispatched' }]);
    db.exec('DROP TRIGGER fail_clear');
  } finally {
    db.close();
  }
  await advance(minute);
  const latest = list()[0].lastRunId;
  const history = queryScheduleRunLogs(id, {}, scope);
  expect(history.logs.map(row => row.id)).toEqual([latest, failed, manual]);
  runtime.stop();
  boot();
  expect(logs(id)).toEqual(history.logs);
  expect(send).toHaveBeenCalledTimes(3);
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
  const oldEditor = { action: 'update' as const, id, expectedRevision: revision, ...definition, ...selectGroup(definition.chatId) };
  const edited = request({ ...oldEditor, ...selectGroup('room-b') }).task!;
  runtime.stop();
  boot();
  expect(runtime.request({ ...oldEditor, name: '改名' })).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(runtime.request({ action: 'update', id, ...definition }).ok).toBe(false);
  const current = { ...oldEditor, expectedRevision: edited.revision, ...selectGroup('room-b') };
  request({ ...current, name: '改名' });
  expect(runtime.request({ ...current, prompt: '另一个草稿' }).ok).toBe(false);
  await advance(minute);
  expect(send.mock.calls).toEqual([['room-b', '测试结果']]);
  expect(list()[0]).toMatchObject({ name: '改名', chatId: 'room-b', prompt: definition.prompt });
});

it('binds a retarget to the selected group grant across revocation, reauthorization and restart', async () => {
  await message('2', 'room-b');
  const { id, revision } = create('every 1m');
  const edit = { action: 'update' as const, id, expectedRevision: revision, ...definition, schedule: 'every 1m' };
  const picked = selectGroup('room-b');
  await message('3', 'room-b', '/revoke');
  await message('4', 'room-b');
  runtime.stop();
  boot();
  expect(list()[0].revision).toBe(revision);
  expect(runtime.request({ ...edit, ...picked })).toEqual({ ok: false, error: 'wecom_schedule_group_unavailable' });
  expect(runtime.request({ ...edit, chatId: 'room-b' })).toEqual({ ok: false, error: 'wecom_schedule_invalid_request' });
  await advance(minute);
  expect(send.mock.calls).toEqual([['room-a', '测试结果']]);
  const reselected = selectGroup('room-b');
  await message('5', 'room-c');
  await message('6', 'room-c', '/revoke');
  await message('7', 'room-c');
  request({ ...edit, ...reselected });
  await advance(minute);
  expect(send.mock.calls).toEqual([['room-a', '测试结果'], ['room-b', '测试结果']]);
});

it('keeps a retargeted task paused if another tab resumes the old definition, even after restart', async () => {
  await message('2', 'room-b');
  const { id } = create('every 1m');
  const { revision } = request({ action: 'pause', id }).task!;
  const oldResume = resume(id);
  request({ action: 'update', id, expectedRevision: revision, ...definition, schedule: 'every 1m', ...selectGroup('room-b') });
  runtime.stop();
  boot();
  expect(runtime.request({ action: 'resume', id })).toEqual({ ok: false, error: 'wecom_schedule_invalid_request' });
  expect(runtime.request(oldResume)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(minute);
  expect(trigger).not.toHaveBeenCalled();
  expect(list()[0]).toMatchObject({ enabled: false, chatId: 'room-b' });
  request(resume(id));
  await advance(minute);
  expect(send.mock.calls).toEqual([['room-b', '测试结果']]);
});

it('does not delete a retargeted task using an older confirmation', async () => {
  await message('2', 'room-b');
  const { id, revision } = create();
  const old = remove(id);
  request({ action: 'update', id, expectedRevision: revision, ...definition, ...selectGroup('room-b') });
  runtime.stop();
  boot();
  expect(runtime.request(old)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  expect(list()).toMatchObject([{ id, chatId: 'room-b' }]);
  request(remove(id));
  await advance(minute);
  expect(list()).toEqual([]);
  expect(trigger).not.toHaveBeenCalled();
});

it('does not replay a successful resume over a later pause, even after restart', async () => {
  const { id } = create('every 1m');
  request({ action: 'pause', id });
  const old = resume(id);
  request(old);
  await advance(5_000);
  request({ action: 'pause', id });
  runtime.stop();
  boot();
  expect(runtime.request(old)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(2 * minute);
  expect(list()[0].enabled).toBe(false);
  expect(trigger).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(['pause', 'resume', 'edit and undo'])('refuses an old manual run after %s while allowing a fresh one', async change => {
  const { id, revision } = create();
  if (change === 'resume') request({ action: 'pause', id });
  const old = runNow(id);
  if (change === 'pause') request({ action: 'pause', id });
  else if (change === 'resume') request(resume(id));
  else {
    const edit = { action: 'update' as const, id, ...definition, ...selectGroup(definition.chatId) };
    const edited = request({ ...edit, expectedRevision: revision, name: '更名' }).task!;
    request({ ...edit, expectedRevision: edited.revision });
  }
  runtime.stop();
  boot();
  expect(runtime.request(old)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(5_000);
  expect(trigger).not.toHaveBeenCalled();
  request(runNow(id));
  await advance(0);
  expect(send.mock.calls).toEqual([['room-a', '测试结果']]);
  expect(list()[0].enabled).toBe(change !== 'pause');
});

it('accepts each manual run once even when the response is lost and replayed after restart', async () => {
  const { id, revision } = create('every 1h');
  expect(runtime.request({ action: 'run', id, expectedRevision: revision }))
    .toEqual({ ok: false, error: 'wecom_schedule_invalid_request' });
  const first = runNow(id);
  request(first);
  expect(runtime.request(first)).toEqual({ ok: false, error: 'wecom_schedule_already_running' });
  await advance(1_000);
  runtime.stop();
  boot();
  const stale = { ok: false, error: 'wecom_schedule_stale' };
  expect(runtime.request(first)).toEqual(stale);
  await advance(1_000);
  expect(send).toHaveBeenCalledTimes(1);
  const second = runNow(id);
  request(second);
  await advance(1_000);
  expect(runtime.request(second)).toEqual(stale);
  await advance(1_000);
  expect(send).toHaveBeenCalledTimes(2);
  expect(logs(id)).toMatchObject([{ trigger: 'dashboard' }, { trigger: 'dashboard' }]);
});

it('refuses a manual run based on a snapshot taken before a scheduled delivery', async () => {
  const { id } = create('every 1m');
  const old = runNow(id);
  await advance(minute);
  expect(runtime.request(old)).toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(1_000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(logs(id)).toMatchObject([{ trigger: 'scheduler' }]);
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
  const confirmation = { ...runNow(id), confirmRunId: first.lastRunId };
  send.mockRejectedValueOnce(new WecomDeliveryUncertainError('second lost ACK'));
  request(confirmation);
  await advance(0);
  runtime.stop();
  boot();
  expect(runtime.request(confirmation)).toEqual(denied);
  expect(send).toHaveBeenCalledTimes(2);
  const next = { ...runNow(id), confirmRunId: list()[0].lastRunId };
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
  request({ action: 'update', id, expectedRevision: revision, ...definition, ...selectGroup('room-b') });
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
    expect(runtime.request({ action, id, ...(action === 'delete' ? { expectedRevision: revision } : {}),
      ...(action === 'run' ? { expectedRevision: revision, expectedLastRunId: null } : {}) }).ok).toBe(false);
  }
  runtime.stop();
  boot();
  await message('2', 'room-a', '/revoke');
  await message('3', 'room-a');
  expect(runtime.request(runNow(id))).toEqual({ ok: false, error: 'wecom_schedule_group_unavailable' });
  expect(runtime.request({ action: 'update', id, expectedRevision: revision, ...definition, ...selectGroup('room-a'), name: '改名' }))
    .toEqual({ ok: false, error: 'wecom_schedule_stale' });
  await advance(minute);
  expect(trigger).not.toHaveBeenCalled();
  expect(list()[0]).toMatchObject({ lastStatus: 'error', lastError: 'wecom_schedule_group_unavailable' });
  const rebind = { action: 'update' as const, id, expectedRevision: list()[0].revision, ...definition, ...selectGroup('room-a') };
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
  expect(runtime.request({ action: 'update', id, expectedRevision: list()[0].revision, ...definition, ...selectGroup('room-a'), schedule: 'every 1m', prompt: '新内容' }))
    .toEqual({ ok: false, error: 'wecom_schedule_already_running' });
  request({ action: 'pause', id });
  expect(runtime.request(resume(id)).ok).toBe(false);
  release();
  await advance(0);
  expect(list()[0]).toMatchObject({ enabled: false, lastStatus: 'error', lastError: 'wecom_schedule_cancelled' });
  result.mockImplementationOnce(hold);
  request(runNow(id));
  await advance(0);
  expect(trigger).toHaveBeenCalledTimes(2);
  writeFileSync(scheduleFilePathFor(getScheduleScope()!), '{malformed');
  request(remove(id));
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
  expect(runtime.request(resume(id)).ok).toBe(false);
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
  expect(runtime.request(resume(id)).ok).toBe(false);
  request({ action: 'update', id, expectedRevision: list()[0].revision, ...definition, ...selectGroup('room-a'), schedule: '3m' });
  expect(list()[0].onceFinished).toBe(false);
  request(resume(id));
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

it.each([{}, { errcode: null }, { errcode: '0' }])(
  'requires confirmation after a malformed ACK and scheduler restart (%j)', async ack => {
    const { transport, socket } = await scheduleTransport(bridge.options.botId);
    try {
      bridge.options.transport = transport;
      socket.response = ack;
      const { id } = create('every 1h');
      request(runNow(id));
      await advance(0);
      await advance(1_000);
      runtime.stop();
      boot();
      bridge.options.transport = transport;
      const error = 'wecom_schedule_delivery_uncertain';
      const [task] = list();
      expect(task).toMatchObject({ id, lastStatus: 'error', lastError: error });
      expect(logs(id)).toMatchObject([{ id: task.lastRunId, outcome: 'error', errorCode: error }]);
      socket.response = { errcode: 0 };
      expect(runtime.request(runNow(id))).toEqual({ ok: false, error });
      await advance(0);
      expect(socket.messages).toHaveLength(1);
      request({ ...runNow(id), confirmRunId: task.lastRunId });
      await advance(0);
      expect(socket.messages).toHaveLength(2);
      expect(list()[0].lastStatus).toBe('ok');
    } finally {
      await transport.stop();
    }
  });

it.each(['ack', 'send_failed', 'delivery_uncertain', 'stop'])(
  'settles the original %s receipt when both the history and SQLite were temporarily unavailable', async outcome => {
    const { id } = create('every 1h');
    const path = scheduleRunLogPath(id, getScheduleScope()!);
    const response = Promise.withResolvers<void>();
    send.mockReturnValueOnce(response.promise);
    request(runNow(id));
    await advance(0);
    const { lastRunId } = list()[0];
    mkdirSync(path, { recursive: true });
    const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    try {
      db.exec("CREATE TRIGGER busy BEFORE UPDATE ON schedule_authority_tasks BEGIN SELECT RAISE(ABORT, 'busy'); END");
      if (outcome === 'send_failed') response.reject(new Error('rejected'));
      else if (outcome === 'delivery_uncertain') response.reject(new WecomDeliveryUncertainError('timeout'));
      else response.resolve();
      await advance(0);
      expect(list()[0].lastStatus).toBe('running');
      db.exec('DROP TRIGGER busy');
    } finally {
      db.close();
    }
    const finishedAt = new Date().toISOString();
    // SQLite recovers before the log. Preserve human intervention and the
    // actual receipt across the later settlement retry and a process restart.
    request({ action: 'pause', id });
    if (outcome !== 'stop') await advance(minute);
    runtime.stop();
    rmdirSync(path);
    boot();
    const acknowledged = outcome === 'ack' || outcome === 'stop';
    expect(list()[0]).toMatchObject({ lastRunId, enabled: false, lastStatus: acknowledged ? 'ok' : 'error' });
    const restored = logs(id);
    expect(restored).toMatchObject([{ id: lastRunId, finishedAt, trigger: 'dashboard', outcome: acknowledged ? 'model_dispatched' : 'error' }]);
    expect(restored[0].errorCode).toBe(acknowledged ? undefined : 'wecom_schedule_' + outcome);
    expect(send).toHaveBeenCalledTimes(1);
  });

it('retains an uncertain interruption if both stores reject the first recovery write', async () => {
  const { id } = create('every 1h');
  const late = Promise.withResolvers<void>();
  send.mockReturnValueOnce(late.promise);
  request(runNow(id));
  await advance(0);
  const { lastRunId } = list()[0];
  const path = scheduleRunLogPath(id, getScheduleScope()!);
  runtime.stop();
  mkdirSync(path, { recursive: true });
  const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
  try {
    db.exec("CREATE TRIGGER busy BEFORE UPDATE ON schedule_authority_tasks BEGIN SELECT RAISE(ABORT, 'busy'); END");
    boot();
    db.exec('DROP TRIGGER busy');
  } finally {
    db.close();
  }
  late.resolve();
  await advance(minute);
  rmdirSync(path);
  expect(list()[0]).toMatchObject({ lastStatus: 'error', lastError: 'wecom_schedule_delivery_uncertain' });
  expect(logs(id)).toMatchObject([{ id: lastRunId, errorCode: 'wecom_schedule_delivery_uncertain' }]);
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the last runs in claim order through failed queue cleanup and a backwards host clock', async () => {
  const { id } = create('every 1m');
  const scope = getScheduleScope()!;
  const path = scheduleRunLogPath(id, scope);
  const epoch = Date.now();
  vi.setSystemTime(new Date(epoch + 60 * minute));
  mkdirSync(path, { recursive: true });
  request(runNow(id));
  await advance(0);
  rmdirSync(path);
  const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
  const expected: string[] = [];
  try {
    db.exec(`CREATE TRIGGER fail_clear BEFORE UPDATE ON schedule_authority_tasks
      WHEN json_extract(OLD.task_json, '$.nativePendingLogs') IS NOT NULL
        AND json_extract(NEW.task_json, '$.nativePendingLogs') IS NULL
      BEGIN SELECT RAISE(ABORT, 'busy'); END`);
    expect(logs(id)).toHaveLength(1);
    for (let i = 0; i <= MAX_SCHEDULE_RUN_LOG_ENTRIES; i++) {
      await advance(minute);
      expected.unshift(list()[0].lastRunId!);
    }
    db.exec('DROP TRIGGER fail_clear');
  } finally {
    db.close();
  }
  const recent = () => request({ action: 'logs', id, limit: MAX_SCHEDULE_RUN_LOG_ENTRIES }).logs!.map(row => row.id);
  expect(recent()).toEqual(expected.slice(0, MAX_SCHEDULE_RUN_LOG_ENTRIES));
  // Backlog two fresh runs whose times sort before the entire file.
  vi.setSystemTime(new Date(epoch + minute));
  renameSync(path, path + '.saved');
  mkdirSync(path);
  for (let i = 0; i < 2; i++) {
    await advance(1_000);
    request(runNow(id));
    await advance(0);
    expected.unshift(list()[0].lastRunId!);
  }
  runtime.stop();
  rmdirSync(path);
  renameSync(path + '.saved', path);
  boot();
  expect(recent()).toEqual(expected.slice(0, MAX_SCHEDULE_RUN_LOG_ENTRIES));
  expect(send).toHaveBeenCalledTimes(MAX_SCHEDULE_RUN_LOG_ENTRIES + 4);
});
