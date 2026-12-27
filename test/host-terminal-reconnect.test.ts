import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as clipboard from '../src/dashboard/web/clipboard.js';
import * as toastModule from '../src/dashboard/web/toast.js';
import { ui } from '../src/dashboard/web/ui.js';
import {
  HostTerminalView,
  HostTerminalWorkspace,
  workspace,
  type HostTerminalStatus,
} from '../src/dashboard/web/host-terminal-client.js';
import {
  DEFAULT_TERMINAL_TAIL_LINES,
  extractTerminalTailText,
  extractXtermTailText,
  formatCopyTailCopy,
  formatReconnectBannerCopy,
  stripTerminalAnsi,
  type TerminalBufferLineLike,
  type TerminalLike,
} from '../src/dashboard/web/host-terminal-tail.js';
import { TerminalPage } from '../src/dashboard/web/terminal-page.js';
import { hostTerminalTargetKey, type HostTerminalInfo, type HostTerminalTarget } from '../src/dashboard/host-terminal-protocol.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ScheduledTimer {
  id: number;
  delay: number;
  fn: () => void;
  cleared: boolean;
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = 'blob';
  readyState = FakeWebSocket.CONNECTING;
  sent: Array<string | Uint8Array> = [];
  closed = false;
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  drop(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }
}

