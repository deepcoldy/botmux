import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentWorkbenchView,
  type AgentWorkbenchViewProps,
} from '../src/dashboard/web/agent-workbench-view.js';
import {
  TERMINAL_FOLLOW_DEBOUNCE_MS,
  WORKBENCH_MAIN_MIN_WIDTH,
  clampRailWidthForViewport,
  classifySearchInputKey,
  computeResizedRailWidth,
  createDebouncedTerminalFollow,
  isEditableTarget,
  isSearchShortcutKey,
  isSessionListNavigationKey,
  maxRailWidthForViewport,
  resolveFirstMatchingSessionId,
  resolveSearchEscapeFocusTarget,
  sessionOptionDomId,
  shouldRestoreStolenTerminalFocus,
} from '../src/dashboard/web/agent-workbench-keyboard-helpers.js';
import {
  TerminalPane,
} from '../src/dashboard/web/agent-workbench-panes.js';
import type { WorkbenchApi } from '../src/dashboard/web/agent-workbench-api.js';
import type { WorkbenchCapabilities } from '../src/dashboard/web/agent-workbench-capabilities.js';
import {
  WORKBENCH_RAIL_MAX,
  WORKBENCH_RAIL_MIN,
  type WorkbenchSessionRow,
} from '../src/dashboard/web/agent-workbench-model.js';
import type { WorkbenchStorage } from '../src/dashboard/web/agent-workbench-storage.js';

const FULL_CAPABILITIES: WorkbenchCapabilities = {
  canLocate: true,
  canControl: true,
  canInteract: true,
};
const NOW = 1_900_000_001_000;
const LOCATION = { protocol: 'http:', origin: 'http://dashboard.test', hostname: 'dashboard.test' };
const RAIL_PREFS_KEY = 'botmux.agent-workbench.rail.v1';

class MemoryStorage implements WorkbenchStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

function makeSession(sessionId: string, title: string, lastMessageAt: number): WorkbenchSessionRow {
  return {
    sessionId,
    title,
    status: 'working',
    botName: 'Builder',
    cliId: 'codex',
    chatId: `oc_${sessionId}`,
    webPort: 7681,
    proxyPort: 7682,
    lastMessageAt,
  };
}

function sampleSessions(): WorkbenchSessionRow[] {
  return [
    makeSession('session-a', 'Alpha Build', 1_800_000_004_000),
    makeSession('session-b', 'Beta Deploy', 1_800_000_003_000),
    makeSession('session-c', 'Gamma Audit', 1_800_000_002_000),
    makeSession('session-d', 'Delta Release', 1_800_000_001_000),
  ];
}

function createTrackingApi(): { api: WorkbenchApi; controlCalls: string[] } {
  const controlCalls: string[] = [];
  const api: WorkbenchApi = {
    getTerminalControl: async (sessionId: string) => {
      controlCalls.push(sessionId);
      return { mode: 'readonly', owned: false };
    },
    takeoverTerminal: async () => ({ mode: 'controlled', owned: true, expiresAt: NOW + 60_000 }),
    releaseTerminal: async () => ({ mode: 'readonly', owned: false }),
    getPreviewInteraction: async () => ({ mode: 'preview', label: 'PREVIEW', securityNotice: 'notice' }),
    unlockPreview: async () => ({ mode: 'interactive', label: 'INTERACTIVE', securityNotice: 'notice', idleExpiresAt: NOW + 60_000 }),
    touchPreview: async () => ({ mode: 'interactive', label: 'INTERACTIVE', securityNotice: 'notice', idleExpiresAt: NOW + 60_000 }),
    lockPreview: async () => ({ mode: 'preview', label: 'PREVIEW', securityNotice: 'notice' }),
    getH5Context: async () => null,
    getTerminalViewLink: async () => null,
    locateSession: async () => {},
    getStandingLink: async () => null,
  };
  return { api, controlCalls };
}

