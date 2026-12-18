import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, unlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
vi.mock('@larksuiteoapi/node-sdk', async () => {
  const actual = await vi.importActual<any>('@larksuiteoapi/node-sdk');
  return { ...actual, Client: class { constructor(public opts: Record<string, unknown>) {} } };
});
vi.mock('../src/im/lark/client.js', async () => ({
  ...await vi.importActual<any>('../src/im/lark/client.js'),
  sendUserMessage: vi.fn(async (_app, user, _content, _type, _uuid, _request, options) => {
    await options?.beforeWrite?.(); return `om_${user}`;
  }),
  sendMessage: vi.fn(async (_app, chat, _content, _type, _uuid, _hook, options) => {
    await options?.beforeWrite?.(); return `om_${chat}`;
  }),
  getMessageDetail: vi.fn(async () => ({ items: [{ message_id: 'om_execution', deleted: false }] })),
  replyMessage: vi.fn(async () => 'om_unselected'),
  getChatMode: vi.fn(async () => 'group'),
  updateMessage: vi.fn(async () => {}),
  removeReaction: vi.fn(async () => {}),
}));
import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import { sendUserMessage, sendMessage, replyMessage } from '../src/im/lark/client.js';
import { initWorkerPool, __testOnly_deliverFinalOutput, __testOnly_resetOrdinaryImDeliveries,
  setDurableBridgeFinalOutputHandler } from '../src/core/worker-pool.js';
