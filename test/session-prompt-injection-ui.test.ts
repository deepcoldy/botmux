import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/dashboard/web/ui.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async () => true) }));

import { SessionPromptInjectionBulk, SessionPromptInjectionFleet } from '../src/dashboard/web/session-prompt-injection.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: TestRenderer.ReactTestRenderer;
const calls: { url: string; method?: string; body?: any }[] = [];
const bots = [{ larkAppId: 'a', botName: 'Alpha' }, { larkAppId: 'b', botName: 'Beta' }];
beforeEach(() => { calls.length = 0; vi.mocked(confirm).mockReset().mockResolvedValue(true); vi.useFakeTimers(); });
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  vi.useRealTimers(); vi.unstubAllGlobals();
});
function response(results: unknown[]) { return new Response(JSON.stringify({ ok: true, results })); }
async function render(props: Partial<Parameters<typeof SessionPromptInjectionBulk>[0]> = {}) { await act(async () => { renderer = TestRenderer.create(createElement(SessionPromptInjectionBulk, { bots, mode: 'none', scopeName: 'Agent A', scope: { agentId: 'agent-a' }, ...props })); }); }
async function click() { await act(async () => { renderer.root.findByType('button').props.onClick(); }); }
function fetchWith(handler: (call: typeof calls[number]) => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const call = { url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call); return handler(call);
  }));
}
describe('scoped existing-session mode control', () => {
  it('does not submit when the confirmation is cancelled', async () => {
    vi.mocked(confirm).mockResolvedValue(false);
    fetchWith(async () => response([])); await render(); await click();
    expect(confirm).toHaveBeenCalledOnce(); expect(calls).toHaveLength(0);
    expect(renderer.root.findByType('button').props.disabled).toBe(false);
  });
  it('withdraws confirmation when the scope changes before acceptance', async () => {
    let accept!: (value: boolean) => void;
    vi.mocked(confirm).mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    fetchWith(async () => response([])); await render();
    await click();
    const options = vi.mocked(confirm).mock.calls[0][0];
    await act(async () => renderer.update(createElement(SessionPromptInjectionBulk, {
      bots: [bots[0]], mode: 'default', scopeName: 'Alpha', scope: { botId: 'a' },
    })));
    expect(options.signal?.aborted).toBe(true);
    await act(async () => accept(true)); expect(calls).toHaveLength(0);
  });
  it('withdraws confirmation when the control becomes disabled', async () => {
    let accept!: (value: boolean) => void;
    vi.mocked(confirm).mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    fetchWith(async () => response([])); await render(); await click();
    const options = vi.mocked(confirm).mock.calls[0][0];
    await act(async () => renderer.update(createElement(SessionPromptInjectionBulk, {
      bots, mode: 'none', scopeName: 'Agent A', scope: { agentId: 'agent-a' }, disabled: true,
    })));
    expect(options.signal?.aborted).toBe(true);
    await act(async () => accept(true)); expect(calls).toHaveLength(0);
  });
  it('polls healthy submitted Bots while retaining failed submissions', async () => {
    fetchWith(async call => response(call.method === 'POST' ? [
      { botId: 'a', ok: true, items: [{ sessionId: 'one', title: 'Existing', mode: 'none', status: 'pending' }] },
      { botId: 'b', ok: false, error: 'daemon_unavailable' },
    ] : [{ botId: 'a', ok: true, items: [{ sessionId: 'one', title: 'Existing', mode: 'none', status: 'applied' }] }]));
    await render(); await click();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(calls[1].url).toBe('/api/session-prompt-injection?botIds=a');
    expect(renderer.root.findByProps({ role: 'alert' }).children).toContain('daemon_unavailable');
    expect(renderer.root.findByType('button').props.disabled).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); }); expect(calls).toHaveLength(2);
  });
  it('preserves healthy progress when another submitted Bot becomes unavailable during polling', async () => {
    let reads = 0;
    fetchWith(async call => {
      if (call.method !== 'POST') reads++;
      return response([
        { botId: 'a', ok: true, items: [{ sessionId: 'one', title: 'Healthy', mode: 'none', status: call.method === 'POST' ? 'pending' : 'applied' }] },
        reads === 1 ? { botId: 'b', ok: false, error: 'daemon_unavailable' }
          : { botId: 'b', ok: true, items: [{ sessionId: 'two', title: 'Recovering', mode: 'none', status: call.method === 'POST' ? 'pending' : 'applied' }] },
      ]);
    });
    await render(); await click();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(renderer.root.findAllByType('p').some(node => node.children.includes('Healthy') && node.children.includes(t('sessionInjection.applied')))).toBe(true);
    expect(renderer.root.findByProps({ role: 'alert' }).children).toContain('daemon_unavailable');
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
    expect(renderer.root.findByType('button').props.disabled).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); }); expect(calls).toHaveLength(3);
  });
  it('submits the saved Agent scope and reports individual Bot failures', async () => {
    fetchWith(async () => response([{ botId: 'a', ok: true, items: [] }, { botId: 'b', ok: false, error: 'daemon_unavailable' }]));
    await render(); await click();
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/session-prompt-injection', body: { agentId: 'agent-a', expected: { mode: 'none', botIds: ['a', 'b'] } } });
    expect(calls[0].body).not.toHaveProperty('botIds');
    expect(renderer.root.findByProps({ role: 'alert' }).children).toContain('daemon_unavailable');
  });
  it('keeps a failed submission visible when later status reads succeed', async () => {
    fetchWith(async call => response([
      { botId: 'a', ok: true, items: [{ sessionId: 'one', title: 'Existing', mode: 'none', status: call.method === 'POST' ? 'pending' : 'applied' }] },
      call.method === 'POST' ? { botId: 'b', ok: false, error: 'daemon_unavailable' } : { botId: 'b', ok: true, items: [] },
    ]));
    await render(); await click();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(renderer.root.findByProps({ role: 'alert' }).children).toContain('daemon_unavailable');
  });
  it('submits only the current Bot identity without a separate mode selector', async () => {
    fetchWith(async () => response([]));
    await render({ bots: [bots[0]], scope: { botId: 'a' }, mode: 'default' });
    expect(renderer.root.findAllByType('select')).toHaveLength(0);
    expect(renderer.root.findAllByType('input')).toHaveLength(0);
    await click(); expect(calls[0].body).toEqual({ botId: 'a', expected: { mode: 'default', botIds: ['a'] } });
  });
  it.each([{ bots: [] }, { disabled: true }])('does not dispatch an empty or locked scope: %j', async props => {
    fetchWith(async () => response([])); await render(props);
    expect(renderer.root.findByType('button').props.disabled).toBe(true);
    await click(); expect(calls).toHaveLength(0);
  });
  it('polls the submitted Bot scope and stops when updates complete', async () => {
    fetchWith(async call => response([{ botId: 'a', ok: true, items: [{ sessionId: 'one', title: 'Existing', mode: 'none', status: call.method === 'POST' ? 'pending' : 'applied' }] }]));
    await render(); await click();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(calls[1].url).toBe('/api/session-prompt-injection?botIds=a');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(calls).toHaveLength(2);
  });
  it('cancels polling on unmount and ignores a replaced request response', async () => {
    let resolveFirst!: (value: Response) => void;
    fetchWith(call => calls.length === 1 ? new Promise(resolve => { resolveFirst = resolve; }) : Promise.resolve(response([{ botId: 'b', ok: true, items: [] }])));
    await render(); await click();
    // A captured handler can settle after a newer request, even when disabled UI prevents ordinary double clicks.
    await click();
    await act(async () => resolveFirst(response([{ botId: 'a', ok: true, items: [{ sessionId: 'old', title: 'Old', mode: 'none', status: 'pending' }] }])));
    expect(renderer.root.findAllByType('strong')[0].children).toContain('Beta');
    await act(async () => renderer.unmount());
    await vi.advanceTimersByTimeAsync(6000); expect(calls).toHaveLength(2);
  });

  it('stops polling once every session is terminal even if one status read failed', async () => {
    // P3①: a transient read failure on an already-finished bot must not retry to
    // the cap and surface a global "retry the status query" error.
    let reads = 0;
    fetchWith(async call => {
      if (call.method !== 'POST') reads += 1;
      if (call.method === 'POST') return response([
        { botId: 'a', ok: true, items: [{ sessionId: 'a1', title: 'A', mode: 'none', status: 'pending' }] },
        { botId: 'b', ok: true, items: [{ sessionId: 'b1', title: 'B', mode: 'none', status: 'pending' }] },
      ]);
      if (reads === 1) return response([
        { botId: 'a', ok: true, items: [{ sessionId: 'a1', title: 'A', mode: 'none', status: 'applied' }] },
        { botId: 'b', ok: true, items: [{ sessionId: 'b1', title: 'B', mode: 'none', status: 'pending' }] },
      ]);
      return response([
        { botId: 'a', ok: false, error: 'daemon_unavailable' },
        { botId: 'b', ok: true, items: [{ sessionId: 'b1', title: 'B', mode: 'none', status: 'applied' }] },
      ]);
    });
    await render({ bots, scope: { agentId: 'agent-a' }, mode: 'none' });
    await click();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    // POST + two GETs; the final all-terminal poll must not schedule another retry.
    expect(calls).toHaveLength(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    expect(calls).toHaveLength(3);
    const alerts = renderer.root.findAllByProps({ role: 'alert' }).map(node => node.children.join(''));
    expect(alerts.some(text => text.includes('daemon_unavailable'))).toBe(true);
    expect(alerts.some(text => text.includes('请重试查询状态'))).toBe(false);
  });

  it('distinguishes a submission failure from a status-query failure', async () => {
    fetchWith(async () => new Response(JSON.stringify({ ok: false, error: 'configuration_unavailable' }), { status: 503 }));
    await render(); await click();
    const alerts = renderer.root.findAllByProps({ role: 'alert' }).map(node => node.children.join(''));
    expect(alerts.some(text => text.includes('提交失败'))).toBe(true);
    expect(alerts.some(text => text.includes('请重试查询状态'))).toBe(false);
  });

  it('treats a deleted bot ghost as terminal and stops polling it', async () => {
    // P2 R3: a bot removed after POST returns permanent bot_not_configured. Its
    // stale pending items must not keep it active or trigger retries to the cap.
    fetchWith(async call => {
      if (call.method === 'POST') return response([
        { botId: 'a', ok: true, items: [{ sessionId: 'a1', title: 'A', mode: 'none', status: 'pending' }] },
        { botId: 'b', ok: true, items: [{ sessionId: 'b1', title: 'B', mode: 'none', status: 'pending' }] },
      ]);
      return response([
        { botId: 'a', ok: true, items: [{ sessionId: 'a1', title: 'A', mode: 'none', status: 'applied' }] },
        { botId: 'b', ok: false, error: 'bot_not_configured' },
      ]);
    });
    await render(); await click();
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    const gets = calls.filter(call => call.method === 'GET');
    expect(gets).toHaveLength(1);
    expect(calls).toHaveLength(2);
    const alerts = renderer.root.findAllByProps({ role: 'alert' }).map(node => node.children.join(''));
    expect(alerts.some(text => text.includes('bot_not_configured'))).toBe(true);
    expect(alerts.some(text => text.includes('请重试查询状态'))).toBe(false);
  });
});

