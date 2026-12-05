import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleSessionPromptInjectionBulkRoute } from '../src/dashboard/session-prompt-injection.js';

function fixture(body: unknown, allowed = true) {
  const respond = vi.fn();
  const proxy = vi.fn(async (botId: string) => new Response(JSON.stringify({ ok: true, items: [{ sessionId: `${botId}-session`, status: 'pending' }] }), { status: 200 }));
  const deps = { allowed: () => allowed, bots: () => ['one', 'two', 'offline'], readBody: async () => body, proxy, respond };
  const invoke = (method = 'POST', query = '') => handleSessionPromptInjectionBulkRoute({ method } as IncomingMessage,
    {} as ServerResponse, new URL(`http://localhost/api/session-prompt-injection${query}`), deps);
  return { deps, respond, proxy, invoke };
}

describe('deployment-wide prompt injection update', () => {
  it('defaults to every configured bot and preserves per-bot failures', async () => {
    const f = fixture({ mode: 'none' }); f.proxy.mockImplementation(async bot => {
      if (bot === 'offline') throw new Error('offline');
      return new Response(JSON.stringify({ ok: true, items: [{ sessionId: `${bot}-session`, status: 'pending' }] }));
    });
    await f.invoke();
    expect(f.proxy.mock.calls.map(call => call[0])).toEqual(['one', 'two', 'offline']);
    expect(f.respond.mock.calls[0][2]).toMatchObject({ ok: true, results: [
      { botId: 'one', ok: true }, { botId: 'two', ok: true }, { botId: 'offline', ok: false, error: 'daemon_unavailable' },
    ] });
  });
  it('only touches selected bots', async () => {
    const f = fixture({ mode: 'default', botIds: ['two'] }); await f.invoke();
    expect(f.proxy).toHaveBeenCalledTimes(1); expect(f.proxy.mock.calls[0][0]).toBe('two');
  });
  it.each([{ mode: 'bad' }, { mode: 'none', botIds: ['unknown'] }, { mode: 'none', botIds: [] }, null])('rejects invalid scope before any dispatch: %j', async body => {
    const f = fixture(body); await f.invoke(); expect(f.proxy).not.toHaveBeenCalled(); expect(f.respond.mock.calls[0][1]).toBe(400);
  });
  it('rejects an unauthorized fleet-wide mutation', async () => {
    const f = fixture({ mode: 'none' }, false); await f.invoke(); expect(f.proxy).not.toHaveBeenCalled(); expect(f.respond.mock.calls[0][1]).toBe(403);
  });
  it('reads status using GET without changing mode', async () => {
    const f = fixture(undefined); await f.invoke('GET', '?botIds=one');
    expect(f.proxy).toHaveBeenCalledWith('one', '/api/session-prompt-injection', { method: 'GET' });
  });
});
