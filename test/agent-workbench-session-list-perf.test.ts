import React, { Profiler } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeVirtualWindow,
  flattenWorkbenchGroups,
  formatWorkbenchRelativeTime,
  groupWorkbenchSessions,
  groupWorkbenchSessionsForDimension,
  type WorkbenchSessionRow,
} from '../src/dashboard/web/agent-workbench-model.js';
import {
  buildVirtualPositions,
  computeVirtualRange,
  computeVirtualWindowBinary,
  formatWorkbenchRelativeTimeCached,
  getRelativeTimeFormatter,
  resetRelativeTimeFormatterCacheForTests,
  virtualRangeEqual,
} from '../src/dashboard/web/agent-workbench-virtual-window.js';
import {
  WorkbenchSessionList,
  useWorkbenchRows,
  type WorkbenchSessionListProps,
} from '../src/dashboard/web/agent-workbench-session-list.js';
import { store } from '../src/dashboard/web/store.js';

function makeSessions(count: number): WorkbenchSessionRow[] {
  return Array.from({ length: count }, (_, index) => ({
    sessionId: `session-${index}`,
    status: index !== 0 && index % 17 === 0 ? 'closed' : 'working',
    title: `Session title ${index}`,
    botName: index % 2 === 0 ? 'Builder' : 'Reviewer',
    cliId: 'codex',
    chatId: `oc_${index}`,
    scope: index === 0 ? 'thread' : 'chat',
    lastMessageAt: 1_800_000_000_000 + (count - index) * 1000,
    ...(index === 0 ? { agentAttention: { reason: 'Approve release', at: 1_900_000_000_000 } } : {}),
  }));
}

function makeTrackedSession(
  base: WorkbenchSessionRow,
  onTitleRead: () => void,
): WorkbenchSessionRow {
  const tracked = { ...base };
  const initialTitle = base.title;
  Object.defineProperty(tracked, 'title', {
    enumerable: true,
    configurable: true,
    get() {
      onTitleRead();
      return initialTitle;
    },
  });
  return tracked;
}

describe('Workbench 虚拟窗口前缀和与二分查找等价性', () => {
  it('空列表与单元素列表在各类边界 scrollTop 下与原 O(N) 语义完全一致', () => {
    const emptyItems = flattenWorkbenchGroups([]);
    const singleItems = flattenWorkbenchGroups(groupWorkbenchSessionsForDimension(makeSessions(1), { dimension: 'status' }));
    const scrollSamples = [-200, -1, 0, 1, 15, 30, 54, 84, 240, 500, 10_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    const viewportSamples = [0, 120, 560];
    const overscanSamples = [0, 240];

    for (const items of [emptyItems, singleItems]) {
      for (const touch of [false, true]) {
        for (const stacked of [false, true]) {
          for (const scrollTop of scrollSamples) {
            for (const viewportHeight of viewportSamples) {
              for (const overscanPx of overscanSamples) {
                const expected = computeVirtualWindow(items, scrollTop, viewportHeight, overscanPx, touch, stacked);
                const actual = computeVirtualWindowBinary(items, scrollTop, viewportHeight, overscanPx, touch, stacked);
                expect(actual).toEqual(expected);
              }
            }
          }
        }
      }
    }
  });

  it('320+ 混排项在头部、精确行边界、中部、底部与超底滚动下与原算法 100% 等价', () => {
    const items = flattenWorkbenchGroups(groupWorkbenchSessions(makeSessions(320)));
    for (const touch of [false, true]) {
      for (const stacked of [false, true]) {
        const layout = buildVirtualPositions(items, touch, stacked);
        const total = layout.totalHeight;
        const probes = new Set<number>([
          -100,
          0,
          1,
          10,
          layout.positions[1] - 1,
          layout.positions[1],
          layout.positions[1] + 1,
          layout.positions[2] + 240,
          layout.positions[50] - 1,
          layout.positions[50],
          layout.positions[50] + 1,
          layout.positions[160],
          Math.floor(total / 2),
          total - 600,
          total - 240,
          total - 1,
          total,
          total + 1,
          total + 1000,
        ]);
        for (const viewportHeight of [120, 560, 900]) {
          for (const overscanPx of [0, 240]) {
            for (const scrollTop of probes) {
              const expected = computeVirtualWindow(items, scrollTop, viewportHeight, overscanPx, touch, stacked);
              const range = computeVirtualRange(layout, scrollTop, viewportHeight, overscanPx);
              expect({
                start: range.start,
                end: range.end,
                offsetTop: range.offsetTop,
                totalHeight: layout.totalHeight,
                positions: layout.positions,
              }).toEqual(expected);
            }
          }
        }
      }
    }
  });

  it('virtualRangeEqual 仅按 [start, end) 索引边界判定是否变化', () => {
    expect(virtualRangeEqual({ start: 2, end: 18, offsetTop: 84 }, { start: 2, end: 18, offsetTop: 84 })).toBe(true);
    expect(virtualRangeEqual({ start: 2, end: 18, offsetTop: 84 }, { start: 3, end: 18, offsetTop: 138 })).toBe(false);
    expect(virtualRangeEqual({ start: 2, end: 18, offsetTop: 84 }, { start: 2, end: 19, offsetTop: 84 })).toBe(false);
  });
});

describe('Intl.RelativeTimeFormat 模块级缓存与格式化等价性', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetRelativeTimeFormatterCacheForTests();
  });

  it('相同 locale 复用同一 Intl.RelativeTimeFormat 实例，不同 locale 独立缓存', () => {
    resetRelativeTimeFormatterCacheForTests();
    const zhFirst = getRelativeTimeFormatter('zh-CN');
    const zhSecond = getRelativeTimeFormatter('zh-CN');
    const enFirst = getRelativeTimeFormatter('en');
    const enSecond = getRelativeTimeFormatter('en');

    expect(zhFirst).toBe(zhSecond);
    expect(enFirst).toBe(enSecond);
    expect(zhFirst).not.toBe(enFirst);
  });

  it('多次格式化同一 locale 只调用缓存实例的 format，且输出与原函数一致', () => {
    resetRelativeTimeFormatterCacheForTests();
    const now = 1_900_000_000_000;
    const samples = [
      0,
      -100,
      Number.NaN,
      now - 10_000,
      now - 60_000,
      now - 5 * 60_000,
      now - 3 * 3_600_000,
      now - 2 * 86_400_000,
      now - 45 * 86_400_000,
      now - 400 * 86_400_000,
      now + 120_000,
    ];
    for (const locale of ['zh-CN', 'en']) {
      const formatter = getRelativeTimeFormatter(locale);
      const formatSpy = vi.spyOn(formatter, 'format');
      for (const epoch of samples) {
        expect(formatWorkbenchRelativeTimeCached(epoch, now, locale))
          .toBe(formatWorkbenchRelativeTime(epoch, now, locale));
      }
      // 7 个非空且 >=45s 的样本全部命中同一个缓存实例
      expect(formatSpy).toHaveBeenCalledTimes(7);
      expect(getRelativeTimeFormatter(locale)).toBe(formatter);
    }
  });
});

