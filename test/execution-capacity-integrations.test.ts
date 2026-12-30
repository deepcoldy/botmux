import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from '../src/core/types.js';
let dataDir: string;
const native = vi.hoisted(() => ({ reply: vi.fn(), create: vi.fn() }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class { constructor() {} } }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getBotClient: () => ({ im: { v1: { message: { reply: native.reply, create: native.create } } } }),
}));
import { registerBot } from '../src/bot-registry.js';
import { replyMessage } from '../src/im/lark/client.js';
import * as store from '../src/services/session-store.js';
import { initWorkerPool, sendWorkerInput, drainExecutionCapacityQueue, setActiveSessionsRegistry, selectExecutionCapacityQueueNoticeTemplate } from '../src/core/worker-pool.js';
import { setDefaultLocale, t } from '../src/i18n/index.js';
import { messages as zhMessages } from '../src/i18n/zh.js';
import { messages as enMessages } from '../src/i18n/en.js';
import { admitExecutionCapacity, releaseExecutionCapacityAfterTeardown, seedExistingExecutionCapacity } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
const APP = 'capacity_integrations';
const bot = { larkAppId: APP, larkAppSecret: '', cliId: 'codex' as const };
function row(index: number, source?: 'schedule') {
  const session = store.createSession(`oc_${index}`, `om_${index}`, `task-${index}`, 'group', 'thread', { source });
  session.larkAppId = APP; session.creatorOpenId = 'ou_creator'; store.updateSession(session);
  return session;
}
function runtime(index: number): DaemonSession {
  const session = row(index);
  return { session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    worker: Object.assign(new EventEmitter(), { pid: 99999999, killed: false, send: vi.fn(() => true) }) as unknown as ChildProcess,
    workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle', spawnedAt: 0, lastMessageAt: 0 } as DaemonSession;
}
const policy = (extra = {}) => resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, ...extra });
function admit(sessionId: string, p = policy(), id = sessionId) {
  return admitExecutionCapacity({ botId: APP, sessionId, request: { id, kind: 'input', payload: { content: id }, turnId: id, state: 'prepared', admittedAt: Date.now() }, policy: p, bootId: 'birth-boot' });
}
beforeEach(() => {
  setDefaultLocale('zh');
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-integrations-'));
  registerBot({ ...bot, executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 } });
  store.init(APP); setActiveSessionsRegistry(undefined);
  native.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_queue_notice' } });
  native.create.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_create' } });
  initWorkerPool({ sessionReply: (root, content, type, app, _turn, opts) => replyMessage(app!, root, content, type, true, opts?.uuid),
    getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
});
afterEach(() => { setActiveSessionsRegistry(undefined); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
describe('approved queue notice and cron integration through production ingress', () => {
  it('persists exact queue position and sends one provider-native text notice on enqueue only', async () => {
    const busy = runtime(0), waiting = runtime(1), later = runtime(2);
    expect(sendWorkerInput(busy, 'busy', 'busy')).toBe(true);
    expect(sendWorkerInput(waiting, 'exact waiting input', 'waiting')).toBe(true);
    expect(sendWorkerInput(later, 'later', 'later')).toBe(true);
    await tick();
    const record = store.readExecutionCapacityState(APP)!.records[waiting.session.sessionId] as any;
    expect(record.queueNotice).toMatchObject({ requestId: '["waiting",null]', position: 1, activeCount: 1, state: 'sent', messageId: 'om_queue_notice' });
    const laterRecord = store.readExecutionCapacityState(APP)!.records[later.session.sessionId] as any;
    expect(laterRecord.queueNotice).toMatchObject({ requestId: '["later",null]', position: 2, activeCount: 1, state: 'sent', messageId: 'om_queue_notice' });
    expect(native.reply).toHaveBeenCalledTimes(2);
    expect(native.reply.mock.calls[0][0].data.msg_type).toBe('text');
    const renderedNotice = (call: number, notice: any) => {
      const template = selectExecutionCapacityQueueNoticeTemplate(notice);
      const expected = t(template.key, template.params, 'zh');
      const text = JSON.parse(native.reply.mock.calls[call][0].data.content).text as string;
      expect(text).toBe(expected);
    };
    renderedNotice(0, record.queueNotice);
    renderedNotice(1, laterRecord.queueNotice);
    expect(record.pending[0].payload.content).toBe('exact waiting input');
    sendWorkerInput(waiting, 'duplicate', 'waiting');
    drainExecutionCapacityQueue(); drainExecutionCapacityQueue(); store.init(APP); drainExecutionCapacityQueue();
    await tick(); expect(native.reply).toHaveBeenCalledTimes(2);
  });
  it('renders the original wording when a persisted notice predates activeCount', async () => {
    const busy = runtime(0), waiting = runtime(1);
    expect(sendWorkerInput(busy, 'busy', 'busy')).toBe(true);
    expect(sendWorkerInput(waiting, 'waiting', 'waiting')).toBe(true);
    await tick();
    expect(native.reply).toHaveBeenCalledTimes(1);
    // Simulate a notice persisted by an older release: no activeCount field,
    // left pending for a later housekeeping tick after restart.
    store.mutateExecutionCapacity(APP, state => {
      const notice = state.records[waiting.session.sessionId]!.queueNotice!;
      delete (notice as { activeCount?: number }).activeCount;
      notice.state = 'pending';
    });
    store.init(APP);
    native.reply.mockClear();
    drainExecutionCapacityQueue();
    await tick();
    expect(native.reply).toHaveBeenCalledTimes(1);
    const text = JSON.parse(native.reply.mock.calls[0][0].data.content).text as string;
    const notice = store.readExecutionCapacityState(APP)!.records[waiting.session.sessionId]!.queueNotice!;
    const template = selectExecutionCapacityQueueNoticeTemplate(notice);
    expect(template.key).toBe('worker.execution_capacity_queued');
    expect(text).toBe(t(template.key, template.params, 'zh'));
  });
  it('selects the active-count template only for a finite number', () => {
    const withCount = selectExecutionCapacityQueueNoticeTemplate({ position: 1, activeCount: 0 });
    expect(withCount.key).toBe('worker.execution_capacity_queued_with_active');
    expect(withCount.params).toEqual({ position: 1, activeCount: 0 });
    for (const activeCount of [undefined, null, '1', Number.NaN]) {
      const selected = selectExecutionCapacityQueueNoticeTemplate({ position: 2, activeCount: activeCount as number | undefined });
      expect(selected.key).toBe('worker.execution_capacity_queued');
      expect(selected.params).toEqual({ position: 2 });
    }
  });
  it('ships the active-count template with both placeholders in zh and en', () => {
    const key = 'worker.execution_capacity_queued_with_active';
    for (const dictionary of [zhMessages, enMessages]) {
      const template = dictionary[key];
      expect(template).toBeTruthy();
      expect(template).toContain('{position}');
      expect(template).toContain('{activeCount}');
      const rendered = t(key, { position: 2, activeCount: 3 }, dictionary === zhMessages ? 'zh' : 'en');
      expect(rendered).not.toMatch(/\{[^}]*\}/);
    }
  });
  it('reports capacity waiting through onDeferred so callers must not record consumed', () => {
    const busy = runtime(0);
    sendWorkerInput(busy, 'busy', 'busy');

    const waitingLive = runtime(1);
    const deferredLive = vi.fn();
    expect(sendWorkerInput(waitingLive, 'waiting-live', 'waiting-live', { onDeferred: deferredLive })).toBe(true);
    expect(deferredLive).toHaveBeenCalledWith('capacity_waiting');

    const waitingCold = runtime(2);
    waitingCold.worker = null;
    (waitingCold.session as any).executionCapacity = { enabled: true };
    const deferredCold = vi.fn();
    expect(sendWorkerInput(waitingCold, 'waiting-cold', 'waiting-cold', { onDeferred: deferredCold })).toBe(true);
    expect(deferredCold).toHaveBeenCalledWith('capacity_waiting');
  });

  it('never blind-replays a queue notice whose provider outcome is unknown after restart/tick', async () => {
    native.reply.mockRejectedValue(new Error('provider ACK lost'));
    const busy = runtime(0), waiting = runtime(1);
    sendWorkerInput(busy, 'busy', 'busy'); sendWorkerInput(waiting, 'exact', 'waiting'); await tick();
    expect(native.reply).toHaveBeenCalledOnce();
    expect((store.readExecutionCapacityState(APP)!.records[waiting.session.sessionId] as any).queueNotice?.state).toBe('unknown');
    store.init(APP); drainExecutionCapacityQueue(); sendWorkerInput(waiting, 'extra', 'extra'); await tick();
    expect(native.reply).toHaveBeenCalledOnce();
  });
  it('cron exemption skips only per-creator zero and still queues behind Bot total', () => {
    const p = policy({ defaultPerInitiator: 0, exemptScheduledPerCreator: true });
    const one = row(0, 'schedule'), two = row(1, 'schedule');
    expect(admit(one.sessionId, p).kind).toBe('dispatch');
    expect(admit(two.sessionId, p).kind).toBe('waiting');
    expect(Object.values(store.readExecutionCapacityState(APP)!.records).filter(x => x.token)).toHaveLength(1);
  });
  it('cron non-exempt zero is an explicit rejection and disabled policy remains legacy', () => {
    expect(admit(row(0, 'schedule').sessionId, policy({ defaultPerInitiator: 0, exemptScheduledPerCreator: false })).kind).toBe('rejected');
    expect(admit(row(1, 'schedule').sessionId, policy({ enabled: false, defaultPerInitiator: 0, totalPerBot: 0 })).kind).toBe('dispatch');
  });
  it('grandfathers already executing migration inventory without queueing workers or dropping existing tokens', () => {
    const first = row(0); const granted = admit(first.sessionId);
    if (granted.kind !== 'dispatch') throw new Error('fixture');
    const second = row(1);
    seedExistingExecutionCapacity(APP, [{ sessionId: first.sessionId, generation: 2 }, { sessionId: second.sessionId, generation: 3 }], 'new-boot');
    expect(store.readExecutionCapacityState(APP)!.records[first.sessionId].token).toBe(granted.token);
    expect(store.readExecutionCapacityState(APP)!.records[second.sessionId].token).toBeDefined();
    expect(admit(row(2).sessionId).kind).toBe('waiting');
    expect(releaseExecutionCapacityAfterTeardown(APP, first.sessionId, undefined, granted.token)).toBe(true);
  });
});
