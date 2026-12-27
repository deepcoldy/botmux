import React, { Profiler } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SessionsKanbanView, type SessionsKanbanIcons, type SessionsKanbanProps } from '../src/dashboard/web/sessions-kanban.js';
import * as uiModule from '../src/dashboard/web/ui.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const NOOP = (): void => {};
const ICONS: SessionsKanbanIcons = {
  close: 'c',
  feishu: 'f',
  history: 'h',
  lock: 'l',
  restart: 'r',
  terminal: 't',
  unlock: 'u',
};
const EMPTY_SELECTION: ReadonlySet<string> = new Set<string>();
const LOCK_LABEL = (): string => 'lock';
const STATUS_TEXT = (): string => 'idle';

function makeRow(
  sessionId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sessionId,
    chatId: `oc_${sessionId}`,
    chatDisplayName: `群-${sessionId}`,
    title: `标题-${sessionId}`,
    larkAppId: 'app_perf',
    cliId: 'claude',
    status: 'idle',
    lastMessageAt: 1000,
    capabilities: { board: true, rename: true, history: true, close: true, lock: true },
    ...overrides,
  };
}

function makeProps(overrides: Partial<SessionsKanbanProps> = {}): SessionsKanbanProps {
  return {
    host: null,
    rows: [],
    canRestartSession: () => true,
    icons: ICONS,
    lockActionLabel: LOCK_LABEL,
    sessionStatusText: STATUS_TEXT,
    selectedSessionIds: EMPTY_SELECTION,
    onClose: NOOP,
    onDetails: NOOP,
    onHistory: NOOP,
    onMoveRows: NOOP,
    onRename: NOOP,
    onRestart: NOOP,
    onToggleLock: NOOP,
    onToggleSelect: NOOP,
    namesVersion: 0,
    titleMode: 'task',
    ...overrides,
  };
}

interface FakeColList {
  closest: (selector: string) => { dataset: { col: string } } | null;
  getRawScrollTop: () => number;
  setRawScrollTop: (value: number) => void;
  scrollTop: number;
}

interface FakeKanbanHost {
  host: HTMLElement;
  columns: Record<string, FakeColList>;
  stats: {
    queryAllCalls: number;
    scrollReads: number;
    scrollWrites: number;
  };
  resetStats: () => void;
}

function createFakeHost(colIds: string[] = ['backlog', 'todo', 'in_progress', 'in_review', 'done']): FakeKanbanHost {
  const stats = { queryAllCalls: 0, scrollReads: 0, scrollWrites: 0 };
  const columns: Record<string, FakeColList> = {};
  const listElements: FakeColList[] = [];

  for (const col of colIds) {
    let rawTop = 0;
    const el: FakeColList = {
      closest: (selector: string) => (selector === '.kanban-column' ? { dataset: { col } } : null),
      getRawScrollTop: () => rawTop,
      setRawScrollTop: (value: number) => { rawTop = value; },
      get scrollTop(): number {
        stats.scrollReads += 1;
        return rawTop;
      },
      set scrollTop(value: number) {
        stats.scrollWrites += 1;
        rawTop = value;
      },
    };
    columns[col] = el;
    listElements.push(el);
  }

  const host = {
    querySelectorAll: (selector: string) => {
      if (selector === '.kanban-col-list') {
        stats.queryAllCalls += 1;
        return listElements;
      }
      return [];
    },
  } as unknown as HTMLElement;

  return {
    host,
    columns,
    stats,
    resetStats: () => {
      stats.queryAllCalls = 0;
      stats.scrollReads = 0;
      stats.scrollWrites = 0;
    },
  };
}

function findCard(renderer: TestRenderer.ReactTestRenderer, id: string): ReactTestInstance {
  return renderer.root.find(node => node.type === 'article' && node.props['data-id'] === id);
}

function findCardTitleText(renderer: TestRenderer.ReactTestRenderer, id: string): string {
  const card = findCard(renderer, id);
  const titleNode = card.find(node => node.type === 'p' && node.props.className === 'kanban-card-title');
  return String(titleNode.props.children);
}

