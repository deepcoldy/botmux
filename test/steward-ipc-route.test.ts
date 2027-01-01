import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import {
  routeHasNarrowUntrustedAuth,
  setIpcAuthSecret,
  setLarkAppId,
  setStewardHostService,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { StewardHostService } from '../src/core/steward/service.js';
import * as workerPool from '../src/core/worker-pool.js';

const APP = 'cli_steward';
const SID = 'sess_steward';
const OTHER_SID = 'sess_other';
const CAP = 'ab'.repeat(32);
const OTHER_CAP = 'cd'.repeat(32);
const SECRET = 'steward-ipc-test-secret';

let handle: IpcServerHandle;
let active: any;
let other: any;
let listLocalSessions: ReturnType<typeof vi.fn>;
let queryDaemonAck: ReturnType<typeof vi.fn>;
let boardSnapshot: ReturnType<typeof vi.fn>;
let send: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  active = {
    session: { sessionId: SID, ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' }, larkAppId: APP, chatId: 'oc_steward',
    managedTurnOrigin: { capability: CAP, turnId: 'turn_current' },
  };
  other = {
    session: { sessionId: OTHER_SID, ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' }, larkAppId: APP, chatId: 'oc_other',
    managedTurnOrigin: { capability: OTHER_CAP, turnId: 'turn_other' },
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SID ? active : id === OTHER_SID ? other : undefined);
  listLocalSessions = vi.fn(async () => []);
  queryDaemonAck = vi.fn(async () => ({ found: false }));
  boardSnapshot = vi.fn(() => ({ items: [], pendingDecisions: [] }));
  send = vi.fn(async () => ({ ok: true, messageId: 'om_sent' }));
  setStewardHostService(new StewardHostService({
    bot: () => ({ larkAppId: APP, larkAppSecret: '', steward: { enabled: true, chatId: 'oc_steward' } }),
    owner: () => ({ unionId: 'on_owner' }),
    localMachineId: () => 'machine_local',
    listLocalSessions,
    readLocalSessionMessages: async () => ({ status: 404, body: { ok: false, error: 'session_not_found' } }),
    listLocalDaemons: async () => [{ botAppId: APP, ipcPort: handle?.port ?? 0, botName: 'Steward' }],
    readDaemonOwner: () => ({ appId: APP, unionId: 'on_owner' }),
    queryDaemonAck,
    platformCredentialsUrl: () => null,
    board: { snapshot: boardSnapshot },
    send,
  }));
  setLarkAppId(APP);
  setIpcAuthSecret(SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await handle.close();
  setStewardHostService(undefined);
  setIpcAuthSecret(null);
  setLarkAppId('');
  vi.restoreAllMocks();
});

async function post(options: {
  sessionId?: string;
  capability?: string;
  host?: boolean;
  body?: Record<string, unknown>;
} = {}) {
  const sessionId = options.sessionId ?? SID;
  const path = `/api/sessions/${sessionId}/steward`;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.host) {
    const signed = daemonIpcAuthHeaders({ secret: SECRET, port: handle.port, method: 'POST', path });
    signed.forEach((value, key) => headers.set(key, value));
  }
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST', headers,
    body: JSON.stringify({
      action: 'sessions',
      ...(options.capability !== undefined ? { originCapability: options.capability, originTurnId: 'turn_current' } : {}),
      ...options.body,
    }),
  });
}

