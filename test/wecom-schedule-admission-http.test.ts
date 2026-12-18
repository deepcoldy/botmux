import './helpers/require-fenced-data-dir.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot, synthesizeCoreOnlyBotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __testOnly_setNativeGatewayCoreCredential } from '../src/core/native-gateway-credential.js';
import * as budget from '../src/core/worker-budget.js';
import * as pool from '../src/core/worker-pool.js';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { WecomHttpCore } from '../src/im/wecom/gateway/core-client.js';
import * as sessions from '../src/services/session-store.js';
import * as receipts from '../src/services/async-trigger-store.js';
import type { TriggerResponse } from '../src/services/trigger-types.js';

const app = 'local_schedule_admission';
let runId = randomUUID();
let server: IpcServerHandle | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  pool.__testOnly_setWorkerSpawner();
  pool.setActiveSessionsRegistry(undefined);
  setIpcAuthSecret(null);
  setLarkAppId('');
  __testOnly_setNativeGatewayCoreCredential(undefined);
  __testOnly_resetBotRegistry();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function run(core: WecomHttpCore) {
  const send = vi.fn(async () => {});
  const bridge = new WecomBridge({
    botId: 'test', connectionId: 'test-connection', coreIdentity: 'test-core', allowedUsers: ['operator'],
    stateFile: join(config.session.dataDir, 'test-state.json'), transport: { send, reply: async () => {} }, core,
  });
  bridge.state.native!.seenGroups = { room: Date.now() };
  bridge.state.native!.openGroups = { 'group:room': Date.now() };
  await expect(bridge.executeSchedule({
    ...bridge.scheduleGroups()[0], runId, prompt: '检查构建结果', stillCurrent: () => true,
  })).rejects.toThrow('wecom_schedule_execution_failed');
  expect(send).not.toHaveBeenCalled();
}

it.each(['refusal', 'lost refusal', 'lost admission'])('cleans up a fresh schedule over signed managed-core HTTP on %s', async scenario => {
  const lost = scenario !== 'refusal';
  const running = scenario === 'lost admission';
  runId = randomUUID();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('BOTMUX_CORE_ONLY', '1');
  vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
  const root = config.session.dataDir;
  registerBot(synthesizeCoreOnlyBotConfig({
    BOTMUX_CORE_ONLY: '1', BOTMUX_API_ONLY_BOT: app, BOTMUX_CORE_CLI: 'claude-code', BOTMUX_CORE_WORKING_DIR: root,
  }));
  sessions.init(app);
  const spawn = vi.fn(() => { throw new Error('unexpected worker'); });
  pool.__testOnly_setWorkerSpawner(spawn);
  pool.initWorkerPool({
    larkAppId: app, sessionReply: async () => '', getSessionWorkingDir: () => root,
    getActiveCount: () => 0, closeSession: vi.fn(),
  });
  pool.setActiveSessionsRegistry(new Map());
  if (running) vi.spyOn(pool, 'forkWorker').mockImplementation((_ds, _input, _turn, opts) => {
    opts?.onAdmission?.('accepted');
    return true;
  });
  vi.spyOn(budget, 'checkWorkerAdmission').mockReturnValue(budget.evaluateWorkerAdmission({
    totalMemoryBytes: 16 * 1024 ** 3, availableMemoryBytes: 1024 ** 3,
    totalMemorySource: 'host', availableMemorySource: 'host', memoryFullAvg10Source: 'host', warnings: [],
  }));
  const credential = randomBytes(32).toString('base64url');
  __testOnly_setNativeGatewayCoreCredential(credential);
  const hostSecret = randomBytes(32).toString('base64url');
  setIpcAuthSecret(hostSecret);
  setLarkAppId(app);
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
  const { port } = server;
  const paths: string[] = [];
  let response!: TriggerResponse;
  const core = new WecomHttpCore(`http://127.0.0.1:${port}`, (async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    paths.push(pathname);
    const result = await fetchDaemonIpc(port, pathname + search, init, credential);
    if (pathname === '/api/trigger') {
      response = await result.clone().json() as TriggerResponse;
      if (lost) throw new Error('lost response');
    }
    return result;
  }) as typeof fetch);
  await run(core);
  expect(response).toMatchObject({ idempotent: false, idempotencyKey: 'wecom-schedule:' + runId });
  if (running) expect(response).toMatchObject({ ok: true, action: 'queued' });
  else expect(response).toMatchObject({ ok: false, state: 'failed', terminalErrorCode: 'host_memory_admission_rejected' });
  const sid = response.target!.sessionId!;
  expect(spawn).not.toHaveBeenCalled();
  if (!running) expect(receipts.lookup(sid, response.triggerId)?.result.status).toBe('failed');
  const registration = '/api/native-gateway/schedule-registration/' + encodeURIComponent('wecom-schedule:' + runId);
  expect(paths).toEqual(['/api/trigger', ...(lost ? [registration] : []),
    ...(running ? [`/api/sessions/${sid}/turns/${response.triggerId}/interrupt`] : []),
    `/api/sessions/${sid}/close`]);
  // No disclosure to the Dashboard or for a session already closed.
  expect((await fetchDaemonIpc(port, registration, {}, hostSecret)).status).toBe(403);
  expect((await fetchDaemonIpc(port, registration, {}, credential)).status).toBe(404);
  expect(sessions.getSessionFresh(sid)?.status).toBe('closed');
  expect(pool.findActiveBySessionId(sid)).toBeUndefined();
});

