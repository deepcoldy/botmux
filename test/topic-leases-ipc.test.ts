import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  routeHasNarrowUntrustedAuth,
  setIpcAuthSecret,
  setLarkAppId,
  setTopicLeaseHandler,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { cliAuthBind } from '../src/dashboard/auth.js';
import { grantStateDbPath } from '../src/services/grant-state-store.js';
import {
  TOPIC_LEASE_MAX_DURATION_MS,
  TOPIC_LEASE_MIN_DURATION_MS,
  __resetTopicLeaseStoreForTest,
  applyTopicLeaseRequest,
  initTopicLeaseStoreForDaemon,
} from '../src/services/topic-lease-store.js';

const TEST_IPC_SECRET = 'test-ipc-secret-topic-leases';
const RECEIVER = 'cli_topic_lease_ipc';
const CHAT_1 = 'oc_ipc_chat_1';
const CHAT_2 = 'oc_ipc_chat_2';
const ROOT_1 = 'om_ipc_root_1';
const ROOT_2 = 'om_ipc_root_2';

function signHeaders(port: number, bind?: string, secret: string = TEST_IPC_SECRET): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(8).toString('hex');
  const payload = bind ? `${ts}:${nonce}:${bind}` : `${ts}:${nonce}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return { 'X-Botmux-Cli-Ts': ts, 'X-Botmux-Cli-Nonce': nonce, 'X-Botmux-Cli-Auth': sig };
}

function postRaw(
  port: number,
  rawBody: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/topic-leases',
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
      });
    });
    req.once('error', reject);
    req.end(rawBody);
  });
}

function postJson(
  port: number,
  body: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const auth = headers ?? signHeaders(port, cliAuthBind('POST', '/api/topic-leases', port));
  return postRaw(port, JSON.stringify(body), auth);
}

let handle: IpcServerHandle | null = null;
let dir: string;

beforeEach(() => {
  __resetTopicLeaseStoreForTest();
  dir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-ipc-'));
  setLarkAppId(RECEIVER);
  setIpcAuthSecret(TEST_IPC_SECRET);
  setTopicLeaseHandler(null);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (handle) {
    await handle.close();
    handle = null;
  }
  setLarkAppId('');
  setIpcAuthSecret(null);
  setTopicLeaseHandler(null);
  __resetTopicLeaseStoreForTest();
  rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/topic-leases auth & boundaries', () => {
  it('is never admitted through the narrow untrusted capability aperture', () => {
    expect(routeHasNarrowUntrustedAuth('POST', '/api/topic-leases')).toBe(false);
  });

  it('returns an explicit 501 in primary coordination mode without initializing a local store', async () => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    const response = await postJson(handle.port, {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: 60_000,
    });
    expect(response.status).toBe(501);
    expect(response.json).toMatchObject({ ok: false, error: 'unsupported_in_primary_mode' });
  });

  it('rejects missing auth, bare legacy HMAC, wrong-route HMAC, wrong secret, and nonce replay', async () => {
    initTopicLeaseStoreForDaemon({ dataDir: dir });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const payload = {
      operation: 'list',
      receiverLarkAppId: RECEIVER,
    };

    // 1. Missing headers
    const unauth = await postJson(handle.port, payload, {});
    expect(unauth.status).toBe(401);
    expect(unauth.json.error).toBe('unauthorized');

    // 2. Bare legacy HMAC without method+path+port bind
    const bare = await postJson(handle.port, payload, signHeaders(handle.port));
    expect(bare.status).toBe(401);

    // 3. HMAC bound to another route (/api/grants/chat)
    const wrongPath = await postJson(
      handle.port,
      payload,
      signHeaders(handle.port, cliAuthBind('POST', '/api/grants/chat', handle.port)),
    );
    expect(wrongPath.status).toBe(401);

    // 4. Wrong secret
    const wrongSecret = await postJson(
      handle.port,
      payload,
      signHeaders(handle.port, cliAuthBind('POST', '/api/topic-leases', handle.port), 'wrong-secret'),
    );
    expect(wrongSecret.status).toBe(401);

    // 5. Valid request succeeds once; replaying the exact same nonce is rejected.
    const validHeaders = signHeaders(handle.port, cliAuthBind('POST', '/api/topic-leases', handle.port));
    const first = await postJson(handle.port, payload, validHeaders);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ ok: true, operation: 'list', receiverLarkAppId: RECEIVER, leases: [] });

    const replay = await postJson(handle.port, payload, validHeaders);
    expect(replay.status).toBe(401);
  });

  it('works cleanly when server-level authRequired is enabled (no double-nonce rejection)', async () => {
    initTopicLeaseStoreForDaemon({ dataDir: dir });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    const unauth = await postJson(handle.port, { operation: 'list', receiverLarkAppId: RECEIVER }, {});
    expect(unauth.status).toBe(401);

    const granted = await postJson(handle.port, {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: 3_600_000,
      createdBy: 'ou_owner',
    });
    expect(granted.status).toBe(200);
    expect(granted.json.ok).toBe(true);
    expect(granted.json.created).toBe(true);
    expect(granted.json.lease.rootId).toBe(ROOT_1);
  });

  it('enforces readiness, body shape, and receiver anti-misrouting checks', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    // Unset larkAppId → 503
    setLarkAppId('');
    const noApp = await postJson(handle.port, { operation: 'list', receiverLarkAppId: RECEIVER });
    expect(noApp.status).toBe(503);
    expect(noApp.json.error).toBe('larkAppId_not_set');

    // Restore appId, test malformed JSON and non-object JSON
    setLarkAppId(RECEIVER);
    const badJson = await postRaw(
      handle.port,
      '{not-json',
      signHeaders(handle.port, cliAuthBind('POST', '/api/topic-leases', handle.port)),
    );
    expect(badJson.status).toBe(400);
    expect(badJson.json.error).toBe('bad_json');

    for (const nonObj of ['null', '[]', '"str"', '123']) {
      const res = await postRaw(
        handle.port,
        nonObj,
        signHeaders(handle.port, cliAuthBind('POST', '/api/topic-leases', handle.port)),
      );
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_body');
    }

    // Wrong receiverLarkAppId → 409
    const mismatch = await postJson(handle.port, { operation: 'list', receiverLarkAppId: 'cli_other' });
    expect(mismatch.status).toBe(409);
    expect(mismatch.json).toEqual({
      ok: false,
      error: 'receiver_mismatch',
      receiverLarkAppId: RECEIVER,
    });

    // Store not initialized → 503
    const unavailable = await postJson(handle.port, { operation: 'list', receiverLarkAppId: RECEIVER });
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error).toBe('topic_lease_store_unavailable');
  });
});

describe('POST /api/topic-leases CRUD and parameter validation', () => {
  it('supports grant, refresh upsert, list (all & filtered), expiry hiding, and revoke', async () => {
    let now = 1_760_000_000_000;
    const store = initTopicLeaseStoreForDaemon({ dataDir: dir, nowFn: () => now })!;
    setTopicLeaseHandler(input => applyTopicLeaseRequest(input, { store, now: () => now }));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    // Grant ROOT_1 (1h) and ROOT_2 (2h) in different chats.
    const g1 = await postJson(handle.port, {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: 3_600_000,
      createdBy: 'ou_owner',
    });
    expect(g1.status).toBe(200);
    expect(g1.json).toEqual({
      ok: true,
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      created: true,
      refreshed: false,
      lease: {
        appId: RECEIVER,
        chatId: CHAT_1,
        rootId: ROOT_1,
        createdAt: now,
        expiresAt: now + 3_600_000,
        createdBy: 'ou_owner',
      },
    });

    const g2 = await postJson(handle.port, {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_2,
      rootId: ROOT_2,
      durationMs: 7_200_000,
    });
    expect(g2.status).toBe(200);
    expect(g2.json.lease.createdBy).toBe('ipc');

    // Refresh ROOT_1 (idempotent upsert).
    now += 30_000;
    const g1Refresh = await postJson(handle.port, {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_1,
      rootId: ROOT_1,
      durationMs: 3_600_000,
      createdBy: 'ou_owner',
    });
    expect(g1Refresh.status).toBe(200);
    expect(g1Refresh.json.created).toBe(false);
    expect(g1Refresh.json.refreshed).toBe(true);
    expect(g1Refresh.json.lease.expiresAt).toBe(now + 3_600_000);

    // List all and filtered by chatId.
    const listAll = await postJson(handle.port, { operation: 'list', receiverLarkAppId: RECEIVER });
    expect(listAll.status).toBe(200);
    expect(listAll.json.leases.map((l: any) => l.rootId)).toEqual([ROOT_1, ROOT_2]);

    const listChat1 = await postJson(handle.port, { operation: 'list', receiverLarkAppId: RECEIVER, chatId: CHAT_1 });
    expect(listChat1.status).toBe(200);
    expect(listChat1.json.leases.map((l: any) => l.rootId)).toEqual([ROOT_1]);

    // Advance past ROOT_1 expiry: lazy expiration hides it from list without waiting for sweep.
    now += 3_600_000;
    const listAfterExpiry = await postJson(handle.port, { operation: 'list', receiverLarkAppId: RECEIVER });
    expect(listAfterExpiry.status).toBe(200);
    expect(listAfterExpiry.json.leases.map((l: any) => l.rootId)).toEqual([ROOT_2]);

    // Revoke ROOT_2; second revoke reports removed: false.
    const rev1 = await postJson(handle.port, {
      operation: 'revoke',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_2,
      rootId: ROOT_2,
    });
    expect(rev1.status).toBe(200);
    expect(rev1.json).toEqual({
      ok: true,
      operation: 'revoke',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_2,
      rootId: ROOT_2,
      removed: true,
    });

    const rev2 = await postJson(handle.port, {
      operation: 'revoke',
      receiverLarkAppId: RECEIVER,
      chatId: CHAT_2,
      rootId: ROOT_2,
    });
    expect(rev2.status).toBe(200);
    expect(rev2.json.removed).toBe(false);
  });

  it('rejects invalid operations, IDs, and out-of-range or permanent durations with 400', async () => {
    const store = initTopicLeaseStoreForDaemon({ dataDir: dir })!;
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['invalid operation', { operation: 'extend', receiverLarkAppId: RECEIVER }, 'invalid_operation'],
      ['missing chatId on grant', { operation: 'grant', receiverLarkAppId: RECEIVER, rootId: ROOT_1, durationMs: 60_000 }, 'invalid_chat_id'],
      ['bad chatId prefix', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: 'chat_1', rootId: ROOT_1, durationMs: 60_000 }, 'invalid_chat_id'],
      ['bad rootId prefix', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: 'root_1', durationMs: 60_000 }, 'invalid_root_id'],
      ['missing durationMs', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1 }, 'invalid_duration'],
      ['permanent duration', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1, durationMs: 'permanent' }, 'invalid_duration'],
      ['unlimited duration', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1, durationMs: 'unlimited' }, 'invalid_duration'],
      ['null duration', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1, durationMs: null }, 'invalid_duration'],
      ['below min duration', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1, durationMs: TOPIC_LEASE_MIN_DURATION_MS - 1 }, 'duration_too_short'],
      ['above max duration', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1, durationMs: TOPIC_LEASE_MAX_DURATION_MS + 1 }, 'duration_too_long'],
      ['empty createdBy', { operation: 'grant', receiverLarkAppId: RECEIVER, chatId: CHAT_1, rootId: ROOT_1, durationMs: 60_000, createdBy: '   ' }, 'invalid_created_by'],
      ['bad chatId on list', { operation: 'list', receiverLarkAppId: RECEIVER, chatId: 'bad' }, 'invalid_chat_id'],
      ['missing rootId on revoke', { operation: 'revoke', receiverLarkAppId: RECEIVER, chatId: CHAT_1 }, 'invalid_root_id'],
    ];

    for (const [label, body, expectedError] of cases) {
      const res = await postJson(handle.port, body);
      expect(res.status, label).toBe(400);
      expect(res.json.ok, label).toBe(false);
      expect(res.json.error, label).toBe(expectedError);
    }

    expect(store.list(RECEIVER)).toEqual([]);
  });

  it('returns 501 unsupported_in_primary_mode without touching local grants.sqlite when BOTMUX_COORDINATION_MODE=primary', async () => {
    const prevMode = process.env.BOTMUX_COORDINATION_MODE;
    try {
      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      expect(initTopicLeaseStoreForDaemon({ dataDir: dir })).toBeNull();
      expect(existsSync(grantStateDbPath(dir))).toBe(false);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const grantRes = await postJson(handle.port, {
        operation: 'grant',
        receiverLarkAppId: RECEIVER,
        chatId: CHAT_1,
        rootId: ROOT_1,
        durationMs: 60_000,
        createdBy: 'ou_owner',
      });
      expect(grantRes.status).toBe(501);
      expect(grantRes.json).toMatchObject({ ok: false, error: 'unsupported_in_primary_mode' });

      const listRes = await postJson(handle.port, {
        operation: 'list',
        receiverLarkAppId: RECEIVER,
      });
      expect(listRes.status).toBe(501);
      expect(listRes.json).toMatchObject({ ok: false, error: 'unsupported_in_primary_mode' });

      const revokeRes = await postJson(handle.port, {
        operation: 'revoke',
        receiverLarkAppId: RECEIVER,
        chatId: CHAT_1,
        rootId: ROOT_1,
      });
      expect(revokeRes.status).toBe(501);
      expect(revokeRes.json).toMatchObject({ ok: false, error: 'unsupported_in_primary_mode' });

      // Never creates replica-local grants.sqlite in primary mode.
      expect(existsSync(grantStateDbPath(dir))).toBe(false);
    } finally {
      if (prevMode === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
      else process.env.BOTMUX_COORDINATION_MODE = prevMode;
    }
  });
});
