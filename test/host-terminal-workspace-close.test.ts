import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostTerminalWorkspace, type HostTerminalView } from '../src/dashboard/web/host-terminal-client.js';

afterEach(() => vi.unstubAllGlobals());

function mountedView(workspace: HostTerminalWorkspace, id: string | null, status = 'open'): HostTerminalView {
  const view = { id, uid: 'view-' + id, status, target: { kind: 'shell' }, dispose: vi.fn(), setActive: vi.fn() } as unknown as HostTerminalView;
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
