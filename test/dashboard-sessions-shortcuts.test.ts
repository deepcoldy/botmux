import React, { createElement, useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideSessionsSearchEscapeAction,
  hasOpenBlockingDomOverlay,
  isEditableShortcutTarget,
  resolveDeferredSessionSearchQuery,
  shouldFocusSessionsSearchOnKeyDown,
} from '../src/dashboard/web/sessions-shortcuts.js';
import {
  SessionsFilters,
  SessionsPage,
  postSessionLocate,
} from '../src/dashboard/web/sessions-page.js';
import type { SessionRowFilters } from '../src/dashboard/web/sessions.js';
import { store } from '../src/dashboard/web/store.js';
import { t } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];

afterEach(async () => {
  for (const r of activeRenderers.splice(0)) {
    await act(async () => r.unmount());
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const emptyFilters = (patch: Partial<SessionRowFilters> = {}): SessionRowFilters => ({
  q: '',
  scope: '',
  status: '',
  adopt: '',
  bot: '',
  chat: '',
  cli: '',
  showUnknownChats: true,
  ...patch,
});

const noopIdleCleanup = {
  busy: false,
  hours: 24 as const,
  status: '',
  countForHours: () => ({ idle: 0, dormant: 0 }),
  onRun: async () => undefined,
};

describe('sessions-shortcuts pure helpers', () => {
  it('focuses search on bare "/" when no overlay or editable element owns focus', () => {
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', target: { tagName: 'BODY' } })).toBe(true);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', target: { tagName: 'DIV' } })).toBe(true);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', target: null })).toBe(true);
  });

  it('ignores non-slash keys, modifier combos, prevented events and IME composition', () => {
    expect(shouldFocusSessionsSearchOnKeyDown({ key: 'k' })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '?' })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', ctrlKey: true })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', metaKey: true })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', altKey: true })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', defaultPrevented: true })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', isComposing: true })).toBe(false);
  });

  it('does not hijack focus when target is editable or inside an xterm terminal', () => {
    for (const tagName of ['INPUT', 'input', 'TEXTAREA', 'SELECT']) {
      expect(isEditableShortcutTarget({ tagName })).toBe(true);
      expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', target: { tagName } })).toBe(false);
    }
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/', target: { tagName: 'DIV', isContentEditable: true } })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({
      key: '/',
      target: { tagName: 'SPAN', closest: selector => (selector.includes('.xterm') ? {} : null) },
    })).toBe(false);
  });

  it('blocks shortcut while a modal, drawer or DOM dialog overlay is open', () => {
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/' }, { hasBlockingOverlay: true })).toBe(false);
    expect(shouldFocusSessionsSearchOnKeyDown({ key: '/' }, { hasDomOverlay: true })).toBe(false);
  });

  it('detects visible blocking DOM overlays while skipping hidden or zero-rect nodes', () => {
    expect(hasOpenBlockingDomOverlay(null)).toBe(false);
    expect(hasOpenBlockingDomOverlay({
      querySelectorAll: () => [{ hidden: true }, { getClientRects: () => ({ length: 0 }) }] as any,
    })).toBe(false);
    expect(hasOpenBlockingDomOverlay({
      querySelectorAll: () => [{ hidden: false, getClientRects: () => ({ length: 1 }) }] as any,
    })).toBe(true);
  });

  it('clears non-empty search on Escape and blurs when already empty', () => {
    expect(decideSessionsSearchEscapeAction('codex')).toBe('clear');
    expect(decideSessionsSearchEscapeAction(' ')).toBe('clear');
    expect(decideSessionsSearchEscapeAction('')).toBe('blur');
  });

  it('restores immediately on empty search while keeping deferred value for non-empty typing', () => {
    expect(resolveDeferredSessionSearchQuery('', 'previous-query')).toBe('');
    expect(resolveDeferredSessionSearchQuery('codex-2', 'codex')).toBe('codex');
    expect(resolveDeferredSessionSearchQuery('codex', 'codex')).toBe('codex');
  });
});

