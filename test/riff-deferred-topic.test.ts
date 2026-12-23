import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { readDeferredTopicBinding, writeDeferredTopicBinding } from '../src/core/deferred-topic-binding.js';
import { initWorkerPool, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import * as bots from '../src/bot-registry.js';
import * as lark from '../src/im/lark/client.js';
import { scheduleRunSessionLocation, withDeferredTopicBinding } from '../src/services/schedule-run-sessions.js';

const originalDir = config.session.dataDir;
const row = { sessionId: 'sess-riff', chatId: 'oc_target', scope: 'chat' as const, rootMessageId: 'om_root' };
const app = 'cli_app';
const root = { message_id: 'om_root', chat_id: 'oc_target', thread_id: 'omt_native' };

beforeEach(() => {
  vi.useFakeTimers();
  config.session.dataDir = mkdtempSync(join(tmpdir(), 'riff-topic-'));
  vi.spyOn(bots, 'getBot').mockReturnValue({ config: { larkAppId: app, cliId: 'pi' } } as any);
  initWorkerPool({ getActiveCount: () => 1, closeSession: vi.fn(), sessionReply: vi.fn(),
    getSessionWorkingDir: () => config.session.dataDir } as any);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(config.session.dataDir, { recursive: true, force: true });
  config.session.dataDir = originalDir;
});

async function relay(item: object, duringLookup?: (ds: DaemonSession) => void) {
  const worker = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), send: vi.fn() });
  const run = { turnId: 'schedule:task:run', routingAnchor: 'schedule-run:task:run' };
  const ds = { worker, workerGeneration: 1, chatId: row.chatId, larkAppId: app, chatType: 'group',
    session: { ...row, workerGeneration: 1, backendType: 'riff', larkAppId: app, deferredScheduleRun: run } } as unknown as DaemonSession;
  __testOnly_setupWorkerHandlers(ds, worker as any, undefined, 1);
  vi.spyOn(lark, 'getMessageDetail').mockImplementation(async () => {
    duringLookup?.(ds);
    return { items: [item] };
  });
  await worker.listeners('message')[0]({ type: 'deferred_topic_materialized', sessionId: row.sessionId,
    turnId: run.turnId, rootMessageId: row.rootMessageId, threadId: 'omt_untrusted' });
  return readDeferredTopicBinding(config.session.dataDir, row.sessionId);
}

it('links the Riff run using the host-verified topic, not the terminal output', async () => {
  const binding = await relay(root);
  expect(binding).toMatchObject({ rootMessageId: 'om_root', threadId: 'omt_native' });
  const location = scheduleRunSessionLocation(withDeferredTopicBinding(row, binding, app));
  expect(new URL(location.href!).searchParams.get('open_thread_id')).toBe('omt_native');
});

it('drops a Riff root from another chat', async () => {
  expect(await relay({ ...root, chat_id: 'oc_other' })).toBeUndefined();
});

it.each([
  { thread_id: undefined }, { thread_id: 'om_invalid' }, { message_id: 'om_other' },
  { parent_id: 'om_parent' }, { root_id: 'om_other' },
])('does not infer a native topic from an unverified root %j', async patch => {
  const binding = await relay({ ...root, ...patch });
  expect(binding?.rootMessageId).toBe('om_root');
  expect(binding?.threadId).toBeUndefined();
});

it('ignores a lookup completed after the worker was replaced', async () => {
  expect(await relay(root, ds => { ds.worker = null; })).toBeUndefined();
});

it('ignores a lookup completed after the run changed', async () => {
  expect(await relay(root, ds => { ds.session.deferredScheduleRun = undefined; })).toBeUndefined();
});

it('does not write a binding after the session closed during lookup', async () => {
  expect(await relay(root, ds => { ds.session.status = 'closed'; })).toBeUndefined();
});

it('a late lookup cannot redirect an already bound run', async () => {
  const first = { sessionId: row.sessionId, chatId: row.chatId, larkAppId: app, rootMessageId: 'om_first',
    turnId: 'schedule:task:run', routingAnchor: 'schedule-run:task:run', createdAt: new Date().toISOString() };
  const binding = await relay(root, () => writeDeferredTopicBinding(config.session.dataDir, first));
  expect(binding).toEqual(first);
});

it('never re-points a verified topic when a later relay reports another id', async () => {
  const bound = { sessionId: row.sessionId, chatId: row.chatId, larkAppId: app, rootMessageId: 'om_root',
    turnId: 'schedule:task:run', routingAnchor: 'schedule-run:task:run', threadId: 'omt_native',
    createdAt: new Date().toISOString() };
  const binding = await relay({ ...root, thread_id: 'omt_other' },
    () => writeDeferredTopicBinding(config.session.dataDir, bound));
  expect(binding).toEqual(bound);
});

it('only fills a missing topic on replay of the same root', async () => {
  const original = await relay({ ...root, thread_id: undefined });
  vi.advanceTimersByTime(1000);
  const enriched = await relay(root);
  expect(enriched).toEqual({ ...original, threadId: 'omt_native' });
  expect(await relay({ ...root, thread_id: undefined })).toEqual(enriched);
});
