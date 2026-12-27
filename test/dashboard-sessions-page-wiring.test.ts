import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 看板视图换成记录 props 的替身：只看会话页交给它的回调引用，不渲染卡片。
const kanbanRenders = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../src/dashboard/web/sessions-kanban.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/dashboard/web/sessions-kanban.js')>(),
  SessionsKanbanView: (props: Record<string, unknown>) => {
    kanbanRenders.push(props);
    return null;
  },
}));
vi.mock('../src/dashboard/web/groups-api.js', () => ({
  fetchGroupsNamesSnapshot: vi.fn(async () => ({ bots: [], chats: [] })),
}));
vi.mock('../src/dashboard/web/toast.js', () => ({
  toast: vi.fn(),
  ToastStack: () => null,
}));

import { SessionsPage, requestSessionLocate } from '../src/dashboard/web/sessions-page.js';
import { toast } from '../src/dashboard/web/toast.js';
import { workbenchSessionTitle } from '../src/dashboard/web/agent-workbench-model.js';
import { publishProviderRoster } from '../src/dashboard/web/provider-roster.js';
import { store } from '../src/dashboard/web/store.js';
import { t } from '../src/dashboard/web/ui.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { SESSION_SCOPE_ANY, SESSION_SCOPE_OPEN, SESSION_SCOPE_RESIDENT } from '../src/dashboard/web/sessions.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  store.acceptTitleMode('task');
  kanbanRenders.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function stubBrowser(): void {
  const storage = new Map<string, string>();
  // 页面里的 base-ui 控件在 layout effect 里做 instanceof 判断；没有 DOM 构造器时会直接抛错。
  class FakeElement {}
  class FakeHTMLElement extends FakeElement {}
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('window', {
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
    location: { hash: '#/sessions', protocol: 'https:', origin: 'https://fixture.invalid', hostname: 'fixture.invalid' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: () => 0,
    clearInterval: () => undefined,
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  vi.stubGlobal('document', {
    getElementById: () => null,
    documentElement: { lang: '', dataset: {} },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

describe('sessions page wiring', () => {
  it('shares the title choice with the workbench and never renames a session on mode changes', async () => {
    stubBrowser();
    const row = { sessionId: 'task', status: 'working', workerPid: 101, cliId: 'codex',
      title: '@助手 介绍', previewCliTitle: '项目导览', previewTaskTitle: '定位通知链接' };
    store.replaceSnapshot([row], null);
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    await act(async () => { renderer!.root.findByProps({ 'data-view': 'table' }).props.onClick(); });
    for (const [mode, expected] of [['summary', '项目导览'], ['original', '@助手 介绍'], ['task', '定位通知链接']]) {
      await act(async () => { store.applySse('dashboard.sessionTitleMode', { mode }); });
      const titleMode = store.getSnapshot().sessionTitleMode;
      expect(workbenchSessionTitle({ ...row, titleMode })).toBe(expected);
      expect(renderer!.root.findByProps({ className: 'sessions-table-text-cell' }).props.title).toBe(expected);
      expect(row.title).toBe('@助手 介绍');
    }
  });

  it('queries closed history only when the scope and task filter can include closed rows', async () => {
    stubBrowser();
    vi.useFakeTimers();
    const search = vi.spyOn(store, 'searchClosedSessions').mockResolvedValue(undefined);
    store.replaceSessionsSnapshot([{ sessionId: 'sample', status: 'working', workerPid: 101 }], { closedCursor: 'next', closedTotal: 100 });
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    const statusMenu = () => renderer!.root.find(node => node.type === DropdownMenu && String(node.props.className).includes('sessions-status-filter'));
    await act(async () => { statusMenu().props.onChange('working'); });
    await act(async () => { renderer!.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'sample' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(search).not.toHaveBeenCalled();
    await act(async () => { statusMenu().props.onChange(''); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(search).toHaveBeenCalledExactlyOnceWith('sample');
    await act(async () => { renderer!.root.find(node => node.type === 'button' && node.props['data-runtime-filter'] === 'resident').props.onClick(); });
    await act(async () => { renderer!.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'other' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('queries full session content for the sessions-page search owner', async () => {
    stubBrowser();
    vi.useFakeTimers();
    const search = vi.spyOn(store, 'searchContent').mockResolvedValue(undefined);
    store.replaceSessionsSnapshot([{ sessionId: 'sample', status: 'working', workerPid: 101 }], { closedCursor: null, closedTotal: 0 });
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    await act(async () => { renderer!.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'transcript phrase' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(search).toHaveBeenCalledExactlyOnceWith('transcript phrase', 'sessions');
  });

  it('cancels a pending closed-history search when a task filter is applied before its debounce expires', async () => {
    stubBrowser();
    vi.useFakeTimers();
    const search = vi.spyOn(store, 'searchClosedSessions').mockResolvedValue(undefined);
    store.replaceSessionsSnapshot([{ sessionId: 'sample', status: 'working', workerPid: 101 }], { closedCursor: 'next', closedTotal: 100 });
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    await act(async () => { renderer!.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'sample' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await act(async () => {
      renderer!.root.find(node => node.type === DropdownMenu && String(node.props.className).includes('sessions-status-filter')).props.onChange('working');
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(search).not.toHaveBeenCalled();
  });

  it('combines independent scope and task filters, with synchronized chips and live counts across views', async () => {
    stubBrowser();
    const rows = [
      { sessionId: 'idle', status: 'idle', workerPid: 101, cliId: 'claude', title: 'alpha' },
      { sessionId: 'work', status: 'working', workerPid: 102, cliId: 'codex', title: 'beta' },
      { sessionId: 'sleep', status: 'dormant', workerPid: null, cliId: 'codex', title: 'beta' },
      { sessionId: 'closed', status: 'closed', workerPid: 103, cliId: 'codex', title: 'beta' },
    ];
    store.replaceSnapshot(rows, null);
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    const chip = (kind: string) => renderer!.root.find(node => node.type === 'button' && node.props['data-runtime-filter'] === kind);
    const statusMenu = () => renderer!.root.find(node => node.type === DropdownMenu && String(node.props.className).includes('sessions-status-filter'));
    const scopeMenu = () => renderer!.root.find(node => node.type === DropdownMenu && String(node.props.className).includes('sessions-scope-filter'));
    const boardIds = () => (kanbanRenders.at(-1)!.rows as Array<{ sessionId: string }>).map(row => row.sessionId);
    const count = (kind: string) => chip(kind).findByType('b').children[0];
    expect(count('logical')).toBe('3');
    expect(chip('logical').props['aria-pressed']).toBe(false);
    await act(async () => { chip('resident').props.onClick(); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_RESIDENT);
    expect(statusMenu().props.value).toBe('');
    expect(boardIds()).toEqual(expect.arrayContaining(['idle', 'work']));
    expect(boardIds()).toHaveLength(2);
    expect(count('dormant')).toBe('1');

    await act(async () => { statusMenu().props.onChange('working'); });
    expect(chip('resident').props['aria-pressed']).toBe(true);
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_RESIDENT);
    expect(boardIds()).toEqual(['work']);
    expect(count('logical')).toBe('1');
    expect(count('dormant')).toBe('0');

    await act(async () => { chip('dormant').props.onClick(); });
    expect(statusMenu().props.value).toBe('working');
    expect(renderer!.root.findAllByProps({ className: 'sessions-filter-empty' })).toHaveLength(1);
    await act(async () => {
      renderer!.root.find(node => node.type === 'button' && node.children.includes(t('sessions.runtime.clearTaskStatus'))).props.onClick();
    });
    expect(scopeMenu().props.value).toBe('dormant');
    expect(boardIds()).toEqual(['sleep']);
    await act(async () => { chip('resident').props.onClick(); });

    await act(async () => { chip('dormant').props.onClick(); });
    expect(boardIds()).toEqual(['sleep']);
    await act(async () => { chip('dormant').props.onClick(); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_OPEN);
    expect(boardIds()).toHaveLength(3);
    await act(async () => { renderer!.root.find(node => node.type === 'button' && node.props['data-view'] === 'table').props.onClick(); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_OPEN);
    expect(renderer!.root.findAll(node => node.type === 'tr' && node.props['data-id']).map(node => node.props['data-id'])).not.toContain('closed');

    await act(async () => { scopeMenu().props.onChange(SESSION_SCOPE_ANY); });
    await act(async () => { renderer!.root.find(node => node.type === 'button' && node.props['data-view'] === 'kanban').props.onClick(); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_ANY);
    await act(async () => { renderer!.root.find(node => node.type === 'button' && node.props['data-view'] === 'table').props.onClick(); });
    expect(renderer!.root.findAll(node => node.type === 'tr' && node.props['data-id']).map(node => node.props['data-id'])).toContain('closed');

    await act(async () => { renderer!.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'beta' } }); });
    expect(count('logical')).toBe('2');
    await act(async () => { store.applySse('session.update', { sessionId: 'work', patch: { status: 'dormant', workerPid: null } }); });
    expect(count('resident')).toBe('0');
    await act(async () => { chip('resident').props.onClick(); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_RESIDENT);
    expect(renderer!.root.findAllByProps({ className: 'sessions-filter-empty' })).toHaveLength(1);
    await act(async () => {
      renderer!.root.find(node => node.type === 'button' && node.children.includes(t('sessions.runtime.showOpen'))).props.onClick();
    });
    expect(renderer!.root.findByProps({ name: 'q' }).props.value).toBe('beta');
    expect(renderer!.root.findAllByProps({ className: 'sessions-filter-empty' })).toHaveLength(0);
  });

  it('does not apply the kanban default collapse to an explicit "all incl. closed" scope, across view switches', async () => {
    stubBrowser();
    const rows = [
      { sessionId: 'idle', status: 'idle', workerPid: 101, cliId: 'claude', title: 'alpha' },
      { sessionId: 'work', status: 'working', workerPid: 102, cliId: 'codex', title: 'beta' },
      { sessionId: 'sleep', status: 'dormant', workerPid: null, cliId: 'codex', title: 'beta' },
      { sessionId: 'closed', status: 'closed', workerPid: 103, cliId: 'codex', title: 'beta' },
    ];
    store.replaceSnapshot(rows, null);
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    await act(async () => { await Promise.resolve(); });
    const scopeMenu = () => renderer!.root.find(node => node.type === DropdownMenu && String(node.props.className).includes('sessions-scope-filter'));
    const boardIds = () => (kanbanRenders.at(-1)!.rows as Array<{ sessionId: string }>).map(row => row.sessionId).sort();
    const tableIds = () => renderer!.root.findAll(node => node.type === 'tr' && node.props['data-id']).map(node => node.props['data-id']);
    const viewButton = (view: string) => renderer!.root.find(node => node.type === 'button' && node.props['data-view'] === view);
    const allIds = ['closed', 'idle', 'sleep', 'work'];

    // 空 scope 是看板视图默认：无待办的普通空闲与无近期轮次的休眠行按既有规则离板。
    expect(boardIds()).toEqual(['closed', 'work']);

    // R2 P2 回归：显式选择「全部（含已关闭）」后，看板不得再套用默认收起规则。
    await act(async () => { scopeMenu().props.onChange(SESSION_SCOPE_ANY); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_ANY);
    expect(boardIds()).toEqual(allIds);

    // 表格下显式「全部」四行都在；切回看板后显式 scope 仍然生效、不得重新收起。
    await act(async () => { viewButton('table').props.onClick(); });
    expect(tableIds().sort()).toEqual(allIds);
    await act(async () => { viewButton('kanban').props.onClick(); });
    expect(scopeMenu().props.value).toBe(SESSION_SCOPE_ANY);
    expect(boardIds()).toEqual(allIds);

    // 统计容器从 span 改为 button 组后仍保留旧版 aria-live 播报语义。
    expect(renderer!.root.findByProps({ className: 'session-runtime-stats' }).props['aria-live']).toBe('polite');
  });

  // KanbanCard 的 memo 比较器逐个比较回调引用（卡片多时全量重渲染一次点选阻塞约 2s）。
  // 会话页每次重渲染（每条 SSE、每次 store emit）都必须交出同一组函数，否则 memo 全部失效。
  it('hands the kanban the same callback references across page re-renders', async () => {
    stubBrowser();
    store.replaceSnapshot([
      { sessionId: 'lark-1', status: 'working', larkAppId: 'cli_a', cliId: 'claude', title: 'one' },
      {
        sessionId: 'wecom:cfg:core:1', provider: 'wecom', providerBotId: 'cfg', status: 'working', cliId: 'codex',
        title: 'two', capabilities: { interrupt: true, history: true },
      },
    ], null);

    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    expect(kanbanRenders.length).toBeGreaterThan(0);
    const before = kanbanRenders.at(-1)!;
    const renderedBefore = kanbanRenders.length;

    await act(async () => { store.setOnline(!store.getSnapshot().online); });
    expect(kanbanRenders.length).toBeGreaterThan(renderedBefore);
    const after = kanbanRenders.at(-1)!;

    const callbackNames = Object.keys(before).filter(name => typeof before[name] === 'function');
    expect(callbackNames).toContain('onInterrupt');
    const changed = callbackNames.filter(name => after[name] !== before[name]);
    expect(changed).toEqual([]);
  });

  it('offers platform source filters only when WeCom bots or sessions exist', async () => {
    stubBrowser();
    const sourceValues = () => renderer!.root
      .find(node => typeof node.type !== 'string' && node.props.name === t('sessions.filters.source'))
      .props.options.map((option: { value: string }) => option.value);

    publishProviderRoster('wecom', 0);
    store.replaceSnapshot([{ sessionId: 'lark-1', status: 'working', larkAppId: 'cli_a', cliId: 'claude' }], null);
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    expect(sourceValues()).toEqual(['no', 'yes']);

    await act(async () => { publishProviderRoster('wecom', 1); });
    expect(sourceValues()).toEqual(['wecom', 'lark', 'no', 'yes']);

    await act(async () => { publishProviderRoster('wecom', 0); });
    await act(async () => {
      store.replaceSnapshot([
        { sessionId: 'lark-1', status: 'working', larkAppId: 'cli_a', cliId: 'claude' },
        { sessionId: 'wecom:cfg:core:1', provider: 'wecom', providerBotId: 'cfg', status: 'working', cliId: 'codex' },
      ], null);
    });
    expect(sourceValues()).toEqual(['wecom', 'lark', 'no', 'yes']);
  });
});

describe('requestSessionLocate body-read classification', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('classifies a broken response body on HTTP 200 as a network failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new TypeError('terminated'); },
    })));
    await expect(requestSessionLocate('s1', {})).resolves.toEqual({ ok: false, failure: 'network' });
  });

  it('treats a valid ok envelope as success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    })));
    await expect(requestSessionLocate('s1', {})).resolves.toEqual({ ok: true });
  });

  it('classifies a complete JSON error envelope as http with status and body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ ok: false, error: 'session_not_found' }),
    })));
    const result = await requestSessionLocate('s1', {});
    expect(result).toEqual({ ok: false, failure: 'http', status: 404, body: { ok: false, error: 'session_not_found' } });
  });
});

describe('requestSessionLocate workbench scope', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('surfaces the workbench-only 401 scope for caller guidance', async () => {
    const headers = { get: (name: string) => (name.toLowerCase() === 'x-botmux-auth-scope' ? 'workbench' : null) };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 401, headers, json: async () => ({}),
    })));
    const result = await requestSessionLocate('s1', {});
    expect(result.failure).toBe('http');
    if (result.failure === 'http') {
      expect(result.status).toBe(401);
      expect(result.workbenchDenial).toBeTruthy();
    }
  });

  it('does not mark ordinary dashboard 401 as workbench denial', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 401,
      headers: { get: () => null }, json: async () => ({}),
    })));
    const result = await requestSessionLocate('s1', {});
    expect(result).toEqual({ ok: false, failure: 'http', status: 401, body: {}, workbenchDenial: undefined });
  });
});