describe('WorkbenchSessionList 性能行为契约（Store 窄订阅 / 滚动零多余重绘 / 行级 memo / 搜索延迟）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    store.replaceSnapshot([], []);
  });

  function renderProfiledList(
    props: WorkbenchSessionListProps,
  ): {
    renderer: TestRenderer.ReactTestRenderer;
    renders: () => number;
    resetRenders: () => void;
    update: (nextProps: WorkbenchSessionListProps) => Promise<void>;
  } {
    let count = 0;
    const onRender = () => { count += 1; };
    const wrap = (currentProps: WorkbenchSessionListProps) => React.createElement(
      Profiler,
      { id: 'workbench-session-list', onRender },
      React.createElement(WorkbenchSessionList, currentProps),
    );
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(wrap(props));
    });
    return {
      renderer,
      renders: () => count,
      resetRenders: () => { count = 0; },
      update: async (nextProps: WorkbenchSessionListProps) => {
        await act(async () => {
          renderer.update(wrap(nextProps));
        });
      },
    };
  }

  function optionLabels(renderer: TestRenderer.ReactTestRenderer): string[] {
    return renderer.root
      .findAll(node => node.props.role === 'option')
      .map(node => String(node.props['aria-label']));
  }

  it('无关 Store SSE 更新（排程、在线状态、时区、其他视图搜索）不触发列表重渲染', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      sessions: [],
      contentSearch: 'ok',
      contentMatches: [{ sessionId: 'session-1', snippet: 'hit', time: 1_900_000_000_000 }],
    }))));
    const rows = makeSessions(20);
    const { renderer, renders, resetRenders } = renderProfiledList({
      sessions: rows,
      selectedSessionId: 'session-0',
      now: 1_900_000_001_000,
      online: true,
      onSelect: () => {},
    });
    resetRenders();

    await act(async () => {
      store.applySse('schedule.created', { schedule: { id: 'sch-1', name: 'hourly' } });
      store.applySse('schedule.updated', { id: 'sch-1', patch: { name: 'hourly-v2' } });
      store.applySse('schedule.deleted', { id: 'sch-1' });
      store.setOnline(false);
      store.setOnline(true);
      store.setScheduleTimeZone('Asia/Shanghai');
      await store.searchContent('other-view-query', 'default');
    });

    expect(renders()).toBe(0);

    // 切到 workbench 专属全文搜索时，列表仍正常订阅并展示 unavailable 提示与重试入口。
    const searchInput = renderer.root.find(node => node.type === 'input' && node.props.type === 'search');
    await act(async () => {
      searchInput.props.onChange({ currentTarget: { value: 'missing-content' } });
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await act(async () => {
      await store.searchContent('missing-content', 'workbench');
    });
    expect(renders()).toBeGreaterThan(0);
    expect(renderer.root.findAll(node => node.props.className === 'session-content-search-notice')).toHaveLength(1);
    expect(renderer.root.findAll(node => node.type === 'button' && node.props.children === '重试正文搜索')).toHaveLength(1);
    act(() => renderer.unmount());
  });

  it('虚拟滚动在同一可见索引区间内不触发多余重渲染，跨索引边界才更新切片', async () => {
    const rows = makeSessions(320);
    const { renderer, renders, resetRenders, update } = renderProfiledList({
      sessions: rows,
      selectedSessionId: 'session-0',
      now: 1_900_000_001_000,
      online: true,
      onSelect: () => {},
    });
    const listbox = (): ReactTestInstance => renderer.root.find(node => node.props.role === 'listbox');
    const initialLabels = optionLabels(renderer);
    expect(initialLabels[0]).toContain('Session title 0');
    resetRenders();

    // 首屏 viewportHeight=560、overscan=240（to=800..815 均未触及 positions[16]=816）：
    // 在同一 [start, end) 窗口内多次微幅滚动，render 次数应严格为 0。
    await act(async () => {
      listbox().props.onScroll({ currentTarget: { scrollTop: 1 } });
      listbox().props.onScroll({ currentTarget: { scrollTop: 5 } });
      listbox().props.onScroll({ currentTarget: { scrollTop: 10 } });
      listbox().props.onScroll({ currentTarget: { scrollTop: 15 } });
    });
    expect(renders()).toBe(0);

    // 刚好越过下边界（scrollTop=16 -> to=816 === positions[16]）：精确触发 1 次渲染纳入新行。
    await act(async () => {
      listbox().props.onScroll({ currentTarget: { scrollTop: 16 } });
    });
    expect(renders()).toBe(1);
    expect(optionLabels(renderer).length).toBe(initialLabels.length + 1);
    resetRenders();

    // 滚动大幅跨越可见窗口边界：应触发更新并渲染远端会话切片。
    await act(async () => {
      listbox().props.onScroll({ currentTarget: { scrollTop: 6_000 } });
    });
    expect(renders()).toBe(1);
    const scrolledLabels = optionLabels(renderer);
    expect(scrolledLabels).not.toEqual(initialLabels);
    expect(scrolledLabels.some(label => label.includes('Session title 0'))).toBe(false);

    // 在新位置附近再次细微滚动（仍未跨索引）同样零重渲染。
    resetRenders();
    await act(async () => {
      listbox().props.onScroll({ currentTarget: { scrollTop: 6_003 } });
      listbox().props.onScroll({ currentTarget: { scrollTop: 6_006 } });
    });
    expect(renders()).toBe(0);

    // 列表突然收缩再恢复后滚回顶部，不应因为缓存状态陈旧而漏渲染。
    await update({
      sessions: rows.slice(0, 4),
      selectedSessionId: 'session-0',
      now: 1_900_000_001_000,
      online: true,
      onSelect: () => {},
    });
    await update({
      sessions: rows,
      selectedSessionId: 'session-0',
      now: 1_900_000_001_000,
      online: true,
      onSelect: () => {},
    });
    await act(async () => {
      listbox().props.onScroll({ currentTarget: { scrollTop: 0 } });
    });
    expect(optionLabels(renderer)[0]).toContain('Session title 0');
    act(() => renderer.unmount());
  });

  it('行级 React.memo 在选中切换、内联回调重建与单行定位冷却心跳时跳过无关行重绘', async () => {
    vi.useFakeTimers();
    const baseRows = makeSessions(6);
    let untouchedTitleReads = 0;
    const rows = baseRows.map(row => (
      row.sessionId === 'session-3'
        ? makeTrackedSession(row, () => { untouchedTitleReads += 1; })
        : row
    ));
    const selectedHistory: string[] = [];
    const terminalHistory: string[] = [];
    const locatedHistory: string[] = [];

    const makeProps = (selectedSessionId: string): WorkbenchSessionListProps => ({
      sessions: rows,
      selectedSessionId,
      now: 1_900_000_001_000,
      online: true,
      chatFollowNavigates: true,
      // 每次渲染故意传入全新内联回调，验证稳定分发不击穿行级 memo。
      onSelect: id => { selectedHistory.push(id); },
      onOpenTerminal: id => { terminalHistory.push(id); },
      onSeen: () => {},
      onLocate: async id => { locatedHistory.push(id); },
    });

    const { renderer, update } = renderProfiledList(makeProps('session-0'));
    expect(untouchedTitleReads).toBeGreaterThan(0);

    // 选中从 session-0 切到 session-1（同时所有回调都是新引用）：session-3 不应重绘。
    untouchedTitleReads = 0;
    await update(makeProps('session-1'));
    expect(untouchedTitleReads).toBe(0);
    const options = renderer.root.findAll(node => node.props.role === 'option');
    expect(options.find(node => String(node.props['aria-label']).startsWith('Session title 1'))?.props['aria-selected']).toBe(true);
    expect(options.find(node => String(node.props['aria-label']).startsWith('Session title 0'))?.props['aria-selected']).toBe(false);

    // 触发 session-0 的定位并推进多个 500ms 冷却心跳：无关行 session-3 依然零重绘。
    const locateButton = renderer.root.find(node =>
      node.type === 'button' && String(node.props.className ?? '').includes('is-locate'));
    await act(async () => {
      locateButton.props.onClick({ stopPropagation() {} });
    });
    expect(locatedHistory).toEqual(['session-0']);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(untouchedTitleReads).toBe(0);

    // 验证稳定分发调用到的始终是最新回调：点 session-3 与终端按钮均正常触发。
    const row3 = renderer.root.findAll(node => node.props.role === 'option')
      .find(node => String(node.props['aria-label']).startsWith('Session title 3'))!;
    await act(async () => {
      row3.props.onClick();
    });
    expect(selectedHistory).toEqual(['session-3']);
    const terminal3 = row3.find(node =>
      node.type === 'button' && String(node.props.className ?? '').includes('is-terminal'));
    await act(async () => {
      terminal3.props.onClick({ stopPropagation() {} });
    });
    expect(terminalHistory).toEqual(['session-3']);
    act(() => renderer.unmount());
  });

  it('useWorkbenchRows 在单条会话变更时复用其余未变行的对象引用，标题模式切换时全量刷新', async () => {
    const snapshots: WorkbenchSessionRow[][] = [];
    function Harness(props: { sessions: readonly WorkbenchSessionRow[] }): null {
      snapshots.push(useWorkbenchRows(props.sessions));
      return null;
    }

    const base = makeSessions(12);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness, { sessions: base }));
    });
    const first = snapshots.at(-1)!;
    expect(first).toHaveLength(12);

    // 仅替换第 0 条会话对象，其余 11 条保持原对象引用。
    const updated = [{ ...base[0], title: 'Updated session 0' }, ...base.slice(1)];
    await act(async () => {
      renderer.update(React.createElement(Harness, { sessions: updated }));
    });
    const second = snapshots.at(-1)!;
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].title).toBe('Updated session 0');
    for (let index = 1; index < base.length; index += 1) {
      expect(second[index]).toBe(first[index]);
    }

    // 切换 sessionTitleMode 后，所有行对象刷新以携带新的 titleMode。
    const originalMode = store.getSnapshot().sessionTitleMode;
    const nextMode = originalMode === 'original' ? 'summary' : 'original';
    try {
      await act(async () => {
        store.acceptTitleMode(nextMode);
      });
      const third = snapshots.at(-1)!;
      expect(third[1]).not.toBe(second[1]);
      expect(third[1].titleMode).toBe(nextMode);
    } finally {
      await act(async () => {
        store.acceptTitleMode(originalMode);
      });
      act(() => renderer.unmount());
    }
  });

  it('搜索过滤（含 useDeferredValue）与清空、键盘导航完整无退化', async () => {
    const rows = makeSessions(30);
    const picked: string[] = [];
    const { renderer } = renderProfiledList({
      sessions: rows,
      selectedSessionId: 'session-0',
      now: 1_900_000_001_000,
      online: true,
      onSelect: id => { picked.push(id); },
    });

    const input = () => renderer.root.find(node => node.type === 'input' && node.props.type === 'search');
    await act(async () => {
      input().props.onChange({ currentTarget: { value: 'Session title 19' } });
    });
    expect(optionLabels(renderer)).toHaveLength(1);
    expect(optionLabels(renderer)[0]).toContain('Session title 19');

    // 点击清除按钮恢复列表
    const clearBtn = renderer.root.find(node => node.type === 'button' && node.props['aria-label'] === '清除搜索');
    await act(async () => {
      clearBtn.props.onClick();
    });
    expect(optionLabels(renderer).length).toBeGreaterThan(5);

    // 键盘 j 向下移动选中
    const listbox = renderer.root.find(node => node.props.role === 'listbox');
    await act(async () => {
      listbox.props.onKeyDown({
        key: 'j',
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        target: null,
        preventDefault() {},
      });
    });
    expect(picked).toEqual(['session-1']);
    act(() => renderer.unmount());
  });
});
