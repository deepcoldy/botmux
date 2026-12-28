import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TerminalControlState, WorkbenchApi } from '../src/dashboard/web/agent-workbench-api.js';
import type { WorkbenchCapabilities } from '../src/dashboard/web/agent-workbench-capabilities.js';
import type { WorkbenchSessionRow } from '../src/dashboard/web/agent-workbench-model.js';
import { workbenchAppearance } from '../src/dashboard/web/agent-workbench-appearance.js';
import { TerminalPane, type TerminalFrameStatus } from '../src/dashboard/web/agent-workbench-panes.js';
import {
  TERMINAL_DISCONNECT_INITIAL_TICKS,
  TERMINAL_RECONNECT_ESCALATE_TICKS,
  WORKBENCH_TERM_RECONNECT_MESSAGE,
  WORKBENCH_TERM_STATUS_MESSAGE,
  buildTerminalFrameKey,
  initialTerminalConnectionWatchState,
  nextTerminalReconnectNonce,
  normalizeTerminalConnectionState,
  postWorkbenchTermReconnect,
  readTerminalDomConnectionStatus,
  readTerminalStatusMessage,
  terminalConnectionWatchReducer,
  terminalDisconnectAlert,
  terminalDisconnectBanner,
} from '../src/dashboard/web/agent-workbench-pane-reconnect.js';
import { ui } from '../src/dashboard/web/ui.js';
import {
  terminalStatusHtml,
  type TerminalStatusKind,
} from '../src/core/terminal-status-page.js';

const NOW = 1_900_000_001_000;
const LOCATION = { protocol: 'https:', origin: 'https://board.example', hostname: 'board.example' };
const FULL_CAPABILITIES: WorkbenchCapabilities = { canControl: true, canInteract: true };

function textOf(node: TestRenderer.ReactTestInstance | TestRenderer.ReactTestRendererJSON | string | null): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if ('children' in node && Array.isArray(node.children)) {
    return node.children.map(child => textOf(child as TestRenderer.ReactTestInstance | string)).join('');
  }
  return '';
}

function makeSession(overrides: Partial<WorkbenchSessionRow> = {}): WorkbenchSessionRow {
  return {
    sessionId: 'session-reconnect-1',
    status: 'working',
    cliId: 'codex',
    repoName: 'botmux',
    webPort: 7681,
    proxyPort: 7682,
    ...overrides,
  };
}

function makeApi(initialControl: TerminalControlState = { mode: 'readonly', owned: false }): {
  api: WorkbenchApi;
  takeoverCalls: string[];
  releaseCalls: string[];
} {
  let control: TerminalControlState = initialControl;
  const takeoverCalls: string[] = [];
  const releaseCalls: string[] = [];
  const api: WorkbenchApi = {
    listSessions: async () => [],
    getTerminalControl: async () => control,
    takeoverTerminal: async (sessionId: string) => {
      takeoverCalls.push(sessionId);
      control = { mode: 'controlled', owned: true, expiresAt: NOW + 180_000 };
      return control;
    },
    releaseTerminal: async (sessionId: string) => {
      releaseCalls.push(sessionId);
      control = { mode: 'readonly', owned: false };
      return control;
    },
    getTerminalViewLink: async () => null,
    getPreviewInteraction: async () => ({ mode: 'preview', label: 'PREVIEW', securityNotice: '' }),
    unlockPreview: async () => ({ mode: 'interactive', label: 'INTERACTIVE', securityNotice: '' }),
    lockPreview: async () => ({ mode: 'preview', label: 'PREVIEW', securityNotice: '' }),
    touchPreview: async () => ({ mode: 'interactive', label: 'INTERACTIVE', securityNotice: '' }),
  };
  return { api, takeoverCalls, releaseCalls };
}

function makeTerminalStatusPageDocument(kind: TerminalStatusKind): Document {
  const html = terminalStatusHtml(kind);
  const marker = html.match(/<body data-botmux-terminal-status="([^"]+)"/)?.[1] ?? null;
  // marker 是 worker HTML 与工作台读取器之间的 wire contract，可以钉精确协议值。
  expect(marker).toBe(kind);
  return {
    body: {
      getAttribute: (name: string) => (name === 'data-botmux-terminal-status' ? marker : null),
    },
    getElementById: () => null,
  } as unknown as Document;
}

