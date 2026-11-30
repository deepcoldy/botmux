// POST /api/asks/no-deadline-v1 route-level authorization under the production gate.
//
// `botmux ask --timeout 0` runs inside the CLI process. In a bwrap / read-isolated
// session it cannot read the host HMAC secret, so it presents the session's rotating
// per-turn capability instead. The exact route must cross the outer narrow aperture,
// then handleAskRequest performs the same capability check as the other ask routes.
// These tests run the REAL daemon route behind startIpcServer({ authRequired: true }).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { registerBot } from '../src/bot-registry.js';
import { getActiveSessionsRegistry, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { __testOnly_activeSessions } from '../src/daemon.js';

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
  // The daemon owns the host secret; sandbox requests below never receive it.
  setIpcAuthSecret(HOST_SECRET);
  // apiOnly gives the valid-capability case a deterministic post-auth response,
  // without creating an indefinite ask or contacting Lark.
  registerBot({ larkAppId: APP, larkAppSecret: '', cliId: 'claude-code', apiOnly: true });
  __testOnly_activeSessions.set(SESSION_ID, {
    session: {
      sessionId: SESSION_ID,
      scope: 'thread',
      chatId: CHAT,
      rootMessageId: ASK_BODY.rootMessageId,
      cliId: 'claude-code',
    },
    larkAppId: APP,
    chatId: CHAT,
    chatType: 'group',
    managedTurnOrigin: { capability: CAP, turnId: TURN_ID, dispatchAttempt: ATTEMPT },
    workerGeneration: 1,
    worker: { killed: false },
  } as never);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  __testOnly_activeSessions.clear();
  setActiveSessionsRegistry(previousRegistry);
  setIpcAuthSecret(null);
});

async function post(path: string, body: Record<string, unknown>, capability?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${handle!.port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, ...(capability === undefined ? {} : { originCapability: capability }) }),
  });
}

describe('POST /api/asks/no-deadline-v1 under authRequired', () => {
  it('lets an unsigned sandbox request with the live capability reach handleAskRequest', async () => {
    const res = await post(PATH, ASK_BODY, CAP);

    // 400 unsupported is handleAskRequest's post-auth apiOnly delivery guard.
    // Before the aperture fix this same request was stopped outside with 401.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: 'unsupported' });
  });

  it('rejects missing and forged capabilities in handleAskRequest rather than admitting them', async () => {
    for (const res of [await post(PATH, ASK_BODY), await post(PATH, ASK_BODY, 'deadbeef'.repeat(8))]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'origin_unproven' });
    }
  });

  it('does not widen the aperture to ask answer, pending, or host-managed controls', async () => {
    const managedBodies = ['/api/asks/answer', ...['describe', 'inspect', 'retire', 'release'].map(action => `/api/asks/managed/${action}`)];
    for (const path of managedBodies) {
      const res = await post(path, { ...ASK_BODY, askId: 'ask-forged', selections: [['yes']] }, CAP);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toMatchObject({ ok: false, error: 'unauthorized', reason: 'missing_headers' });
    }
    const pending = await fetch(`http://127.0.0.1:${handle!.port}/api/asks/pending`);
    expect(pending.status).toBe(401);
    expect(await pending.json()).toMatchObject({ ok: false, error: 'unauthorized', reason: 'missing_headers' });
  });
});