describe('Steward daemon IPC authority', () => {
  it('opens only the exact POST narrow aperture and accepts the current session capability', async () => {
    expect(routeHasNarrowUntrustedAuth('POST', `/api/sessions/${SID}/steward`)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('GET', `/api/sessions/${SID}/steward`)).toBe(false);
    const response = await post({ capability: CAP });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, scope: 'local', sessions: [] });
    expect(listLocalSessions).toHaveBeenCalledOnce();
  });

  it('rejects missing, forged and cross-session capabilities without reading', async () => {
    for (const response of [
      await post(),
      await post({ capability: 'ef'.repeat(32) }),
      await post({ sessionId: OTHER_SID, capability: CAP }),
      await post({ sessionId: 'sess_unknown', capability: CAP }),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
    }
    expect(listLocalSessions).not.toHaveBeenCalled();
  });

  it('applies the same live-turn authority to snapshots before touching the board', async () => {
    const denied = await post({ body: { action: 'snapshot' } });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
    expect(boardSnapshot).not.toHaveBeenCalled();

    const accepted = await post({ capability: CAP, body: { action: 'snapshot', messagePreviewChars: 0 } });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      ok: true, kind: 'steward_task_snapshot', schemaVersion: 1, scope: 'local',
      overview: { total: 0, pendingDecisions: 0 }, items: [],
    });
    expect(boardSnapshot).toHaveBeenCalledOnce();
  });
  it('requires live-turn proof even when the caller has host HMAC', async () => {
    const denied = await post({ host: true });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: 'origin_unproven' });
    expect(listLocalSessions).not.toHaveBeenCalled();

    const accepted = await post({ host: true, capability: CAP });
    expect(accepted.status).toBe(200);
    expect(listLocalSessions).toHaveBeenCalledOnce();
  });

  it('rejects another ordinary session of the same bot and bot mismatches', async () => {
    const ordinary = await post({ host: true, sessionId: OTHER_SID, capability: OTHER_CAP, body: { originTurnId: 'turn_other' } });
    expect(ordinary.status).toBe(403);
    expect(await ordinary.json()).toMatchObject({ error: 'steward_session_required' });

    active.larkAppId = 'cli_other';
    const mismatch = await post({ host: true, capability: CAP });
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toMatchObject({ error: 'session_bot_mismatch' });
    expect(listLocalSessions).not.toHaveBeenCalled();
  });

  it('fails closed for an ownerless session even in the configured steward chat', async () => {
    active.session.ownerOpenId = undefined;
    active.session.ownerUnionId = undefined;
    const response = await post({ host: true, capability: CAP });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'owner_identity_unavailable' });
    expect(listLocalSessions).not.toHaveBeenCalled();
  });

  it('rejects a persisted session owner that no longer matches the bot owner', async () => {
    active.session.ownerOpenId = 'ou_other';
    active.session.ownerUnionId = 'on_other';
    const response = await post({ host: true, capability: CAP });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'session_owner_mismatch' });
    expect(listLocalSessions).not.toHaveBeenCalled();
  });

  it('re-proves the capability at the provider fence after a mid-grant rotation', async () => {
    send.mockImplementationOnce(async (input: any) => {
      input.beforeGrant();
      active.managedTurnOrigin = { ...active.managedTurnOrigin, capability: 'ef'.repeat(32) };
      input.beforeSend();
      return { ok: true, messageId: 'om_must_not_succeed' };
    });
    const response = await post({
      host: true, capability: CAP,
      body: {
        action: 'send-as-owner', text: 'body', chatId: 'oc_target', replyInThread: false,
        mentions: [], clientRequestId: 'rotation-test',
      },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'origin_unproven' });
  });

  it('propagates client disconnect cancellation into the owner sender', async () => {
    let observedSignal: AbortSignal | undefined;
    send.mockImplementationOnce((input: any) => new Promise(resolve => {
      observedSignal = input.signal;
      const timer = setTimeout(() => resolve({ ok: false, code: 'missing_cancellation', providerAttempted: false }), 200);
      input.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve({ ok: false, code: 'steward_request_cancelled', providerAttempted: false });
      }, { once: true });
    }));
    const payload = JSON.stringify({
      action: 'send-as-owner', text: 'body', chatId: 'oc_target', replyInThread: false,
      mentions: [], clientRequestId: 'disconnect-test', originCapability: CAP, originTurnId: 'turn_current',
    });
    const clientRequest = httpRequest({
      host: '127.0.0.1', port: handle.port, path: `/api/sessions/${SID}/steward`, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    });
    clientRequest.on('error', () => {});
    clientRequest.on('response', response => response.resume());
    clientRequest.end(payload);
    await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce(); });
    expect(observedSignal).toBeDefined();
    clientRequest.destroy();
    await vi.waitFor(() => { expect(observedSignal?.aborted).toBe(true); });
  });

  it('attaches a consumed ack receipt to a successful owner send without changing ok/messageId', async () => {
    queryDaemonAck.mockResolvedValueOnce({
      found: true,
      record: {
        messageId: 'om_sent', status: 'consumed', botAppId: APP, sessionId: SID,
        stage: 'enqueued_to_worker', observedAt: 1, updatedAt: 2,
      },
    });
    const response = await post({
      host: true,
      capability: CAP,
      body: {
        action: 'send-as-owner', text: 'body', chatId: 'oc_target', replyInThread: false,
        mentions: [], clientRequestId: 'ack-route-1', waitAck: true, waitAckTimeoutMs: 1000,
      },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, messageId: 'om_sent' });
    expect(body.ack).toMatchObject({ status: 'consumed', botAppId: APP, sessionId: SID });
    expect(send).toHaveBeenCalledOnce();
    expect(queryDaemonAck).toHaveBeenCalledOnce();
  });

  it('keeps ok:true with messageId when the ack window times out', async () => {
    const response = await post({
      host: true,
      capability: CAP,
      body: {
        action: 'send-as-owner', text: 'body', chatId: 'oc_target', replyInThread: false,
        mentions: [], clientRequestId: 'ack-route-timeout', waitAck: true, waitAckTimeoutMs: 500,
      },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.messageId).toBe('om_sent');
    expect(body.ack.status).toBe('unconfirmed_timeout');
  });
});
