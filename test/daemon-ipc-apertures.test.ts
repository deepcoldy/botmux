import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  routeHasNarrowUntrustedAuth,
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from '../src/core/dispatch-user-delegation.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { getActiveSessionsRegistry, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { __testOnly_activeSessions } from '../src/daemon.js';

describe('schedule IPC routes under authRequired without the host secret', () => {
  const CAP = 'a1b2c3d4'.repeat(8);
  const SESSION_ID = 'sess-schedule-aperture';
  const TURN_ID = 'om_schedule_live';
  let handle: IpcServerHandle | null = null;

  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${handle!.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    setIpcAuthSecret('test-ipc-schedule-aperture-host-secret');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    __testOnly_activeSessions.clear();
    setIpcAuthSecret(null);
  });

  it('admits exactly the two schedule POST routes through the narrow aperture', () => {
    expect(routeHasNarrowUntrustedAuth('POST', SCHEDULE_DELEGATED_ADD_ROUTE)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('POST', SCHEDULE_MANAGED_MUTATE_ROUTE)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('GET', SCHEDULE_DELEGATED_ADD_ROUTE)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('GET', SCHEDULE_MANAGED_MUTATE_ROUTE)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', `${SCHEDULE_DELEGATED_ADD_ROUTE}/x`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', `${SCHEDULE_MANAGED_MUTATE_ROUTE}/x`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', '/api/schedules')).toBe(false);
    expect(routeHasNarrowUntrustedAuth('PATCH', '/api/schedules/a1b2c3d4')).toBe(false);
  });

  it('delegated add and managed mutate reach handlers (403 on unproven origin), while host API stays 401', async () => {
    __testOnly_activeSessions.set(SESSION_ID, {
      session: { sessionId: SESSION_ID },
      larkAppId: 'cli_other',
      managedTurnOrigin: { capability: CAP, turnId: TURN_ID },
    } as never);
    for (const body of [
      { sessionId: SESSION_ID, task: {} },
      { sessionId: SESSION_ID, originCapability: 'deadbeef'.repeat(8), originTurnId: TURN_ID, task: {} },
      { sessionId: '', task: {} },
    ]) {
      const res = await post(SCHEDULE_DELEGATED_ADD_ROUTE, body);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'schedule_delegation_origin_unproven' });
    }

    const mutateRes = await post(SCHEDULE_MANAGED_MUTATE_ROUTE, {
      sessionId: SESSION_ID, action: 'pause', id: 'a1b2c3d4',
    });
    expect(mutateRes.status).toBe(403);
    expect(await mutateRes.json()).toEqual({ ok: false, error: 'schedule_mutation_origin_unproven' });

    expect((await post('/api/schedules', {})).status).toBe(401);
  });
});

describe('POST /api/asks/no-deadline-v1 under authRequired', () => {
  const CAP = 'b16b00b5'.repeat(8);
  const HOST_SECRET = 'test-ipc-ask-no-deadline-host-secret';
  const APP = 'cli_ask_no_deadline_ipc_auth';
  const CHAT = 'oc_ask_no_deadline_ipc_auth';
  const SESSION_ID = 'sess-ask-no-deadline-ipc-auth';
  const TURN_ID = 'om_ask_no_deadline_live';
  const ATTEMPT = 2;
  const PATH = '/api/asks/no-deadline-v1';

  const ASK_BODY = {
    sessionId: SESSION_ID,
    chatId: CHAT,
    larkAppId: APP,
    rootMessageId: 'om_ask_no_deadline_root',
    prompt: 'Continue?',
    options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }],
    timeoutMs: 0,
    originKind: 'explicit',
    requestId: 'req-ask-no-deadline-ipc-auth',
    originTurnId: TURN_ID,
    originDispatchAttempt: ATTEMPT,
  };

  let handle: IpcServerHandle | null = null;
  let previousRegistry: ReturnType<typeof getActiveSessionsRegistry>;

  beforeEach(async () => {
    previousRegistry = getActiveSessionsRegistry();
    setActiveSessionsRegistry(__testOnly_activeSessions);
    setIpcAuthSecret(HOST_SECRET);
    registerBot({ larkAppId: APP, larkAppSecret: '', cliId: 'claude-code', apiOnly: true });
    __testOnly_activeSessions.set(SESSION_ID, {
      session: {
        sessionId: SESSION_ID, scope: 'thread', chatId: CHAT,
        rootMessageId: ASK_BODY.rootMessageId, cliId: 'claude-code',
      },
      larkAppId: APP, chatId: CHAT, chatType: 'group',
      managedTurnOrigin: { capability: CAP, turnId: TURN_ID, dispatchAttempt: ATTEMPT },
      workerGeneration: 1, worker: { killed: false },
    } as never);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    __testOnly_activeSessions.clear();
    __testOnly_resetBotRegistry();
    setActiveSessionsRegistry(previousRegistry);
    setIpcAuthSecret(null);
  });

  const post = (path: string, body: Record<string, unknown>, capability?: string) =>
    fetch(`http://127.0.0.1:${handle!.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, ...(capability === undefined ? {} : { originCapability: capability }) }),
    });

  it('admits live capability to handleAskRequest, rejects bad capabilities with 403, and keeps managed routes at 401', async () => {
    const res = await post(PATH, ASK_BODY, CAP);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: 'unsupported' });

    for (const badRes of [await post(PATH, ASK_BODY), await post(PATH, ASK_BODY, 'deadbeef'.repeat(8))]) {
      expect(badRes.status).toBe(403);
      expect(await badRes.json()).toEqual({ ok: false, error: 'origin_unproven' });
    }

    const managedBodies = ['/api/asks/answer', ...['describe', 'inspect', 'retire', 'release'].map(action => `/api/asks/managed/${action}`)];
    for (const path of managedBodies) {
      const mRes = await post(path, { ...ASK_BODY, askId: 'ask-forged', selections: [['yes']] }, CAP);
      expect(mRes.status, path).toBe(401);
      expect(await mRes.json()).toMatchObject({ ok: false, error: 'unauthorized', reason: 'missing_headers' });
    }
    const pending = await fetch(`http://127.0.0.1:${handle!.port}/api/asks/pending`);
    expect(pending.status).toBe(401);
    expect(await pending.json()).toMatchObject({ ok: false, error: 'unauthorized', reason: 'missing_headers' });
  });
});