describe('SessionsFilters toolbar behavior', () => {
  it('captures input value eagerly so deferred functional updaters never dereference a nulled SyntheticEvent', () => {
    const queuedUpdaters: Array<(prev: SessionRowFilters) => SessionRowFilters> = [];
    const setFilters = vi.fn((updater: (prev: SessionRowFilters) => SessionRowFilters) => {
      queuedUpdaters.push(updater);
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(SessionsFilters, {
        botOptions: [],
        chatOptions: [],
        filters: emptyFilters(),
        viewMode: 'table',
        idleCleanup: noopIdleCleanup,
        showIdleCleanup: false,
        setFilters,
      }));
    });
    activeRenderers.push(renderer);

    const searchInput = renderer.root.findByProps({ name: 'q' });
    const firstEvent: { currentTarget: { value: string } | null } = { currentTarget: { value: 'alpha' } };
    const secondEvent: { currentTarget: { value: string } | null } = { currentTarget: { value: 'alpha-beta' } };

    act(() => {
      searchInput.props.onChange(firstEvent);
      firstEvent.currentTarget = null;
      searchInput.props.onChange(secondEvent);
      secondEvent.currentTarget = null;
    });

    expect(queuedUpdaters).toHaveLength(2);
    const afterFirst = queuedUpdaters[0]!(emptyFilters({ bot: 'bot_1' }));
    const afterSecond = queuedUpdaters[1]!(afterFirst);
    expect(afterFirst).toMatchObject({ q: 'alpha', bot: 'bot_1' });
    expect(afterSecond).toMatchObject({ q: 'alpha-beta', bot: 'bot_1' });
  });

  it('shows the clear button only when a query exists, clears only q and refocuses the search input', () => {
    const focus = vi.fn();
    function Harness() {
      const [filters, setFilters] = useState<SessionRowFilters>(() => emptyFilters({ q: '', bot: 'bot_1' }));
      return createElement(SessionsFilters, {
        botOptions: [{ value: 'bot_1', label: 'Bot 1' }],
        chatOptions: [],
        filters,
        viewMode: 'table',
        idleCleanup: noopIdleCleanup,
        showIdleCleanup: false,
        setFilters,
      });
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(Harness), {
        createNodeMock: element => (element.type === 'input' && element.props.name === 'q' ? { focus, blur: vi.fn() } : null),
      });
    });
    activeRenderers.push(renderer);

    expect(renderer.root.findAllByProps({ 'data-action': 'clear-search' })).toHaveLength(0);

    act(() => {
      renderer.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'release' } });
    });
    const clearBtn = renderer.root.findByProps({ 'data-action': 'clear-search' });
    expect(clearBtn.props['aria-label']).toBe(t('sessions.filters.clear'));
    expect(clearBtn.children).toContain('×');

    act(() => {
      clearBtn.props.onClick();
    });
    expect(renderer.root.findByProps({ name: 'q' }).props.value).toBe('');
    expect(renderer.root.findAllByProps({ 'data-action': 'clear-search' })).toHaveLength(0);
    expect(focus).toHaveBeenCalledTimes(1);
    // Clearing search keeps other active filters (like bot) intact.
    expect(renderer.root.findAllByProps({ className: 'sessions-filter-clear' })).toHaveLength(1);
  });

  it('clears query on first Escape and blurs input on second Escape when already empty', () => {
    function Harness() {
      const [filters, setFilters] = useState<SessionRowFilters>(() => emptyFilters({ q: 'worker' }));
      return createElement(SessionsFilters, {
        botOptions: [],
        chatOptions: [],
        filters,
        viewMode: 'table',
        idleCleanup: noopIdleCleanup,
        showIdleCleanup: false,
        setFilters,
      });
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(Harness));
    });
    activeRenderers.push(renderer);

    const blur = vi.fn();
    const firstPrevent = vi.fn();
    const firstStop = vi.fn();
    act(() => {
      renderer.root.findByProps({ name: 'q' }).props.onKeyDown({
        key: 'Escape',
        preventDefault: firstPrevent,
        stopPropagation: firstStop,
        currentTarget: { blur },
      });
    });
    expect(renderer.root.findByProps({ name: 'q' }).props.value).toBe('');
    expect(firstPrevent).toHaveBeenCalledTimes(1);
    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(blur).not.toHaveBeenCalled();

    const secondPrevent = vi.fn();
    const secondStop = vi.fn();
    act(() => {
      renderer.root.findByProps({ name: 'q' }).props.onKeyDown({
        key: 'Escape',
        preventDefault: secondPrevent,
        stopPropagation: secondStop,
        currentTarget: { blur },
      });
    });
    expect(secondPrevent).toHaveBeenCalledTimes(1);
    expect(secondStop).toHaveBeenCalledTimes(1);
    expect(blur).toHaveBeenCalledTimes(1);
  });
});

