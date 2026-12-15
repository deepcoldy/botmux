import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleSessionPromptInjectionBulkRoute, resolveSessionPromptScope, SessionPromptScopeError } from '../src/dashboard/session-prompt-injection.js';

function fixture(body: unknown, allowed = true) {
  if (body && typeof body === 'object' && !Array.isArray(body) && ('agentId' in body || 'botId' in body)) {
    body = { ...body, expected: { mode: 'none', botIds: 'agentId' in body ? ['one', 'two'] : [body.botId] } };
  }
  const respond = vi.fn();
  const proxy = vi.fn(async (botId: string) => new Response(JSON.stringify({ ok: true, items: [{ sessionId: `${botId}-session`, status: 'pending' }] }), { status: 200 }));
  const bots = ['one', 'two', 'offline'].map(larkAppId => ({ larkAppId, promptInjection: 'none' as const }));
  const agents = { version: 1 as const, agents: [{ id: 'agent', name: 'Agent', description: '', promptInjection: { mode: 'none' as const }, createdAt: 1, updatedAt: 1 }], links: { one: 'agent', two: 'agent' } };
  const deps = { resolveScope: async (body: Record<string, unknown>) => resolveSessionPromptScope(body, bots, agents), allowed: () => allowed, bots: () => ['one', 'two', 'offline'], readBody: async () => body, proxy, respond };
  const invoke = (method = 'POST', query = '') => handleSessionPromptInjectionBulkRoute({ method } as IncomingMessage,
    {} as ServerResponse, new URL(`http://localhost/api/session-prompt-injection${query}`), deps);
  return { deps, respond, proxy, invoke };
}

