import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  credential: vi.fn(), userToken: vi.fn(), botMetadata: vi.fn(), userRequest: vi.fn(),
  share: vi.fn(), originalMessage: vi.fn(), reply: vi.fn(), providerFetch: vi.fn(),
  client: {} as any,
}));
vi.mock('../src/core/lark-tool-platform-credential.js', async importOriginal => ({
  ...await importOriginal<any>(), resolveBoundLarkUserCredential: mocks.credential,
}));
vi.mock('../src/utils/user-token.js', async importOriginal => ({
  ...await importOriginal<any>(), resolveUserToken: mocks.userToken,
}));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<any>(), getBotClient: () => mocks.client,
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<any>(), replyMessage: mocks.reply,
}));
vi.mock('../src/core/daemon-ipc-auth.js', async importOriginal => ({
  ...await importOriginal<any>(), loadDaemonIpcSecret: () => 'protected-objects-ipc-secret',
}));

import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __testOnly_setDaemonLarkAppId, __testOnly_setProtectedToolRouteBootInstance } from '../src/daemon.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { protectedToolChallenge, PROTECTED_TOOL_CHALLENGE_HEADER, PROTECTED_TOOL_RESPONSE_HEADER,
  verifyProtectedToolResponse } from '../src/services/protected-tool-confirmation-auth.js';
import { getActiveSessionsRegistry, setActiveSessionsRegistry, type DaemonSession } from '../src/core/worker-pool.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';

const APP = 'cli_component';
const SID = 'session-component';
const CHAT = 'oc_component';
const TURN = 'om_component';
const SECRET = 'protected-objects-ipc-secret';
const BOOT = 'b'.repeat(43);
const ROUTE = '/api/protected-tool-confirmation';
const originalFetch = globalThis.fetch;
let server: IpcServerHandle | undefined;
let root: string;
let previousDataDir: string;
let originalRegistry: ReturnType<typeof getActiveSessionsRegistry>;
let ds: DaemonSession;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const caller = { appId: APP, sessionId: SID, openId: 'ou_actor', unionId: 'on_actor', turnId: TURN };
const object = { kind: 'document' as const, id: 'doc_private' };

