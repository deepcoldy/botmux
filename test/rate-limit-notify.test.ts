/**
 * 限流主动通知（daemon 侧 screen_update limited 边沿）。
 *
 * 背景：限流检测本身完备（Claude 结构化 error:"rate_limit"、Codex
 * codex_rate_limited、屏幕扫描三路都发 status:'limited' 的 screen_update），
 * 缺口在通知侧——limited 只走卡片 PATCH（无未读/无 @ 提醒），card-off 会话更是
 * 直接 break 零信号；working→limited 边沿还误调 finishTurnReactions 把 ✋ 翻成
 * ✅，让用户以为任务完成。本测试钉住修复约定：
 *   - working/其它→limited 边沿主动发一条新消息到原话题（scopedReply），
 *     正文 <at owner> + 限流原因 + 重试引导；owner 为空时不 @
 *   - 同一次限流（usageLimitStateKey 相同）只发一次；clearUsageLimitState
 *     复位后下一次限流会再发
 *   - card-off 会话也发（PATCH 无未读，新消息才有）
 *   - working→limited 不再误翻 ✋→✅（working→idle 正常完成仍翻，见 turn-reactions）
 *
 * Run: pnpm vitest run test/rate-limit-notify.test.ts
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  addReaction: vi.fn(),
  removeReaction: vi.fn(),
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('node-pty', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    addReaction: mocks.addReaction,
    removeReaction: mocks.removeReaction,
    updateMessage: mocks.updateMessage,
    deleteMessage: mocks.deleteMessage,
  };
});

import { registerBot } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { noteTurnReceived } from '../src/daemon.js';
import {
  initWorkerPool,
  __testOnly_setupWorkerHandlers,
  clearUsageLimitState,
  resetUsageLimitForNewTurn,
  restoreUsageLimitRuntimeState,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { structuredRateLimitState, usageLimitStateKey, type CliUsageLimitState } from '../src/utils/cli-usage-limit.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

const APP_CARD_OFF = 'ratelimit_cardoff_app';
const APP_CARD_ON = 'ratelimit_cardon_app';
const OWNER = 'ou_owner_1';

function makeDs(over: Partial<DaemonSession> = {}, app = APP_CARD_OFF): DaemonSession {
  // status:'active' 是 screen_update 处理器 ownsLifecycleMutation 守卫的要求；
  // workerPort 让 workerHasInitialized 通过（与 usage-limit-sticky-recovery 测试同型）。
  const session: any = {
    sessionId: 'sess-' + Math.random().toString(36).slice(2),
    chatId: 'oc_x',
    rootMessageId: 'om_root',
    status: 'active',
    ownerOpenId: OWNER,
  };
  const ds = { session, larkAppId: app, chatId: 'oc_x', scope: 'chat', ...over } as unknown as DaemonSession;
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  return ds;
}

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 4242;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function rateLimitState(over: Partial<CliUsageLimitState> = {}): CliUsageLimitState {
  return {
    limited: true,
    kind: 'rate',
    retryAtMs: Date.now() + 60_000,
    retryLabel: '5-10 min',
    retryReady: false,
    ...over,
  };
}

function setupPool(sessionReply: ReturnType<typeof vi.fn>): void {
  initWorkerPool({
    sessionReply,
    getSessionWorkingDir: () => '/repo',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  });
}

/** 取 sessionReply mock 调用里的文本消息（msgType==='text'）正文。 */
function textReplies(sessionReply: ReturnType<typeof vi.fn>): string[] {
  return sessionReply.mock.calls
    .filter(c => c[2] === 'text')
    .map(c => String(c[1]));
}