function findColumnSection(renderer: TestRenderer.ReactTestRenderer, col: string): ReactTestInstance {
  return renderer.root.find(node => node.type === 'section' && node.props['data-col'] === col);
}

function findColumnList(renderer: TestRenderer.ReactTestRenderer, col: string): ReactTestInstance {
  return findColumnSection(renderer, col).find(
    node => node.type === 'div' && node.props.className === 'kanban-col-list',
  );
}

beforeAll(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
  });
  vi.stubGlobal('document', { documentElement: { lang: '', dataset: {} } });
});

afterEach(() => {
  act(() => { ui.setLocale('zh'); });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SessionsKanbanView 渲染与回流性能行为', () => {
  it('非冻结态下 props 更新仅单次提交即呈现最新数据，消除 props->state 双重整树渲染', () => {
    const commits: Array<'mount' | 'update' | 'nested-update'> = [];
    const onRender = (_id: string, phase: 'mount' | 'update' | 'nested-update') => {
      commits.push(phase);
    };
    const stableCanRestart = () => true;
    const rowV1 = makeRow('s1', { title: '第一版标题' });
    const rowV2 = makeRow('s1', { title: '第二版标题' });
    const rowExtra = makeRow('s2', { title: '新增卡片' });

    const baseProps = makeProps({ canRestartSession: stableCanRestart, rows: [rowV1] });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(
          Profiler,
          { id: 'kanban', onRender },
          React.createElement(SessionsKanbanView, baseProps),
        ),
      );
    });

    expect(commits).toEqual(['mount']);
    expect(findCardTitleText(renderer, 's1')).toBe('第一版标题');

    commits.length = 0;
    act(() => {
      renderer.update(
        React.createElement(
          Profiler,
          { id: 'kanban', onRender },
          React.createElement(SessionsKanbanView, { ...baseProps, rows: [rowV2, rowExtra] }),
        ),
      );
    });

    // 若仍通过 useEffect(setDisplay) 同步 props，这里会产生 2 次提交（update + nested/secondary update）。
    expect(commits).toEqual(['update']);
    expect(findCardTitleText(renderer, 's1')).toBe('第二版标题');
    expect(findCardTitleText(renderer, 's2')).toBe('新增卡片');
  });

  it('React.memo 在 props 未变或传入等价数组/Set 时完全跳过看板重渲染', () => {
    const canRestartSpy = vi.fn(() => true);
    const row1 = makeRow('s1');
    const row2 = makeRow('s2');
    const selected = new Set<string>(['s1']);
    const baseProps = makeProps({
      canRestartSession: canRestartSpy,
      rows: [row1, row2],
      selectedSessionIds: selected,
    });

    // 通过包一层父组件 + 观察 SessionsKanbanView 内卡片渲染回调，验证父组件无关更新不穿透 memo。
    let triggerParent!: () => void;
    let currentKanbanProps = baseProps;
    const kanbanCommits: string[] = [];
    function ParentHost(): React.JSX.Element {
      const [, setTick] = React.useState(0);
      triggerParent = () => setTick(n => n + 1);
      return React.createElement(
        Profiler,
        { id: 'kanban-memo', onRender: (_id, phase) => { kanbanCommits.push(phase); } },
        React.createElement(SessionsKanbanView, currentKanbanProps),
      );
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ParentHost));
    });
    expect(canRestartSpy).toHaveBeenCalledTimes(2);
    expect(kanbanCommits).toHaveLength(1);

    canRestartSpy.mockClear();
    kanbanCommits.length = 0;

    // 1. 父组件重渲染且所有 props 引用不变（如抽屉开关/online 心跳）：memo 命中，子卡片 0 次重算。
    act(() => { triggerParent(); });
    expect(canRestartSpy).toHaveBeenCalledTimes(0);

    // 2. 传入全新 rows 数组和全新 selectedSessionIds Set，但内部元素完全等价：memo 仍命中。
    currentKanbanProps = {
      ...baseProps,
      rows: [row1, row2],
      selectedSessionIds: new Set<string>(['s1']),
    };
    act(() => { triggerParent(); });
    expect(canRestartSpy).toHaveBeenCalledTimes(0);

    // 3. 真正变更选中态：只有状态变化的卡片重算，且看板仅单次更新。
    currentKanbanProps = {
      ...baseProps,
      selectedSessionIds: new Set<string>(['s1', 's2']),
    };
    kanbanCommits.length = 0;
    act(() => { triggerParent(); });
    expect(canRestartSpy).toHaveBeenCalledTimes(1);
    expect((canRestartSpy.mock.calls[0] as any)[0].sessionId).toBe('s2');
    expect(kanbanCommits).toEqual(['update']);

    // 4. 变更 namesVersion：两张卡都需刷新。
    canRestartSpy.mockClear();
    currentKanbanProps = { ...currentKanbanProps, namesVersion: 1 };
    act(() => { triggerParent(); });
    expect(canRestartSpy).toHaveBeenCalledTimes(2);
  });

  it('ClusterView 与 KanbanCard 精准隔离：单卡更新或勾选不触发无关列与群簇重渲染，且切语言仍同步生效', () => {
    const renderedIds: string[] = [];
    const canRestartSpy = vi.fn((row: any) => {
      renderedIds.push(String(row.sessionId));
      return true;
    });

    const soloA = makeRow('solo_a', { status: 'idle', lastMessageAt: 5000 });
    const soloB = makeRow('solo_b', { status: 'working', lastMessageAt: 4000 });
    const clusterClosed1 = makeRow('cl_1', { chatId: 'oc_cl', chatDisplayName: '折叠群', status: 'idle', lastMessageAt: 3000 });
    const clusterClosed2 = makeRow('cl_2', { chatId: 'oc_cl', chatDisplayName: '折叠群', status: 'idle', lastMessageAt: 2900 });
    const clusterOpen1 = makeRow('exp_1', { chatId: 'oc_exp', chatDisplayName: '展开群', status: 'working', lastMessageAt: 2000 });
    const clusterOpen2 = makeRow('exp_2', { chatId: 'oc_exp', chatDisplayName: '展开群', status: 'working', lastMessageAt: 1900 });

    const baseProps = makeProps({
      canRestartSession: canRestartSpy,
      rows: [soloA, soloB, clusterClosed1, clusterClosed2, clusterOpen1, clusterOpen2],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(SessionsKanbanView, baseProps));
    });

    // 展开 oc_exp 群簇
    const expCluster = renderer.root.find(node => node.type === 'div' && node.props['data-chat'] === 'oc_exp');
    const expToggle = expCluster.find(node => node.type === 'button' && node.props.className === 'kanban-cluster-toggle');
    act(() => { expToggle.props.onClick({ stopPropagation: NOOP }); });

    const avatarSpy = vi.spyOn(uiModule, 'chatAvatarHtml');
    renderedIds.length = 0;

    // 勾选 solo_a：仅 solo_a 重渲染；solo_b 与两个群簇（折叠 oc_cl 与展开 oc_exp）全部被 ClusterView memo 拦截跳过。
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        selectedSessionIds: new Set(['solo_a']),
      }));
    });
    expect(renderedIds).toEqual(['solo_a']);
    // 只有单卡 solo_a 重渲染触发了它的头像计算；两个群簇头部 oc_cl / oc_exp 0 次调用。
    expect(avatarSpy.mock.calls.map(call => call[0].chatId)).toEqual(['oc_solo_a']);

    // 仅替换 solo_b 的行对象（rows 为新数组）：仅 solo_b 重渲染，其余单卡与群簇头部及成员均跳过。
    renderedIds.length = 0;
    avatarSpy.mockClear();
    const soloBV2 = makeRow('solo_b', { status: 'working', title: '工作卡新标题', lastMessageAt: 4000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        rows: [soloA, soloBV2, clusterClosed1, clusterClosed2, clusterOpen1, clusterOpen2],
        selectedSessionIds: new Set(['solo_a']),
      }));
    });
    expect(renderedIds).toEqual(['solo_b']);
    expect(avatarSpy.mock.calls.map(call => call[0].chatId)).toEqual(['oc_solo_b']);
    expect(findCardTitleText(renderer, 'solo_b')).toBe('工作卡新标题');

    // 切换语言：尽管 props 未变，列标题与折叠群簇按钮 aria-label 都必须同步切为英文。
    expect(findColumnSection(renderer, 'todo').findByType('h2').props.children).toBe('待办');
    act(() => { ui.setLocale('en'); });
    const todoHeading = findColumnSection(renderer, 'todo').findByType('h2');
    expect(todoHeading.props.children).toBe('Todo');
    const collapsedToggle = renderer.root
      .find(node => node.type === 'div' && node.props['data-chat'] === 'oc_cl')
      .find(node => node.type === 'button' && node.props.className === 'kanban-cluster-toggle');
    expect(collapsedToggle.props['aria-label']).toBe('Expand grouped sessions');
  });

  it('拖拽卡片进入冻结态保持快照，落点后触发 onMoveRows 并立即切回最新 props', () => {
    const onMoveRows = vi.fn();
    const stableCanRestart = () => true;
    const rowA = makeRow('s_drag', { title: '拖拽前标题', status: 'idle', lastMessageAt: 2000 });
    const rowB = makeRow('s_other', { title: '静态卡', status: 'working', lastMessageAt: 1000 });

    const baseProps = makeProps({
      canRestartSession: stableCanRestart,
      onMoveRows,
      rows: [rowA, rowB],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(SessionsKanbanView, baseProps));
    });

    // 开始拖拽 s_drag -> 进入冻结态
    act(() => {
      findCard(renderer, 's_drag').props.onDragStart({
        dataTransfer: { effectAllowed: '', setData: NOOP },
      });
    });

    // 冻结态期间后台推送新 rows（改标题 + 新增卡片）：画面必须保持冻结快照
    const rowAUpdated = makeRow('s_drag', { title: '后台新标题', status: 'idle', lastMessageAt: 2000 });
    const rowArrived = makeRow('s_arrived', { title: '冻结期间到达', status: 'idle', lastMessageAt: 3000 });
    const latestProps = { ...baseProps, rows: [rowAUpdated, rowB, rowArrived] };
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, latestProps));
    });

    expect(findCardTitleText(renderer, 's_drag')).toBe('拖拽前标题');
    expect(renderer.root.findAll(n => n.type === 'article' && n.props['data-id'] === 's_arrived')).toHaveLength(0);

    // 拖放至 in_progress 列：触发 onMoveRows，并解除冻结立即呈现最新 props
    const inProgressCol = findColumnSection(renderer, 'in_progress');
    act(() => {
      inProgressCol.props.onDrop({
        preventDefault: NOOP,
        clientY: 999,
        currentTarget: { querySelectorAll: () => [] },
      });
    });

    expect(onMoveRows).toHaveBeenCalledTimes(1);
    expect(onMoveRows.mock.calls[0][0]).toHaveLength(1);
    expect(onMoveRows.mock.calls[0][0][0].row.sessionId).toBe('s_drag');
    expect(onMoveRows.mock.calls[0][0][0].column).toBe('in_progress');

    expect(findCardTitleText(renderer, 's_drag')).toBe('后台新标题');
    expect(findCardTitleText(renderer, 's_arrived')).toBe('冻结期间到达');
  });

  it('拖拽群簇进入冻结态并在落点移动簇内所有可移动成员、解冻恢复最新数据', () => {
    const onMoveRows = vi.fn();
    const stableCanRestart = () => true;
    const m1 = makeRow('m1', { chatId: 'oc_grp', status: 'idle', lastMessageAt: 3000 });
    const m2 = makeRow('m2', { chatId: 'oc_grp', status: 'idle', lastMessageAt: 2000 });
    const baseProps = makeProps({
      canRestartSession: stableCanRestart,
      onMoveRows,
      rows: [m1, m2],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(SessionsKanbanView, baseProps));
    });

    const clusterHeader = renderer.root
      .find(node => node.type === 'div' && node.props['data-chat'] === 'oc_grp')
      .findByType('header');

    act(() => {
      clusterHeader.props.onDragStart({
        dataTransfer: { effectAllowed: '', setData: NOOP },
      });
    });

    // 冻结期间推送新增卡片，应被暂缓展示
    const m3 = makeRow('m3', { chatId: 'oc_solo', title: '解冻后可见', status: 'idle', lastMessageAt: 4000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, { ...baseProps, rows: [m1, m2, m3] }));
    });
    expect(renderer.root.findAll(n => n.type === 'article' && n.props['data-id'] === 'm3')).toHaveLength(0);

    // 落到 in_review 列
    act(() => {
      findColumnSection(renderer, 'in_review').props.onDrop({
        preventDefault: NOOP,
        clientY: 0,
        currentTarget: { querySelectorAll: () => [] },
      });
    });

    expect(onMoveRows).toHaveBeenCalledTimes(1);
    expect(onMoveRows.mock.calls[0][0].map((m: any) => m.row.sessionId)).toEqual(['m1', 'm2']);
    expect(onMoveRows.mock.calls[0][0].every((m: any) => m.column === 'in_review')).toBe(true);
    expect(findCardTitleText(renderer, 'm3')).toBe('解冻后可见');
  });

  it('双击重命名进入冻结态保持输入框与快照，提交或取消后立即解冻恢复最新 props', () => {
    const onRename = vi.fn();
    const stableCanRestart = () => true;
    const row = makeRow('s_edit', { title: '原名称', status: 'idle', lastMessageAt: 2000 });
    const baseProps = makeProps({
      canRestartSession: stableCanRestart,
      onRename,
      rows: [row],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(SessionsKanbanView, baseProps));
    });

    // 双击标题进入行内编辑（冻结态）
    const titleEl = findCard(renderer, 's_edit').find(n => n.type === 'p' && n.props.className === 'kanban-card-title');
    act(() => {
      titleEl.props.onDoubleClick({ stopPropagation: NOOP });
    });

    const input = () => findCard(renderer, 's_edit').find(n => n.type === 'input' && n.props.className === 'kanban-rename-input');
    expect(input().props.value).toBe('原名称');

    // 编辑期间收到新 props（新卡片到达）：冻结中不显示新卡片，输入框保持存活
    const rowExtra = makeRow('s_extra', { title: '编辑后出现', status: 'idle', lastMessageAt: 3000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, { ...baseProps, rows: [row, rowExtra] }));
    });
    expect(input().props.value).toBe('原名称');
    expect(renderer.root.findAll(n => n.type === 'article' && n.props['data-id'] === 's_extra')).toHaveLength(0);

    // 修改并按 Enter 提交
    act(() => { input().props.onChange({ currentTarget: { value: '改后名称' } }); });
    act(() => {
      input().props.onKeyDown({
        key: 'Enter',
        stopPropagation: NOOP,
        preventDefault: NOOP,
      });
    });

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename.mock.calls[0][0].sessionId).toBe('s_edit');
    expect(onRename.mock.calls[0][1]).toBe('改后名称');
    // 已解冻，新卡片立即可见
    expect(findCardTitleText(renderer, 's_extra')).toBe('编辑后出现');

    // 再次双击后按 Escape 取消：不调用 onRename，且解冻恢复最新 props
    onRename.mockClear();
    const titleEl2 = findCard(renderer, 's_edit').find(n => n.type === 'p' && n.props.className === 'kanban-card-title');
    act(() => { titleEl2.props.onDoubleClick({ stopPropagation: NOOP }); });
    const rowAfterEsc = makeRow('s_after_esc', { title: '取消后可见', status: 'idle', lastMessageAt: 4000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, { ...baseProps, rows: [row, rowExtra, rowAfterEsc] }));
    });
    expect(renderer.root.findAll(n => n.type === 'article' && n.props['data-id'] === 's_after_esc')).toHaveLength(0);
    act(() => {
      input().props.onKeyDown({
        key: 'Escape',
        stopPropagation: NOOP,
        preventDefault: NOOP,
      });
    });
    expect(onRename).not.toHaveBeenCalled();
    expect(findCardTitleText(renderer, 's_after_esc')).toBe('取消后可见');
  });

  it('无有效数据变更时不读写列 scrollTop，仅在 rows/model 实际变更且存在滚动记录时恢复', () => {
    const fakeHost = createFakeHost();
    const stableCanRestart = () => true;
    const row1 = makeRow('s1', { status: 'idle', lastMessageAt: 2000 });
    const row2 = makeRow('s2', { status: 'working', lastMessageAt: 1000 });

    const baseProps = makeProps({
      host: fakeHost.host,
      canRestartSession: stableCanRestart,
      rows: [row1, row2],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(SessionsKanbanView, baseProps));
    });

    // 初次挂载：0 次 querySelectorAll / scrollTop 读写
    expect(fakeHost.stats).toEqual({ queryAllCalls: 0, scrollReads: 0, scrollWrites: 0 });

    // 模拟用户在 todo 列滚动到 180px（通过原生 onScroll 被动记录）
    act(() => {
      findColumnList(renderer, 'todo').props.onScroll({ currentTarget: { scrollTop: 180 } });
    });
    fakeHost.columns.todo.setRawScrollTop(180);
    fakeHost.resetStats();

    // 1. 仅改变 selectedSessionIds（rows 未变）：不触发任何 scrollTop 读写
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        selectedSessionIds: new Set(['s1']),
      }));
    });
    expect(fakeHost.stats).toEqual({ queryAllCalls: 0, scrollReads: 0, scrollWrites: 0 });

    // 2. 传入内容等价的新 rows 数组（模拟 SSE 心跳或非看板会话更新）：不触发任何 scrollTop 读写
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        rows: [row1, row2],
        selectedSessionIds: new Set(['s1']),
        namesVersion: 1,
      }));
    });
    expect(fakeHost.stats).toEqual({ queryAllCalls: 0, scrollReads: 0, scrollWrites: 0 });

    // 3. rows 实际变更且模拟 DOM 滚动漂移回 0：useLayoutEffect 恢复 todo 列为 180px
    fakeHost.columns.todo.setRawScrollTop(0);
    const row3 = makeRow('s3', { status: 'idle', lastMessageAt: 3000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        rows: [row1, row2, row3],
        selectedSessionIds: new Set(['s1']),
        namesVersion: 1,
      }));
    });
    expect(fakeHost.stats.queryAllCalls).toBe(1);
    expect(fakeHost.columns.todo.getRawScrollTop()).toBe(180);
    expect(fakeHost.stats.scrollWrites).toBe(1);

    // 4. 再次 rows 变更，但 DOM 已经保持在 180px：跳过无意义写入（scrollWrites === 0）
    fakeHost.resetStats();
    const row4 = makeRow('s4', { status: 'idle', lastMessageAt: 4000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        rows: [row1, row2, row3, row4],
        selectedSessionIds: new Set(['s1']),
        namesVersion: 1,
      }));
    });
    expect(fakeHost.stats.scrollWrites).toBe(0);

    // 5. 冻结态滚动保护：直接调整 DOM 滚动到 240px 后开始拖拽，解冻时恢复 240px
    fakeHost.columns.todo.setRawScrollTop(240);
    fakeHost.resetStats();
    act(() => {
      findCard(renderer, 's1').props.onDragStart({
        dataTransfer: { effectAllowed: '', setData: NOOP },
      });
    });
    // 冻结期间推送新 rows 不触发恢复回流
    fakeHost.resetStats();
    const row5 = makeRow('s5', { status: 'idle', lastMessageAt: 5000 });
    act(() => {
      renderer.update(React.createElement(SessionsKanbanView, {
        ...baseProps,
        rows: [row1, row2, row3, row4, row5],
        selectedSessionIds: new Set(['s1']),
        namesVersion: 1,
      }));
    });
    expect(fakeHost.stats).toEqual({ queryAllCalls: 0, scrollReads: 0, scrollWrites: 0 });

    // 模拟解冻前 DOM 漂移到 0，拖拽结束解冻后恢复为 240px
    fakeHost.columns.todo.setRawScrollTop(0);
    act(() => {
      findColumnSection(renderer, 'todo').props.onDragEnd();
    });
    expect(fakeHost.columns.todo.getRawScrollTop()).toBe(240);
  });
});