function request(overrides: Record<string, unknown> = {}) {
  const command = 'docs/+create', method = 'POST', url = 'https://open.feishu.cn/open-apis/docx/v1/documents';
  return { action: 'objects.begin', caller, deadlineMs: Date.now() + 20_000,
    operationId: 'resource-op-11111111-1111-4111-8111-111111111111', revision: { version: 1, generationId: 'generation_a' },
    resourceIdentity: 'user', command, method, url, body: '', intentHash: sha(JSON.stringify([command, method, url, sha('')])),
    ...overrides } as any;
}
const ack = (begin: any, id = object.id) => ({ ...begin, action: 'objects.ack',
  object: { kind: /\/open-apis\/(?:bitable|base)\//.test(begin.url) ? 'base' : 'document', id }, providerAck: { code: 0, objectId: id } });

async function post(body: any, options: { challenge?: string; secret?: string } = {}) {
  const challenge = options.challenge ?? protectedToolChallenge();
  const requestBody = JSON.stringify(body);
  const response = await fetchDaemonIpc(server!.port, ROUTE, { method: 'POST',
    headers: { 'content-type': 'application/json', [PROTECTED_TOOL_CHALLENGE_HEADER]: challenge }, body: requestBody }, options.secret ?? SECRET);
  const responseBody = await response.text();
  const verified = response.status === 200 && verifyProtectedToolResponse({ secret: SECRET, challenge, requestBody, responseBody,
    status: response.status, target: { larkAppId: APP, ipcPort: server!.port, bootInstanceId: BOOT },
    signature: response.headers.get(PROTECTED_TOOL_RESPONSE_HEADER) });
  return { status: response.status, body: responseBody ? JSON.parse(responseBody) : {}, verified };
}

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'protected-objects-ipc-'));
  previousDataDir = config.session.dataDir; config.session.dataDir = root;
  originalRegistry = getActiveSessionsRegistry();
  ds = { larkAppId: APP, chatId: CHAT, chatType: 'group', workerGeneration: 1,
    session: { sessionId: SID, status: 'active', scope: 'thread', rootMessageId: 'om_root', protectedResults: true },
    worker: { pid: 1234, killed: false, exitCode: null, connected: true },
    reportedIdentityModel: { model: 'single', sandboxEngaged: true, loopbackShared: true, workerPid: 1234, workerGeneration: 1, reportedAt: 100 },
    initConfig: { protectedResults: true, sandbox: 'oncall', backendType: 'pty', chatId: CHAT, sessionId: SID, larkAppId: APP },
    managedTurnOrigin: { turnId: TURN, capability: 'component', callerOpenId: 'ou_actor',
      trustedCaller: { senderType: 'user', requestLarkAppId: APP, requestUserOpenId: 'ou_actor', requestUserUnionId: 'on_actor' } },
  } as unknown as DaemonSession;
  const sessions = new Map([['component', ds]]); setActiveSessionsRegistry(sessions);
  registerBot({ larkAppId: APP, larkAppSecret: 'synthetic-secret', cliId: 'claude-code', sandbox: 'oncall',
    protectedResults: true, protectedResultTools: { 'report-plugin': ['report'] }, larkToolBinding: true });
  mocks.client = {
    drive: { meta: { batchQuery: mocks.botMetadata }, permissionMember: { batchCreate: mocks.share } },
    im: { message: { get: mocks.originalMessage } }, request: mocks.userRequest,
  };
  mocks.credential.mockResolvedValue({ ok: true, credential: 'synthetic-user-token' });
  mocks.userToken.mockResolvedValue('synthetic-user-token');
  mocks.botMetadata.mockResolvedValue({ code: 0, data: { metas: [{ doc_token: object.id, doc_type: 'docx',
    url: `https://tenant.feishu.cn/docx/${object.id}` }] } });
  mocks.userRequest.mockResolvedValue({ code: 0, data: { metas: [{ doc_token: object.id, doc_type: 'docx',
    url: `https://tenant.feishu.cn/docx/${object.id}` }] } });
  mocks.share.mockResolvedValue({ code: 0, data: { members: [{ member_type: 'openid', member_id: 'ou_actor', perm: 'view' }] } });
  mocks.originalMessage.mockResolvedValue({ code: 0, data: { items: [{ message_id: TURN, chat_id: CHAT, msg_type: 'text',
    sender: { sender_type: 'user', id: 'ou_actor' }, body: { content: JSON.stringify({ text: '请转移所有者给我' }) } }] } });
  mocks.reply.mockResolvedValue('om_object_link');
  mocks.providerFetch.mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: { auth_result: true } }),
    { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => String(input).startsWith('https://open.feishu.cn')
    ? mocks.providerFetch(input, init) : originalFetch(input, init)));
});

afterEach(async () => {
  await server?.close(); server = undefined;
  __testOnly_setProtectedToolRouteBootInstance(undefined);
  __testOnly_setDaemonLarkAppId(undefined);
  setActiveSessionsRegistry(originalRegistry);
  setIpcAuthSecret(null); __testOnly_resetBotRegistry();
  config.session.dataDir = previousDataDir;
  vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true });
});

async function start() {
  setLarkAppId(APP); __testOnly_setDaemonLarkAppId(APP); __testOnly_setProtectedToolRouteBootInstance(BOOT); setIpcAuthSecret(SECRET);
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
}

