import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { KANBAN_COLUMN_PAGE, SessionsKanbanView } from '../src/dashboard/web/sessions-kanban.js';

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
afterEach(() => { vi.useRealTimers(); });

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