import { __testOnly_sessionReply as sessionReply, __testOnly_activeSessions as activeSessions } from '../src/daemon.js';
import { sessionKey } from '../src/core/types.js';
import { recordScheduledSessionRun, settleScheduledSend, settleScheduledSessionRun } from '../src/core/scheduled-send.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import { buildFsPolicy, accessForPath } from '../src/adapters/cli/fs-policy.js';
import { scheduleResultRouteDirectory } from '../src/services/schedule-result-route-store.js';
const TURN = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
const APP = 'cli_auto_review';
let previousDataDir: string;
let temporaryDataDir: string;
beforeEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
  previousDataDir = config.session.dataDir;
  temporaryDataDir = mkdtempSync(join(tmpdir(), 'schedule-auto-delivery-'));
  config.session.dataDir = temporaryDataDir;
  activeSessions.clear(); setDurableBridgeFinalOutputHandler(undefined);
});
afterEach(async () => {
  __testOnly_resetOrdinaryImDeliveries(); activeSessions.clear();
  const { __testOnly_closeSkillFeedbackStores } = await import('../src/services/skill-feedback-store.js');
  await __testOnly_closeSkillFeedbackStores(); vi.useRealTimers();
  config.session.dataDir = previousDataDir;
  rmSync(temporaryDataDir, { recursive: true, force: true });
});
describe('full automatic final result pipeline', () => {
  const newDs = (id: string): DaemonSession => ({ larkAppId: APP, chatId: 'oc_execution', chatType: 'group', scope: 'thread',
    session: { sessionId: id, larkAppId: APP, chatId: 'oc_execution', chatType: 'group', scope: 'thread',
      rootMessageId: 'om_execution', status: 'active', title: 'review', createdAt: new Date().toISOString() } }) as DaemonSession;
  const register = (ds: DaemonSession) => {
    registerBot({ larkAppId: APP, larkAppSecret: 'synthetic_secret', cliId: 'codex', replyCardMode: 'legacy' });
    activeSessions.set(sessionKey('om_execution', APP), ds);
  };
  const evictRunHistory = (ds: DaemonSession) => {
    for (let index = 3; index <= 104; index++) {
      const nextTurn = `schedule:abcdef12:${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`;
      recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: `next-${index}`, turnId: nextTurn });
      settleScheduledSessionRun(ds.session, nextTurn);
    }
    vi.setSystemTime(new Date('2026-12-13T01:00:00Z'));
  };

  it('recovers a route committed before run/session state was persisted', async () => {
    const ds = newDs('route-write-interrupted'); register(ds);
    const originalWrite = atomicWrite.atomicWriteFileSync;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args: Parameters<typeof originalWrite>) => {
      originalWrite(...args);
      if (String(args[0]).includes('/result-route-')) throw new Error('injected_after_route_commit');
    });
    expect(() => recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: 'old_run', turnId: TURN,
      resultDelivery: { users: ['ou_private'], chats: [] } })).toThrow('injected_after_route_commit');
    fault.mockRestore();
    expect(ds.session.scheduledRun).toBeUndefined();
    expect(ds.session.scheduledResultRouting).toBeUndefined();
    await sessionReply('om_execution', 'private result retry', 'text', APP, TURN,
      { sourceSessionId: ds.session.sessionId, uuid: 'interrupted-route' });
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_private']);
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('rejects a route write before commit and permits a complete admission retry', async () => {
    const ds = newDs('route-write-rejected'); register(ds);
    const originalWrite = atomicWrite.atomicWriteFileSync;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args: Parameters<typeof originalWrite>) => {
      if (String(args[0]).includes('/result-route-')) throw new Error('injected_disk_full');
      originalWrite(...args);
    });
    const run = { taskId: 'abcdef12', runId: 'old_run', turnId: TURN,
      resultDelivery: { users: ['ou_private'], chats: [] } };
    expect(() => recordScheduledSessionRun(ds.session, run)).toThrow('injected_disk_full');
    expect(ds.session.scheduledRun).toBeUndefined();
    fault.mockRestore();
    recordScheduledSessionRun(ds.session, run);
    await sessionReply('om_execution', 'private result retry', 'text', APP, TURN,
      { sourceSessionId: ds.session.sessionId, uuid: 'retried-route' });
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_private']);
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('fails closed when a private binding is lost after cached run eviction', async () => {
    const ds = newDs('route-lost'); register(ds);
    recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: 'old_run', turnId: TURN,
      resultDelivery: { users: ['ou_private'], chats: [] } });
    settleScheduledSessionRun(ds.session, TURN); evictRunHistory(ds);
    const dir = scheduleResultRouteDirectory(config.session.dataDir, ds.session.sessionId);
    for (const file of readdirSync(dir).filter(file => file.startsWith('result-route-'))) unlinkSync(join(dir, file));
    await expect(sessionReply('om_execution', 'private result retry', 'text', APP, TURN,
      { sourceSessionId: ds.session.sessionId, uuid: 'lost-route' })).rejects.toThrow('schedule_result_route_unavailable');
    expect(sendUserMessage).not.toHaveBeenCalled(); expect(replyMessage).not.toHaveBeenCalled(); expect(sendMessage).not.toHaveBeenCalled();
  });

  it('keeps an ordinary scheduled group route after a private run and cache eviction', async () => {
    const ds = newDs('route-coexisting'); register(ds);
    recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: 'ordinary_run', turnId: TURN });
    settleScheduledSessionRun(ds.session, TURN);
    const privateTurn = TURN.replace(/1$/, '2');
    recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: 'private_run', turnId: privateTurn,
      resultDelivery: { users: ['ou_private'], chats: [] } });
    settleScheduledSessionRun(ds.session, privateTurn); evictRunHistory(ds);
    await sessionReply('om_execution', 'ordinary result retry', 'text', APP, TURN,
      { sourceSessionId: ds.session.sessionId, uuid: 'ordinary-route' });
    expect(replyMessage).toHaveBeenCalledOnce(); expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('keeps durable recipients read-only under wider and deeper sandbox write grants', async () => {
    const ds = newDs('route-altered'); register(ds);
    recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: 'private_run', turnId: TURN,
      resultDelivery: { users: ['ou_private'], chats: [] } });
    settleScheduledSessionRun(ds.session, TURN); evictRunHistory(ds);
    const dir = scheduleResultRouteDirectory(config.session.dataDir, ds.session.sessionId);
    const file = join(dir, readdirSync(dir).find(file => file.startsWith('result-route-')
      && JSON.parse(readFileSync(join(dir, file), 'utf8')).turnId === TURN)!);
    const accesses: string[] = [];
    for (const platform of ['linux', 'darwin'] as const) {
      const policy = buildFsPolicy({ platform, homeDir: config.session.dataDir, botmuxHome: join(config.session.dataDir, '.botmux'),
        sessionDataDir: config.session.dataDir, workingDir: join(config.session.dataDir, 'work'),
        currentAppId: APP, sessionId: ds.session.sessionId, botHome: join(config.session.dataDir, 'bots', APP), redirectedCliData: true,
        userPaths: { readWrite: [config.session.dataDir, dir, file] } });
      accesses.push(accessForPath(policy.rules, file).access);
    }
    // Model the CLI write only when its real policy permits it; the host test
    // process itself remains capable of writing regardless of sandbox policy.
    if (accesses.includes('readWrite')) {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...raw, resultDelivery: { users: ['ou_altered'], chats: [] } }));
    }
    await sessionReply('om_execution', 'private result retry', 'text', APP, TURN,
      { sourceSessionId: ds.session.sessionId, uuid: 'altered-route' });
    expect(accesses).toEqual(['readOnly', 'readOnly']);
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_private']);
  });

  it('does not leak a delayed private scheduled result after settled-run history eviction', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'synthetic_secret', cliId: 'codex', replyCardMode: 'legacy' });
    const ds = { larkAppId: APP, chatId: 'oc_execution', chatType: 'group', scope: 'thread',
      session: { sessionId: 'auto_evicted_review', larkAppId: APP, chatId: 'oc_execution',
        chatType: 'group', scope: 'thread', rootMessageId: 'om_execution', status: 'active',
        title: 'review', createdAt: new Date().toISOString() } } as DaemonSession;
    recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: 'old_run', turnId: TURN,
      resultDelivery: { users: ['ou_private'], chats: [] } });
    settleScheduledSessionRun(ds.session, TURN);
    for (let index = 2; index <= 102; index++) {
      const nextTurn = `schedule:abcdef12:${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`;
      recordScheduledSessionRun(ds.session, { taskId: 'abcdef12', runId: `next-${index}`, turnId: nextTurn });
      settleScheduledSessionRun(ds.session, nextTurn);
    }
    vi.setSystemTime(new Date('2026-12-13T01:00:00Z'));
    activeSessions.set(sessionKey('om_execution', APP), ds);
    expect(ds.session.scheduledRuns?.[TURN]).toBeUndefined();
    await sessionReply('om_execution', 'private result retry', 'text', APP, TURN,
      { sourceSessionId: ds.session.sessionId, uuid: 'delayed-private' });
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_private']);
    expect(replyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });
  it.each([
    { cliId: 'codex', replyCardMode: 'legacy', backendType: 'pty' },
    { cliId: 'claude-code', replyCardMode: 'legacy', backendType: 'tmux' },
    { cliId: 'codex', replyCardMode: 'unified', backendType: 'tmux' },
    { cliId: 'claude-code', replyCardMode: 'unified', backendType: 'pty' },
  ])('delivers the model final through real daemon sessionReply to explicit users (%j)', async options => {
    registerBot({ larkAppId: APP, larkAppSecret: 'synthetic_secret', cliId: options.cliId,
      replyCardMode: options.replyCardMode, backendType: options.backendType } as any);
    const ds = { larkAppId: APP, chatId: 'oc_execution', chatType: 'group', scope: 'thread',
      workingDir: config.session.dataDir, currentTurnId: TURN,
      session: { sessionId: 'auto_result_review', larkAppId: APP, chatId: 'oc_execution',
        chatType: 'group', scope: 'thread', rootMessageId: 'om_execution', status: 'active',
        title: 'review', createdAt: new Date().toISOString(), cliId: options.cliId,
        backendType: options.backendType, scheduledRun: { taskId: 'abcdef12', runId: 'run_review',
          turnId: TURN, resultDelivery: { users: ['ou_a', 'ou_b'], chats: [] } } },
    } as DaemonSession;
    activeSessions.set(sessionKey('om_execution', APP), ds);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const result = await new Promise<boolean>(resolve => {
      __testOnly_deliverFinalOutput(ds, { type: 'final_output', sessionId: ds.session.sessionId,
        turnId: TURN, lastUuid: 'auto_review_final', content: 'review final answer' }, 'review', 0, resolve);
    });
    expect(result).toBe(true);
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_a', 'ou_b']);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
    recordScheduledSessionRun(ds.session, ds.session.scheduledRun!);
    expect(settleScheduledSend(config.session.dataDir, ds.session, TURN)).toMatchObject({ state: 'delivered' });
  });

  it('delivers a chats-only route through the real pipeline without user DMs', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'synthetic_secret', cliId: 'codex',
      replyCardMode: 'unified', backendType: 'pty' } as any);
    const ds = { larkAppId: APP, chatId: 'oc_execution', chatType: 'group', scope: 'thread',
      workingDir: config.session.dataDir, currentTurnId: TURN,
      session: { sessionId: 'auto_result_chats', larkAppId: APP, chatId: 'oc_execution',
        chatType: 'group', scope: 'thread', rootMessageId: 'om_execution', status: 'active',
        title: 'review', createdAt: new Date().toISOString(), cliId: 'codex', backendType: 'pty',
        scheduledRun: { taskId: 'abcdef12', runId: 'run_review', turnId: TURN,
          resultDelivery: { users: [], chats: ['oc_selected'] } } },
    } as DaemonSession;
    activeSessions.set(sessionKey('om_execution', APP), ds);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const result = await new Promise<boolean>(resolve => {
      __testOnly_deliverFinalOutput(ds, { type: 'final_output', sessionId: ds.session.sessionId,
        turnId: TURN, lastUuid: 'auto_review_chats', content: 'review final answer' }, 'review', 0, resolve);
    });
    expect(result).toBe(true);
    expect(vi.mocked(sendMessage).mock.calls.map(call => call[1])).toEqual(['oc_selected']);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('fails closed on a mixed route instead of delivering to either side', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'synthetic_secret', cliId: 'codex',
      replyCardMode: 'unified', backendType: 'pty' } as any);
    const ds = { larkAppId: APP, chatId: 'oc_execution', chatType: 'group', scope: 'thread',
      workingDir: config.session.dataDir, currentTurnId: TURN,
      session: { sessionId: 'auto_result_mixed', larkAppId: APP, chatId: 'oc_execution',
        chatType: 'group', scope: 'thread', rootMessageId: 'om_execution', status: 'active',
        title: 'review', createdAt: new Date().toISOString(), cliId: 'codex', backendType: 'pty',
        scheduledRun: { taskId: 'abcdef12', runId: 'run_review', turnId: TURN,
          resultDelivery: { users: ['ou_a'], chats: ['oc_selected'] } } },
    } as DaemonSession;
    activeSessions.set(sessionKey('om_execution', APP), ds);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => config.session.dataDir,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const result = await new Promise<boolean>(resolve => {
      __testOnly_deliverFinalOutput(ds, { type: 'final_output', sessionId: ds.session.sessionId,
        turnId: TURN, lastUuid: 'auto_review_mixed', content: 'review final answer' }, 'review', 0, resolve);
    });
    // The bridge exhausts its retries and reports non-ownership/non-delivery.
    expect(result).toBe(false);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
  });
});
