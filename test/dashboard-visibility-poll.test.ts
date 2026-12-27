import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isDocumentHidden,
  startVisibilityAwarePolling,
  useVisibilityAwareInterval,
  type PollTimerHandle,
  type VisibilityDocumentLike,
} from '../src/dashboard/web/visibility-poll.js';
import { DocCommentFailures } from '../src/dashboard/web/doc-comment-failures.js';
import { useFeedGroups, type FeedGroupsState } from '../src/dashboard/web/feed-groups.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeClock {
  now: () => number;
  setInterval: (fn: () => void, ms: number) => PollTimerHandle;
  clearInterval: (id: PollTimerHandle) => void;
  advance: (ms: number) => void;
  activeTimerCount: () => number;
  setIntervalCalls: () => number;
  clearIntervalCalls: () => number;
}

function createFakeClock(startMs = 1_000): FakeClock {
  let currentTime = startMs;
  let nextId = 1;
  let setCount = 0;
  let clearCount = 0;
  const timers = new Map<number, { fn: () => void; intervalMs: number; nextRunAt: number }>();

  return {
    now: () => currentTime,
    setInterval(fn: () => void, ms: number) {
      setCount += 1;
      const id = nextId++;
      timers.set(id, { fn, intervalMs: ms, nextRunAt: currentTime + ms });
      return id;
    },
    clearInterval(id: PollTimerHandle) {
      clearCount += 1;
      timers.delete(Number(id));
    },
    advance(ms: number) {
      const targetTime = currentTime + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.nextRunAt <= targetTime && entry.nextRunAt < earliestAt) {
            earliestAt = entry.nextRunAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        if (!entry) continue;
        currentTime = entry.nextRunAt;
        entry.nextRunAt += entry.intervalMs;
        entry.fn();
      }
      currentTime = targetTime;
    },
    activeTimerCount: () => timers.size,
    setIntervalCalls: () => setCount,
    clearIntervalCalls: () => clearCount,
  };
}

interface FakeDocument extends VisibilityDocumentLike {
  visibilityState: 'visible' | 'hidden';
  hidden: boolean;
  setVisibility: (state: 'visible' | 'hidden') => void;
  listenerCount: () => number;
}

function createFakeDocument(initial: 'visible' | 'hidden' = 'visible'): FakeDocument {
  const listeners = new Set<() => void>();
  const doc: FakeDocument = {
    visibilityState: initial,
    hidden: initial === 'hidden',
    addEventListener(type, listener) {
      if (type === 'visibilitychange') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange') listeners.delete(listener);
    },
    setVisibility(state) {
      doc.visibilityState = state;
      doc.hidden = state === 'hidden';
      for (const listener of [...listeners]) {
        listener();
      }
    },
    listenerCount: () => listeners.size,
  };
  return doc;
}