function makeTerminalStatusPageFrame(kind: TerminalStatusKind): HTMLIFrameElement {
  return {
    contentWindow: { document: makeTerminalStatusPageDocument(kind) },
  } as unknown as HTMLIFrameElement;
}

describe('agent-workbench-pane-reconnect 纯行为逻辑', () => {
  it('状态归一化与 postMessage 状态解析', () => {
    expect(normalizeTerminalConnectionState('connected')).toBe('connected');
    expect(normalizeTerminalConnectionState(' disconnected ')).toBe('disconnected');
    expect(normalizeTerminalConnectionState('reconnecting')).toBe('reconnecting');
    expect(normalizeTerminalConnectionState('reconnecting...')).toBe('reconnecting');
    expect(normalizeTerminalConnectionState('error')).toBe('error');
    expect(normalizeTerminalConnectionState('FAILED')).toBe('error');
    expect(normalizeTerminalConnectionState('加载失败')).toBe('error');
    expect(normalizeTerminalConnectionState('connecting...')).toBeNull();
    expect(normalizeTerminalConnectionState('')).toBeNull();
    expect(normalizeTerminalConnectionState(null)).toBeNull();

    expect(readTerminalStatusMessage({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'reconnecting' }))
      .toBe('reconnecting');
    expect(readTerminalStatusMessage({ type: WORKBENCH_TERM_STATUS_MESSAGE, terminalStatus: 'error' }))
      .toBe('error');
    expect(readTerminalStatusMessage({ type: 'terminalStatus', status: 'disconnected' }))
      .toBe('disconnected');
    expect(readTerminalStatusMessage({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'connected' }))
      .toBe('connected');
    expect(readTerminalStatusMessage({ type: 'other', status: 'disconnected' })).toBeNull();
    expect(readTerminalStatusMessage({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'bogus' })).toBeNull();
    expect(readTerminalStatusMessage(null)).toBeNull();
  });

  it('同源 DOM 状态读取能识别 connected / disconnected / reconnecting / 启动失败 / boot-error', () => {
    const makeFrame = (statusText: string | undefined, bootErrorShow = false) => ({
      contentWindow: {
        document: {
          getElementById: (id: string) => {
            if (id === 'status') return statusText === undefined ? null : { textContent: statusText };
            if (id === 'boot-error') {
              return { classList: { contains: (cls: string) => bootErrorShow && cls === 'show' } };
            }
            return null;
          },
        },
      },
    }) as unknown as HTMLIFrameElement;

    expect(readTerminalDomConnectionStatus(makeFrame('connected'))).toBe('connected');
    expect(readTerminalDomConnectionStatus(makeFrame('disconnected'))).toBe('disconnected');
    expect(readTerminalDomConnectionStatus(makeFrame('reconnecting...'))).toBe('reconnecting');
    expect(readTerminalDomConnectionStatus(makeFrame('加载失败'))).toBe('error');
    expect(readTerminalDomConnectionStatus(makeFrame('初始化…', true))).toBe('error');
    expect(readTerminalDomConnectionStatus(makeFrame('connecting...'))).toBe('unknown');
    expect(readTerminalDomConnectionStatus(null)).toBe('unknown');

    const crossOrigin = {
      get contentWindow() { throw new Error('SecurityError'); },
    } as unknown as HTMLIFrameElement;
    expect(readTerminalDomConnectionStatus(crossOrigin)).toBe('unknown');
  });

  it('识别真实服务端状态页 marker：终态转为 error，starting 保持 unknown', () => {
    const terminalKinds = ['closed', 'not-found', 'forbidden', 'unavailable', 'suspended'] as const;
    for (const kind of terminalKinds) {
      expect(readTerminalDomConnectionStatus(makeTerminalStatusPageFrame(kind))).toBe('error');
    }
    expect(readTerminalDomConnectionStatus(makeTerminalStatusPageFrame('starting'))).toBe('unknown');
  });

  it('连接观测状态机：首屏防抖、连上后即刻感知、重连升级与恢复自动收起', () => {
    let state = initialTerminalConnectionWatchState();
    expect(terminalDisconnectAlert(state.status)).toBeNull();

    // 尚未连上时收到 write:null 属于初始握手，不误报断线
    state = terminalConnectionWatchReducer(state, { type: 'message-write', write: 'unknown' });
    expect(terminalDisconnectAlert(state.status)).toBeNull();

    // 首屏单次 disconnected 尚在防抖阈值内，不告警；遇到 unknown 清零计数
    state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'disconnected' });
    expect(terminalDisconnectAlert(state.status)).toBeNull();
    state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'unknown' });
    state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'disconnected' });
    expect(terminalDisconnectAlert(state.status)).toBeNull();

    // 连续达到首屏阈值 -> 告警 disconnected
    for (let i = 1; i < TERMINAL_DISCONNECT_INITIAL_TICKS; i += 1) {
      state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'disconnected' });
    }
    expect(terminalDisconnectAlert(state.status)).toBe('disconnected');

    // 恢复 connected -> 自动收起并记住已连上
    state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'connected' });
    expect(terminalDisconnectAlert(state.status)).toBeNull();
    expect(state.hasConnected).toBe(true);

    // 连上后终端页 ws.onclose 上抛 write:null -> 即刻进入 reconnecting
    state = terminalConnectionWatchReducer(state, { type: 'message-write', write: 'unknown' });
    expect(terminalDisconnectAlert(state.status)).toBe('reconnecting');

    // reconnecting 持续读到 disconnected 达阈值 -> 升级为 disconnected
    for (let i = 0; i < TERMINAL_RECONNECT_ESCALATE_TICKS; i += 1) {
      state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'disconnected' });
    }
    expect(terminalDisconnectAlert(state.status)).toBe('disconnected');

    // 手动重连 -> 进入 reconnecting，期间 unknown 不撤提示，直到 connected 才收起
    state = terminalConnectionWatchReducer(state, { type: 'manual-reconnect' });
    expect(state.status).toBe('reconnecting');
    state = terminalConnectionWatchReducer(state, { type: 'poll', status: 'unknown' });
    expect(terminalDisconnectAlert(state.status)).toBe('reconnecting');
    state = terminalConnectionWatchReducer(state, { type: 'message-write', write: 'writable' });
    expect(terminalDisconnectAlert(state.status)).toBeNull();
  });

  it('常驻轮询在稳态返回同一状态引用，避免每秒触发整面板重渲染', () => {
    const connected = terminalConnectionWatchReducer(
      initialTerminalConnectionWatchState(),
      { type: 'poll', status: 'connected' },
    );
    expect(terminalConnectionWatchReducer(connected, { type: 'poll', status: 'connected' })).toBe(connected);

    const error = terminalConnectionWatchReducer(
      connected,
      { type: 'poll', status: 'error' },
    );
    expect(terminalConnectionWatchReducer(error, { type: 'poll', status: 'error' })).toBe(error);

    const reconnecting = terminalConnectionWatchReducer(
      error,
      { type: 'poll', status: 'reconnecting' },
    );
    expect(terminalConnectionWatchReducer(reconnecting, { type: 'poll', status: 'reconnecting' })).toBe(reconnecting);

    let disconnected = terminalConnectionWatchReducer(
      initialTerminalConnectionWatchState(),
      { type: 'poll', status: 'disconnected' },
    );
    disconnected = terminalConnectionWatchReducer(disconnected, { type: 'poll', status: 'disconnected' });
    expect(disconnected.status).toBe('disconnected');
    expect(terminalConnectionWatchReducer(disconnected, { type: 'poll', status: 'disconnected' })).toBe(disconnected);
  });

  it('断线提示模型随状态与中英文 locale 切换', () => {
    const zhReconnecting = terminalDisconnectBanner('reconnecting', 'zh');
    expect(zhReconnecting.colorVar).toBe('var(--warning)');
    expect(zhReconnecting.actionLabel.trim()).not.toBe('');
    expect(zhReconnecting.message.trim()).not.toBe('');

    const enReconnecting = terminalDisconnectBanner('reconnecting', 'en');
    expect(enReconnecting.colorVar).toBe('var(--warning)');
    expect(enReconnecting.actionLabel).not.toBe(zhReconnecting.actionLabel);
    expect(enReconnecting.message).not.toBe(zhReconnecting.message);

    const zhDisconnected = terminalDisconnectBanner('disconnected', 'zh');
    expect(zhDisconnected.colorVar).toBe('var(--danger)');
    expect(zhDisconnected.actionLabel).toBe(zhReconnecting.actionLabel);
    expect(zhDisconnected.message).not.toBe(zhReconnecting.message);

    const enError = terminalDisconnectBanner('error', 'en-US');
    expect(enError.colorVar).toBe('var(--danger)');
    expect(enError.actionLabel).toBe(enReconnecting.actionLabel);
    expect(enError.message).not.toBe(enReconnecting.message);
  });

  it('reconnect nonce 递增、iframe key 构造与严格 origin 的显式重连消息', () => {
    expect(nextTerminalReconnectNonce(0)).toBe(1);
    expect(nextTerminalReconnectNonce(2)).toBe(3);
    expect(nextTerminalReconnectNonce(-1)).toBe(1);
    expect(nextTerminalReconnectNonce(Number.NaN)).toBe(1);

    expect(buildTerminalFrameKey('s1', 0, 0, 0)).toBe('s1-0-l0');
    expect(buildTerminalFrameKey('s1', 1, 2, 1)).toBe('s1-1-l2-r1');

    const posted: Array<{ data: unknown; origin: string }> = [];
    const fakeFrame = {
      contentWindow: {
        postMessage(data: unknown, origin: string) {
          posted.push({ data, origin });
        },
      },
    };
    expect(postWorkbenchTermReconnect(fakeFrame, '/s/s1', 'https://board.example/workbench')).toBe(true);
    expect(posted).toEqual([
      { data: { type: WORKBENCH_TERM_RECONNECT_MESSAGE }, origin: 'https://board.example' },
    ]);

    // 无法解出合法 origin 时放弃发送，绝不广播 '*'
    expect(postWorkbenchTermReconnect(fakeFrame, '/s/s1', undefined)).toBe(false);
    expect(postWorkbenchTermReconnect(fakeFrame, 'javascript:alert(1)', 'https://board.example')).toBe(false);
    expect(posted).toHaveLength(1);
  });
});