describe('fleet multi-bot entry', () => {
  async function renderFleet() {
    await act(async () => { renderer = TestRenderer.create(createElement(SessionPromptInjectionFleet, { bots })); });
  }
  async function clickFleet() { await act(async () => { renderer.root.findByType('button').props.onClick(); }); }
  it('pins all confirmed ids even in the all-bots case', async () => {
    fetchWith(async () => response([]));
    await renderFleet();
    expect(renderer.root.findAllByType('select')).toHaveLength(1);
    await clickFleet();
    expect(calls[0]).toMatchObject({ method: 'POST', body: { mode: 'none', botIds: ['a', 'b'] } });
  });
  it('submits an explicit subset and the chosen temporary mode', async () => {
    fetchWith(async () => response([]));
    await renderFleet();
    const inputs = renderer.root.findAllByType('input');
    await act(async () => { inputs[0].props.onChange({ target: { checked: false } }); });
    const boxes = renderer.root.findAllByType('input');
    await act(async () => { boxes[1].props.onChange({ target: { checked: true } }); });
    await act(async () => { boxes[2].props.onChange({ target: { checked: true } }); });
    await act(async () => { renderer.root.findByType('select').props.onChange({ target: { value: 'default' } }); });
    await clickFleet();
    expect(calls[0].body).toEqual({ mode: 'default', botIds: ['a', 'b'] });
  });
  it('pins the confirmed fleet ids so bots added while confirming are not included', async () => {
    // P2 R3: opening "all" with A/B, then the roster grows to A/B/C before the
    // user accepts; the POST must target the confirmed A/B snapshot, not bare {mode}.
    let accept!: (value: boolean) => void;
    vi.mocked(confirm).mockImplementationOnce(() => new Promise<boolean>(resolve => { accept = resolve; }));
    fetchWith(async () => response([]));
    await renderFleet();
    await clickFleet();
    await act(async () => {
      renderer.update(createElement(SessionPromptInjectionFleet, { bots: [...bots, { larkAppId: 'c', botName: 'C' }] }));
    });
    await act(async () => { accept(true); await Promise.resolve(); });
    expect(calls[0].body).toEqual({ mode: 'none', botIds: ['a', 'b'] });
  });
  it('does not dispatch when the confirmation is cancelled', async () => {
    vi.mocked(confirm).mockResolvedValue(false);
    fetchWith(async () => response([]));
    await renderFleet(); await clickFleet();
    expect(calls).toHaveLength(0);
  });
  it('keeps the apply button disabled for an empty subset', async () => {
    fetchWith(async () => response([]));
    await renderFleet();
    await act(async () => { renderer.root.findAllByType('input')[0].props.onChange({ target: { checked: false } }); });
    expect(renderer.root.findByType('button').props.disabled).toBe(true);
  });
});
