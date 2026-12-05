import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionPromptInjectionBulk } from '../src/dashboard/web/session-prompt-injection.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: TestRenderer.ReactTestRenderer;
const calls: { url: string; method?: string; body?: any }[] = [];
const bots = [{ larkAppId: 'a', botName: 'Alpha' }, { larkAppId: 'b', botName: 'Beta' }];
beforeEach(() => { calls.length = 0; vi.useFakeTimers(); });
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  vi.useRealTimers(); vi.unstubAllGlobals();
});
function response(results: unknown[]) { return new Response(JSON.stringify({ ok: true, results })); }
async function render() { await act(async () => { renderer = TestRenderer.create(createElement(SessionPromptInjectionBulk, { bots })); }); }
async function click() { await act(async () => renderer.root.findByType('button').props.onClick()); }
function fetchWith(handler: (call: typeof calls[number]) => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const call = { url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call); return handler(call);
  }));
}
describe('global existing-session mode control', () => {
  it('defaults to all Bots and reports individual Bot failures', async () => {
    fetchWith(async () => response([{ botId: 'a', ok: true, items: [] }, { botId: 'b', ok: false, error: 'daemon_unavailable' }]));
    await render(); await click();
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/session-prompt-injection', body: { mode: 'none' } });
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
  it('requires a nonempty selection and sends all selected Bots together', async () => {
    fetchWith(async () => response([])); await render();
    await act(async () => renderer.root.findAllByType('input')[0].props.onChange({ currentTarget: { checked: false } }));
    expect(renderer.root.findByType('button').props.disabled).toBe(true);
    await act(async () => {
      const inputs = renderer.root.findAllByType('input');
      inputs[1].props.onChange({ currentTarget: { checked: true } });
      inputs[2].props.onChange({ currentTarget: { checked: true } });
      renderer.root.findByType('select').props.onChange({ currentTarget: { value: 'default' } });
    });
    await click(); expect(calls[0].body).toEqual({ mode: 'default', botIds: ['a', 'b'] });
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
});