describe('locateSession visible 401 guidance', () => {
  async function mountWithLocateScope(scope: string | null) {
    vi.mocked(toast).mockClear();
    stubBrowser();
    (globalThis.document as any).querySelector = () => null;
    store.replaceSnapshot([{
      sessionId: 's1', status: 'working', workerPid: 1, cliId: 'codex',
      title: 't', capabilities: { locate: true },
    }], null);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/locate')) {
        // 401 且响应体下载断流：scope 分类必须仍生效，不能降级成 network。
        return {
          ok: false, status: 401,
          headers: { get: (h: string) => (h.toLowerCase() === 'x-botmux-auth-scope' ? scope : null) },
          json: async () => { throw new TypeError('terminated'); },
        };
      }
      return new Response('{}', { status: 404 });
    }));
    await act(async () => { renderer = TestRenderer.create(React.createElement(SessionsPage)); });
    const holder = renderer!.root.findAll(n => typeof (n.props as any)?.locateSession === 'function')[0];
    expect(holder, 'locateSession prop holder').toBeTruthy();
    return holder.props.locateSession as (row: any) => Promise<boolean>;
  }

  it('toasts workbench-only guidance for a workbench-scoped 401', async () => {
    const locate = await mountWithLocateScope('workbench');
    let ok: boolean | undefined;
    await act(async () => { ok = await locate({ sessionId: 's1', capabilities: { locate: true } }); });
    expect(ok).toBe(false);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining(t('loadFailure.workbenchOnly')), { kind: 'error' });
  });

  it('stays silent for an ordinary Dashboard 401 (global login overlay handles it)', async () => {
    const locate = await mountWithLocateScope(null);
    await act(async () => { await locate({ sessionId: 's1', capabilities: { locate: true } }); });
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('requestSessionLocate 401 precedence over a broken body', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('workbench 401 + json reject stays http/401 with guidance, not network', async () => {
    const headers = { get: (n: string) => (n.toLowerCase() === 'x-botmux-auth-scope' ? 'workbench' : null) };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 401, headers,
      json: async () => { throw new TypeError('terminated'); },
    })));
    const result = await requestSessionLocate('s1', {});
    expect(result.failure).toBe('http');
    if (result.failure === 'http') {
      expect(result.status).toBe(401);
      expect(result.workbenchDenial).toBeTruthy();
      expect(result.body).toBeUndefined();
    }
  });

  it('ordinary 401 + json reject stays http/401 without workbench guidance', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 401, headers: { get: () => null },
      json: async () => { throw new TypeError('terminated'); },
    })));
    const result = await requestSessionLocate('s1', {});
    expect(result).toEqual({ ok: false, failure: 'http', status: 401, body: undefined, workbenchDenial: undefined });
  });
});