function buildProps(overrides: Partial<AgentWorkbenchViewProps> = {}): AgentWorkbenchViewProps {
  return {
    sessions: sampleSessions(),
    online: true,
    authenticated: true,
    capabilities: FULL_CAPABILITIES,
    initialSessionId: 'session-a',
    viewportWidth: 1440,
    now: NOW,
    api: createTrackingApi().api,
    storage: null,
    location: LOCATION,
    sdk: null,
    h5Context: null,
    onRouteChange: () => {},
    ...overrides,
  };
}

function activeTerminalSessionId(renderer: TestRenderer.ReactTestRenderer): string | null {
  const panes = renderer.root.findAllByType(TerminalPane);
  return panes.length > 0 ? String(panes[0].props.session.sessionId) : null;
}

function railWidthVar(renderer: TestRenderer.ReactTestRenderer): string {
  const root = renderer.root.findByProps({ className: 'agent-workbench-page' });
  return String((root.props.style as Record<string, string>)['--wb-rail-width']);
}

function rowTerminalButton(renderer: TestRenderer.ReactTestRenderer, title: string): ReactTestInstance {
  return renderer.root.find(node =>
    node.type === 'button'
    && node.props.className === 'wb-session-row-action is-terminal'
    && String(node.props['aria-label'] ?? '').endsWith(`— ${title}`));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('键盘切会话终端防抖策略与组件行为', () => {
  it('createDebouncedTerminalFollow 合并防抖窗口内的连续键盘切换，且立即跟随/取消清空挂起定时器', () => {
    vi.useFakeTimers();
    const followed: string[] = [];
    const scheduler = createDebouncedTerminalFollow({
      delayMs: TERMINAL_FOLLOW_DEBOUNCE_MS,
      onFollow: id => followed.push(id),
    });

    scheduler.schedule('session-b');
    vi.advanceTimersByTime(80);
    scheduler.schedule('session-c');
    vi.advanceTimersByTime(80);
    scheduler.schedule('session-d');
    expect(followed).toEqual([]);
    expect(scheduler.isPending()).toBe(true);
    expect(scheduler.pendingSessionId()).toBe('session-d');

    vi.advanceTimersByTime(TERMINAL_FOLLOW_DEBOUNCE_MS - 1);
    expect(followed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(followed).toEqual(['session-d']);
    expect(scheduler.isPending()).toBe(false);

    // 显式立即跟随取消之前的防抖定时器，零延迟切换且不再回弹旧目标。
    scheduler.schedule('session-b');
    scheduler.followNow('session-a');
    expect(followed).toEqual(['session-d', 'session-a']);
    vi.advanceTimersByTime(TERMINAL_FOLLOW_DEBOUNCE_MS * 2);
    expect(followed).toEqual(['session-d', 'session-a']);

    // cancel（卸载/关闭终端）彻底清掉挂起定时器。
    scheduler.schedule('session-c');
    scheduler.cancel();
    vi.advanceTimersByTime(TERMINAL_FOLLOW_DEBOUNCE_MS * 2);
    expect(followed).toEqual(['session-d', 'session-a']);
  });

  it('在 AgentWorkbenchView 中连续键盘导航只重挂最终停留的会话终端，点击行内终端按钮则零延迟切换', async () => {
    vi.useFakeTimers();
    const { api, controlCalls } = createTrackingApi();
    const routes: string[] = [];
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps({
        api,
        onRouteChange: hash => routes.push(hash),
      })));
    });

    // 先打开 session-a 的终端。
    await act(async () => {
      rowTerminalButton(renderer, 'Alpha Build').props.onClick({ stopPropagation() {} });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(activeTerminalSessionId(renderer)).toBe('session-a');
    expect(controlCalls).toEqual(['session-a']);

    const main = renderer.root.findByProps({ className: 'agent-workbench-page' });
    const listbox = renderer.root.findByProps({ className: 'wb-session-list' });
    const pressListKey = async (key: string) => {
      const event = {
        key,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        target: { tagName: 'DIV', closest: (sel: string) => (sel === '.wb-session-list' ? {} : null) },
        preventDefault: vi.fn(),
      };
      await act(async () => {
        main.props.onKeyDownCapture(event);
        listbox.props.onKeyDown(event);
        main.props.onKeyDown(event);
      });
    };

    // 连续 3 次按 j（session-a → session-b → session-c → session-d），每次间隔 50ms。
    await pressListKey('j');
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await pressListKey('j');
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await pressListKey('j');

    // 真实路由包装层会在 store 驱动的重渲染里解析刚 replaceState 的 hash，并把同一个
    // 会话作为 initialSessionId 回传；这次回写不能取消尚在等待的终端防抖。
    await act(async () => {
      renderer.update(React.createElement(AgentWorkbenchView, buildProps({
        api,
        onRouteChange: hash => routes.push(hash),
        initialSessionId: 'session-d',
      })));
    });

    // 选中态与路由立刻更新到 session-d，但终端尚未对中间会话重挂。
    expect(routes[routes.length - 1]).toContain('session-d');
    expect(activeTerminalSessionId(renderer)).toBe('session-a');
    expect(controlCalls).toEqual(['session-a']);

    // 满 150ms 后一次性重挂到 session-d，绝不经过 session-b / session-c。
    await act(async () => { await vi.advanceTimersByTimeAsync(TERMINAL_FOLLOW_DEBOUNCE_MS); });
    expect(activeTerminalSessionId(renderer)).toBe('session-d');
    expect(controlCalls).toEqual(['session-a', 'session-d']);

    // 键盘刚切向 session-c 处于防抖窗口内，直接点击 session-b 的行内「终端」：立即零延迟切换并取消防抖。
    await pressListKey('k');
    expect(activeTerminalSessionId(renderer)).toBe('session-d');
    await act(async () => {
      rowTerminalButton(renderer, 'Beta Deploy').props.onClick({ stopPropagation() {} });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(activeTerminalSessionId(renderer)).toBe('session-b');

    // 防抖窗口走完也不会被过期的 session-c 覆盖回去。
    await act(async () => { await vi.advanceTimersByTimeAsync(TERMINAL_FOLLOW_DEBOUNCE_MS * 2); });
    expect(activeTerminalSessionId(renderer)).toBe('session-b');
    expect(controlCalls).toEqual(['session-a', 'session-d', 'session-b']);

    // 键盘切向 session-c 后在防抖窗口内卸载组件，不会残留定时器。
    await pressListKey('j');
    act(() => renderer.unmount());
    await act(async () => { await vi.advanceTimersByTimeAsync(TERMINAL_FOLLOW_DEBOUNCE_MS * 2); });
    expect(controlCalls).toEqual(['session-a', 'session-d', 'session-b']);
  });
});

describe('搜索快捷键闭环与防抢焦', () => {
  it('isSearchShortcutKey 排除编辑控件、修饰键与输入法组合态', () => {
    expect(isSearchShortcutKey({ key: '/', target: { tagName: 'DIV' } })).toBe(true);
    expect(isSearchShortcutKey({ key: '/', target: { tagName: 'INPUT' } })).toBe(false);
    expect(isSearchShortcutKey({ key: '/', target: { tagName: 'TEXTAREA' } })).toBe(false);
    expect(isSearchShortcutKey({ key: '/', target: { tagName: 'SELECT' } })).toBe(false);
    expect(isSearchShortcutKey({ key: '/', target: { tagName: 'DIV', isContentEditable: true } })).toBe(false);
    expect(isSearchShortcutKey({
      key: '/',
      target: { tagName: 'DIV', getAttribute: (name: string) => (name === 'contenteditable' ? 'plaintext-only' : null) },
    })).toBe(false);
    expect(isSearchShortcutKey({
      key: '/',
      target: { tagName: 'SPAN', closest: () => ({ tagName: 'DIV' }) },
    })).toBe(false);
    expect(isSearchShortcutKey({
      key: '/',
      target: { tagName: 'DIV', getAttribute: (name: string) => (name === 'contenteditable' ? 'false' : null) },
    })).toBe(true);
    expect(isSearchShortcutKey({ key: '/', ctrlKey: true, target: { tagName: 'DIV' } })).toBe(false);
    expect(isSearchShortcutKey({ key: '/', metaKey: true, target: { tagName: 'DIV' } })).toBe(false);
    expect(isSearchShortcutKey({ key: '/', altKey: true, target: { tagName: 'DIV' } })).toBe(false);
    expect(isSearchShortcutKey({ key: '/', isComposing: true, target: { tagName: 'DIV' } })).toBe(false);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isSessionListNavigationKey({ key: 'j', target: { tagName: 'INPUT', closest: () => ({}) } })).toBe(false);
    expect(isSessionListNavigationKey({ key: 'ArrowDown', target: { tagName: 'INPUT', closest: (s: string) => (s === '.wb-session-search' ? {} : null) } })).toBe(true);
    expect(classifySearchInputKey({
      key: 'Escape',
      target: { tagName: 'INPUT', closest: (s: string) => (s === '.wb-session-search' ? {} : null) },
    })).toBe('escape');
    expect(classifySearchInputKey({
      key: 'Enter',
      target: { tagName: 'INPUT', closest: (s: string) => (s === '.wb-session-search' ? {} : null) },
    })).toBe('enter');
  });

  it('侧栏折叠时按 `/` 自动展开并在下一帧聚焦搜索框，编辑态/修饰键按 `/` 不被劫持', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    storage.setItem(RAIL_PREFS_KEY, JSON.stringify({ railWidth: 300, railCollapsed: true }));
    const focusCalls: string[] = [];
    const mockSearchInput = { focus: () => focusCalls.push('search-input') };
    let expandedNow = false;

    const rafQueue: FrameRequestCallback[] = [];
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 1440,
      addEventListener: () => {},
      removeEventListener: () => {},
      history: { state: null, replaceState: () => {} },
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
    };

    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps({
          storage,
        })), {
          createNodeMock: (element: { type: unknown; props: Record<string, unknown> }) => {
            if (element.type === 'main') {
              return {
                querySelector: (selector: string) => (
                  expandedNow && selector === '.wb-session-search input' ? mockSearchInput : null
                ),
              };
            }
            return null;
          },
        });
      });

      const main = renderer.root.findByProps({ className: 'agent-workbench-page' });
      // 初始为折叠态。
      expect(renderer.root.findAllByProps({ className: 'wb-rail-expand' })).toHaveLength(1);

      // 在 select / contentEditable / Ctrl+/ 下不拦截、不展开。
      for (const blocked of [
        { key: '/', target: { tagName: 'SELECT' } },
        { key: '/', target: { tagName: 'DIV', isContentEditable: true } },
        { key: '/', ctrlKey: true, target: { tagName: 'DIV' } },
        { key: '/', metaKey: true, target: { tagName: 'DIV' } },
        { key: '/', altKey: true, target: { tagName: 'DIV' } },
      ]) {
        const preventDefault = vi.fn();
        await act(async () => { main.props.onKeyDown({ ...blocked, preventDefault }); });
        expect(preventDefault).not.toHaveBeenCalled();
        expect(renderer.root.findAllByProps({ className: 'wb-rail-expand' })).toHaveLength(1);
      }

      // 普通 `/`：展开侧栏并在下一帧聚焦搜索框。
      const preventDefault = vi.fn();
      expandedNow = true;
      await act(async () => {
        main.props.onKeyDown({ key: '/', target: { tagName: 'DIV' }, preventDefault });
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(renderer.root.findAllByProps({ className: 'wb-rail-expand' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ className: 'wb-session-list' })).toHaveLength(1);
      expect(focusCalls).toEqual([]);
      expect(rafQueue).toHaveLength(1);

      await act(async () => {
        rafQueue.shift()?.(16);
      });
      expect(focusCalls).toEqual(['search-input']);
      act(() => renderer.unmount());
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it('焦点位于 body 时文档级兜底监听仍能按 / 展开折叠侧栏，且不重复处理工作台内事件', async () => {
    const storage = new MemoryStorage();
    storage.setItem(RAIL_PREFS_KEY, JSON.stringify({ railWidth: 300, railCollapsed: true }));
    const listeners = new Map<string, (event: KeyboardEvent) => void>();
    const previousDocument = (globalThis as { document?: unknown }).document;
    const body = { focus: () => {} };
    const mainMock = {
      contains: () => false,
      querySelector: () => ({ focus: () => {} }),
    };
    const documentMock = {
      activeElement: null,
      body,
      documentElement: {},
      addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => listeners.set(type, listener),
      removeEventListener: (type: string, listener: (event: KeyboardEvent) => void) => {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
    };
    (globalThis as { document: unknown }).document = documentMock;

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps({ storage })), {
          createNodeMock: (element: { type: unknown }) => (element.type === 'main' ? mainMock : null),
        });
      });
      expect(renderer.root.findAllByProps({ className: 'wb-rail-expand' })).toHaveLength(1);

      const onDocumentKeyDown = listeners.get('keydown');
      expect(onDocumentKeyDown).toBeTypeOf('function');
      const bodyPreventDefault = vi.fn();
      await act(async () => {
        onDocumentKeyDown?.({ key: '/', target: body, preventDefault: bodyPreventDefault } as unknown as KeyboardEvent);
      });
      expect(bodyPreventDefault).toHaveBeenCalledTimes(1);
      expect(renderer.root.findAllByProps({ className: 'wb-rail-expand' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ className: 'wb-session-list' })).toHaveLength(1);

      // 焦点在工作台内部时仍由 React 根处理器负责，文档兜底不得再处理一次。
      mainMock.contains = () => true;
      const insidePreventDefault = vi.fn();
      await act(async () => {
        onDocumentKeyDown?.({
          key: '/',
          target: { tagName: 'DIV', closest: () => ({}) },
          preventDefault: insidePreventDefault,
        } as unknown as KeyboardEvent);
      });
      expect(insidePreventDefault).not.toHaveBeenCalled();

      act(() => renderer.unmount());
    } finally {
      if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document: unknown }).document = previousDocument;
    }
  });

  it('搜索框支持 Esc 清空并安全归焦、支持 Enter 打开首条匹配会话终端', async () => {
    const { api } = createTrackingApi();
    const events: string[] = [];
    const listboxMock = { focus: () => events.push('focus:listbox'), isConnected: true, tagName: 'DIV' };
    const previousButton = { focus: () => events.push('focus:prev-btn'), isConnected: true, tagName: 'BUTTON' };
    const clearButtonMock = { click: () => events.push('click:clear') };
    const searchLabelMock = {
      querySelector: (selector: string) => (selector === 'button' ? clearButtonMock : null),
    };
    const searchInputMock = {
      tagName: 'INPUT',
      value: 'Gamma',
      focus: () => events.push('focus:search'),
      blur: () => events.push('blur:search'),
      closest: (selector: string) => (selector === '.wb-session-search' ? searchLabelMock : null),
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps({ api })), {
        createNodeMock: (element: { type: unknown }) => {
          if (element.type === 'main') {
            return {
              contains: (node: unknown) => node === previousButton || node === listboxMock,
              querySelector: (selector: string) => {
                if (selector === '.wb-session-search input') return searchInputMock;
                if (selector === '.wb-session-search') return searchLabelMock;
                if (selector === '.wb-session-list') return listboxMock;
                return null;
              },
            };
          }
          return null;
        },
      });
    });

    const main = renderer.root.findByProps({ className: 'agent-workbench-page' });

    // 先从 previousButton 按 `/` 进入搜索框，再按 Esc：清空并回到 previousButton。
    await act(async () => {
      main.props.onKeyDown({ key: '/', target: previousButton, preventDefault: vi.fn() });
    });
    expect(events).toEqual(['focus:search']);

    const escPrevent = vi.fn();
    await act(async () => {
      main.props.onKeyDown({ key: 'Escape', target: searchInputMock, preventDefault: escPrevent });
    });
    expect(escPrevent).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['focus:search', 'click:clear', 'focus:prev-btn']);

    // 直接在搜索框（无前置焦点）按 Esc：清空并安全回落到会话列表。
    events.length = 0;
    await act(async () => {
      main.props.onKeyDown({ key: 'Escape', target: searchInputMock, preventDefault: vi.fn() });
    });
    expect(events).toEqual(['click:clear', 'focus:listbox']);

    // 在搜索框输入匹配 "Gamma" 后按 Enter：立即打开 Gamma Audit（session-c）的终端。
    const enterPrevent = vi.fn();
    await act(async () => {
      main.props.onKeyDown({
        key: 'Enter',
        target: { ...searchInputMock, value: 'Gamma' },
        preventDefault: enterPrevent,
      });
    });
    expect(enterPrevent).toHaveBeenCalledTimes(1);
    expect(activeTerminalSessionId(renderer)).toBe('session-c');

    // 同一匹配项再次按 Enter 保持终端开启，不会误关。
    await act(async () => {
      main.props.onKeyDown({
        key: 'Enter',
        target: { ...searchInputMock, value: 'Gamma' },
        preventDefault: vi.fn(),
      });
    });
    expect(activeTerminalSessionId(renderer)).toBe('session-c');

    // 搜索词无匹配时按 Enter 不报错也不切换终端。
    await act(async () => {
      main.props.onKeyDown({
        key: 'Enter',
        target: { ...searchInputMock, value: 'nonexistent-xyz' },
        preventDefault: vi.fn(),
      });
    });
    expect(activeTerminalSessionId(renderer)).toBe('session-c');

    // 纯函数校验 DOM 首行优先解析与空归焦回退。
    const firstRowId = sessionOptionDomId('session-b');
    expect(resolveFirstMatchingSessionId({
      root: { querySelector: () => ({ id: firstRowId }) },
      sessions: sampleSessions(),
      query: '',
      dimension: 'status',
      unreadIds: new Set(),
      now: NOW,
    })).toBe('session-b');
    expect(resolveSearchEscapeFocusTarget({
      previousFocus: { focus: () => {}, isConnected: false, tagName: 'BUTTON' },
      searchInput: searchInputMock,
      root: { querySelector: () => listboxMock },
    })).toBe(listboxMock);

    act(() => renderer.unmount());
  });

  it('TerminalControlUnknown 在非终端区聚焦时不误抢焦点，聚焦在终端区或点击终端时保留聚焦', async () => {
    const searchInput = {
      tagName: 'INPUT',
      isConnected: true,
      focus: vi.fn(),
      closest: () => null,
    };
    const terminalButton = {
      tagName: 'BUTTON',
      isConnected: true,
      focus: vi.fn(),
      closest: (sel: string) => (sel === '.wb-terminal-pane' ? {} : null),
    };
    const paneStackMock = {
      contains: (node: unknown) => node === terminalButton,
    };
    const maskNode = {
      tagName: 'DIV',
      className: 'wb-pane-empty wb-control-unknown',
    };

    // 纯策略验证：搜索框聚焦时归还焦点；终端内部/body/指针点击时不干预。
    expect(shouldRestoreStolenTerminalFocus({
      target: maskNode,
      relatedTarget: searchInput,
      pointerDownInTerminal: false,
      terminalContainer: paneStackMock,
    })).toBe(searchInput);
    expect(shouldRestoreStolenTerminalFocus({
      target: maskNode,
      relatedTarget: terminalButton,
      pointerDownInTerminal: false,
      terminalContainer: paneStackMock,
    })).toBeNull();
    expect(shouldRestoreStolenTerminalFocus({
      target: maskNode,
      relatedTarget: { tagName: 'BODY', focus: vi.fn(), isConnected: true },
      pointerDownInTerminal: false,
      terminalContainer: paneStackMock,
    })).toBeNull();
    expect(shouldRestoreStolenTerminalFocus({
      target: maskNode,
      relatedTarget: searchInput,
      pointerDownInTerminal: true,
      terminalContainer: paneStackMock,
    })).toBeNull();

    // 组件集成验证：`.wb-pane-stack` 收到来自 `.wb-control-unknown` 的焦点事件时按来源收敛。
    vi.useFakeTimers();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps()), {
        createNodeMock: (element: { props: Record<string, unknown> }) => (
          element.props.className === 'wb-pane-stack' ? paneStackMock : null
        ),
      });
    });

    const paneStack = renderer.root.findByProps({ className: 'wb-pane-stack' });
    await act(async () => {
      paneStack.props.onFocus({ target: maskNode, relatedTarget: searchInput });
    });
    expect(searchInput.focus).toHaveBeenCalledTimes(1);

    // 焦点原本在终端区域内（按钮或 iframe 卸载后的 body）：保留遮罩聚焦，不回抢。
    await act(async () => {
      paneStack.props.onFocus({ target: maskNode, relatedTarget: terminalButton });
      paneStack.props.onFocus({ target: maskNode, relatedTarget: null });
    });
    expect(terminalButton.focus).not.toHaveBeenCalled();

    // 用户主动指针点击终端区域：不回抢搜索框焦点。
    searchInput.focus.mockClear();
    await act(async () => {
      paneStack.props.onPointerDownCapture();
      paneStack.props.onFocus({ target: maskNode, relatedTarget: searchInput });
    });
    expect(searchInput.focus).not.toHaveBeenCalled();

    // 指针标记下一拍重置后，再次遭遇后台抢焦仍会归还给搜索框。
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await act(async () => {
      paneStack.props.onFocus({ target: maskNode, relatedTarget: searchInput });
    });
    expect(searchInput.focus).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });
});