function createTerminalDomHarness() {
  const timers: ScheduledTimer[] = [];
  let nextTimerId = 1;
  const windowListeners = new Map<string, Set<() => void>>();

  const fakeWindow = {
    setTimeout: (fn: () => void, delay = 0): number => {
      const entry: ScheduledTimer = { id: nextTimerId++, delay, fn, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id: number): void => {
      const entry = timers.find(t => t.id === id);
      if (entry) entry.cleared = true;
    },
    addEventListener: (type: string, fn: () => void): void => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void): void => {
      windowListeners.get(type)?.delete(fn);
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    open: () => null,
  };

  const makeEl = () => ({
    className: '',
    classList: { toggle() {}, add() {}, remove() {} },
    style: { setProperty() {}, removeProperty() {} },
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
    parentElement: null as unknown,
    isConnected: false,
    scrollHeight: 0,
    clientHeight: 0,
    clientWidth: 0,
    scrollWidth: 0,
    scrollTop: 0,
    scrollLeft: 0,
    querySelector: () => null,
  });

  const fakeDocument = {
    hidden: false,
    fullscreenEnabled: false,
    fullscreenElement: null,
    documentElement: { lang: 'zh-CN', classList: { add() {}, remove() {} } },
    head: { appendChild() {} },
    hasFocus: () => true,
    getElementById: () => ({ id: 'botmux-xterm-css' }),
    createElement: () => makeEl(),
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeResizeObserver {
    observe() {}
    disconnect() {}
  }

  FakeWebSocket.instances = [];
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('location', { protocol: 'http:', host: '127.0.0.1:3000' });
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('WebSocket', FakeWebSocket);

  return {
    timers,
    windowListeners,
    dispatchOnline: () => {
      for (const fn of [...(windowListeners.get('online') ?? [])]) fn();
    },
    pendingTimers: () => timers.filter(t => !t.cleared),
    runTimer: (entry: ScheduledTimer) => {
      if (entry.cleared) return;
      entry.cleared = true;
      entry.fn();
    },
  };
}

function makeInfo(id = 'term-1'): HostTerminalInfo {
  return {
    id,
    target: { kind: 'shell' },
    label: 'zsh',
    cols: 120,
    rows: 32,
    createdAt: 1,
  };
}

const realSetTimeout = globalThis.setTimeout.bind(globalThis);

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>(resolve => { realSetTimeout(resolve, 0); });
  await Promise.resolve();
}

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
const activeViews: HostTerminalView[] = [];
const originalHostTerminal = ui.hostTerminal;
const originalLocale = ui.locale;

afterEach(() => {
  for (const r of activeRenderers.splice(0)) act(() => r.unmount());
  for (const v of activeViews.splice(0)) v.dispose();
  workspace.unmount();
  workspace.views = [];
  workspace.activeUid = null;
  ui.hostTerminal = originalHostTerminal;
  ui.locale = originalLocale;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('host-terminal-tail 纯函数', () => {
  it('剥离 ANSI CSI/OSC/DCS 转义与多余控制字符，保留可读文本与制表符', () => {
    const raw = '\x1b]0;user@host: ~/repo\x07\x1b[32mINFO\x1b[0m\tready\x00\x07\x08\r\n\x1b[1;31mERR\x1b[m\x1bP1$r\x1b\\ ok\x7f';
    expect(stripTerminalAnsi(raw)).toBe('INFO\tready\nERR ok');
  });

  it('先去除末尾空白行再安全裁剪最近 N 行，并保留前导缩进与中间空行', () => {
    const lines = [
      '  line-1   ',
      '\x1b[33m  line-2\x1b[0m  ',
      '',
      '    line-3\t ',
      '\x1b[31merror: failed\x1b[0m',
      '   ',
      '\x1b[0m',
      '',
    ];
    expect(extractTerminalTailText(lines, 3)).toBe('\n    line-3\nerror: failed');
    expect(extractTerminalTailText(lines, 10)).toBe('  line-1\n  line-2\n\n    line-3\nerror: failed');
  });

  it('处理嵌入换行、空输入、全空行与非法 maxLines 边界', () => {
    expect(extractTerminalTailText([], 10)).toBe('');
    expect(extractTerminalTailText(['   ', '\x1b[32m\x1b[0m', '\r'], 10)).toBe('');
    expect(extractTerminalTailText(['a', 'b'], 0)).toBe('');
    expect(extractTerminalTailText(['a', 'b'], -5)).toBe('');
    expect(extractTerminalTailText(['a', 'b'], Number.NaN)).toBe('');
    expect(extractTerminalTailText(['one\r\ntwo\nthree', 'four   ', ''], 2.9)).toBe('three\nfour');
  });

  it('从 xterm 活动缓冲区反向提取最近 N 条逻辑行并拼回折行', () => {
    const rows: TerminalBufferLineLike[] = [
      { isWrapped: false, translateToString: () => 'old-line-0' },
      { isWrapped: false, translateToString: (trimRight) => (trimRight ? 'prefix-' : 'prefix-   ') },
      { isWrapped: true, translateToString: () => 'continued-segment   ' },
      { isWrapped: false, translateToString: () => '\x1b[36mfinal-line\x1b[0m   ' },
      { isWrapped: false, translateToString: () => '' },
      { isWrapped: false, translateToString: () => '   ' },
    ];
    const fakeTerm: TerminalLike = {
      buffer: {
        active: {
          length: rows.length,
          getLine: (y: number) => rows[y],
        },
      },
    };

    expect(extractXtermTailText(fakeTerm, 2)).toBe('prefix-   continued-segment\nfinal-line');
    expect(extractXtermTailText(fakeTerm, 1)).toBe('final-line');
    expect(extractXtermTailText(null, 10)).toBe('');
  });

  it('中英文重连横幅与复制尾屏文案按 locale 和 attempt 正确格式化', () => {
    const zhInitial = formatReconnectBannerCopy('zh', 0, 'reconnecting');
    expect(zhInitial.reconnectButton).toBe('立即重连');
    expect(zhInitial.message).not.toContain('0');

    const zhRetry = formatReconnectBannerCopy('zh-CN', 3, 'reconnecting');
    expect(zhRetry.message).toContain('3');

    const enRetry = formatReconnectBannerCopy('en-US', 2, 'reconnecting');
    expect(enRetry.reconnectButton).toBe('Reconnect now');
    expect(enRetry.message).toContain('2');

    const enDiscSingle = formatReconnectBannerCopy('en', 1, 'disconnected');
    expect(enDiscSingle.statusLabel).toBe('Disconnected');
    expect(enDiscSingle.message).toContain('1 retry');

    const zhDisc = formatReconnectBannerCopy('zh', 2, 'disconnected');
    expect(zhDisc.statusLabel).toBe('连接已断开');
    expect(zhDisc.message).toContain('2');

    expect(formatCopyTailCopy('zh', 'idle', 80).label).toBe('复制尾屏');
    expect(formatCopyTailCopy('zh', 'copied', 80).label).toBe('已复制');
    expect(formatCopyTailCopy('en', 'idle', 80).label).toBe('Copy tail');
    expect(formatCopyTailCopy('en', 'failed', 80).label).toBe('Copy failed');
    expect(formatCopyTailCopy('en', 'empty', 80).label).toBe('Empty');
  });
});

describe('HostTerminalView reconnectNow 与退避重置', () => {
  it('reconnectNow 清除 pending 重连 timer、重置退避延迟并立刻发起重连，成功后清零 attempt', async () => {
    const harness = createTerminalDomHarness();
    let probeShouldFail = true;
    const fetchMock = vi.fn(async () => {
      if (probeShouldFail) throw new TypeError('offline');
      return Response.json({ ok: true, terminals: [makeInfo('term-1')] });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onChange = vi.fn();
    const view = new HostTerminalView({ kind: 'shell' }, onChange, () => {});
    activeViews.push(view);
    view.bind(makeInfo('term-1'));

    expect(FakeWebSocket.instances).toHaveLength(1);
    FakeWebSocket.instances[0]!.open();
    expect(view.status).toBe('open');
    expect(view.reconnectAttempt).toBe(0);

    // 断线 -> 首次自动调度 400ms
    FakeWebSocket.instances[0]!.drop();
    expect(view.status).toBe('reconnecting');
    expect(harness.pendingTimers().map(t => t.delay)).toEqual([400]);

    // 第 1 次定时探测失败 -> 退避到 800ms
    harness.runTimer(harness.pendingTimers()[0]!);
    await flushAsync();
    expect(view.reconnectAttempt).toBe(1);
    expect(harness.pendingTimers().map(t => t.delay)).toEqual([800]);

    // 第 2 次定时探测失败 -> 退避到 1600ms
    harness.runTimer(harness.pendingTimers()[0]!);
    await flushAsync();
    expect(view.reconnectAttempt).toBe(2);
    const timerBeforeManual = harness.pendingTimers()[0]!;
    expect(timerBeforeManual.delay).toBe(1600);

    // 手动触发 reconnectNow：必须取消 1600ms pending timer，并立即发起第 3 次探测
    const callsBefore = fetchMock.mock.calls.length;
    expect(view.reconnectNow()).toBe(true);
    expect(timerBeforeManual.cleared).toBe(true);
    expect(view.reconnectAttempt).toBe(3);
    expect(fetchMock.mock.calls.length).toBe(callsBefore + 1);

    // 这次立即重连也失败 -> 因为退避已重置，下一次调度必须回到 400ms（而不是 3200ms）
    await flushAsync();
    expect(harness.pendingTimers().map(t => t.delay)).toEqual([400]);

    // 网络恢复后再次 reconnectNow -> 探测成功并打开新 WS，恢复 open 且清零 attempt
    probeShouldFail = false;
    const pending400 = harness.pendingTimers()[0]!;
    expect(view.reconnectNow()).toBe(true);
    expect(pending400.cleared).toBe(true);
    expect(view.reconnectAttempt).toBe(4);
    await flushAsync();

    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1]!.open();
    expect(view.status).toBe('open');
    expect(view.reconnectAttempt).toBe(0);
    expect(harness.pendingTimers()).toHaveLength(0);
  });

  it('在 open / exited / failed 态调用 reconnectNow 为无操作，在 disconnected 态可立即重连', async () => {
    const harness = createTerminalDomHarness();
    const fetchMock = vi.fn(async () => Response.json({ ok: true, terminals: [makeInfo('term-2')] }));
    vi.stubGlobal('fetch', fetchMock);

    const view = new HostTerminalView({ kind: 'shell' }, () => {}, () => {});
    activeViews.push(view);
    view.bind(makeInfo('term-2'));
    FakeWebSocket.instances[0]!.open();

    expect(view.reconnectNow()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    view.status = 'disconnected';
    expect(view.reconnectNow()).toBe(true);
    expect(view.status).toBe('reconnecting');
    expect(view.reconnectAttempt).toBe(1);
    await flushAsync();
    expect(FakeWebSocket.instances).toHaveLength(2);

    // 收到服务端 exit 后，重连定时器与尝试次数归零，reconnectNow 不再生效
    FakeWebSocket.instances[1]!.open();
    FakeWebSocket.instances[1]!.onmessage?.({ data: JSON.stringify({ t: 'exit', code: 0 }) });
    expect(view.status).toBe('exited');
    expect(view.reconnectAttempt).toBe(0);
    expect(view.reconnectNow()).toBe(false);
    expect(harness.pendingTimers()).toHaveLength(0);
  });

  it('忽略在 reconnectNow 之前发起的旧探测迟到结果，不触发重复连接', async () => {
    createTerminalDomHarness();
    let resolveFirst!: (resp: Response) => void;
    let resolveSecond!: (resp: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(r => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<Response>(r => { resolveSecond = r; }));
    vi.stubGlobal('fetch', fetchMock);

    const view = new HostTerminalView({ kind: 'shell' }, () => {}, () => {});
    activeViews.push(view);
    view.bind(makeInfo('term-race'));
    FakeWebSocket.instances[0]!.open();
    FakeWebSocket.instances[0]!.drop();

    // 发起第 1 次慢探测，再立即手动 reconnectNow 发起第 2 次快探测
    view.reconnectNow();
    view.reconnectNow();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveSecond(Response.json({ ok: true, terminals: [makeInfo('term-race')] }));
    await flushAsync();
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1]!.open();
    expect(view.status).toBe('open');

    // 旧探测迟到返回：必须被丢弃，不能再建第 3 条 WS
    resolveFirst(Response.json({ ok: true, terminals: [makeInfo('term-race')] }));
    await flushAsync();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(view.status).toBe('open');
  });

  it('getTailText 从真实 xterm 缓冲区提取最近 N 行并清除 ANSI 与末尾空行', async () => {
    createTerminalDomHarness();
    const view = new HostTerminalView({ kind: 'shell' }, () => {}, () => {});
    activeViews.push(view);

    await new Promise<void>(resolve => {
      view.term.write('\x1b[32mline-one\x1b[0m\r\n  line-two\r\n\x1b[31mline-three\x1b[0m\r\n\r\n', resolve);
    });

    expect(view.getTailText(2)).toBe('  line-two\nline-three');
    expect(view.getTailText(10)).toBe('line-one\n  line-two\nline-three');
  });
});

describe('HostTerminalWorkspace online 监听与卸载清理', () => {
  it('mount 监听 window online 仅唤醒 reconnecting/disconnected 视图，unmount 后清理监听器', () => {
    const harness = createTerminalDomHarness();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, terminals: [] })));

    const ws = new HostTerminalWorkspace();
    const makeStubView = (uid: string, status: HostTerminalStatus) => ({
      uid,
      id: uid,
      status,
      target: { kind: 'shell' } as HostTerminalTarget,
      key: hostTerminalTargetKey({ kind: 'shell' }),
      attach: vi.fn(),
      detach: vi.fn(),
      setActive: vi.fn(),
      setRenderer: vi.fn(),
      setVisibility: vi.fn(),
      dispose: vi.fn(),
      reconnectNow: vi.fn(() => status === 'reconnecting' || status === 'disconnected'),
    }) as unknown as HostTerminalView;

    const openView = makeStubView('v-open', 'open');
    const reconnectingView = makeStubView('v-reconn', 'reconnecting');
    const disconnectedView = makeStubView('v-disc', 'disconnected');
    const exitedView = makeStubView('v-exit', 'exited');
    ws.views = [openView, reconnectingView, disconnectedView, exitedView];
    ws.activeUid = openView.uid;

    const host = document.createElement('div');
    ws.mount(host);
    expect(harness.windowListeners.get('online')?.size).toBe(1);

    harness.dispatchOnline();
    expect(reconnectingView.reconnectNow).toHaveBeenCalledTimes(1);
    expect(disconnectedView.reconnectNow).toHaveBeenCalledTimes(1);
    expect(openView.reconnectNow).not.toHaveBeenCalled();
    expect(exitedView.reconnectNow).not.toHaveBeenCalled();

    // 卸载后必须移除 online 监听器，再次触发 online 不得调用 reconnectNow
    ws.unmount();
    expect(harness.windowListeners.get('online')?.size ?? 0).toBe(0);

    harness.dispatchOnline();
    expect(reconnectingView.reconnectNow).toHaveBeenCalledTimes(1);
    expect(disconnectedView.reconnectNow).toHaveBeenCalledTimes(1);
  });
});

function textOf(node: TestRenderer.ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as TestRenderer.ReactTestInstance | string)).join('');
}

