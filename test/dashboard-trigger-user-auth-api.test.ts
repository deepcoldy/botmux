import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleTriggerUserAuthProxy } from '../src/dashboard/trigger-user-auth-api.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';

const manager: DashboardRequestIdentity = {
  kind: 'legacy-dashboard', userId: 'host-owner', authSessionId: 'auth-session',
  expiresAt: Number.MAX_SAFE_INTEGER, previewCapability: 'operate', canManageHost: true,
};

async function run(method: string, identity: DashboardRequestIdentity | null, csrf: boolean, foreign = false, id = 'ou_inventory_alice', disconnect = false) {
  const tokens = new ControlCsrfTokens();
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.method = method;
  req.headers = { host: 'dashboard.test', origin: foreign ? 'https://evil.test' : 'http://dashboard.test',
    ...(csrf ? { 'x-botmux-csrf': tokens.mint(manager.authSessionId) } : {}) };
  let code = 0, body = '';
  const response = Object.assign(new EventEmitter(), { writeHead: (status: number) => { code = status; }, end: (text: string) => { body = text; }, setHeader: () => {} });
  const res = response as unknown as ServerResponse;
  let aborted = false;
  const calls: Array<{ appId: string; path: string; method: string | undefined }> = [];
  const suffix = method === 'GET' ? '' : '/' + encodeURIComponent(id);
  await handleTriggerUserAuthProxy(req, res, new URL('http://dashboard.test/api/bots/cli_inventory/trigger-user-auth/users' + suffix), {
    proxyToDaemon: async (appId, path, init) => {
      calls.push({ appId, path, method: init.method });
      if (disconnect) {
        response.emit('close');
        aborted = init.signal?.aborted === true;
      }
      return Response.json({ ok: true });
    },
  }, identity, tokens);
  return { code, body: body ? JSON.parse(body) : null, calls, aborted };
}

describe('authorization roster management boundary', () => {
  it('denies roster and revocation access to guests and H5-only identities', async () => {
    for (const identity of [null, { ...manager, canManageHost: false, kind: 'feishu-h5' as const }]) {
      for (const method of ['GET', 'DELETE']) {
        const result = await run(method, identity, true);
        expect(result.code).toBe(403);
        expect(result.calls).toEqual([]);
      }
    }
  });
  it('requires same-origin and session-bound CSRF before revoking', async () => {
    for (const [csrf, foreign] of [[false, false], [true, true]]) {
      const result = await run('DELETE', manager, csrf, foreign);
      expect(result.code).toBe(403);
      expect(result.calls).toEqual([]);
    }
    expect((await run('DELETE', { ...manager, authSessionId: 'other-session' }, true)).calls).toEqual([]);
    expect((await run('DELETE', manager, true)).calls).toEqual([{
      appId: 'cli_inventory', path: '/api/bot-trigger-user-auth/users/ou_inventory_alice', method: 'DELETE',
    }]);
  });
  it('validates the target ID before reaching the daemon and forwards the roster separately from aggregate status', async () => {
    expect((await run('DELETE', manager, true, false, 'on_inventory_alice')).calls).toEqual([{ appId: 'cli_inventory', path: '/api/bot-trigger-user-auth/users/on_inventory_alice', method: 'DELETE' }]);
    expect((await run('DELETE', manager, true, false, 'on_bad/path')).calls).toEqual([]);
    expect((await run('DELETE', manager, true, false, '../bad')).calls).toEqual([]);
    expect((await run('GET', manager, false)).calls).toEqual([{
      appId: 'cli_inventory', path: '/api/bot-trigger-user-auth/users', method: 'GET',
    }]);
  });
  it('cancels provider reads when the browser disconnects', async () => {
    expect((await run('GET', manager, false, false, '', true)).aborted).toBe(true);
  });
});