describe('窄屏侧栏宽度视口钳制且不覆盖宽屏存储偏好', () => {
  it('按 Math.min(railWidth, Math.max(WORKBENCH_RAIL_MIN, viewportWidth - 360)) 精确计算', () => {
    expect(WORKBENCH_MAIN_MIN_WIDTH).toBe(360);
    expect(maxRailWidthForViewport(1440)).toBe(WORKBENCH_RAIL_MAX);
    expect(maxRailWidthForViewport(700)).toBe(340);
    expect(maxRailWidthForViewport(640)).toBe(280);
    expect(maxRailWidthForViewport(500)).toBe(WORKBENCH_RAIL_MIN);

    expect(clampRailWidthForViewport(440, 1440)).toBe(440);
    expect(clampRailWidthForViewport(440, 700)).toBe(340);
    expect(clampRailWidthForViewport(440, 640)).toBe(280);
    expect(clampRailWidthForViewport(220, 700)).toBe(220);
    expect(clampRailWidthForViewport(440, 480)).toBe(WORKBENCH_RAIL_MIN);

    // 窄屏下顶着上限继续向右拉返回 null，不覆盖宽屏 440 偏好；向左拉则从当前可视 340 起步。
    expect(computeResizedRailWidth({
      startWidth: 340,
      deltaX: 30,
      viewportWidth: 700,
      currentPreference: 440,
    })).toBeNull();
    expect(computeResizedRailWidth({
      startWidth: 340,
      deltaX: -20,
      viewportWidth: 700,
      currentPreference: 440,
    })).toBe(320);
  });

  it('窄桌面窗口渲染钳制侧栏宽，不改写 localStorage 宽屏偏好，回到宽屏自动恢复', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    storage.setItem(RAIL_PREFS_KEY, JSON.stringify({ railWidth: 440, railCollapsed: false }));

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps({
        storage,
        viewportWidth: 700,
      })));
    });

    // 700 - 360 = 340：渲染与分隔条 ARIA 上限均被钳制在 340px。
    expect(railWidthVar(renderer)).toBe('340px');
    const separator = renderer.root.findByProps({ className: 'wb-rail-separator' });
    expect(separator.props['aria-valuemax']).toBe(340);
    expect(separator.props['aria-valuenow']).toBe(340);

    // 即使在窄屏顶到上限按 ArrowRight，也不覆盖宽屏存储的 440 偏好。
    await act(async () => {
      separator.props.onKeyDown({ key: 'ArrowRight', preventDefault: vi.fn() });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(railWidthVar(renderer)).toBe('340px');
    expect(JSON.parse(storage.getItem(RAIL_PREFS_KEY)!).railWidth).toBe(440);

    // 视口拉回宽屏 1440px，原有 440px 偏好完整恢复。
    await act(async () => {
      renderer.update(React.createElement(AgentWorkbenchView, buildProps({
        storage,
        viewportWidth: 1440,
      })));
    });
    expect(railWidthVar(renderer)).toBe('440px');
    expect(renderer.root.findByProps({ className: 'wb-rail-separator' }).props['aria-valuemax']).toBe(WORKBENCH_RAIL_MAX);

    // 回到 700px 窄屏并向左按 ArrowLeft：从可视 340px 步进到 332px（不会卡在 440→432 毫无视觉变化）。
    await act(async () => {
      renderer.update(React.createElement(AgentWorkbenchView, buildProps({
        storage,
        viewportWidth: 700,
      })));
    });
    await act(async () => {
      renderer.root.findByProps({ className: 'wb-rail-separator' }).props.onKeyDown({
        key: 'ArrowLeft',
        preventDefault: vi.fn(),
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(railWidthVar(renderer)).toBe('332px');
    expect(JSON.parse(storage.getItem(RAIL_PREFS_KEY)!).railWidth).toBe(332);

    act(() => renderer.unmount());
  });

  it('窄屏拖拽分隔条（resizeRail）上限受视口钳制，不超出 viewportWidth - 360 也不覆盖宽屏偏好', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    storage.setItem(RAIL_PREFS_KEY, JSON.stringify({ railWidth: 440, railCollapsed: false }));

    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const rafQueue: FrameRequestCallback[] = [];
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 700,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
      history: { state: null, replaceState: () => {} },
    };

    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(AgentWorkbenchView, buildProps({
          storage,
          viewportWidth: 700,
        })));
      });

      const separatorMock = {
        setPointerCapture: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const separator = renderer.root.findByProps({ className: 'wb-rail-separator' });

      // 向右拖 +120px：被钳制在 340px，不覆盖 440 宽屏偏好。
      await act(async () => {
        separator.props.onPointerDown({
          clientX: 340,
          pointerId: 1,
          currentTarget: separatorMock,
          preventDefault: vi.fn(),
        });
        for (const fn of listeners.get('pointermove') ?? []) fn({ clientX: 460 });
        while (rafQueue.length > 0) rafQueue.shift()?.(16);
        for (const fn of listeners.get('pointerup') ?? []) fn({});
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(railWidthVar(renderer)).toBe('340px');
      expect(JSON.parse(storage.getItem(RAIL_PREFS_KEY)!).railWidth).toBe(440);

      // 向左拖 -60px：从 340px 平滑缩至 280px 并落盘。
      await act(async () => {
        renderer.root.findByProps({ className: 'wb-rail-separator' }).props.onPointerDown({
          clientX: 340,
          pointerId: 2,
          currentTarget: separatorMock,
          preventDefault: vi.fn(),
        });
        for (const fn of listeners.get('pointermove') ?? []) fn({ clientX: 280 });
        while (rafQueue.length > 0) rafQueue.shift()?.(16);
        for (const fn of listeners.get('pointerup') ?? []) fn({});
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(railWidthVar(renderer)).toBe('280px');
      expect(JSON.parse(storage.getItem(RAIL_PREFS_KEY)!).railWidth).toBe(280);

      act(() => renderer.unmount());
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });
});