describe('protected objects over the real signed IPC route', () => {
  it('requires trusted IPC and a valid challenge before resolving any actor', async () => {
    await start();
    expect((await post(request(), { secret: 'wrong-secret' })).status).toBe(401);
    const invalid = await post(request(), { challenge: 'invalid-challenge' });
    expect(invalid.status).toBe(403); expect(invalid.verified).toBe(false);
    expect(mocks.credential).not.toHaveBeenCalled(); expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('uses the bound user credential for metadata and replays ACK without another link', async () => {
    await start(); const begin = request();
    expect((await post(begin)).body).toMatchObject({ allowed: true });
    const first = await post(ack(begin)); expect(first).toMatchObject({ status: 200, verified: true });
    expect(first.body).toMatchObject({ allowed: true });
    const replay = await post(ack(begin)); expect(replay.body).toMatchObject({ allowed: true });
    expect(mocks.userRequest).toHaveBeenCalledTimes(1); expect(mocks.botMetadata).not.toHaveBeenCalled();
    expect(mocks.userRequest.mock.calls[0][0]).toMatchObject({ method: 'POST', url: '/open-apis/drive/v1/metas/batch_query' });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
  });

  it('keeps bot creation on tenant metadata and does not require human edit on the created root', async () => {
    await start(); const begin = request({ resourceIdentity: 'bot' });
    await post(begin); const result = await post(ack(begin));
    expect(result.body).toMatchObject({ allowed: true });
    expect(mocks.botMetadata).toHaveBeenCalledTimes(1); expect(mocks.userRequest).not.toHaveBeenCalled();
    expect(mocks.reply).toHaveBeenCalledTimes(1);
  });

  it('bounds the streamed edit-permission response at 16 KiB before granting begin', async () => {
    await start();
    mocks.providerFetch.mockResolvedValue(new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(16 * 1024 + 1)); controller.close();
    } }), { status: 200 }));
    const begin = request({ command: 'docs/+edit', method: 'PATCH', object,
      url: `https://open.feishu.cn/open-apis/docx/v1/documents/${object.id}/blocks` });
    const result = await post(begin);
    expect(result).toMatchObject({ status: 200, verified: true }); expect(result.body).toMatchObject({ allowed: false });
    expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.userRequest).not.toHaveBeenCalled();
  });

  it('accepts only one exact metadata token/type match and permits ACK reconciliation', async () => {
    await start(); const begin = request({ resourceIdentity: 'bot' }); await post(begin);
    mocks.botMetadata.mockResolvedValueOnce({ code: 0, data: { metas: [{ doc_token: object.id, doc_type: 'docx',
      url: `https://tenant.feishu.cn/docx/${object.id}` }, { doc_token: object.id, doc_type: 'docx', url: 'https://tenant.feishu.cn/docx/duplicate' }] } });
    expect((await post(ack(begin))).body).toMatchObject({ allowed: false });
    expect(mocks.reply).not.toHaveBeenCalled();
    expect((await post(ack(begin))).body).toMatchObject({ allowed: true });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
  });

  it('supports no-effect abort/rearm but keeps a stale actor from settling ACK', async () => {
    await start(); const begin = request({ command: 'docs/+edit', method: 'PATCH', object,
      url: `https://open.feishu.cn/open-apis/docx/v1/documents/${object.id}/blocks` });
    expect((await post(begin)).body).toMatchObject({ allowed: true });
    expect((await post({ ...begin, action: 'objects.abort' })).body).toMatchObject({ allowed: true });
    expect((await post(begin)).body).toMatchObject({ allowed: true });
    mocks.providerFetch.mockImplementationOnce(async () => {
      ds.workerGeneration! += 1;
      return new Response(JSON.stringify({ code: 0, data: { auth_result: true } }), { status: 200 });
    });
    expect((await post(ack(begin))).body).toMatchObject({ allowed: false });
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('re-reads the authenticated original for owner transfer, including curly-apostrophe denial', async () => {
    await start(); const create = request({ resourceIdentity: 'bot' }); await post(create); await post(ack(create));
    const transfer = request({ resourceIdentity: 'bot', command: 'drive/transfer_owner', object,
      url: `https://open.feishu.cn/open-apis/drive/v1/permissions/${object.id}/members/transfer_owner`, intentHash: 'b'.repeat(64) });
    for (const text of ['don’t transfer ownership', '不需要转移所有者给我', '不用转移所有者给我', '无须转移所有者给我']) {
      mocks.originalMessage.mockResolvedValueOnce({ code: 0, data: { items: [{ message_id: TURN, chat_id: CHAT, msg_type: 'text',
        sender: { sender_type: 'user', id: 'ou_actor' }, body: { content: JSON.stringify({ text }) } }] } });
      expect((await post(transfer)).body).toMatchObject({ allowed: false });
    }
    expect((await post(transfer)).body).toMatchObject({ allowed: true });
    expect((await post(ack(transfer))).body).toMatchObject({ allowed: true });
    expect(mocks.originalMessage).toHaveBeenCalled();
  });
});
