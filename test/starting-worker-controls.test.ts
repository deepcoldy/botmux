/** 会话进程还没报 ready 时收到的重启、停止：先不发，ready 后各做一次；没起来就如实回报。 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { restartStatusCardNotifier } from '../src/core/restart-status-card.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { STARTING_WORKER_CONTROL_WAIT_MS, stopWaitsForStart } from '../src/core/starting-worker-controls.js';
import type { DaemonSession } from '../src/core/types.js';

const APP = 'app_starting_worker';
const sessionReply = vi.fn(async () => 'om_reply');
let seq = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'setInterval', 'clearInterval', 'Date'] });
  sessionReply.mockClear();
  workerPool.__testOnly_resetRestartCoordinator();
  registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code' });
  workerPool.initWorkerPool({
    sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
  } as any);
  vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
  vi.spyOn(sessionStore, 'updateSessionPid').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  __testOnly_resetBotRegistry();
});

function startWorker() {
  const worker = Object.assign(new EventEmitter(), { pid: 4242, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn() });
  const ds = {
    session: {
      sessionId: `starting-${++seq}`, chatId: 'oc_chat', rootMessageId: 'om_root', title: 't', status: 'active',
      createdAt: new Date().toISOString(), cliId: 'claude-code', backendType: 'tmux', larkAppId: APP, workerGeneration: 1,
    },
    larkAppId: APP, chatId: 'oc_chat', chatType: 'group', scope: 'chat', spawnedAt: 0, lastMessageAt: 0,
    hasHistory: true, workingDir: '/tmp', worker, workerGeneration: 1, workerReady: false, workerPort: null, workerToken: null,
  } as unknown as DaemonSession;
  workerPool.__testOnly_setupWorkerHandlers(ds, worker as any, undefined, 1);
  const sent = (type: string) => worker.send.mock.calls.map(([message]: any) => message).filter((message: any) => message.type === type);
  return { ds, worker, sent };
}
const restart = (ds: DaemonSession, source: 'slash' | 'card' = 'slash') => {
  const notify = vi.fn(async () => {});
  workerPool.requestSessionRestart(ds, { source, notify });
  return { statuses: () => notify.mock.calls.map(([status]: any) => status), ids: () => new Set(notify.mock.calls.map(([, id]: any) => id)) };
};
const stop = (ds: DaemonSession, stopTurnId?: string) => workerPool.sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc', ...(stopTurnId ? { stopTurnId } : {}) });
const ready = { type: 'ready', port: 0, token: '' };

describe('会话进程还在启动', () => {
  it('重启等 ready 后只发一次；卡片和 /restart 一起点也只重启一次，共用一张状态卡', async () => {
    const { ds, worker, sent } = startWorker();
    const first = restart(ds, 'card');
    const second = restart(ds, 'slash');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent('restart')).toEqual([]);
    expect(workerPool.isSessionRestartInFlight(ds)).toBe(false);
    expect(first.statuses()).toEqual(['in_progress']);

    worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent('restart')).toHaveLength(1);
    worker.emit('message', { type: 'restart_result', attemptId: sent('restart')[0].attemptId, status: 'succeeded' });
    await vi.advanceTimersByTimeAsync(10);
    expect(first.statuses()).toEqual(['in_progress', 'succeeded']);
    expect(second.statuses()).toEqual(['in_progress', 'succeeded']);
    expect(new Set([...first.ids(), ...second.ids()]).size).toBe(1);
  });

  it('隔很久又点一次重启：时限从最后一次算，重启做成了，共用的状态卡不停在失败', async () => {
    const { ds, worker, sent } = startWorker();
    const cards: string[] = [];
    const click = () => workerPool.requestSessionRestart(ds, { source: 'card', notify: restartStatusCardNotifier({
      larkAppId: APP, sessionId: ds.session.sessionId, render: status => status,
      post: async card => { cards.push(card); return 'om_card'; }, update: async (_id, card) => { cards.push(card); },
    }) });
    click();
    await vi.advanceTimersByTimeAsync(39_000);
    click();
    await vi.advanceTimersByTimeAsync(6_000);
    worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent('restart')).toHaveLength(1);
    worker.emit('message', { type: 'restart_result', attemptId: sent('restart')[0].attemptId, status: 'succeeded' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cards).toEqual(['in_progress', 'succeeded']);
  });

  it('停止等 ready 后只按一次 ^C；接好之后的照常马上发', async () => {
    const { ds, worker, sent } = startWorker();
    expect(stop(ds)).toBe(true);
    expect(stop(ds)).toBe(true);
    expect(sent('term_action')).toEqual([]);
    worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent('term_action')).toHaveLength(1);
    stop(ds);
    expect(sent('term_action')).toHaveLength(2);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('等着的停止记住点的是哪一轮：同一轮只发一次，不同的轮各发各的', async () => {
    const { ds, worker, sent } = startWorker();
    for (const turn of ['om_b', 'om_b', 'om_a', undefined]) stop(ds, turn);
    worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent('term_action').map((message: any) => message.stopTurnId)).toEqual(['om_b', 'om_a', undefined]);
  });

  it('没指明轮次的停止带上点完之后才来的消息；中间没来新消息的连点只发一次', async () => {
    const { ds, worker, sent } = startWorker();
    const say = (turnId: string) => workerPool.sendWorkerInput(ds, turnId, turnId, { trustedCaller: { requestUserOpenId: 'ou_a', requestLarkAppId: APP, senderType: 'user' } as any });
    say('om_a'); stop(ds); stop(ds); say('om_b'); stop(ds);
    workerPool.sendWorkerSessionInput(ds, { type: 'raw_input', content: '/clear', turnId: 'om_c' });
    worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent('term_action').map((message: any) => message.laterTurnIds)).toEqual([['om_b', 'om_c'], ['om_c']]);
  });

  it('点完停止才来的私聊先落盘排队、再发给会话，也算点完之后的，不撤它', async () => {
    const { ds, worker, sent } = startWorker();
    ds.session.replyTargets = { om_dm: { substituteOwnerDelivery: true, substituteOwnerPolicy: { transport: 'private-bot' } } } as any;
    stop(ds);
    workerPool.sendWorkerInput(ds, '私聊', 'om_dm', { trustedCaller: { requestUserOpenId: 'ou_a', requestLarkAppId: APP, senderType: 'user' } as any });
    expect(sent('message')).toMatchObject([{ turnId: 'om_dm', queuedActivationToken: expect.any(String) }]);
    worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent('term_action').map((message: any) => message.laterTurnIds)).toEqual([['om_dm']]);
  });

  it('接管外面在跑的 CLI、输入框比 ready 先报到的，都不算在启动', async () => {
    const adopted = startWorker();
    adopted.ds.adoptedFrom = { cliId: 'claude-code', source: 'tmux' } as any;
    adopted.worker.emit('message', ready);
    const early = startWorker();
    early.worker.emit('message', { type: 'prompt_ready' });
    early.worker.emit('message', ready);
    await vi.advanceTimersByTimeAsync(10);
    expect([adopted, early].map(({ ds }) => stopWaitsForStart(ds))).toEqual([false, false]);
  });

  it('只有新起的 CLI 还没画出输入框才算在启动，接回正在跑的不算', async () => {
    for (const persistentReattach of [undefined, true]) {
      const { ds, worker } = startWorker();
      expect(stopWaitsForStart(ds)).toBe(true);
      worker.emit('message', { ...ready, persistentReattach });
      await vi.advanceTimersByTimeAsync(10);
      expect(stopWaitsForStart(ds)).toBe(!persistentReattach);
      worker.emit('message', { type: 'prompt_ready' });
      await vi.advanceTimersByTimeAsync(10);
      expect(stopWaitsForStart(ds)).toBe(false);
    }
  });

  it.each([
    ['进程没起来就退出，马上回报', (worker: EventEmitter) => { worker.emit('exit', 1, null); }, 0],
    ['一直没有 ready，到时限回报', () => {}, STARTING_WORKER_CONTROL_WAIT_MS],
  ])('%s：重启报失败，停止说明没有执行', async (_name, fail, waitMs) => {
    const { ds, worker, sent } = startWorker();
    const asked = restart(ds);
    stop(ds);
    fail(worker);
    await vi.advanceTimersByTimeAsync(waitMs + 10);
    expect(asked.statuses()).toEqual(['in_progress', 'failed']);
    expect(sessionReply.mock.calls.some(([, text]: any) => String(text).includes('停止没有执行'))).toBe(true);
    expect([...sent('restart'), ...sent('term_action')]).toEqual([]);
  });
});

describe('CLI 还没画出第一个输入框就点停止', () => {
  function cli(over: Record<string, unknown> = {}) {
    const cancelled = new Set<string>();
    const scope: Record<string, any> = {
      FIRST_PROMPT_STOP_WAIT_MS: 15_000, FAILED_TURN_REWIND_STOPPED: 'stopped_before_start',
      backend: {}, cliLifetimeNonce: 1, awaitingFirstPrompt: true, spawnArgvTurnStartEvidenceSeen: false, ptyOutputSeenThisSpawn: false,
      firstWriteSpawnedAtMs: Date.now(), lastSpawnPersistentReattach: false, lastInitConfig: {},
      pendingMessages: [], pendingRawInputs: [], inflightInputs: new InflightInputTracker(),
      cancelledQueuedTurnIds: cancelled, currentBotmuxTurnId: undefined, isFlushing: false,
      discardRestoredUnsentInput: vi.fn(), acknowledgeQueuedActivationToken: vi.fn(), noteCancelledQueuedTurn: vi.fn((turnId: string) => { cancelled.add(turnId); }),
      emitTurnTerminal: vi.fn(), publishWorkerQueueState: vi.fn(), log: vi.fn(),
      delay: (ms: number) => new Promise(done => setTimeout(done, ms)),
      ...over,
    };
    return { scope, stop: loadWorkerFunction<(stopTurnId?: string, laterTurnIds?: string[]) => Promise<boolean>>('stopBeforeFirstPrompt', scope) };
  }

  it('只撤下最前面没写进去的那条、按已取消收尾，不发 ^C，后面排着的留着；没东西可撤也不发', async () => {
    const pendingMessages = [{ content: 'a', turnId: 'om_a', queuedActivationToken: 'tok' }, { content: 'b', turnId: 'om_b', dispatchAttempt: 2 }];
    const { scope, stop } = cli({ pendingMessages });
    expect(await stop()).toBe(true);
    expect(pendingMessages.map(item => item.turnId)).toEqual(['om_b']);
    expect(scope.emitTurnTerminal.mock.calls).toEqual([['om_a', 'cancelled', 'stopped_before_start', undefined]]);
    expect(scope.acknowledgeQueuedActivationToken).toHaveBeenCalledWith('tok');
    expect(await stop()).toBe(true);
    expect(scope.emitTurnTerminal).toHaveBeenLastCalledWith('om_b', 'cancelled', 'stopped_before_start', 2);
    expect(await stop()).toBe(true);
    expect(scope.emitTurnTerminal).toHaveBeenCalledTimes(2);
  });

  const queue = (...turns: string[]) => turns.map(turnId => ({ content: turnId, turnId }));

  it('指明了轮次就撤那条，不撤排在前面的；同一张卡再点不撤别的，也不发 ^C', async () => {
    const pendingMessages = queue('om_old', 'om_new', 'om_next');
    const { scope, stop } = cli({ pendingMessages, currentBotmuxTurnId: 'om_new' });
    expect(await stop('om_new')).toBe(true);
    scope.firstWriteSpawnedAtMs = Date.now() - 60_000;
    expect(await stop('om_new')).toBe(true);
    expect(pendingMessages.map(item => item.turnId)).toEqual(['om_old', 'om_next']);
    expect(scope.emitTurnTerminal.mock.calls).toEqual([['om_new', 'cancelled', 'stopped_before_start', undefined]]);
  });

  it('没指明轮次：点完之后才来的不撤；它已经在跑也不打断', async () => {
    const pendingMessages = queue('om_b');
    const { scope, stop } = cli({ pendingMessages });
    expect(await stop(undefined, ['om_b'])).toBe(true);
    scope.firstWriteSpawnedAtMs = Date.now() - 60_000;
    expect(await stop(undefined, ['om_b'])).toBe(true);
    expect(pendingMessages).toHaveLength(1);
    pendingMessages.unshift(...queue('om_a'));
    expect(await stop(undefined, ['om_b'])).toBe(true);
    expect(pendingMessages.map(item => item.turnId)).toEqual(['om_b']);
    scope.currentBotmuxTurnId = 'om_b';
    scope.inflightInputs.onWrite({ content: 'b', turnId: 'om_b' });
    expect(await stop(undefined, ['om_b'])).toBe(true);
  });

  it('指明的那条不在队里、也没交给过 CLI：什么都不撤，不打断正在跑的别的', async () => {
    const pendingMessages = queue('om_b');
    const { scope, stop } = cli({ pendingMessages, currentBotmuxTurnId: 'om_a', ptyOutputSeenThisSpawn: true });
    scope.inflightInputs.onWrite({ content: 'a', turnId: 'om_a' });
    expect(await stop('om_gone')).toBe(true);
    expect(pendingMessages).toHaveLength(1);
    expect(scope.emitTurnTerminal).not.toHaveBeenCalled();
  });

  it('指明的那条已交给 CLI：等有输出再发 ^C，不撤排队的；等的时候已换到下一轮就不发', async () => {
    for (const next of ['om_a', 'om_b']) {
      const pendingMessages = queue('om_b');
      const { scope, stop } = cli({ pendingMessages, currentBotmuxTurnId: 'om_a' });
      scope.inflightInputs.onWrite({ content: 'a', turnId: 'om_a' });
      const done = vi.fn();
      void stop('om_a').then(done);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(done).not.toHaveBeenCalled();
      Object.assign(scope, { ptyOutputSeenThisSpawn: true, currentBotmuxTurnId: next });
      await vi.advanceTimersByTimeAsync(200);
      expect(done).toHaveBeenCalledWith(next === 'om_b');
      expect(pendingMessages).toHaveLength(1);
    }
  });

  it('没指明轮次、开头那条已经开跑：发 ^C 停它，不撤排队的', async () => {
    const pendingMessages = queue('om_b');
    const { scope, stop } = cli({ pendingMessages, currentBotmuxTurnId: 'om_a', spawnArgvTurnStartEvidenceSeen: true });
    scope.inflightInputs.onWrite({ content: 'a', turnId: 'om_a' });
    scope.inflightInputs.onTurnStarted('om_a');
    expect(await stop()).toBe(false);
    expect(pendingMessages).toHaveLength(1);
  });

  it('几条合并成了一轮：点其中一条，整轮撤下，每条都收尾，别的不动', async () => {
    const pendingMessages = [...queue('om_old'), { content: 'a\n\nb', turnId: 'om_b', structuredSourceTurnIds: ['om_a', 'om_b'] }];
    const { scope, stop } = cli({ pendingMessages });
    expect(await stop('om_a')).toBe(true);
    expect(pendingMessages.map(item => item.turnId)).toEqual(['om_old']);
    expect(scope.emitTurnTerminal.mock.calls.map(([turnId]: any) => turnId)).toEqual(['om_a', 'om_b']);
  });

  it('开头那条随启动参数交给了 CLI：等它有输出或开跑再发 ^C，一直没动静也不超过时限', async () => {
    for (const evidence of ['spawnArgvTurnStartEvidenceSeen', 'ptyOutputSeenThisSpawn', undefined]) {
      const pendingMessages = [{ content: 'b', turnId: 'om_b' }];
      const { scope, stop } = cli({ pendingMessages });
      scope.inflightInputs.onWrite({ content: 'a', turnId: 'om_a' });
      const done = vi.fn();
      void stop().then(done);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(done).not.toHaveBeenCalled();
      if (evidence) scope[evidence] = true;
      await vi.advanceTimersByTimeAsync(evidence ? 200 : 10_200);
      expect(done).toHaveBeenCalledWith(false);
      expect(pendingMessages).toHaveLength(1);
    }
  });

  it.each([
    ['重新接上还活着的 CLI', { lastSpawnPersistentReattach: true }],
    ['已经出过输入框', { awaitingFirstPrompt: false }],
  ])('%s：照常发 ^C，不动排队的消息', async (_name, over) => {
    const pendingMessages = [{ content: 'a', turnId: 'om_a' }];
    expect(await cli({ ...over, pendingMessages }).stop()).toBe(false);
    expect(pendingMessages).toHaveLength(1);
  });

  it('停止键先走这一处，处理完就不再按键', async () => {
    const sendKey = vi.fn();
    const stopBeforeFirstPrompt = vi.fn(async () => true);
    const press = loadWorkerFunction<(key: string, stopTurnId?: string) => Promise<void>>('handleTermAction', {
      stopBeforeFirstPrompt, backend: { write: sendKey }, isCriticalInterruptKey: () => true, activeTranscriptImagePurge: undefined,
      nativeSessionForkPending: () => false, discardScheduledBacklogForStop: vi.fn(), lastInitConfig: {}, cliAdapter: {},
      isRemoteBackendType: () => false, effectiveBackendType: 'tmux', stopHeldFailedTurnRewind: () => false,
    });
    await press('ctrlc', 'om_a');
    expect(stopBeforeFirstPrompt).toHaveBeenCalledExactlyOnceWith('om_a', undefined);
    expect(sendKey).not.toHaveBeenCalled();
  });
});