describe('TerminalPane 断线感知提示与原地一键重连', () => {
  let previousWindow: unknown;
  let previousDocument: unknown;
  let originalLocale: 'zh' | 'en';
  let messageListeners: Array<(event: { data?: unknown; source?: unknown }) => void>;

  function installPaneEnv(touch = false): {
    post(data: unknown, source: unknown): void;
  } {
    messageListeners = [];
    const storage = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://board.example/workbench' },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
      matchMedia: (query: string) => ({
        matches: touch && query === '(hover: none)',
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: (type: string, handler: (event: { data?: unknown; source?: unknown }) => void) => {
        if (type === 'message') messageListeners.push(handler);
      },
      removeEventListener: (type: string, handler: (event: { data?: unknown; source?: unknown }) => void) => {
        const idx = messageListeners.indexOf(handler);
        if (idx >= 0) messageListeners.splice(idx, 1);
      },
    };
    (globalThis as Record<string, unknown>).document = {
      documentElement: { lang: 'zh-CN', dataset: {} },
      hidden: false,
    };
    return {
      post(data, source) {
        for (const handler of [...messageListeners]) handler({ data, source });
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    previousWindow = (globalThis as Record<string, unknown>).window;
    previousDocument = (globalThis as Record<string, unknown>).document;
    originalLocale = ui.locale;
    workbenchAppearance.reset();
    installPaneEnv();
    ui.setLocale('zh');
  });

  afterEach(() => {
    ui.setLocale(originalLocale);
    workbenchAppearance.reset();
    vi.useRealTimers();
    if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = previousWindow;
    if (previousDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = previousDocument;
  });

  function findDisconnectBar(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findAll(node => node.props.className === 'wb-terminal-disconnect-bar')[0] ?? null;
  }

  function findReconnectButton(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findAll(node =>
      node.type === 'button' && node.props.className === 'wb-terminal-reconnect-btn')[0] ?? null;
  }

  function findModeChip(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
    return renderer.root.find(node =>
      typeof node.props.className === 'string' && node.props.className.startsWith('wb-mode-chip'));
  }

  it('postMessage 上报 reconnecting / disconnected / error 时展示非遮挡顶条，忽略冒充来源，恢复 connected 自动收起', async () => {
    const env = installPaneEnv();
    const { api } = makeApi();
    const frameWindow = { postMessage: vi.fn() };
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(TerminalPane, {
        session: makeSession(),
        api,
        authenticated: true,
        capabilities: FULL_CAPABILITIES,
        now: NOW,
        location: LOCATION,
      }), {
        createNodeMock: (element: { props: Record<string, unknown> }) => (
          String(element.props.className ?? '').includes('wb-pane-frame')
            ? { contentWindow: frameWindow }
            : null
        ),
      });
    });

    // 初始正常态不展示断线顶条
    expect(findDisconnectBar(renderer)).toBeNull();
    expect(renderer.root.findAllByType('iframe')).toHaveLength(1);

    // 冒充来源窗口发来的断线消息必须忽略
    await act(async () => {
      env.post({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'disconnected' }, { imposter: true });
    });
    expect(findDisconnectBar(renderer)).toBeNull();

    // 1. reconnecting -> warning 顶条 + 重连按钮，且不卸载 iframe（非遮挡）
    await act(async () => {
      env.post({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'reconnecting' }, frameWindow);
    });
    const reconnectingBar = findDisconnectBar(renderer);
    expect(reconnectingBar).not.toBeNull();
    expect(reconnectingBar!.props['data-connection-status']).toBe('reconnecting');
    expect(reconnectingBar!.props.style.color).toBe('var(--warning)');
    expect(findReconnectButton(renderer)).not.toBeNull();
    const zhActionLabel = textOf(findReconnectButton(renderer)!);
    expect(zhActionLabel.trim()).not.toBe('');
    expect(renderer.root.findAllByType('iframe')).toHaveLength(1);

    // 2. disconnected -> danger 顶条
    await act(async () => {
      env.post({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'disconnected' }, frameWindow);
    });
    const disconnectedBar = findDisconnectBar(renderer);
    expect(disconnectedBar!.props['data-connection-status']).toBe('disconnected');
    expect(disconnectedBar!.props.style.color).toBe('var(--danger)');

    // 3. error -> danger 顶条
    await act(async () => {
      env.post({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'error' }, frameWindow);
    });
    const errorBar = findDisconnectBar(renderer);
    expect(errorBar!.props['data-connection-status']).toBe('error');
    expect(errorBar!.props.style.color).toBe('var(--danger)');
    const zhErrorText = textOf(errorBar!);

    // 4. 切到英文 locale -> 顶条与按钮即时切换语言（只断言变化，不钉具体措辞）
    await act(async () => { ui.setLocale('en'); });
    expect(textOf(findReconnectButton(renderer)!)).not.toBe(zhActionLabel);
    expect(textOf(findDisconnectBar(renderer)!)).not.toBe(zhErrorText);

    // 5. 恢复 connected -> 顶条自动收起
    await act(async () => {
      env.post({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'connected' }, frameWindow);
    });
    expect(findDisconnectBar(renderer)).toBeNull();

    act(() => renderer.unmount());
  });

  it('手动重连递增 nonce 重建 iframe，不主动调用 takeover / release 且保留当前会话', async () => {
    const env = installPaneEnv();
    const { api, takeoverCalls, releaseCalls } = makeApi({
      mode: 'controlled', owned: true, expiresAt: NOW + 180_000,
    });
    const postedToFrames: Array<{ frameIndex: number; data: unknown; origin: string }> = [];
    const frameWindows: Array<{ postMessage: (data: unknown, origin: string) => void }> = [];
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(TerminalPane, {
        session: makeSession(),
        api,
        authenticated: true,
        capabilities: FULL_CAPABILITIES,
        now: NOW,
        location: LOCATION,
      }), {
        createNodeMock: (element: { props: Record<string, unknown> }) => {
          if (!String(element.props.className ?? '').includes('wb-pane-frame')) return null;
          const idx = frameWindows.length;
          const win = {
            postMessage(data: unknown, origin: string) {
              postedToFrames.push({ frameIndex: idx, data, origin });
            },
          };
          frameWindows.push(win);
          return { contentWindow: win };
        },
      });
    });

    // 权威接口直接返回 controlled，避免通过本地化按钮文案驱动接管流程。
    expect(findModeChip(renderer).props.className).toContain('is-controlled');

    const activeWindowBeforeReconnect = frameWindows[frameWindows.length - 1];
    const iframeBefore = renderer.root.findByType('iframe');
    expect(iframeBefore.props['data-reconnect-nonce']).toBe(0);

    // 模拟真实终端页先确认写权限（connected）再断线（write:null -> reconnecting，随后 disconnected）
    await act(async () => {
      env.post({ type: 'botmux:wb-terminal-write', write: true }, activeWindowBeforeReconnect);
    });
    expect(findDisconnectBar(renderer)).toBeNull();

    await act(async () => {
      env.post({ type: WORKBENCH_TERM_STATUS_MESSAGE, status: 'disconnected' }, activeWindowBeforeReconnect);
    });
    expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('disconnected');

    // 点击原地重连按钮
    const frameCountBeforeClick = frameWindows.length;
    await act(async () => {
      findReconnectButton(renderer)!.props.onClick();
    });

    // 1. 已向旧 iframe 按严格 origin 下发显式重连消息
    expect(postedToFrames.some(
      entry => entry.data && typeof entry.data === 'object'
        && (entry.data as { type?: string }).type === WORKBENCH_TERM_RECONNECT_MESSAGE
        && entry.origin === 'https://board.example',
    )).toBe(true);

    // 2. 通过递增 reconnect nonce 原地重建了新的 iframe
    const iframeAfter = renderer.root.findByType('iframe');
    expect(iframeAfter.props['data-reconnect-nonce']).toBe(1);
    expect(frameWindows.length).toBeGreaterThan(frameCountBeforeClick);

    // 3. 本测试只证明按钮自身不主动变更控制权；不断言服务端租约在断线后仍存活。
    expect(releaseCalls).toEqual([]);
    expect(takeoverCalls).toEqual([]);
    expect(findModeChip(renderer).props.className).toContain('is-controlled');
    expect(iframeAfter.props.src).toBe('https://board.example/s/session-reconnect-1');

    // 4. 重连期间顶条切到 reconnecting 态，新 iframe 连上后自动收起
    expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('reconnecting');
    const newFrameWindow = frameWindows[frameWindows.length - 1];
    await act(async () => {
      env.post({ type: 'botmux:wb-terminal-write', write: true }, newFrameWindow);
    });
    expect(findDisconnectBar(renderer)).toBeNull();

    act(() => renderer.unmount());
  });

  it('同源 #status 轮询感知断线（connected -> disconnected -> connected）与启动报错（加载失败）', async () => {
    const { api } = makeApi();
    let status: TerminalFrameStatus = 'connected';
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(TerminalPane, {
        session: makeSession(),
        api,
        authenticated: true,
        capabilities: FULL_CAPABILITIES,
        now: NOW,
        location: LOCATION,
        readFrameStatus: () => status,
      }));
    });

    await act(async () => { renderer.root.findByType('iframe').props.onLoad(); });
    expect(findDisconnectBar(renderer)).toBeNull();

    // 连上之后断线 -> 下一拍立即提示 disconnected
    status = 'disconnected';
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('disconnected');

    // 自动恢复 connected -> 顶条自动收起
    status = 'connected';
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(findDisconnectBar(renderer)).toBeNull();

    act(() => renderer.unmount());

    // 未传自定义 readFrameStatus 时，直接从同源 iframe #status 读到「加载失败」即刻提示 error
    let bootErrorRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      bootErrorRenderer = TestRenderer.create(React.createElement(TerminalPane, {
        session: makeSession({ sessionId: 'session-boot-err' }),
        api,
        authenticated: true,
        capabilities: FULL_CAPABILITIES,
        now: NOW,
        location: LOCATION,
      }), {
        createNodeMock: (element: { props: Record<string, unknown> }) => (
          String(element.props.className ?? '').includes('wb-pane-frame')
            ? {
                contentWindow: {
                  document: {
                    getElementById: (id: string) => (id === 'status' ? { textContent: '加载失败' } : null),
                  },
                },
              }
            : null
        ),
      });
    });

    await act(async () => { bootErrorRenderer.root.findByType('iframe').props.onLoad(); });
    expect(findDisconnectBar(bootErrorRenderer)?.props['data-connection-status']).toBe('error');
    expect(findDisconnectBar(bootErrorRenderer)?.props.style.color).toBe('var(--danger)');

    act(() => bootErrorRenderer.unmount());
  });

  it('触屏持续断线到 blocked 后仍保留并可用同一个原地重连入口', async () => {
    installPaneEnv(true);
    const { api, takeoverCalls, releaseCalls } = makeApi();
    api.getTerminalViewLink = async () => ({
      url: 'https://board.example/s/session-reconnect-1?viewToken=touch-token',
      expiresAt: null,
    });
    const frameWindow = { postMessage: vi.fn() };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(TerminalPane, {
        session: makeSession(),
        api,
        authenticated: true,
        capabilities: FULL_CAPABILITIES,
        now: NOW,
        location: LOCATION,
        readFrameStatus: () => 'disconnected',
      }), {
        createNodeMock: (element: { props: Record<string, unknown> }) => (
          String(element.props.className ?? '').includes('wb-pane-frame')
            ? { contentWindow: frameWindow } : null
        ),
      });
    });
    const blockedOverlays = () => renderer.root.findAll(node =>
      String(node.props.className ?? '').includes('wb-ws-blocked'));

    await act(async () => { renderer.root.findByType('iframe').props.onLoad(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(blockedOverlays()).toHaveLength(0);
    expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('disconnected');
    expect(findReconnectButton(renderer)).not.toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(blockedOverlays()).toHaveLength(1);
    expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('disconnected');
    expect(findReconnectButton(renderer)).not.toBeNull();

    await act(async () => { findReconnectButton(renderer)!.props.onClick(); });
    expect(renderer.root.findByType('iframe').props['data-reconnect-nonce']).toBe(1);
    expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('reconnecting');
    expect(takeoverCalls).toEqual([]);
    expect(releaseCalls).toEqual([]);

    act(() => renderer.unmount());
  });

  it.each(['suspended', 'forbidden'] as const)(
    '手动重连落到 %s 状态页时立即进入 error，不再永久停留 reconnecting',
    async (kind) => {
      const { api } = makeApi();
      const disconnectedDocument = {
        body: { getAttribute: () => null },
        getElementById: (id: string) => (id === 'status' ? { textContent: 'disconnected' } : null),
      } as unknown as Document;
      const documents = [disconnectedDocument, makeTerminalStatusPageDocument(kind)];
      const frameWindows: Array<{ postMessage: ReturnType<typeof vi.fn> }> = [];
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(TerminalPane, {
          session: makeSession(),
          api,
          authenticated: true,
          capabilities: FULL_CAPABILITIES,
          now: NOW,
          location: LOCATION,
        }), {
          createNodeMock: (element: { props: Record<string, unknown> }) => {
            if (!String(element.props.className ?? '').includes('wb-pane-frame')) return null;
            const index = frameWindows.length;
            const frameWindow = { postMessage: vi.fn() };
            frameWindows.push(frameWindow);
            return { contentWindow: { document: documents[index], postMessage: frameWindow.postMessage } };
          },
        });
      });

      await act(async () => { renderer.root.findByType('iframe').props.onLoad(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('disconnected');

      await act(async () => { findReconnectButton(renderer)!.props.onClick(); });
      expect(frameWindows).toHaveLength(2);
      await act(async () => { renderer.root.findByType('iframe').props.onLoad(); });
      expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('error');

      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(findDisconnectBar(renderer)?.props['data-connection-status']).toBe('error');

      act(() => renderer.unmount());
    },
  );
});
