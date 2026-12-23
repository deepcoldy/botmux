import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { KANBAN_COLUMN_PAGE, SessionsKanbanView } from '../src/dashboard/web/sessions-kanban.js';
import { t } from '../src/dashboard/web/ui.js';
import { store } from '../src/dashboard/web/store.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const NOOP = (): void => {};
const ICONS = {
  close: 'c', details: 'd', feishu: 'f', history: 'h', key: 'k',
  lock: 'l', restart: 'r', terminal: 't', unlock: 'u',
};

function renderKanban(rows: any[], overrides: Record<string, unknown> = {}): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(SessionsKanbanView, {
      rows, host: null,
      canRestartSession: () => true, icons: ICONS,
      lockActionLabel: () => 'lock', sessionStatusText: () => 'idle',
      selectedSessionIds: new Set<string>(),
      onDetails: NOOP, onHistory: NOOP, onMoveRows: NOOP, onRename: NOOP, onRestart: NOOP,
      onToggleLock: NOOP, onToggleSelect: NOOP,
      ...overrides,
    } as any));
  });
  return renderer;
}

beforeAll(() => {
  vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: NOOP, removeItem: NOOP } });
  vi.stubGlobal('document', { documentElement: { lang: '', dataset: {} } });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('SessionsKanbanView click, avatar, and column pagination', () => {
  const ROW = {
    sessionId: 's_click', chatId: 'oc_click', title: '点卡片打开详情',
    larkAppId: 'app_click', cliId: 'claude', status: 'idle', lastMessageAt: 1,
  };
  const card = (renderer: TestRenderer.ReactTestRenderer, id: string): ReactTestInstance =>
    renderer.root.find(node => node.type === 'article' && node.props['data-id'] === id);
  const plainTarget = { closest: () => null };

  it('opens details on plain click/Enter and toggles selection on modifier click, checkbox, or Space', () => {
    vi.useFakeTimers();
    const onDetails = vi.fn();
    const onToggleSelect = vi.fn();
    const renderer = renderKanban([ROW], { onDetails, onToggleSelect });
    act(() => { card(renderer, ROW.sessionId).props.onClick({ target: plainTarget, shiftKey: false, metaKey: false, ctrlKey: false }); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onDetails.mock.calls[0][0].sessionId).toBe(ROW.sessionId);
    expect(onToggleSelect).not.toHaveBeenCalled();

    for (const key of ['shiftKey', 'metaKey', 'ctrlKey'] as const) {
      onDetails.mockClear(); onToggleSelect.mockClear();
      act(() => { card(renderer, ROW.sessionId).props.onClick({ target: plainTarget, shiftKey: false, metaKey: false, ctrlKey: false, [key]: true }); });
      act(() => { vi.advanceTimersByTime(300); });
      expect(onToggleSelect).toHaveBeenCalledTimes(1);
      expect(onDetails).not.toHaveBeenCalled();
    }

    onDetails.mockClear(); onToggleSelect.mockClear();
    const checkbox = renderer.root.find(node => node.type === 'input' && node.props.type === 'checkbox');
    act(() => { checkbox.props.onChange({}); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onDetails).not.toHaveBeenCalled();

    onDetails.mockClear(); onToggleSelect.mockClear();
    const keyEvent = (key: string) => { const ev: any = { key, preventDefault: NOOP }; ev.target = ev; ev.currentTarget = ev; return ev; };
    act(() => { card(renderer, ROW.sessionId).props.onKeyDown(keyEvent('Enter')); });
    act(() => { card(renderer, ROW.sessionId).props.onKeyDown(keyEvent(' ')); });
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
  });

  it('shows chat avatar on solo card heads and keeps clustered avatars on cluster headers only', () => {
    const row = (sessionId: string, chatId: string, chatDisplayName: string) => ({
      sessionId, chatId, chatDisplayName, title: sessionId,
      larkAppId: 'app_avatar', cliId: 'claude', status: 'idle', lastMessageAt: 1,
    });
    const renderer = renderKanban([
      row('s_alone', 'oc_alone', '单会话群'),
      row('s_multi_1', 'oc_multi', '多会话群'),
      row('s_multi_2', 'oc_multi', '多会话群'),
    ]);
    const avatars = (node: ReactTestInstance) => node.findAll(c => c.type === 'span' && c.props.className === 'kanban-card-avatar');
    const [avatar] = avatars(card(renderer, 's_alone'));
    expect(avatar).toBeDefined();
    expect(avatar!.props.title).toBe('单会话群');
    expect(avatar!.props.dangerouslySetInnerHTML.__html).toContain('orb-avatar');
    const head = avatar!.parent!;
    expect(head.props.className).toBe('kanban-card-head');
    const order = head.children.filter((c): c is ReactTestInstance => typeof c !== 'string').map(c => c.props.className ?? c.props.type);
    expect(order.slice(0, 3)).toEqual(['kanban-card-check', 'kanban-card-avatar', 'badge cli-claude']);

    const cluster = renderer.root.find(node => node.type === 'div' && node.props['data-chat'] === 'oc_multi');
    expect(cluster.findAll(node => node.props.className === 'kanban-cluster-avatar')).toHaveLength(1);
    const toggle = cluster.find(node => node.type === 'button' && node.props.className === 'kanban-cluster-toggle');
    act(() => { toggle.props.onClick({ stopPropagation: NOOP }); });
    for (const id of ['s_multi_1', 's_multi_2']) expect(avatars(card(renderer, id))).toEqual([]);
  });

  it('paginates columns by rendered cards while keeping collapsed clusters at one slot', () => {
    const idleRow = (sessionId: string, chatId: string, lastMessageAt: number) => ({
      sessionId, chatId, status: 'idle', cliId: 'codex', title: sessionId, lastMessageAt,
    });
    const todoCol = (r: TestRenderer.ReactTestRenderer) => r.root.find(n => n.type === 'section' && n.props['data-col'] === 'todo');
    const cardCount = (col: ReactTestInstance) => col.findAll(n => n.type === 'article').length;
    const showMore = (col: ReactTestInstance) => col.findAll(n => n.type === 'button' && typeof n.props.children === 'string' && n.props.children.includes('显示更多'))[0];
    const clusterOf = (col: ReactTestInstance, chatId: string) => col.find(n => n.props['data-chat'] === chatId);
    const expandToggle = (col: ReactTestInstance, chatId: string) => clusterOf(col, chatId).find(n => n.type === 'button' && String(n.props.className).includes('kanban-cluster-toggle'));

    // Solo stream
    const soloR = renderKanban(Array.from({ length: KANBAN_COLUMN_PAGE + 7 }, (_, i) => idleRow(`solo-${i}`, `oc_solo_${i}`, 1000 - i)));
    expect(cardCount(todoCol(soloR))).toBe(KANBAN_COLUMN_PAGE);
    expect(showMore(todoCol(soloR))?.props.children).toContain('7');
    act(() => showMore(todoCol(soloR))!.props.onClick());
    expect(cardCount(todoCol(soloR))).toBe(KANBAN_COLUMN_PAGE + 7);
    expect(showMore(todoCol(soloR))).toBeUndefined();

    // 60 solo + 5-member group
    const mixRows = [
      ...Array.from({ length: KANBAN_COLUMN_PAGE }, (_, i) => idleRow(`solo-${i}`, `oc_solo_${i}`, 1000 - i)),
      ...Array.from({ length: 5 }, (_, i) => idleRow(`grp-${i}`, 'oc_big', 500 - i)),
    ];
    const mixR = renderKanban(mixRows);
    expect(cardCount(todoCol(mixR))).toBe(KANBAN_COLUMN_PAGE);
    expect(showMore(todoCol(mixR))?.props.children).toContain('5');
    act(() => showMore(todoCol(mixR))!.props.onClick());
    expect(cardCount(todoCol(mixR))).toBe(KANBAN_COLUMN_PAGE);
    expect(clusterOf(todoCol(mixR), 'oc_big')).toBeTruthy();
    expect(showMore(todoCol(mixR))).toBeUndefined();
    act(() => expandToggle(todoCol(mixR), 'oc_big').props.onClick({ stopPropagation: NOOP }));
    expect(cardCount(todoCol(mixR))).toBe(KANBAN_COLUMN_PAGE + 5);

    // 400-member group
    const bigR = renderKanban(Array.from({ length: 400 }, (_, i) => idleRow(`big-${i}`, 'oc_400', 1000 - i)));
    expect(cardCount(todoCol(bigR))).toBe(0);
    expect(showMore(todoCol(bigR))).toBeUndefined();
    act(() => expandToggle(todoCol(bigR), 'oc_400').props.onClick({ stopPropagation: NOOP }));
    expect(cardCount(todoCol(bigR))).toBe(KANBAN_COLUMN_PAGE);
    expect(showMore(todoCol(bigR))?.props.children).toContain('340');
    act(() => showMore(todoCol(bigR))!.props.onClick());
    expect(cardCount(todoCol(bigR))).toBe(KANBAN_COLUMN_PAGE * 2);
    expect(showMore(todoCol(bigR))?.props.children).toContain('280');

    // Huge collapsed cluster at top only consumes 1 slot
    const headRows = [
      ...Array.from({ length: 3000 }, (_, i) => idleRow(`busy-${i}`, 'oc_busy', 4000 - i)),
      ...Array.from({ length: 100 }, (_, i) => idleRow(`solo-${i}`, `oc_solo_${i}`, 1000 - i)),
    ];
    const headR = renderKanban(headRows);
    expect(clusterOf(todoCol(headR), 'oc_busy')).toBeTruthy();
    expect(cardCount(todoCol(headR))).toBe(KANBAN_COLUMN_PAGE - 1);
    expect(showMore(todoCol(headR))?.props.children).toContain('41');
    act(() => showMore(todoCol(headR))!.props.onClick());
    expect(cardCount(todoCol(headR))).toBe(100);
    expect(showMore(todoCol(headR))).toBeUndefined();
  });
});

describe('SessionsKanbanView history preview hotspot', () => {
  const PREVIEW_ROW = {
    sessionId: 's_preview', chatId: 'oc_preview', title: '预览热区',
    larkAppId: 'app_preview', cliId: 'claude', status: 'idle', lastMessageAt: 1,
    previewUserText: '帮我修复看板预览点击问题',
    previewBotState: 'replied',
    previewBotText: '好的，我来处理。',
  };

  const cardNode = (renderer: TestRenderer.ReactTestRenderer, id: string): ReactTestInstance =>
    renderer.root.find(node => node.type === 'article' && node.props['data-id'] === id);

  const previewNode = (renderer: TestRenderer.ReactTestRenderer): ReactTestInstance =>
    renderer.root.find(node =>
      (node.type === 'button' || node.type === 'p')
      && typeof node.props.className === 'string'
      && node.props.className.split(/\s+/).includes('kanban-card-preview'));

  const plainCardClickEvent = () => ({
    target: { closest: () => null },
    shiftKey: false, metaKey: false, ctrlKey: false,
  });

  it('clicking the preview opens history, stops propagation and cancels the pending detail timer', () => {
    vi.useFakeTimers();
    const onDetails = vi.fn();
    const onHistory = vi.fn();
    const row = { ...PREVIEW_ROW, capabilities: { history: true } };
    const renderer = renderKanban([row], { onDetails, onHistory });

    const preview = previewNode(renderer);
    // 可点击热区是真实 <button>：Enter/Space 由浏览器原生触发 click，无需自写键盘处理。
    expect(preview.type).toBe('button');
    expect(preview.props.type).toBe('button');
    expect(preview.props.className).toContain('kanban-card-preview-history');
    expect(preview.props.title).toBe(t('sessions.kanban.previewHistoryHint'));
    expect(preview.props['aria-haspopup']).toBe('dialog');
    expect(preview.props.children).toBe(PREVIEW_ROW.previewBotText);

    // 先在卡片普通区域点一下：整卡详情打开被延后 220ms（双击改名靠 cancelOpen 取消它）。
    act(() => { cardNode(renderer, row.sessionId).props.onClick(plainCardClickEvent()); });

    const stopPropagation = vi.fn();
    act(() => { preview.props.onClick({ stopPropagation } as any); });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onHistory).toHaveBeenCalledTimes(1);
    expect(onHistory.mock.calls[0][0].sessionId).toBe(row.sessionId);

    // 被 cancelOpen 撤掉的详情定时器不得在 220ms 后补弹。
    act(() => { vi.advanceTimersByTime(300); });
    expect(onDetails).not.toHaveBeenCalled();
  });

  it('keeps a preview hotspot for projected rows and hydrates it on pointer intent', () => {
    vi.useFakeTimers();
    const hydrate = vi.spyOn(store, 'ensureSessionPreview').mockResolvedValue();
    const row = { ...PREVIEW_ROW, previewUserText: undefined, previewBotText: undefined,
      previewUserAt: undefined, previewBotAt: undefined, previewUserAvailable: true, previewBotAvailable: true,
      capabilities: { history: false } };
    const renderer = renderKanban([row]);
    const preview = previewNode(renderer);
    expect(preview.props.children).toBe('…');
    act(() => { preview.props.onPointerEnter({ pointerType: 'mouse' }); });
    expect(hydrate).toHaveBeenCalledWith(row.sessionId);
  });

  it('renders retained compact snippets on first paint and still hydrates full text on hover', () => {
    vi.useFakeTimers();
    const hydrate = vi.spyOn(store, 'ensureSessionPreview').mockResolvedValue();
    // Shape produced by projectSessionRowsForList after the compact-retention fix:
    // compact fields survive, full transcripts are omitted.
    const row = {
      ...PREVIEW_ROW,
      previewUserFullText: undefined, previewBotFullText: undefined,
      previewUserAvailable: true, previewBotAvailable: true,
      capabilities: { history: true },
    };
    const renderer = renderKanban([row]);
    const preview = previewNode(renderer);
    expect(preview.props.children).toBe(PREVIEW_ROW.previewBotText);
    act(() => { preview.props.onPointerEnter({ pointerType: 'mouse' }); });
    expect(hydrate).toHaveBeenCalledWith(row.sessionId);
  });

  it('falls back to a read-only preview paragraph when history is unsupported and keeps card details click', () => {
    vi.useFakeTimers();
    const onDetails = vi.fn();
    const onHistory = vi.fn();
    const row = { ...PREVIEW_ROW, capabilities: { history: false } };
    const renderer = renderKanban([row], { onDetails, onHistory });

    const preview = previewNode(renderer);
    expect(preview.type).toBe('p');
    expect(preview.props.className).toBe('kanban-card-preview');
    expect(preview.props.onClick).toBeUndefined();
    expect(preview.props.title).toBeUndefined();

    // 无 history 能力时预览不拦截：点击落到整卡的延迟打开详情路径。
    act(() => { cardNode(renderer, row.sessionId).props.onClick(plainCardClickEvent()); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onDetails.mock.calls[0][0].sessionId).toBe(row.sessionId);
    expect(onHistory).not.toHaveBeenCalled();
  });
});