describe('startVisibilityAwarePolling', () => {
  it('visible 态按周期正常触发回调', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    const cb = vi.fn();

    const stop = startVisibilityAwarePolling(cb, 5_000, {
      doc,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    expect(cb).toHaveBeenCalledTimes(0);
    expect(clock.activeTimerCount()).toBe(1);

    clock.advance(5_000);
    expect(cb).toHaveBeenCalledTimes(1);

    clock.advance(10_000);
    expect(cb).toHaveBeenCalledTimes(3);

    stop();
    expect(clock.activeTimerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);
  });

  it('切入 hidden 后立即清除定时器，推进多个周期 0 次调用', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    const cb = vi.fn();

    const stop = startVisibilityAwarePolling(cb, 4_000, {
      doc,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    clock.advance(4_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(clock.activeTimerCount()).toBe(1);

    doc.setVisibility('hidden');
    expect(clock.activeTimerCount()).toBe(0);

    clock.advance(40_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(clock.activeTimerCount()).toBe(0);

    stop();
  });

  it('切回 visible 时立即补拉一次并恢复周期轮询', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    const cb = vi.fn();

    const stop = startVisibilityAwarePolling(cb, 5_000, {
      doc,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    clock.advance(5_000);
    expect(cb).toHaveBeenCalledTimes(1);

    doc.setVisibility('hidden');
    clock.advance(15_000);
    expect(cb).toHaveBeenCalledTimes(1);

    doc.setVisibility('visible');
    expect(cb).toHaveBeenCalledTimes(2);
    expect(clock.activeTimerCount()).toBe(1);

    // 切回前台后重新计时，未满一个周期不重复触发，满周期后正常触发
    clock.advance(4_999);
    expect(cb).toHaveBeenCalledTimes(2);
    clock.advance(1);
    expect(cb).toHaveBeenCalledTimes(3);

    stop();
  });

  it('支持 minResumeGapMs 阈值与 refreshOnVisible: false', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    const cbGap = vi.fn();

    const stopGap = startVisibilityAwarePolling(cbGap, 5_000, {
      doc,
      minResumeGapMs: 3_000,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    clock.advance(5_000);
    expect(cbGap).toHaveBeenCalledTimes(1);

    // 仅过 1 秒就切回：未达 minResumeGapMs，不补拉，但恢复定时器
    doc.setVisibility('hidden');
    clock.advance(1_000);
    doc.setVisibility('visible');
    expect(cbGap).toHaveBeenCalledTimes(1);
    expect(clock.activeTimerCount()).toBe(1);

    // 过了 4 秒再切回：已超过 minResumeGapMs，立即补拉
    doc.setVisibility('hidden');
    clock.advance(4_000);
    doc.setVisibility('visible');
    expect(cbGap).toHaveBeenCalledTimes(2);
    stopGap();

    // refreshOnVisible: false 时切回前台不补拉，只重启定时器
    const cbNoRefresh = vi.fn();
    const stopNoRefresh = startVisibilityAwarePolling(cbNoRefresh, 5_000, {
      doc,
      refreshOnVisible: false,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });
    doc.setVisibility('hidden');
    clock.advance(10_000);
    doc.setVisibility('visible');
    expect(cbNoRefresh).toHaveBeenCalledTimes(0);
    clock.advance(5_000);
    expect(cbNoRefresh).toHaveBeenCalledTimes(1);
    stopNoRefresh();
  });

  it('初始即为 hidden 时不启动定时器，直到首次变 visible 才拉取并启动轮询', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('hidden');
    const cb = vi.fn();

    const stop = startVisibilityAwarePolling(cb, 3_000, {
      doc,
      immediate: true,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    expect(cb).toHaveBeenCalledTimes(0);
    expect(clock.activeTimerCount()).toBe(0);
    expect(clock.setIntervalCalls()).toBe(0);

    clock.advance(15_000);
    expect(cb).toHaveBeenCalledTimes(0);
    expect(clock.setIntervalCalls()).toBe(0);

    doc.setVisibility('visible');
    expect(cb).toHaveBeenCalledTimes(1);
    expect(clock.activeTimerCount()).toBe(1);

    clock.advance(3_000);
    expect(cb).toHaveBeenCalledTimes(2);

    stop();
  });

  it('异步回调 in-flight 时阻止定时器 tick 与 visibilitychange 并发重入，settle 后恢复', async () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    let calls = 0;

    const cb = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>(resolve => { resolveFirst = resolve; });
      }
      if (calls === 2) {
        return new Promise<void>((_, reject) => { rejectSecond = reject; });
      }
      return Promise.resolve();
    });

    const stop = startVisibilityAwarePolling(cb, 2_000, {
      doc,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    // 第 1 次触发后挂起
    clock.advance(2_000);
    expect(cb).toHaveBeenCalledTimes(1);

    // 未 resolve 前推进多个周期 + 切后台再切回前台，均不叠加并发调用
    clock.advance(6_000);
    expect(cb).toHaveBeenCalledTimes(1);
    doc.setVisibility('hidden');
    clock.advance(5_000);
    doc.setVisibility('visible');
    expect(cb).toHaveBeenCalledTimes(1);

    // 第 1 次 resolve 后，下个周期恢复调用
    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();

    clock.advance(2_000);
    expect(cb).toHaveBeenCalledTimes(2);

    // 第 2 次 reject 后也不死锁，后续周期仍可恢复
    rejectSecond(new Error('network blip'));
    await Promise.resolve();
    await Promise.resolve();

    clock.advance(2_000);
    expect(cb).toHaveBeenCalledTimes(3);

    stop();
  });

  it('文档不派发 visibilitychange 时，轮询回调发现 hidden 也会停止定时器', () => {
    const clock = createFakeClock();
    const doc = { visibilityState: 'visible', hidden: false } as VisibilityDocumentLike;
    const cb = vi.fn();

    const stop = startVisibilityAwarePolling(cb, 1_000, {
      doc,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    Object.assign(doc, { visibilityState: 'hidden', hidden: true });
    clock.advance(1_000);
    expect(cb).toHaveBeenCalledTimes(0);
    expect(clock.activeTimerCount()).toBe(0);

    stop();
  });

  it('回调同步抛错后释放 in-flight 标记，后续周期仍可执行', () => {
    const clock = createFakeClock();
    let calls = 0;
    const cb = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error('sync boom');
    });

    const stop = startVisibilityAwarePolling(cb, 1_000, {
      doc: null,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    clock.advance(1_000);
    expect(cb).toHaveBeenCalledTimes(1);
    clock.advance(1_000);
    expect(cb).toHaveBeenCalledTimes(2);

    stop();
  });

  it('stop() 卸载监听器与定时器后切回 visible 不再触发，且支持在回调内部调用 stop()', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    const cb = vi.fn();

    const stop = startVisibilityAwarePolling(cb, 2_000, {
      doc,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    expect(doc.listenerCount()).toBe(1);
    stop();
    stop(); // 幂等
    expect(doc.listenerCount()).toBe(0);
    expect(clock.activeTimerCount()).toBe(0);

    doc.setVisibility('hidden');
    doc.setVisibility('visible');
    clock.advance(10_000);
    expect(cb).toHaveBeenCalledTimes(0);

    // 回调内部同步调用 stop()（如 404 停止轮询）不会泄漏定时器或监听器
    let selfCalls = 0;
    startVisibilityAwarePolling((stopSelf) => {
      selfCalls += 1;
      stopSelf();
    }, 2_000, {
      doc,
      immediate: true,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });
    expect(selfCalls).toBe(1);
    expect(clock.activeTimerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);
    clock.advance(10_000);
    expect(selfCalls).toBe(1);
  });

  it('SSR（无 document）环境与仅暴露 hidden 属性的文档对象均安全运行', () => {
    const clock = createFakeClock();
    const cb = vi.fn();

    expect(isDocumentHidden(null)).toBe(false);
    expect(isDocumentHidden({ hidden: true })).toBe(true);
    expect(isDocumentHidden({ hidden: false })).toBe(false);
    expect(isDocumentHidden({ visibilityState: 'hidden', hidden: false })).toBe(true);

    const stopSsr = startVisibilityAwarePolling(cb, 1_000, {
      doc: null,
      immediate: true,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });
    expect(cb).toHaveBeenCalledTimes(1);
    clock.advance(2_000);
    expect(cb).toHaveBeenCalledTimes(3);
    stopSsr();
    expect(clock.activeTimerCount()).toBe(0);

    // 非法/非正间隔安全空操作
    const badCb = vi.fn();
    const stopZero = startVisibilityAwarePolling(badCb, 0, {
      doc: null,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    });
    const stopNaN = startVisibilityAwarePolling(badCb, Number.NaN, {
      doc: null,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    });
    clock.advance(5_000);
    expect(badCb).toHaveBeenCalledTimes(0);
    stopZero();
    stopNaN();
  });
});

describe('useVisibilityAwareInterval', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(() => {
    if (renderer) {
      act(() => { renderer!.unmount(); });
      renderer = undefined;
    }
  });

  it('支持 intervalMs === null 暂停、动态切换间隔，且回调闭包更新不重建定时器', () => {
    const clock = createFakeClock();
    const doc = createFakeDocument('visible');
    const seen: string[] = [];

    function Harness(props: { intervalMs: number | null; label: string }) {
      useVisibilityAwareInterval(
        () => { seen.push(props.label); },
        props.intervalMs,
        {
          doc,
          setInterval: clock.setInterval,
          clearInterval: clock.clearInterval,
          now: clock.now,
        },
      );
      return null;
    }

    // 初始 null：暂停状态，不注册定时器
    act(() => { renderer = TestRenderer.create(React.createElement(Harness, { intervalMs: null, label: 'v0' })); });
    expect(clock.activeTimerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);
    clock.advance(10_000);
    expect(seen).toEqual([]);

    // 开启 2000ms 轮询
    act(() => { renderer!.update(React.createElement(Harness, { intervalMs: 2_000, label: 'v1' })); });
    expect(clock.activeTimerCount()).toBe(1);
    const createdAfterEnable = clock.setIntervalCalls();

    clock.advance(2_000);
    expect(seen).toEqual(['v1']);

    // 更新闭包依赖（label 变化），不重建定时器且下次 tick 使用最新闭包
    act(() => { renderer!.update(React.createElement(Harness, { intervalMs: 2_000, label: 'v2' })); });
    expect(clock.setIntervalCalls()).toBe(createdAfterEnable);
    clock.advance(2_000);
    expect(seen).toEqual(['v1', 'v2']);

    // 动态调整间隔到 5000ms
    act(() => { renderer!.update(React.createElement(Harness, { intervalMs: 5_000, label: 'v3' })); });
    expect(clock.activeTimerCount()).toBe(1);
    clock.advance(4_000);
    expect(seen).toEqual(['v1', 'v2']);
    clock.advance(1_000);
    expect(seen).toEqual(['v1', 'v2', 'v3']);

    // 切回 null 暂停
    act(() => { renderer!.update(React.createElement(Harness, { intervalMs: null, label: 'v4' })); });
    expect(clock.activeTimerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);
    clock.advance(10_000);
    expect(seen).toEqual(['v1', 'v2', 'v3']);
  });
});

describe('Dashboard 页面可见性感知轮询集成行为', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    ui.authed = true;
  });

  afterEach(async () => {
    if (renderer) {
      await act(async () => { renderer!.unmount(); });
      renderer = undefined;
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    ui.authed = true;
  });

  it('DocCommentFailures 在后台标签页暂停 60s 轮询，切回前台后立即补拉', async () => {
    const doc = createFakeDocument('visible');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', {
      setInterval: (fn: () => void, ms: number) => globalThis.setInterval(fn, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => url === '/api/bots' ? { bots: [] } : { watches: [] },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => { renderer = TestRenderer.create(React.createElement(DocCommentFailures)); });
    const afterMount = fetchMock.mock.calls.length;
    expect(afterMount).toBeGreaterThan(0);

    // 切入后台后推进 3 分钟：0 次额外请求
    act(() => { doc.setVisibility('hidden'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(fetchMock.mock.calls.length).toBe(afterMount);

    // 切回前台：立即补拉
    await act(async () => {
      doc.setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(afterMount);
  });

  it('useFeedGroups 授权轮询在切到飞书授权页（hidden）时暂停，切回 Dashboard（visible）后立即检测完成并关闭弹层', async () => {
    const doc = createFakeDocument('visible');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', globalThis);
    let authorized = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/feed-groups/auth-url')) {
        return { ok: true, status: 200, json: async () => ({ authUrl: 'https://feishu.test/oauth' }) };
      }
      if (authorized) {
        return { ok: true, status: 200, json: async () => ({ ok: true, groups: [{ groupId: 'g1', name: '核心群' }], larkAppId: 'cli_a' }) };
      }
      return { ok: false, status: 401, json: async () => ({ ok: false, error: 'user_login_required', message: '请授权' }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const latest: { current: FeedGroupsState | null } = { current: null };
    function Harness() {
      latest.current = useFeedGroups({ onAuthError: vi.fn() });
      return null;
    }

    await act(async () => { renderer = TestRenderer.create(React.createElement(Harness)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { await latest.current!.openLogin(); });
    expect(latest.current!.authUrl).toBe('https://feishu.test/oauth');

    // 用户跳转飞书授权页，Dashboard 标签页变 hidden：推进 10 秒 0 次轮询请求
    const callsBeforeHide = fetchMock.mock.calls.length;
    act(() => { doc.setVisibility('hidden'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeHide);

    // 授权完成后用户切回 Dashboard 标签页：无需等 1s，立即拉取并关闭授权弹层
    authorized = true;
    await act(async () => {
      doc.setVisibility('visible');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeHide + 1);
    expect(latest.current!.authUrl).toBe('');
    expect(latest.current!.groups).toEqual([{ groupId: 'g1', name: '核心群' }]);
  });
});