describe('saved Bot and Agent prompt injection scope', () => {
  it('resolves only linked Bots and preserves per-bot failures', async () => {
    const f = fixture({ agentId: 'agent' }); f.proxy.mockImplementation(async bot => {
      if (bot === 'two') throw new Error('offline');
      return new Response(JSON.stringify({ ok: true, items: [{ sessionId: `${bot}-session`, status: 'pending' }] }));
    });
    await f.invoke();
    expect(f.proxy.mock.calls.map(call => call[0])).toEqual(['one', 'two']);
    expect(f.respond.mock.calls[0][2]).toMatchObject({ ok: true, results: [
      { botId: 'one', ok: true }, { botId: 'two', ok: false, error: 'daemon_unavailable' },
    ] });
  });
  it('only touches selected bots', async () => {
    const f = fixture({ botId: 'offline' }); await f.invoke();
    expect(f.proxy).toHaveBeenCalledTimes(1); expect(f.proxy.mock.calls[0][0]).toBe('offline');
    expect(f.proxy.mock.calls[0][2].body).toBe(JSON.stringify({ mode: 'none' }));
  });
  it.each([{ botId: 'unknown' }, { botIds: [] }, { botId: 'offline', mode: 'default' }, null, { mode: 'bogus' }, { mode: 'none', botIds: ['ghost'] }])('rejects invalid scope before any dispatch: %j', async body => {
    const f = fixture(body); await f.invoke(); expect(f.proxy).not.toHaveBeenCalled(); expect(f.respond.mock.calls[0][1]).toBe(400);
  });
  it('restores the published fleet contract: bare mode targets every configured bot', async () => {
    const f = fixture({ mode: 'none' }); await f.invoke();
    expect(f.proxy.mock.calls.map(call => call[0])).toEqual(['one', 'two', 'offline']);
    expect(f.proxy.mock.calls[0][2].body).toBe(JSON.stringify({ mode: 'none' }));
    expect(f.respond.mock.calls[0][1]).toBe(200);
  });
  it('restores multi-bot subset with an explicit per-operation mode', async () => {
    const f = fixture({ mode: 'default', botIds: ['two', 'two', 'one'] }); await f.invoke();
    expect(f.proxy.mock.calls.map(call => call[0])).toEqual(['two', 'one']);
    expect(f.proxy.mock.calls[0][2].body).toBe(JSON.stringify({ mode: 'default' }));
  });
  it('keeps fleet working when the agent doc is unavailable but fails closed for scoped updates', () => {
    const bots = ['one', 'two'].map(larkAppId => ({ larkAppId, promptInjection: 'none' as const }));
    expect(resolveSessionPromptScope({ mode: 'none' }, bots, null)).toMatchObject({ kind: 'fleet', botIds: ['one', 'two'] });
    expect(() => resolveSessionPromptScope({ botId: 'one', expected: { mode: 'none', botIds: ['one'] } }, bots, null))
      .toThrow('configuration_unavailable');
    expect(() => resolveSessionPromptScope({ agentId: 'agent', expected: { mode: 'none', botIds: ['one'] } }, bots, null))
      .toThrow('configuration_unavailable');
  });
  it('rejects an unauthorized fleet-wide mutation', async () => {
    const f = fixture({ agentId: 'agent' }, false); await f.invoke(); expect(f.proxy).not.toHaveBeenCalled(); expect(f.respond.mock.calls[0][1]).toBe(403);
  });
  it('rejects Bot updates when its prompt mode is Agent-managed', async () => {
    const f = fixture({ botId: 'one' }); await f.invoke();
    expect(f.proxy).not.toHaveBeenCalled(); expect(f.respond.mock.calls[0][1]).toBe(409);
  });
  it('rejects unsynchronized Agent defaults before dispatch', async () => {
    const bots = [{ larkAppId: 'one', promptInjection: 'default' as const }];
    const doc = { version: 1 as const, agents: [{ id: 'agent', name: 'Agent', description: '', promptInjection: { mode: 'none' as const }, createdAt: 1, updatedAt: 1 }], links: { one: 'agent' } };
    expect(() => resolveSessionPromptScope({ agentId: 'agent', expected: { mode: 'none', botIds: ['one'] } }, bots, doc)).toThrow('agent_prompt_injection_not_synced');
  });
  it.each([
    { mode: 'default', botIds: ['one', 'two'] },
    { mode: 'none', botIds: ['one'] },
    { mode: 'none', botIds: ['one', 'two', 'new-bot'] },
  ])('rejects changes to the confirmed Agent mode or targets: %j', expected => {
    const bots = ['one', 'two'].map(larkAppId => ({ larkAppId, promptInjection: 'none' as const }));
    const doc = { version: 1 as const, agents: [{ id: 'agent', name: 'Agent', description: '', promptInjection: { mode: 'none' as const }, createdAt: 1, updatedAt: 1 }], links: { one: 'agent', two: 'agent' } };
    expect(() => resolveSessionPromptScope({ agentId: 'agent', expected }, bots, doc)).toThrow('prompt_injection_scope_changed');
  });
  it('accepts the same confirmed targets in another order', () => {
    const bots = ['one', 'two'].map(larkAppId => ({ larkAppId, promptInjection: 'none' as const }));
    const doc = { version: 1 as const, agents: [{ id: 'agent', name: 'Agent', description: '', promptInjection: { mode: 'none' as const }, createdAt: 1, updatedAt: 1 }], links: { one: 'agent', two: 'agent' } };
    expect(resolveSessionPromptScope({ agentId: 'agent', expected: { mode: 'none', botIds: ['two', 'one'] } }, bots, doc)).toMatchObject({ mode: 'none', botIds: ['one', 'two'], kind: 'agent' });
  });
  it('defaults a status read to every configured bot when botIds is omitted', async () => {
    const f = fixture(undefined); await f.invoke('GET');
    expect(f.proxy.mock.calls.map(call => call[0])).toEqual(['one', 'two', 'offline']);
  });
  it('reads status using GET without changing mode', async () => {
    const f = fixture(undefined); await f.invoke('GET', '?botIds=one');
    expect(f.proxy).toHaveBeenCalledWith('one', '/api/session-prompt-injection', { method: 'GET' });
  });
  it('tolerates an id removed mid-update on GET by returning a per-bot error', async () => {
    const f = fixture(undefined); await f.invoke('GET', '?botIds=one,ghost');
    expect(f.proxy.mock.calls.map(call => call[0])).toEqual(['one']);
    const body = f.respond.mock.calls[0][2];
    expect(body.results).toContainEqual({ botId: 'ghost', ok: false, error: 'bot_not_configured' });
    expect(body.results.find((r: any) => r.botId === 'one')).toMatchObject({ ok: true });
  });
});

describe('resolveSessionPromptScope malformed confirmation snapshots', () => {
  const bots = [{ larkAppId: 'one', promptInjection: 'none' as const }];
  const agents = { version: 1 as const, agents: [{ id: 'agent', name: 'Agent', description: '', promptInjection: { mode: 'none' as const }, createdAt: 1, updatedAt: 1 }], links: { one: 'agent' } };
  const expect400 = (body: Record<string, unknown>) => {
    try {
      resolveSessionPromptScope(body, bots, agents);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(SessionPromptScopeError);
      expect((error as SessionPromptScopeError).status).toBe(400);
    }
  };
  it.each([
    ['missing expected', { botId: 'one' }],
    ['expected null', { botId: 'one', expected: null }],
    ['expected array', { botId: 'one', expected: [] }],
    ['invalid mode', { botId: 'one', expected: { mode: 'bogus', botIds: ['one'] } }],
    ['botIds not an array', { botId: 'one', expected: { mode: 'none', botIds: 'one' } }],
    ['empty botIds', { botId: 'one', expected: { mode: 'none', botIds: [] } }],
    ['non-string id', { botId: 'one', expected: { mode: 'none', botIds: [1] } }],
    ['duplicate ids', { botId: 'one', expected: { mode: 'none', botIds: ['one', 'one'] } }],
  ])('rejects %s with HTTP 400', (_label, body) => expect400(body));
  it('rejects more than 1000 confirmed ids with HTTP 400', () => {
    expect400({ agentId: 'agent', expected: { mode: 'none', botIds: Array.from({ length: 1001 }, (_, i) => `b${i}`) } });
  });
});