describe('TerminalPage 断线横幅与一键复制尾屏交互', () => {
  function mountTerminalPage(withHostMock = false): TestRenderer.ReactTestRenderer {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(TerminalPage),
        withHostMock
          ? {
            createNodeMock: (el) => (el.props?.className === 'terminal-host'
              ? { appendChild() {}, remove() {} }
              : null),
          }
          : undefined,
      );
    });
    activeRenderers.push(renderer);
    return renderer;
  }

  function installMockActiveView(overrides: Partial<{
    uid: string;
    status: HostTerminalStatus;
    reconnectAttempt: number;
    tailText: string;
  }> = {}) {
    const view = {
      uid: overrides.uid ?? 'tab-1',
      id: overrides.uid ?? 'tab-1',
      target: { kind: 'shell' } as HostTerminalTarget,
      key: 'shell',
      label: 'zsh',
      title: 'zsh',
      status: overrides.status ?? 'open',
      reconnectAttempt: overrides.reconnectAttempt ?? 0,
      exitCode: null,
      error: null,
      renderer: 'dom' as const,
      isFollowing: false,
      ctrlArmed: false,
      term: { focus: vi.fn() },
      attach: vi.fn(),
      detach: vi.fn(),
      setActive: vi.fn(),
      setRenderer: vi.fn(),
      setVisibility: vi.fn(),
      dispose: vi.fn(),
      reconnectNow: vi.fn(() => true),
      getTailText: vi.fn(() => overrides.tailText ?? 'line-a\nline-b'),
    } as unknown as HostTerminalView;
    workspace.views = [view];
    workspace.activeUid = view.uid;
    return view;
  }

  it('在 reconnecting / disconnected 态渲染中英横幅并响应一键重连，在 open 态隐藏横幅', () => {
    createTerminalDomHarness();
    ui.hostTerminal = true;
    ui.locale = 'zh';

    const view = installMockActiveView({ status: 'reconnecting', reconnectAttempt: 2 });
    const renderer = mountTerminalPage();

    const banners = renderer.root.findAllByProps({ 'data-terminal-reconnect-banner': 'reconnecting' });
    expect(banners).toHaveLength(1);
    expect(textOf(banners[0]!)).toContain('第 2 次尝试');

    const reconnectBtn = renderer.root.findByProps({ 'data-action': 'reconnect-terminal-now' });
    expect(reconnectBtn.children).toEqual(['立即重连']);

    act(() => { reconnectBtn.props.onClick(); });
    expect(view.reconnectNow).toHaveBeenCalledTimes(1);

    // 切到英文 + disconnected 状态，横幅与按钮文案即时响应
    act(() => {
      view.status = 'disconnected';
      view.reconnectAttempt = 3;
      ui.setLocale('en');
    });
    const enBanner = renderer.root.findByProps({ 'data-terminal-reconnect-banner': 'disconnected' });
    expect(textOf(enBanner)).toContain('3 retries');
    expect(renderer.root.findByProps({ 'data-action': 'reconnect-terminal-now' }).children).toEqual(['Reconnect now']);

    // 恢复 open 状态后横幅消失
    act(() => {
      view.status = 'open';
      view.reconnectAttempt = 0;
      workspace.notifyViewChange(view);
    });
    expect(renderer.root.findAll(n => typeof n.props['data-terminal-reconnect-banner'] === 'string')).toHaveLength(0);
  });

  it('工具栏一键复制尾屏支持成功、空内容与失败反馈，并随 locale 切换文案', async () => {
    createTerminalDomHarness();
    ui.hostTerminal = true;
    ui.locale = 'zh';

    const copySpy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const toastSpy = vi.spyOn(toastModule, 'toast').mockImplementation(() => {});

    const view = installMockActiveView({ status: 'open', tailText: 'build ok\nready' });
    const renderer = mountTerminalPage();

    const copyBtn = renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' });
    expect(copyBtn.children).toEqual(['复制尾屏']);

    await act(async () => {
      await copyBtn.props.onClick();
    });
    expect(view.getTailText).toHaveBeenCalledWith(DEFAULT_TERMINAL_TAIL_LINES);
    expect(copySpy).toHaveBeenCalledWith('build ok\nready', undefined, null);
    expect(renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).props['data-feedback']).toBe('copied');
    expect(renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).children).toEqual(['已复制']);
    expect(toastSpy).toHaveBeenCalledWith('已复制终端尾屏输出', { kind: 'success' });

    // 复制失败反馈（英文）
    copySpy.mockResolvedValueOnce(false);
    act(() => { ui.setLocale('en'); });
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).props.onClick();
    });
    expect(renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).props['data-feedback']).toBe('failed');
    expect(renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).children).toEqual(['Copy failed']);
    expect(toastSpy).toHaveBeenCalledWith('Failed to copy terminal tail', { kind: 'error' });

    // 空终端输出不调 copyText，显示 empty 反馈
    (view.getTailText as ReturnType<typeof vi.fn>).mockReturnValueOnce('');
    const callsBeforeEmpty = copySpy.mock.calls.length;
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).props.onClick();
    });
    expect(copySpy).toHaveBeenCalledTimes(callsBeforeEmpty);
    expect(renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).props['data-feedback']).toBe('empty');
    expect(renderer.root.findByProps({ 'data-action': 'copy-terminal-tail' }).children).toEqual(['Empty']);
  });

  it('页面挂载时接入 online 恢复自动重连，卸载时正确解除监听', () => {
    const harness = createTerminalDomHarness();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, terminals: [] })));
    ui.hostTerminal = true;

    const view = installMockActiveView({ status: 'reconnecting', reconnectAttempt: 1 });
    const renderer = mountTerminalPage(true);

    harness.dispatchOnline();
    expect(view.reconnectNow).toHaveBeenCalledTimes(1);

    act(() => renderer.unmount());
    activeRenderers.pop();

    harness.dispatchOnline();
    expect(view.reconnectNow).toHaveBeenCalledTimes(1);
  });
});