describe('self-continue production IPC aperture', () => {
  const CAP = 'a1b2c3d4'.repeat(8);
  const HOST_SECRET = 'self-continue-ipc-test-secret';
  const SESSION_ID = 'sess-self-continue-ipc';
  const TURN_ID = 'turn-self-continue-live';
  const ATTEMPT = 2;
  const PATH = `/api/sessions/${SESSION_ID}/self-continue`;
  const OWNER = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'app', senderType: 'user' as const };
  let handle: IpcServerHandle | null = null;

  beforeEach(async () => {
    setActiveSessionsRegistry(__testOnly_activeSessions);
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

  const post = (options: { body: Record<string, unknown>; auth?: 'capability' | 'signed' | 'none'; path?: string; method?: string }) => {
    const path = options.path ?? PATH;
    const method = options.method ?? 'POST';
    const body = options.auth === 'signed' || options.auth === 'none'
      ? options.body
      : { originCapability: CAP, originTurnId: TURN_ID, originDispatchAttempt: ATTEMPT, ...options.body };
    const headers = options.auth === 'signed'
      ? daemonIpcAuthHeaders({ secret: HOST_SECRET, port: handle!.port, method, path, headers: { 'content-type': 'application/json' } })
      : { 'content-type': 'application/json' };
    return fetch(`http://127.0.0.1:${handle!.port}${path}`, {
      method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body) }),
    });
  };

  it('admits exact capability into handler and rejects missing/stale capability, cross-turn claims, non-POST routes, and stale signed origins', async () => {
    expect(routeHasNarrowUntrustedAuth('POST', PATH)).toBe(true);
    const valid = await post({ body: { prompt: '' } });
    expect(valid.status).toBe(400);
    expect(await valid.json()).toEqual({ ok: false, error: 'invalid_prompt' });

    for (const [body, auth] of [[{ prompt: '' }, 'none'], [{ prompt: '', originCapability: 'deadbeef'.repeat(8) }, 'capability']] as const) {
      const res = await post({ body, auth });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
    }

    for (const claim of [{ originTurnId: 'turn-other' }, { originDispatchAttempt: ATTEMPT + 1 }]) {
      const res = await post({ body: { prompt: 'continue', ...claim }, auth: 'capability' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ ok: false, error: 'active_turn_required' });
    }

    for (const [method, path] of [['GET', PATH], ['POST', `${PATH}/extra`]] as const) {
      expect(routeHasNarrowUntrustedAuth(method, path)).toBe(false);
      expect((await post({ method, path, body: { prompt: '' }, auth: 'capability' })).status).toBe(401);
    }

    const staleSigned = await post({
      auth: 'signed',
      body: { prompt: 'stale background retry', originTurnId: 'turn-old', originDispatchAttempt: 1 },
    });
    expect(staleSigned.status).toBe(409);
    expect(await staleSigned.json()).toEqual({ ok: false, error: 'active_turn_required' });
  });
});

describe('session rotate production IPC aperture', () => {
  const CAP = 'c1d2e3f4'.repeat(8);
  const SESSION_ID = 'sess-rotate-ipc';
  const PATH = `/api/sessions/${SESSION_ID}/rotate`;
  let handle: IpcServerHandle | null = null;
  let ds: DaemonSession;

  beforeEach(async () => {
    setActiveSessionsRegistry(__testOnly_activeSessions);
    ds = {
      session: {
        sessionId: SESSION_ID, chatId: 'oc_group', rootMessageId: 'om_root', chatType: 'group',
        scope: 'chat', status: 'active',
      },
      larkAppId: 'app', chatId: 'oc_group', chatType: 'group', scope: 'chat',
      managedTurnOrigin: { capability: CAP, turnId: 'turn-rotate' },
    } as DaemonSession;
    __testOnly_activeSessions.set(activeSessionKey(ds), ds);
    setIpcAuthSecret('rotate-ipc-test-secret');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    __testOnly_activeSessions.clear();
    setActiveSessionsRegistry(undefined);
    setIpcAuthSecret(null);
  });

  const post = (path: string, body: Record<string, unknown>) => fetch(`http://127.0.0.1:${handle!.port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('serves only the caller\'s own live session and never confirms anything', async () => {
    const claim = { originCapability: CAP, originTurnId: 'turn-rotate' };
    const own = await post(PATH, { ...claim, handoff: 'notes', state: 'confirmed' });
    // Reached the handler; a chat-scope session has no topic to continue in.
    expect(own.status).toBe(409);
    expect(await own.json()).toEqual({ ok: false, error: 'thread_scope_only' });
    expect(ds.session.rotation).toBeUndefined();

    expect((await post(PATH, { handoff: 'notes' })).status).toBe(403);
    expect((await post(PATH, { originCapability: 'deadbeef'.repeat(8), handoff: 'notes' })).status).toBe(403);
    expect((await post('/api/sessions/sess-someone-else/rotate', { ...claim, handoff: 'notes' })).status).toBe(403);
    expect((await post(`${PATH}/confirm`, claim)).status).toBe(401);
  });
});
