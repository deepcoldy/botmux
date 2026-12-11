import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleSchedulePersonalRunAuthorizationProxy } from '../src/dashboard/schedule-personal-run-authorization-api.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';

const manager: DashboardRequestIdentity = { kind: 'legacy-dashboard', userId: 'owner', authSessionId: 'session',
  expiresAt: Number.MAX_SAFE_INTEGER, previewCapability: 'operate', canManageHost: true };
async function run(method: string, opts: { manager?: boolean; csrf?: boolean; foreign?: boolean; path?: string; disconnect?: boolean } = {}) {
  const tokens = new ControlCsrfTokens();
  const req = Readable.from([JSON.stringify({ enabled: true, taskKey: 'sha256:' + 'a'.repeat(64), revision: null })]) as unknown as IncomingMessage;
  req.method = method;
  req.headers = { host: 'dashboard.test', origin: opts.foreign ? 'http://other.test' : 'http://dashboard.test',
    'x-botmux-actor': 'on_forged', ...(opts.csrf ? { 'x-botmux-csrf': tokens.mint(manager.authSessionId) } : {}) };
  let status = 0, body = '', aborted = false;
  const response = Object.assign(new EventEmitter(), { writeHead: (value: number) => { status = value; },
    end: (text: string) => { body = text; }, setHeader: () => {} });
  const calls: Array<{ app: string; path: string; init: RequestInit }> = [];
  await handleSchedulePersonalRunAuthorizationProxy(req, response as unknown as ServerResponse,
    new URL('http://dashboard.test' + (opts.path ?? '/api/bots/cli_task/schedules/task01/personal-run-authorization')), {
      proxyToDaemon: async (app, path, init) => {
        calls.push({ app, path, init });
        if (opts.disconnect) { response.emit('close'); aborted = init.signal?.aborted === true; }
        return Response.json({ ok: true });
      },
      readJsonBody: async input => { let text = ''; for await (const chunk of input) text += chunk; return JSON.parse(text); },
    }, opts.manager === false ? null : manager, tokens, true);
  return { status, body: body ? JSON.parse(body) : null, calls, aborted };
}

describe('scheduled personal authorization Dashboard boundary', () => {
  it.each(['GET', 'PUT'])('requires host-management permission for %s', async method => {
    const result = await run(method, { manager: false, csrf: true });
    expect(result.status).toBe(403); expect(result.calls).toEqual([]);
  });
  it('requires same-origin, session-bound CSRF for consent changes', async () => {
    for (const opts of [{}, { csrf: true, foreign: true }]) {
      const result = await run('PUT', opts);
      expect(result.status).toBe(403); expect(result.calls).toEqual([]);
    }
    expect((await run('PUT', { csrf: true })).status).toBe(200);
  });
  it('routes the exact bot and task and strips a forged personal actor', async () => {
    const result = await run('GET');
    expect(result.status).toBe(200);
    expect(result.calls[0]).toMatchObject({ app: 'cli_task', path: '/api/schedules/task01/personal-run-authorization', init: { method: 'GET' } });
    expect(new Headers(result.calls[0].init.headers).has('x-botmux-schedule-creator-union-id')).toBe(false);
  });
  it('rejects encoded path traversal and unsupported methods before forwarding', async () => {
    expect((await run('GET', { path: '/api/bots/cli_task/schedules/%2Fbad/personal-run-authorization' })).calls).toEqual([]);
    expect((await run('POST')).status).toBe(405);
  });
  it('cancels navigated-away reads but lets an accepted mutation finish', async () => {
    expect((await run('GET', { disconnect: true })).aborted).toBe(true);
    const mutation = await run('PUT', { csrf: true, disconnect: true });
    expect(mutation.aborted).toBe(false); expect(mutation.status).toBe(200);
  });
});