it.each([
  ['reused session', { idempotent: true }],
  ['missing creation proof', { idempotent: undefined }],
  ['different run', { idempotencyKey: 'wecom-schedule:other' }],
  ['missing run', { idempotencyKey: undefined }],
  ['different target', { target: { kind: 'workflow', sessionId: randomUUID(), chatId: 'http_async_' + randomUUID() } }],
  ['real chat', { target: { kind: 'turn', sessionId: randomUUID(), chatId: 'group' } }],
  ['blank session', { target: { kind: 'turn', sessionId: ' ', chatId: 'http_async_' + randomUUID() } }],
  ['missing trigger', { triggerId: undefined }],
  ['different trigger type', { triggerId: 'other' }],
  ['unconfirmed outcome', { state: undefined }],
  ['unrelated failure', { terminalErrorCode: 'other' }],
  ['non-2xx', {}, 500],
  ['lost response', {}, 0],
] as const)('does not retry or close a session for %s', async (_name, patch, status: number = 200) => {
  const response = {
    ok: false, state: 'failed', terminalErrorCode: 'host_memory_admission_rejected',
    idempotent: false, idempotencyKey: 'wecom-schedule:' + runId, triggerId: 'trg_' + randomUUID(),
    target: { kind: 'turn', sessionId: randomUUID(), chatId: 'http_async_' + randomUUID() }, ...patch,
  };
  const request = vi.fn(async (_url: string, _init: RequestInit) => {
    if (!status) throw new Error('response lost');
    return Response.json(response, { status });
  });
  await run(new WecomHttpCore('http://127.0.0.1:12345', request as typeof fetch));
  const methods = request.mock.calls.map(([, init]) => init.method);
  expect(methods).toEqual(status === 200 ? ['POST'] : ['POST', 'GET']);
});

it.each([{ idempotencyKey: 'other' }, { sessionId: '' }, { triggerId: '' }, { pending: undefined }, { ok: false }])(
  'does not interrupt or close an unproven registration %#', async patch => {
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') throw new Error('lost response');
      return Response.json({ ok: true, pending: true, idempotencyKey: 'wecom-schedule:' + runId,
        sessionId: randomUUID(), triggerId: 'trg_' + randomUUID(), ...patch });
    });
    await run(new WecomHttpCore('http://127.0.0.1:12345', request as typeof fetch));
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
  });