describe('SessionsPage global "/" shortcut and immediate clear restore', () => {
  function stubBrowserEnv() {
    const storage = new Map<string, string>();
    const docListeners = new Map<string, Set<(event: any) => void>>();
    let openDialogs: Array<{ hidden?: boolean; getClientRects?: () => { length: number } }> = [];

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
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"bots":[],"chats":[]}', { status: 200 })));
    vi.stubGlobal('document', {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector.includes('dialog') ? openDialogs : []),
      documentElement: { lang: '', dataset: {} },
      addEventListener: (type: string, fn: (event: any) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: any) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    });

    const dispatchKeyDown = (event: Record<string, unknown>) => {
      for (const listener of [...(docListeners.get('keydown') ?? [])]) {
        listener(event);
      }
    };
    const setOpenDialogs = (dialogs: typeof openDialogs) => { openDialogs = dialogs; };
    return { dispatchKeyDown, setOpenDialogs };
  }

  it('focuses and selects the search box on "/" unless blocked by editable focus, modifiers or open dialogs', async () => {
    const env = stubBrowserEnv();
    store.replaceSnapshot([
      { sessionId: 's-alpha', status: 'working', workerPid: 101, cliId: 'codex', title: 'Alpha task' },
      { sessionId: 's-beta', status: 'idle', workerPid: 102, cliId: 'codex', title: 'Beta task' },
    ], null);

    const focus = vi.fn();
    const select = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(SessionsPage), {
        createNodeMock: element => (element.type === 'input' && element.props.name === 'q' ? { focus, select } : null),
      });
    });
    activeRenderers.push(renderer);

    // 切到表格视图，方便同时验证过滤与清空恢复
    await act(async () => {
      renderer.root.findByProps({ 'data-view': 'table' }).props.onClick();
    });

    const okPrevent = vi.fn();
    act(() => {
      env.dispatchKeyDown({ key: '/', target: { tagName: 'BODY' }, preventDefault: okPrevent });
    });
    expect(okPrevent).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);

    // 焦点在 INPUT 内或按下修饰键时不拦截
    const ignoredPrevent = vi.fn();
    act(() => {
      env.dispatchKeyDown({ key: '/', target: { tagName: 'INPUT' }, preventDefault: ignoredPrevent });
      env.dispatchKeyDown({ key: '/', ctrlKey: true, target: { tagName: 'BODY' }, preventDefault: ignoredPrevent });
    });
    expect(ignoredPrevent).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);

    // 有阻塞型弹窗打开时不拦截
    env.setOpenDialogs([{ hidden: false, getClientRects: () => ({ length: 1 }) }]);
    act(() => {
      env.dispatchKeyDown({ key: '/', target: { tagName: 'BODY' }, preventDefault: ignoredPrevent });
    });
    expect(ignoredPrevent).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
    env.setOpenDialogs([]);

    // 输入过滤并点击一键清空，验证立即恢复全部行并重新聚焦
    await act(async () => {
      renderer.root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'Beta' } });
    });
    const tableIds = () => renderer.root.findAll(n => n.type === 'tr' && n.props['data-id']).map(n => n.props['data-id']);
    expect(tableIds()).toEqual(['s-beta']);

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'clear-search' }).props.onClick();
    });
    expect(tableIds()).toEqual(expect.arrayContaining(['s-alpha', 's-beta']));
    expect(tableIds()).toHaveLength(2);
    expect(focus).toHaveBeenCalledTimes(2);
  });
});

describe('postSessionLocate CSRF seam', () => {
  it('posts to /api/sessions/:id/locate with controlCsrfHeaders() when meta token is present', async () => {
    vi.stubGlobal('document', {
      querySelector: (selector: string) => (
        selector === 'meta[name="botmux-csrf"]'
          ? { getAttribute: (name: string) => (name === 'content' ? '  csrf-secret-token  ' : null) }
          : null
      ),
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const stubFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ ok: true }),
      } as unknown as Response;
    });

    const result = await postSessionLocate('wecom:cfg/room 1', stubFetch as unknown as typeof fetch);
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([{
      url: '/api/sessions/wecom%3Acfg%2Froom%201/locate',
      init: {
        method: 'POST',
        headers: { 'x-botmux-csrf': 'csrf-secret-token' },
      },
    }]);
  });

  it('sends empty headers without throwing when no CSRF meta tag exists and preserves error classification', async () => {
    vi.stubGlobal('document', {
      querySelector: () => null,
    });
    const stubFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toEqual({});
      return {
        ok: false,
        status: 401,
        headers: { get: (name: string) => (name.toLowerCase() === 'x-botmux-auth-scope' ? 'workbench' : null) },
        json: async () => { throw new TypeError('stream interrupted'); },
      } as unknown as Response;
    });

    const result = await postSessionLocate('s-1', stubFetch as unknown as typeof fetch);
    expect(result.ok).toBe(false);
    if (!result.ok && result.failure === 'http') {
      expect(result.status).toBe(401);
      expect(result.workbenchDenial).toBeTruthy();
    }
  });
});
