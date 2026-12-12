import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleSchedulePersonalRunAuthorizationProxy } from '../src/dashboard/schedule-personal-run-authorization-api.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import { registerPlatformTunnelBridge } from '../src/platform/tunnel-peers.js';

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
  it('uses a CSRF-bound POST status query and forwards it as a cancellable read', async () => {
    const tokens = new ControlCsrfTokens();
    const req = Readable.from(['{}']) as unknown as IncomingMessage;
    req.method = 'POST'; req.headers = { host: 'dashboard.test', origin: 'http://dashboard.test',
      'x-botmux-csrf': tokens.mint(manager.authSessionId), 'x-botmux-actor': 'on_verified_person' };
    Object.defineProperty(req, 'socket', { value: { remoteAddress:'127.0.0.1',remotePort:51991 } });
    const release = registerPlatformTunnelBridge(51991);
    let status = 0;
    const res = Object.assign(new EventEmitter(), { writeHead: (value: number) => { status=value; }, end: () => {}, setHeader: () => {} });
    const calls: Array<{ path: string; init: RequestInit }> = [];
    let handled: boolean;
    try { handled = await handleSchedulePersonalRunAuthorizationProxy(req, res as unknown as ServerResponse,
      new URL('http://dashboard.test/api/bots/cli_task/schedules/task01/personal-run-authorization/status'), {
        proxyToDaemon: async (_app, path, init) => { calls.push({ path, init }); return Response.json({ ok: true }); },
        readJsonBody: async () => ({}),
      }, manager, tokens, true); } finally { release(); }
    expect(handled).toBe(true); expect(status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/api/schedules/task01/personal-run-authorization', init: { method: 'GET' } });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.init.body).toBeUndefined();
    expect(new Headers(calls[0]!.init.headers).get('x-botmux-schedule-creator-union-id')).toBe('on_verified_person');
  });
  it('rejects status POST requests without CSRF and client-selected actors', async () => {
    const tokens = new ControlCsrfTokens();
    for (const supplied of [false, true]) {
      const req = Readable.from(['{}']) as unknown as IncomingMessage;
      req.method='POST'; req.headers={ host:'dashboard.test', origin:'http://dashboard.test',
        ...(supplied ? {'x-botmux-csrf':tokens.mint(manager.authSessionId)} : {}) };
      let status=0, calls=0;
      const res=Object.assign(new EventEmitter(),{writeHead:(value:number)=>{status=value;},end:()=>{},setHeader:()=>{}});
      const handled=await handleSchedulePersonalRunAuthorizationProxy(req,res as unknown as ServerResponse,
        new URL('http://dashboard.test/api/bots/cli_task/schedules/task01/personal-run-authorization/status'),{
          proxyToDaemon:async()=>{calls++;return Response.json({ok:true});},
          readJsonBody:async()=>({actor:'on_forged'}),
        },manager,tokens,true);
      expect(handled).toBe(true); expect(status).toBe(supplied ? 400 : 403); expect(calls).toBe(0);
    }
  });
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