describe('rate-limit proactive notification', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-ratelimit-'));
    sessionStore.init(APP_CARD_OFF);
    registerBot({
      larkAppId: APP_CARD_OFF,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_o'],
      disableStreamingCard: true,
    });
    registerBot({
      larkAppId: APP_CARD_ON,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_o'],
    });
    mocks.addReaction.mockImplementation(async (_app: string, msgId: string) => `rid_${msgId}`);
    mocks.removeReaction.mockResolvedValue(undefined);
    mocks.updateMessage.mockResolvedValue('ok');
    mocks.deleteMessage.mockResolvedValue('ok');
  });

  it('working→limited 边沿主动发通知：正文 @ owner + 限流原因 + 重试引导', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: 'busy', status: 'working' });
    await flush();
    worker.emit('message', {
      type: 'screen_update',
      content: '429 Too Many Requests',
      status: 'limited',
      usageLimit: limit,
    });
    await flush();

    const texts = textReplies(sessionReply);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(`<at id=${OWNER}>`);
    expect(texts[0]).toContain('限流');
    expect(texts[0]).toContain('5-10 min');
    // latch 记录本次 episode 的 key
    expect(ds.rateLimitNotifiedKey).toBe(usageLimitStateKey(limit));
  });

  it('keeps the signed Codex App cooldown without a second owner notice', async () => {
    const reply = vi.fn(async () => 'om_reply');
    setupPool(reply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const usageLimit = rateLimitState({ source: 'codex-app-terminal' });
    worker.emit('message', { type: 'screen_update', status: 'limited', content: '', usageLimit });
    await flush();
    expect(ds.usageLimit).toMatchObject({ retryAtMs: usageLimit.retryAtMs, kind: 'rate' });
    expect(textReplies(reply)).toEqual([]);
  });

  it('turn-bound signed Codex App limit keeps cooldown but skips the legacy owner notice', async () => {
    // The production frame always carries the proven turn/attempt and a Lark
    // ledger sink. The user-facing template is delivered by that turn's
    // final_output; the screen edge must not emit the old proactive notice a
    // second time. This is the mutation seam for the source guard in
    // notifyQuotaLimitEpisode (removing the codex-app-terminal skip must red).
    const reply = vi.fn(async () => 'om_reply');
    setupPool(reply);
    const worker = makeFakeWorker();
    const turnId = 'om_codex_rate_turn';
    const ds = makeDs({ worker, workerPort: 9999, currentTurnId: turnId });
    (ds.session as any).codexAppDispatchLedger = [
      { dispatchId: 'dispatch-rate', turnId, state: 'prepared', content: 'check', deliverySink: 'lark' },
    ];
    __testOnly_setupWorkerHandlers(ds, worker);
    const usageLimit = rateLimitState({ source: 'codex-app-terminal' });
    worker.emit('message', {
      type: 'screen_update', content: '', status: 'limited', turnId,
      structuredNativeGatewayLimit: true, usageLimit,
    });
    await flush();
    expect(ds.usageLimit).toMatchObject({
      retryAtMs: usageLimit.retryAtMs, kind: 'rate', source: 'codex-app-terminal',
    });
    expect(textReplies(reply)).toEqual([]);
  });

  it('usage 类限额通知正文区分「使用限额」', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update',
      content: 'usage limit reached',
      status: 'limited',
      usageLimit: rateLimitState({ kind: 'usage', retryLabel: '10:40 PM' }),
    });
    await flush();

    const texts = textReplies(sessionReply);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('使用限额');
    expect(texts[0]).toContain('10:40 PM');
  });

  it('同 key 去重：连续 limited 帧只发一次通知', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();
    // 同一 episode 的重复帧（status 已 limited，key 相同）
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();

    expect(textReplies(sessionReply)).toHaveLength(1);
  });

  it('latch 独立兜底：status 被重投影为 working 后同一 key 再 limited 仍不重复通知', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();
    expect(textReplies(sessionReply)).toHaveLength(1);

    // 模拟不经过 clearUsageLimitState 的状态重投影（episode 未结束、key 未变）：
    // 边沿再次出现，但 latch 必须挡住重复通知。
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();

    expect(textReplies(sessionReply)).toHaveLength(1);
    expect(ds.rateLimitNotifiedKey).toBe(usageLimitStateKey(limit));
  });

  it('clearUsageLimitState 复位 latch 后，同一 key 再次 limited 会重新通知', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();
    expect(textReplies(sessionReply)).toHaveLength(1);

    // episode 结束（self-heal / turn 结束路径都会调 clearUsageLimitState）
    clearUsageLimitState(ds);
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.rateLimitNotifiedKey).toBeUndefined();

    // 生产中 clearUsageLimitState 伴随 status 离开 limited（working 帧 self-heal），
    // 这里显式重投影以模拟下一帧的边沿。
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();

    expect(textReplies(sessionReply)).toHaveLength(2);
  });

  it('self-heal 集成路径：limited→working（自愈清状态）→limited 重新通知', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();
    expect(textReplies(sessionReply)).toHaveLength(1);

    // CLI 恢复工作：working 帧无新鲜 usageLimit → resolveUsageAwareScreenStatus
    // 内部调 clearUsageLimitState 自愈（latch 一并复位）。
    worker.emit('message', { type: 'screen_update', content: 'working output continues', status: 'working' });
    await flush();
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.rateLimitNotifiedKey).toBeUndefined();

    // 再次命中限流（即使 key 与上次相同）→ 新 episode，重新通知。
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();
    expect(textReplies(sessionReply)).toHaveLength(2);
  });

  it('card-off 会话也收到通知（disableStreamingCard 不再吞掉 limited 信号）', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    // APP_CARD_OFF 注册了 disableStreamingCard:true
    const ds = makeDs({ worker, workerPort: 9999 }, APP_CARD_OFF);
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update',
      content: '429 Too Many Requests',
      status: 'limited',
      usageLimit: rateLimitState(),
    });
    await flush();

    expect(textReplies(sessionReply)).toHaveLength(1);
    expect(textReplies(sessionReply)[0]).toContain(`<at id=${OWNER}>`);
  });

  it('card-on 会话也发通知（PATCH 无未读，新消息才有）', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 }, APP_CARD_ON);
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update',
      content: '429 Too Many Requests',
      status: 'limited',
      usageLimit: rateLimitState(),
    });
    await flush();

    // 通知是独立的 text 新消息；卡片 POST 走 interactive，不计入。
    const texts = textReplies(sessionReply);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(`<at id=${OWNER}>`);
    const interactiveCalls = sessionReply.mock.calls.filter(c => c[2] === 'interactive');
    expect(interactiveCalls.length).toBeGreaterThan(0);
  });

  it.each(['screen_update', 'screenshot_uploaded'] as const)('patches the existing card when %s replaces an expired refusal', async firstFrame => {
    vi.useFakeTimers();
    setupPool(vi.fn(async () => 'om_reply'));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999, streamCardId: 'om_limit_card' }, APP_CARD_ON);
    __testOnly_setupWorkerHandlers(ds, worker);
    const first = rateLimitState({ kind: 'usage', source: 'antigravity-error-composer', relativeResetKey: 'usage:60000:first', retryLabel: '1m' });
    const emitLimit = async (usageLimit: CliUsageLimitState, type = 'screen_update') => {
      const evidence = type === 'screen_update' ? { content: 'usage limit' } : { imageKey: 'img_limit' };
      for (const listener of worker.listeners('message')) {
        await listener({ type, status: 'limited', usageLimit, ...evidence });
      }
      await vi.advanceTimersByTimeAsync(0);
    };
    await emitLimit(first);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ds.usageLimit?.retryReady).toBe(true);
    const second = rateLimitState({ ...first, retryAtMs: Date.now() + 3_600_000, relativeResetKey: 'usage:3600000:second', retryLabel: '1h' });
    const patchCount = mocks.updateMessage.mock.calls.length;
    await emitLimit(second, firstFrame);
    await emitLimit(second);

    expect(mocks.updateMessage.mock.calls).toHaveLength(patchCount + 1);
    const patch = mocks.updateMessage.mock.calls.at(-1);
    expect(patch?.slice(0, 2)).toEqual([APP_CARD_ON, 'om_limit_card']);
    expect(patch?.[2]).toContain('1h');
    expect(patch?.[2]).not.toContain('retry_last_task');
  });

  it('旧限流已过重试时间：之后的新轮次带着同一条旧状态上报，不再提示（#4501）', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const emit = async (msg: Record<string, unknown>) => {
      for (const listener of worker.listeners('message')) await listener(msg);
      await vi.advanceTimersByTimeAsync(0);
    };

    // 轮次 A 真碰到一次限流：提示一次。
    const stale = rateLimitState();
    await emit({ type: 'screen_update', content: 'busy', status: 'working', turnId: 'turn-a' });
    await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'turn-a' });
    expect(textReplies(sessionReply)).toHaveLength(1);

    // 过了重试时间，记录翻成 retryReady。
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ds.usageLimit?.retryReady).toBe(true);

    // 之后的新轮次里 worker 仍上报同一条旧限流状态（retryAtMs 没变）。
    await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'turn-b' });
    await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'turn-c' });
    expect(textReplies(sessionReply)).toHaveLength(1);
  });

  it('旧限流过期后，新轮次真的再次限流（新的重试时间）仍然提示', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const emit = async (msg: Record<string, unknown>) => {
      for (const listener of worker.listeners('message')) await listener(msg);
      await vi.advanceTimersByTimeAsync(0);
    };

    await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'turn-a' });
    expect(textReplies(sessionReply)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ds.usageLimit?.retryReady).toBe(true);

    const fresh = rateLimitState({ retryAtMs: Date.now() + 300_000 });
    await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: fresh, turnId: 'turn-b' });
    expect(textReplies(sessionReply)).toHaveLength(2);
  });

  describe('正常结束的轮次清掉限流记录（含静默收尾，#4501）', () => {
    const setup = () => {
      vi.useFakeTimers();
      const sessionReply = vi.fn(async () => 'om_reply');
      setupPool(sessionReply);
      const worker = makeFakeWorker();
      const ds = makeDs({ worker, workerPort: 9999 });
      __testOnly_setupWorkerHandlers(ds, worker);
      const emit = async (msg: Record<string, unknown>) => {
        for (const listener of worker.listeners('message')) await listener(msg);
        await vi.advanceTimersByTimeAsync(0);
      };
      // 轮次被 worker 接下（IM、定时注入都走这条）。
      const commit = (turnId: string) => emit({ type: 'turn_input_committed', turnId });
      const terminal = (turnId: string, extra: Record<string, unknown> = {}) => emit({
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId,
        status: 'completed',
        ...extra,
      });
      return { sessionReply, ds, emit, commit, terminal };
    };

    it('限流已过重试时间，之后接下的一轮以 BOTMUX_NOTHING_TO_SEND 静默收尾，清掉记录；再上报同一条旧状态也不提示、不写回', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      const stale = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'turn-a' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(ds.usageLimit?.retryReady).toBe(true);

      await commit('turn-b');
      await terminal('turn-b', { outputDisposition: 'nothing_to_send' });
      expect(ds.usageLimit).toBeUndefined();
      expect(ds.session.usageLimit).toBeUndefined();
      expect(ds.lastScreenStatus).not.toBe('limited');

      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'turn-b' });
      expect(textReplies(sessionReply)).toHaveLength(1);
      expect(ds.usageLimit).toBeUndefined();
      expect(ds.lastScreenStatus).not.toBe('limited');
    });

    it('记下限流的那一轮自己正常结束（CLI 内部重试成功），即使还没到重试时间也清掉', async () => {
      const { ds, emit, terminal } = setup();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'turn-a' });
      expect(ds.usageLimit?.retryReady).toBe(false);

      await terminal('turn-a');
      expect(ds.usageLimit).toBeUndefined();
      expect(ds.lastScreenStatus).not.toBe('limited');
    });

    it('较早轮次迟到的完成信号不清掉新一轮还没到期的限流', async () => {
      const { ds, emit, terminal } = setup();
      const live = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: live, turnId: 'turn-b' });

      await terminal('turn-a');
      expect(ds.usageLimit).toEqual(expect.objectContaining({ retryAtMs: live.retryAtMs, retryReady: false }));
      expect(ds.lastScreenStatus).toBe('limited');
    });

    it('迟到的旧轮次 completed 不误清新一轮刚触发的带钟点限流（22:30 resets 10pm 天然已过期）', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      const now = new Date(2026, 11, 4, 22, 30);
      vi.setSystemTime(now);
      await commit('turn-a');
      await vi.advanceTimersByTimeAsync(1_000);
      const limit = structuredRateLimitState("You've hit your session limit · resets 10pm", new Date(Date.now()));
      expect(limit.retryReady).toBe(true);
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: limit, turnId: 'turn-b' });
      expect(textReplies(sessionReply)).toHaveLength(1);

      await terminal('turn-a');
      expect(ds.usageLimit).toEqual(expect.objectContaining({ retryAtMs: limit.retryAtMs }));
      expect(ds.lastScreenStatus).toBe('limited');
      expect(ds.usageLimitClearedReplayKey).toBeUndefined();
    });

    it.each([
      ['rate', '5-10 min'],
      ['rate', '10:40 PM'],
      ['usage', '10:40 PM'],
    ] as const)('%s / %s：过期后接下的一轮 completed 清掉记录，worker 再重放旧限流也只提示最初那一次', async (kind, retryLabel) => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      const old = rateLimitState({ kind, retryLabel });
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: old, turnId: 'turn-a' });
      expect(textReplies(sessionReply)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(ds.usageLimit?.retryReady).toBe(true);

      await commit('turn-b');
      await terminal('turn-b');
      expect(ds.usageLimit).toBeUndefined();
      expect(ds.rateLimitNotifiedKey).toBeUndefined();
      expect(ds.lastScreenStatus).not.toBe('limited');

      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: old, turnId: 'turn-b' });
      expect(textReplies(sessionReply)).toHaveLength(1);
    });

    it('「resets 10pm」在 22:30 收到（钟点已过、解析为 retryReady）仍是新限流，照常提示', async () => {
      const { sessionReply, ds, emit } = setup();
      const now = new Date(2026, 11, 4, 22, 30);
      vi.setSystemTime(now);
      const limit = structuredRateLimitState("You've hit your session limit · resets 10pm", now);
      expect(limit.retryReady).toBe(true);
      expect(limit.retryLabel).not.toBe('5-10 min');

      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: limit, turnId: 'turn-a' });
      expect(textReplies(sessionReply)).toHaveLength(1);
      expect(ds.lastScreenStatus).toBe('limited');
    });

    it('清掉带钟点的限流后，定时任务注入新一轮再撞同一条限流，仍然提示', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      const old = rateLimitState({ kind: 'usage', retryLabel: '10:40 PM' });
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: old, turnId: 'turn-a' });
      await vi.advanceTimersByTimeAsync(120_000);
      await commit('turn-b');
      await terminal('turn-b');
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(old));

      // 定时任务注入已在跑的会话：不走 resetUsageLimitForNewTurn，只有 worker 接下的回执。
      await commit('schedule:task1:run1');
      expect(ds.usageLimitClearedReplayKey).toBeUndefined();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: old, turnId: 'schedule:task1:run1' });
      expect(textReplies(sessionReply)).toHaveLength(2);
    });

    it('开新一轮（resetUsageLimitForNewTurn）也结束重放窗口', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      const old = rateLimitState({ kind: 'usage', retryLabel: '10:40 PM' });
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: old, turnId: 'turn-a' });
      await vi.advanceTimersByTimeAsync(120_000);
      await commit('turn-b');
      await terminal('turn-b');

      resetUsageLimitForNewTurn(ds);
      expect(ds.usageLimitClearedReplayKey).toBeUndefined();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: old, turnId: 'turn-c' });
      expect(textReplies(sessionReply)).toHaveLength(2);
    });

    it('限流之后在终端直接输入、且终态绑定同一提交的 local-* 轮次正常结束，也清掉记录', async () => {
      const { ds, emit, terminal } = setup();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'turn-a' });
      await vi.advanceTimersByTimeAsync(1_000);
      await emit({ type: 'direct_submit_started', directSubmitId: 'submit-local-1' });
      await terminal('local-1', { directSubmitId: 'submit-local-1' });
      expect(ds.usageLimit).toBeUndefined();
      expect(ds.lastScreenStatus).not.toBe('limited');
    });

    it('限流之前就提交的 local-* 轮次迟到结束，不清记录', async () => {
      const { ds, emit, terminal } = setup();
      await emit({ type: 'direct_submit_started', directSubmitId: 'submit-local-before' });
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'turn-a' });
      await terminal('local-1', { directSubmitId: 'submit-local-before' });
      expect(ds.usageLimit).toBeDefined();
      expect(ds.lastScreenStatus).toBe('limited');
    });

    it('同一轮次更早一次投递迟到的 completed 不清（即使那次投递是在限流之后接下的）', async () => {
      const { ds, emit, terminal } = setup();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'turn-x' });
      await vi.advanceTimersByTimeAsync(1_000);
      await emit({ type: 'turn_input_committed', turnId: 'turn-a', dispatchAttempt: 1 });
      await emit({ type: 'turn_input_committed', turnId: 'turn-a', dispatchAttempt: 2 });
      ds.turnDispatchAttemptHighWater = { turnId: 'turn-a', dispatchAttempt: 2 };

      await terminal('turn-a', { dispatchAttempt: 1 });
      expect(ds.usageLimit).toBeDefined();
      expect(ds.lastScreenStatus).toBe('limited');
    });

    it('同轮判定要求投递次数一致：记下限流的是第 2 次投递，第 3 次投递的 completed 不按同轮清', async () => {
      const { ds, emit, terminal } = setup();
      await emit({
        type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(),
        turnId: 'turn-a', dispatchAttempt: 2,
      });
      await terminal('turn-a', { dispatchAttempt: 3 });
      expect(ds.usageLimit).toBeDefined();
      expect(ds.lastScreenStatus).toBe('limited');

      await terminal('turn-a', { dispatchAttempt: 2 });
      expect(ds.usageLimit).toBeUndefined();
    });

    it('Antigravity 原生限额：限流之后接下的其他轮次 completed 不清，只认它自己那一轮', async () => {
      const { ds, emit, commit, terminal } = setup();
      const nativeLimit = rateLimitState({
        kind: 'usage', retryLabel: '1h', source: 'antigravity-native-log', nativeEpisodeKey: 'log:episode-1',
      });
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: nativeLimit, turnId: 'turn-a' });
      expect(ds.usageLimit).toBeDefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await commit('turn-b');
      await terminal('turn-b');
      expect(ds.usageLimit).toBeDefined();

      await emit({ type: 'direct_submit_started' });
      await terminal('local-1');
      expect(ds.usageLimit).toBeDefined();

      await terminal('turn-a');
      expect(ds.usageLimit).toBeUndefined();
    });

    it('Antigravity 换号进行中时 completed 不清限流', async () => {
      const { ds, emit, commit, terminal } = setup();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'turn-a' });
      await vi.advanceTimersByTimeAsync(120_000);
      ds.antigravityRotation = { inFlightToken: 'tok' } as any;

      await commit('turn-b');
      await terminal('turn-b');
      expect(ds.usageLimit?.retryReady).toBe(true);
      expect(ds.lastScreenStatus).toBe('limited');
    });

    it.each([undefined, 1])('旧轮重复 Re-ACK（attempt=%s）不刷新首次接受锚点，其迟到完成也不清新限流', async dispatchAttempt => {
      const { ds, emit, terminal } = setup();
      const commitOld = () => emit({ type: 'turn_input_committed', turnId: 'om_old',
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) });
      await commitOld();
      const key = `om_old\0${dispatchAttempt ?? ''}`;
      const first = ds.acceptedInputTurns?.get(key);
      await vi.advanceTimersByTimeAsync(1_000);
      const live = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: live, turnId: 'om_new' });
      await vi.advanceTimersByTimeAsync(1_000);

      await commitOld();
      const duplicate = ds.acceptedInputTurns?.get(key);
      expect(duplicate?.at).toBe(first?.at);
      expect(duplicate?.order).toBe(first?.order);
      await terminal('om_old', dispatchAttempt !== undefined ? { dispatchAttempt } : {});
      expect(ds.usageLimit).toEqual(expect.objectContaining({ retryAtMs: live.retryAtMs }));
      expect(ds.session.usageLimit).toEqual(expect.objectContaining({ retryAtMs: live.retryAtMs }));
      expect(ds.usageLimitClearedReplayKey).toBeUndefined();
    });

    it('旧 open 轮的重复 Re-ACK 不解除清后重放窗口', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      await commit('om_old');
      const stale = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'om_limited' });
      expect(textReplies(sessionReply)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await commit('om_recovered');
      await terminal('om_recovered');
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(stale));

      await commit('om_old');
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(stale));
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'om_limited' });
      expect(textReplies(sessionReply)).toHaveLength(1);
      expect(ds.usageLimit).toBeUndefined();
    });

    it('同轮 attempt 升级保留首次接受锚点，也不解除重放窗口', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      await commit('om_old');
      const first = ds.acceptedInputTurns?.get('om_old\0');
      const stale = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'om_limited' });
      await vi.advanceTimersByTimeAsync(1_000);
      await commit('om_recovered');
      await terminal('om_recovered');
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(stale));

      await emit({ type: 'turn_input_committed', turnId: 'om_old', dispatchAttempt: 2 });
      const upgraded = ds.acceptedInputTurns?.get(`om_old\0${2}`);
      expect(upgraded?.at).toBe(first?.at);
      expect(upgraded?.order).toBe(first?.order);
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(stale));
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'om_limited' });
      expect(textReplies(sessionReply)).toHaveLength(1);
    });

    it('重复 ID 的 direct submit 不解除清后重放窗口', async () => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      await emit({ type: 'direct_submit_started', directSubmitId: 'submit-before-recovery' });
      const stale = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'om_limited' });
      await vi.advanceTimersByTimeAsync(1_000);
      await commit('om_recovered');
      await terminal('om_recovered');
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(stale));

      await emit({ type: 'direct_submit_started', directSubmitId: 'submit-before-recovery' });
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(stale));
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: stale, turnId: 'om_limited' });
      expect(textReplies(sessionReply)).toHaveLength(1);
    });

    it.each([
      { name: 'legacy no-ID hook', event: { type: 'direct_submit_started' } },
      { name: 'native wake', event: { type: 'direct_submit_started', directSubmitId: 'native-wake:request-1' } },
    ])('$name 是新工作，解除重放窗口后同键新 refusal 仍提示', async ({ event }) => {
      const { sessionReply, ds, emit, commit, terminal } = setup();
      const fresh = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: fresh, turnId: 'om_limited' });
      await vi.advanceTimersByTimeAsync(1_000);
      await commit('om_recovered');
      await terminal('om_recovered');
      expect(ds.usageLimitClearedReplayKey).toBe(usageLimitStateKey(fresh));

      await emit(event);
      expect(ds.usageLimitClearedReplayKey).toBeUndefined();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: fresh, turnId: 'om_new_refusal' });
      expect(textReplies(sessionReply)).toHaveLength(2);
      expect(ds.usageLimit).toEqual(expect.objectContaining({ retryAtMs: fresh.retryAtMs }));
    });

    it('Antigravity native 同状态重报不移动来源轮，后续轮完成仍不能清', async () => {
      registerBot({ larkAppId: APP_CARD_OFF, larkAppSecret: 's', cliId: 'antigravity', allowedUsers: ['ou_o'], disableStreamingCard: true });
      const { ds, emit, commit, terminal } = setup();
      const nativeLimit = rateLimitState({
        kind: 'usage', retryLabel: '1h', source: 'antigravity-native-log', nativeEpisodeKey: 'log:native-origin',
      });
      await commit('om_native_a');
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: nativeLimit, turnId: 'om_native_a' });
      await commit('om_native_b');
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: nativeLimit, turnId: 'om_native_b' });
      await terminal('om_native_b');
      expect(ds.usageLimit).toEqual(expect.objectContaining({ nativeEpisodeKey: 'log:native-origin' }));
      await terminal('om_native_a');
      expect(ds.usageLimit).toBeUndefined();
    });

    it('daemon 恢复时不把 last input 猜成 native 来源轮', async () => {
      const { ds, commit, terminal } = setup();
      const nativeLimit = rateLimitState({
        kind: 'usage', retryLabel: '1h', source: 'antigravity-native-log', nativeEpisodeKey: 'log:native-restored',
      });
      ds.usageLimit = nativeLimit;
      ds.session.usageLimit = nativeLimit;
      ds.lastCliInputTurnId = 'om_native_after_restart';
      restoreUsageLimitRuntimeState(ds);
      await commit('om_native_after_restart');
      await terminal('om_native_after_restart');
      expect(ds.usageLimit).toEqual(expect.objectContaining({ nativeEpisodeKey: 'log:native-restored' }));
    });

    it('来源 scope 有显式 attempt 时，无 attempt 的兼容终态不通配清理', async () => {
      const { ds, emit, terminal } = setup();
      ds.turnDispatchAttemptHighWater = { turnId: 'om_retry', dispatchAttempt: 2 };
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(),
        turnId: 'om_retry', dispatchAttempt: 2 });
      await terminal('om_retry');
      expect(ds.usageLimit).toBeDefined();
      await terminal('om_retry', { dispatchAttempt: 2 });
      expect(ds.usageLimit).toBeUndefined();
    });

    it('local 终态只认自己绑定的提交，不能借用后续 local 提交的顺序', async () => {
      const { ds, emit, terminal } = setup();
      await emit({ type: 'direct_submit_started', directSubmitId: 'submit-local-1' });
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'om_limited' });
      await vi.advanceTimersByTimeAsync(1_000);
      await emit({ type: 'direct_submit_started', directSubmitId: 'submit-local-2' });
      await terminal('local-1', { directSubmitId: 'submit-local-1' });
      expect(ds.usageLimit).toBeDefined();
      await terminal('local-2', { directSubmitId: 'submit-local-2' });
      expect(ds.usageLimit).toBeUndefined();
    });

    it('没有提交绑定的 legacy local 终态不做跨轮恢复猜测', async () => {
      const { ds, emit, terminal } = setup();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'om_limited' });
      await emit({ type: 'direct_submit_started' });
      await terminal('local-legacy');
      expect(ds.usageLimit).toBeDefined();
    });

    it('同毫秒内按事件顺序识别限流后的恢复轮', async () => {
      const { ds, emit, commit, terminal } = setup();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: rateLimitState(), turnId: 'om_limited' });
      await commit('om_same_ms_recovery');
      await terminal('om_same_ms_recovery');
      expect(ds.usageLimit).toBeUndefined();
    });

    it('restore 后从恢复点起算顺序，同毫秒新静默轮仍能清理', async () => {
      const { ds, commit, terminal } = setup();
      const restoredLimit = rateLimitState();
      ds.usageLimit = restoredLimit;
      ds.session.usageLimit = restoredLimit;
      ds.lastCliInputTurnId = 'om_before_restore';
      restoreUsageLimitRuntimeState(ds);
      await commit('om_after_restore');
      await terminal('om_after_restore');
      expect(ds.usageLimit).toBeUndefined();
    });

    it('同毫秒内先接受的旧轮仍不能被当成限流后的恢复轮', async () => {
      const { ds, emit, commit, terminal } = setup();
      await commit('om_same_ms_old');
      const live = rateLimitState();
      await emit({ type: 'screen_update', content: '', status: 'limited', usageLimit: live, turnId: 'om_limited' });
      await terminal('om_same_ms_old');
      expect(ds.usageLimit).toEqual(expect.objectContaining({ retryAtMs: live.retryAtMs }));
    });
  });

  it('owner 为空时不 @，直接发正文', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    ds.session.ownerOpenId = undefined;
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update',
      content: '429 Too Many Requests',
      status: 'limited',
      usageLimit: rateLimitState(),
    });
    await flush();

    const texts = textReplies(sessionReply);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toContain('<at');
    expect(texts[0]).toContain('限流');
  });

  it('working→limited 不再误翻 ✋→✅（限流是阻塞，不是任务完成）', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a');
    mocks.addReaction.mockClear();
    mocks.removeReaction.mockClear();

    worker.emit('message', { type: 'screen_update', content: 'busy', status: 'working' });
    await flush();
    worker.emit('message', {
      type: 'screen_update',
      content: '429 Too Many Requests',
      status: 'limited',
      usageLimit: rateLimitState(),
    });
    await flush();

    expect(mocks.removeReaction).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP_CARD_OFF, 'om_a', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
  });

  it('回归：working→idle 正常完成仍翻 ✋→✅（limited 修复不影响 idle 路径）', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a');
    mocks.addReaction.mockClear();
    mocks.removeReaction.mockClear();

    worker.emit('message', { type: 'screen_update', content: 'busy', status: 'working' });
    await flush();
    worker.emit('message', { type: 'screen_update', content: 'done', status: 'idle' });
    await flush();

    expect(mocks.removeReaction).toHaveBeenCalledWith(APP_CARD_OFF, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP_CARD_OFF, 'om_a', 'DONE');
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('回归：重启静默窗口内的「假边沿」不发限流通知、不写 latch（CLI 在 daemon 宕机期间被限流）', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupPool(sessionReply);
    const worker = makeFakeWorker();
    // 模拟 tmux/adopt restore：usageLimit 未持久化 → lastScreenStatus 留空，
    // 首个 limited 帧是 empty→limited 的假边沿；此时仍处重启静默窗口。
    const ds = makeDs({ worker, workerPort: 9999, suppressRecoveryCard: true });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();

    // 不发通知（owner 已收到重启恢复 DM 摘要），也不写 latch。
    expect(textReplies(sessionReply)).toHaveLength(0);
    expect(ds.rateLimitNotifiedKey).toBeUndefined();

    // 首个真人 turn 清掉静默窗口后，真正的 limited 边沿仍能正常通知——
    // 闸门挂在 suppressRecoveryCard 上，不是永久静音。
    ds.suppressRecoveryCard = false;
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit });
    await flush();

    const texts = textReplies(sessionReply);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(`<at id=${OWNER}>`);
    expect(ds.rateLimitNotifiedKey).toBe(usageLimitStateKey(limit));
  });
});
