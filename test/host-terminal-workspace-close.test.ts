import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostTerminalWorkspace, type HostTerminalView } from '../src/dashboard/web/host-terminal-client.js';
import { hostTerminalTargetKey, type HostTerminalTarget } from '../src/dashboard/host-terminal-protocol.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mountedView(
  workspace: HostTerminalWorkspace,
  id: string | null,
  status = 'open',
  target: HostTerminalTarget = { kind: 'shell' },
): HostTerminalView {
  // 非文本断言：这里用与本文件既有用法一致的最小假视图走 workspace 状态机；
  // key/bind/proposedSize 是 open()/close() 路径会碰到的接缝。
  const view = {
    id,
    uid: 'view-' + id,
    status,
    target,
    key: hostTerminalTargetKey(target),
    dispose: vi.fn(),
    setActive: vi.fn(),
    bind: vi.fn(),
    proposedSize: () => null,
  } as unknown as HostTerminalView;
  workspace.views.push(view);
  workspace.activeUid = view.uid;
  return view;
}

describe('closing a live terminal tab', () => {
  it.each([403, 404, 503, 'lost', 'invalid confirmation'] as const)('keeps the tab when the server cannot confirm closure (%s)', async failure => {
    const workspace = new HostTerminalWorkspace();
    const tab = mountedView(workspace, 'terminal-1');
    const fetch = vi.fn().mockImplementationOnce(async () => {
      if (failure === 'lost') throw new TypeError('offline');
      if (failure === 'invalid confirmation') return new Response('<html>unavailable</html>');
      return Response.json({ ok: false }, { status: failure });
    }).mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    await expect(workspace.close(tab)).rejects.toThrow();
    expect(workspace.activeView).toBe(tab);
    expect(tab.dispose).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    await workspace.close(tab);
    expect(workspace.views).toHaveLength(0);
    expect(tab.dispose).toHaveBeenCalledOnce();
  });

  it('coalesces repeated closes and only removes the requested tab after confirmation', async () => {
    const workspace = new HostTerminalWorkspace();
    const other = mountedView(workspace, 'other');
    const tab = mountedView(workspace, 'terminal-1');
    let acknowledge!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { acknowledge = resolve; }));
    vi.stubGlobal('fetch', fetch);
    const a = workspace.close(tab);
    const b = workspace.close(tab);
    expect(workspace.activeView).toBe(tab);
    expect(workspace.isClosing(tab)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    workspace.activate(other.uid);
    acknowledge(Response.json({ ok: true }));
    await Promise.all([a, b]);
    expect(workspace.isClosing(tab)).toBe(false);
    expect(workspace.activeView).toBe(other);
    expect(workspace.views).toEqual([other]);
    expect(other.dispose).not.toHaveBeenCalled();
  });

  it('accepts a server exit observed while the close response is lost', async () => {
    const workspace = new HostTerminalWorkspace();
    const tab = mountedView(workspace, 'finished');
    let loseResponse!: (err: Error) => void;
    vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => { loseResponse = reject; }));
    const request = workspace.close(tab);
    tab.status = 'exited';
    loseResponse(new Error('connection closed'));
    await request;
    expect(workspace.views).toEqual([]);
    expect(tab.dispose).toHaveBeenCalledOnce();
  });

  it('removes an exited tab locally', async () => {
    const workspace = new HostTerminalWorkspace();
    const tab = mountedView(workspace, 'finished', 'exited');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await workspace.close(tab);
    expect(fetch).not.toHaveBeenCalled();
    expect(workspace.views).toEqual([]);
  });
});

describe('close in-flight race fixes', () => {
  it('removes the tab on a WS exit observed while the close HTTP is still pending', async () => {
    const workspace = new HostTerminalWorkspace();
    const tab = mountedView(workspace, 'finished');
    vi.stubGlobal('fetch', () => new Promise<Response>(() => { /* HTTP 永不 settle */ }));

    const request = workspace.close(tab);
    expect(workspace.isClosing(tab)).toBe(true);

    // 对应真实链路：HostTerminalView.markExited -> onChange -> workspace.notifyViewChange。
    tab.status = 'exited';
    workspace.notifyViewChange(tab);

    const started = Date.now();
    await request;
    // exit 是独立确认信号：必须立即完成，不能等 10s 关闭超时后再靠 catch 里的状态兜底。
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(workspace.isClosing(tab)).toBe(false);
    expect(workspace.views).toEqual([]);
    expect(tab.dispose).toHaveBeenCalledOnce();
  });

  it('times out a hung close, keeps the tab, aborts the request and allows retry', async () => {
    // 注入 50ms 超时走真实定时器：假时钟在 bun 测试腿的 shim 下会挂起，真实短超时
    // 在 vitest 与 bun 两个引擎下都确定、快速。
    const workspace = new HostTerminalWorkspace(50);
    const tab = mountedView(workspace, 't1');
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(() => { /* 悬挂 */ }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const first = workspace.close(tab);
    await expect(first).rejects.toThrow('terminal_close_confirmation_timeout');

    expect(workspace.isClosing(tab)).toBe(false);
    expect(workspace.views).toHaveLength(1);
    expect(tab.dispose).not.toHaveBeenCalled();
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(firstInit?.signal?.aborted).toBe(true);

    await workspace.close(tab);
    expect(workspace.views).toHaveLength(0);
    expect(tab.dispose).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 15_000);

  it('creates a replacement when reopening a tmux target whose old tab is closing', async () => {
    const workspace = new HostTerminalWorkspace();
    const target: HostTerminalTarget = { kind: 'tmux', session: 'demo' };
    const oldTab = mountedView(workspace, 'tmux-1', 'open', target);

    let resolveClose: ((response: Response) => void) | null = null;
    const fetchMock = vi.fn((url: unknown) => {
      if (String(url).endsWith('/close')) {
        return new Promise<Response>(resolve => { resolveClose = resolve; });
      }
      return Promise.resolve(Response.json({
        ok: true,
        terminal: { id: 'tmux-2', target, cols: 120, rows: 32, createdAt: 2 },
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // unit 项目无 DOM（未装 jsdom/happy-dom），替换真实 xterm 视图工厂；
    // open() 的复用判定与创建/接线行为仍走真实 workspace 代码。
    const created: HostTerminalView[] = [];
    (workspace as unknown as { createView: (t: HostTerminalTarget) => HostTerminalView }).createView = (t) => {
      const replacement = mountedView(workspace, 'tmux-2', 'starting', t);
      created.push(replacement);
      return replacement;
    };

    const closeRequest = workspace.close(oldTab);
    await Promise.resolve();
    await workspace.open(target);

    const createCalls = fetchMock.mock.calls.filter(call => !String(call[0]).endsWith('/close'));
    expect(createCalls).toHaveLength(1);
    expect(created).toHaveLength(1);
    expect(workspace.views.map(v => v.uid)).toEqual([oldTab.uid, created[0].uid]);
    expect(workspace.activeView).toBe(created[0]);
    expect(workspace.isClosing(oldTab)).toBe(true);

    resolveClose!(Response.json({ ok: true }));
    await closeRequest;
    await Promise.resolve();
    expect(workspace.views).toEqual([created[0]]);
    expect(oldTab.dispose).toHaveBeenCalledOnce();
    expect(created[0].dispose).not.toHaveBeenCalled();
  });
});
