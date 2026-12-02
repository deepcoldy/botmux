import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  routeHasNarrowUntrustedAuth,
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { __testOnly_activeSessions } from '../src/daemon.js';

const CAP = 'a1b2c3d4'.repeat(8);
const HOST_SECRET = 'self-continue-ipc-test-secret';
const SESSION_ID = 'sess-self-continue-ipc';
const TURN_ID = 'turn-self-continue-live';
const ATTEMPT = 2;
const PATH = `/api/sessions/${SESSION_ID}/self-continue`;
const OWNER = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'app', senderType: 'user' as const };

let handle: IpcServerHandle | null = null;

function mountSession(): DaemonSession {
  const ds = {
    session: {
      sessionId: SESSION_ID, chatId: 'oc_group', rootMessageId: 'om_root', chatType: 'group',
      scope: 'thread', status: 'active',
    },
    larkAppId: 'app', chatId: 'oc_group', chatType: 'group', scope: 'thread',
    managedTurnOrigin: { capability: CAP, turnId: TURN_ID, dispatchAttempt: ATTEMPT },
    activeInteractiveTurn: { turnId: TURN_ID, caller: OWNER },
  } as DaemonSession;
  __testOnly_activeSessions.set(activeSessionKey(ds), ds);
  return ds;
}

async function post(options: {
  body: Record<string, unknown>;
  auth?: 'capability' | 'signed' | 'none';
  path?: string;
  method?: string;
}): Promise<Response> {
  const path = options.path ?? PATH;
  const method = options.method ?? 'POST';
  const body = options.auth === 'signed' || options.auth === 'none'
    ? options.body
    : { originCapability: CAP, originTurnId: TURN_ID, originDispatchAttempt: ATTEMPT, ...options.body };
  const headers = options.auth === 'signed'
    ? daemonIpcAuthHeaders({ secret: HOST_SECRET, port: handle!.port, method, path, headers: { 'content-type': 'application/json' } })
    : { 'content-type': 'application/json' };
  return fetch(`http://127.0.0.1:${handle!.port}${path}`, {
    method, headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(async () => {
  setActiveSessionsRegistry(__testOnly_activeSessions);
  mountSession();
  setIpcAuthSecret(HOST_SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  __testOnly_activeSessions.clear();
  setActiveSessionsRegistry(undefined);
  setIpcAuthSecret(null);
});

describe('self-continue production IPC aperture', () => {
  it('admits an exact unsigned capability request into the handler', async () => {
    expect(routeHasNarrowUntrustedAuth('POST', PATH)).toBe(true);
    const response = await post({ body: { prompt: '' } });
    // 空 prompt 在 handler 内拒绝；400 而不是外层 401 证明 capability 已到达鉴权逻辑。
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: 'invalid_prompt' });
  });

  it.each([
    ['missing capability', { prompt: '' }, 'none' as const],
    ['stale capability', { prompt: '', originCapability: 'deadbeef'.repeat(8) }, 'capability' as const],
  ])('rejects %s with 403 inside the handler', async (_name, body, auth) => {
    const response = await post({ body, auth });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
  });

  it.each([
    ['cross-turn claim', { originTurnId: 'turn-other' }],
    ['cross-attempt claim', { originDispatchAttempt: ATTEMPT + 1 }],
  ])('rejects a valid capability with a %s at the exact-turn boundary', async (_name, claim) => {
    const response = await post({ body: { prompt: 'continue', ...claim }, auth: 'capability' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'active_turn_required' });
  });

  it.each([
    ['GET', PATH],
    ['POST', `${PATH}/extra`],
  ])('keeps %s %s outside the aperture', async (method, path) => {
    expect(routeHasNarrowUntrustedAuth(method, path)).toBe(false);
    const response = await post({ method, path, body: { prompt: '' }, auth: 'capability' });
    expect(response.status).toBe(401);
  });

  it('rejects a stale origin even with valid trusted-host HMAC', async () => {
    const response = await post({
      auth: 'signed',
      body: { prompt: 'stale background retry', originTurnId: 'turn-old', originDispatchAttempt: 1 },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'active_turn_required' });
  });
});
