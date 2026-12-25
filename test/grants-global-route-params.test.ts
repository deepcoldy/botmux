import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { cliAuthBind } from '../src/dashboard/auth.js';

const mocks = vi.hoisted(() => ({ apply: vi.fn(), list: vi.fn() }));

vi.mock('../src/services/global-talk-grant.js', () => ({
  applyGlobalTalkGrantRequest: (...args: unknown[]) => mocks.apply(...args),
  listGlobalTalkGrants: (...args: unknown[]) => mocks.list(...args),
}));

const applyMock = mocks.apply;
const listMock = mocks.list;

const TEST_IPC_SECRET = 'test-ipc-secret-grants-global';
const RECEIVER = 'cli_receiver';

function authHeaders(port: number, method: string, path: string): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(8).toString('hex');
  const bind = cliAuthBind(method, path, port);
  const sig = createHmac('sha256', TEST_IPC_SECRET)
    .update(`${ts}:${nonce}:${bind}`)
    .digest('base64url');
  return { 'X-Botmux-Cli-Ts': ts, 'X-Botmux-Cli-Nonce': nonce, 'X-Botmux-Cli-Auth': sig };
}

function req(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  bodyObj?: unknown,
  sign = true,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
    const headers: Record<string, string> = { ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
    if (sign) Object.assign(headers, authHeaders(port, method, path));
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} });
      });
    });
    r.once('error', reject);
    if (body !== undefined) r.end(body);
    else r.end();
  });
}

let handle: IpcServerHandle | null = null;

beforeEach(async () => {
  applyMock.mockReset();
  listMock.mockReset();
  setLarkAppId(RECEIVER);
  setIpcAuthSecret(TEST_IPC_SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  if (handle) {
    await handle.close();
    handle = null;
  }
  setLarkAppId('');
  setIpcAuthSecret(null);
});

describe('global talk grants IPC boundary', () => {
  it('requires the host HMAC on both GET and POST', async () => {
    const get = await req(handle!.port, 'GET', '/api/grants/global', undefined, false);
    expect(get.status).toBe(401);
    const post = await req(handle!.port, 'POST', '/api/grants/global', { operation: 'readback' }, false);
    expect(post.status).toBe(401);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('pins receiverLarkAppId to the bound bot and rejects mismatches with 409', async () => {
    const res = await req(handle!.port, 'POST', '/api/grants/global', {
      operation: 'grant',
      receiverLarkAppId: 'cli_other',
      subjectOpenIds: ['ou_a'],
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('receiver_mismatch');
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('normalizes quota/duration strings before calling the service and pins the receiver', async () => {
    applyMock.mockResolvedValue({ ok: true });
    const res = await req(handle!.port, 'POST', '/api/grants/global', {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      subjectOpenIds: ['ou_a'],
      quota: '10',
      durationMs: '86400000',
    });
    expect(res.status).toBe(200);
    expect(applyMock).toHaveBeenCalledWith({
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      subjectOpenIds: ['ou_a'],
      quota: 10,
      durationMs: 86_400_000,
    });
  });

  it('omits quota/duration extras for unlimited/permanent/absent values', async () => {
    applyMock.mockResolvedValue({ ok: true });
    await req(handle!.port, 'POST', '/api/grants/global', {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      subjectOpenIds: ['ou_a'],
      quota: 'unlimited',
      durationMs: 'permanent',
    });
    expect(applyMock).toHaveBeenNthCalledWith(1, {
      operation: 'grant',
      receiverLarkAppId: RECEIVER,
      subjectOpenIds: ['ou_a'],
    });

    await req(handle!.port, 'POST', '/api/grants/global', {
      operation: 'revoke',
      receiverLarkAppId: RECEIVER,
      subjectOpenIds: ['ou_a'],
    });
    expect(applyMock).toHaveBeenNthCalledWith(2, {
      operation: 'revoke',
      receiverLarkAppId: RECEIVER,
      subjectOpenIds: ['ou_a'],
    });
  });

  it('400s invalid quota/duration without invoking the service', async () => {
    for (const quota of ['abc', '0', '1001', '1.5']) {
      const res = await req(handle!.port, 'POST', '/api/grants/global', {
        operation: 'grant', receiverLarkAppId: RECEIVER, subjectOpenIds: ['ou_a'], quota,
      });
      expect(res.status, quota).toBe(400);
      expect(res.json.error, quota).toBe('invalid_quota');
    }
    for (const durationMs of ['abc', '123', '7200000']) {
      const res = await req(handle!.port, 'POST', '/api/grants/global', {
        operation: 'grant', receiverLarkAppId: RECEIVER, subjectOpenIds: ['ou_a'], durationMs,
      });
      expect(res.status, durationMs).toBe(400);
      expect(res.json.error, durationMs).toBe('invalid_duration');
    }
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('GET forwards the bound app id to the list service and returns its body', async () => {
    listMock.mockReturnValue({ ok: true, items: [] });
    const res = await req(handle!.port, 'GET', '/api/grants/global');
    expect(res.status).toBe(200);
    expect(listMock).toHaveBeenCalledWith(RECEIVER);
    expect(res.json).toMatchObject({ ok: true, items: [] });
  });

  it('returns 503 okFalse when no bot is bound', async () => {
    setLarkAppId('');
    const res = await req(handle!.port, 'GET', '/api/grants/global');
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ ok: false, error: 'larkAppId_not_set' });
  });
});
