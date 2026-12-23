import './helpers/require-fenced-data-dir.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot, synthesizeCoreOnlyBotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __testOnly_setNativeGatewayCoreCredential } from '../src/core/native-gateway-credential.js';
import * as scheduler from '../src/core/scheduler.js';
import * as turns from '../src/core/trigger-session.js';
import * as budget from '../src/core/worker-budget.js';
import * as pool from '../src/core/worker-pool.js';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { WecomHttpCore } from '../src/im/wecom/gateway/core-client.js';
import { startWecomSchedules } from '../src/im/wecom/gateway/schedules.js';
import * as sessions from '../src/services/session-store.js';
import * as receipts from '../src/services/async-trigger-store.js';
import * as worktrees from '../src/services/default-worktree.js';
import * as leases from '../src/services/idempotency-store.js';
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
  // Bun may synchronously drain rejects.toThrow before the caller can
  // release a held admission. Await the execution itself first.
  const failure = await bridge.executeSchedule({
    ...bridge.scheduleGroups()[0], runId, prompt: '检查构建结果', stillCurrent: () => true,
  }).then(() => '', (error: Error) => error.message);
  expect(failure).toBe('wecom_schedule_execution_failed');
  expect(send).not.toHaveBeenCalled();
}

async function managedCore(autoWorktree = false) {
  runId = randomUUID();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('BOTMUX_CORE_ONLY', '1');
  vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
  const root = config.session.dataDir;
  const bot = synthesizeCoreOnlyBotConfig({
    BOTMUX_CORE_ONLY: '1', BOTMUX_API_ONLY_BOT: app, BOTMUX_CORE_CLI: 'claude-code', BOTMUX_CORE_WORKING_DIR: root,
  });
  bot.defaultWorkingDir = root;
  bot.defaultWorkingDirAutoWorktree = autoWorktree;
  registerBot(bot);
  sessions.init(app);
  const spawn = vi.fn(() => { throw new Error('unexpected worker'); });
  pool.__testOnly_setWorkerSpawner(spawn);
  pool.initWorkerPool({
    larkAppId: app, sessionReply: async () => '', getSessionWorkingDir: () => root,
    getActiveCount: () => 0, closeSession: vi.fn(),
  });
  pool.setActiveSessionsRegistry(new Map());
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
  return { port: server.port, credential, hostSecret, spawn };
}

it.each(['refusal', 'lost refusal', 'lost admission'])('cleans up a fresh schedule over signed managed-core HTTP on %s', async scenario => {
  const lost = scenario !== 'refusal';
  const running = scenario === 'lost admission';
  const { port, credential, hostSecret, spawn } = await managedCore();
  if (running) vi.spyOn(pool, 'forkWorker').mockImplementation((_ds, _input, _turn, opts) => {
    opts?.onAdmission?.('accepted');
    return true;
  });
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

it.each(['pause', 'delete', 'revoke', 'stop', 'halt'] as const)('cancels a queued schedule POST on %s before admission', async change => {
  const { port, credential } = await managedCore();
  vi.useRealTimers();
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const root = mkdtempSync(join(config.session.dataDir, 'gateway-'));
  const send = vi.fn(async () => {});
  const responses: number[] = [];
  const core = new WecomHttpCore(`http://127.0.0.1:${port}`, (async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    const response = await fetchDaemonIpc(port, pathname + search, init, credential);
    responses.push(response.status);
    return response;
  }) as typeof fetch);
  const bridge = new WecomBridge({
    botId: 'test', connectionId: 'test-connection', coreIdentity: 'test-core', allowedUsers: ['operator'],
    stateFile: join(root, 'state.json'), transport: { send, reply: async () => {} }, core,
    policy: () => ({ allowedUsers: ['operator'], workingDirectory: root }),
  });
  bridge.state.native!.seenGroups = { room: Date.now() };
  bridge.state.native!.openGroups = { 'group:room': Date.now() };
  const runtime = startWecomSchedules(bridge, root, () => true);
  const post = vi.spyOn(turns, 'triggerSessionTurn');
  const lookup = vi.spyOn(turns, 'lookupNativeScheduleRegistration');
  const created = vi.spyOn(sessions, 'createSession');
  const fork = vi.spyOn(pool, 'forkWorker').mockReturnValue(false);
  const release = Promise.withResolvers<void>();
  const mutation = withBotTurnMutation(app, () => release.promise);
  try {
    const result = runtime.request({
      action: 'create', name: 'generic', prompt: 'check a build', chatId: 'room', schedule: 'every 1m',
      createRequestId: randomUUID().replaceAll('-', ''), expectedGroupRevision: bridge.scheduleGroups()[0].revision,
    });
    if (!result.ok) throw new Error(result.error);
    const { id, revision: expectedRevision } = result.task!;
    expect(runtime.request({ action: 'run', id, expectedRevision, expectedLastRunId: null }).ok).toBe(true);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    clock.mockReturnValue(start + 4_000);
    if (change === 'stop') runtime.stop();
    else if (change === 'halt') bridge.halt();
    else if (change === 'revoke') await bridge.receive({
      chatType: 'group', conversationId: 'room', userId: 'operator', messageId: randomUUID(),
      text: '/revoke', attachments: [], replyContext: { requestId: randomUUID() },
    });
    else if (change === 'delete') expect(runtime.request({ action: 'delete', id, expectedRevision }).ok).toBe(true);
    else expect(runtime.request({ action: 'pause', id }).ok).toBe(true);
    // The independent lookup must arrive while the original POST is still
    // queued. Release admission well before the request deadline.
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    clock.mockReturnValue(start + 7_000);
    release.resolve();
    await mutation;
    await vi.waitFor(() => expect(responses).toEqual([404]));
    expect(created).not.toHaveBeenCalled();
    expect(fork).not.toHaveBeenCalled();
    expect(pool.getActiveSessionsRegistry()?.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
    if (change === 'pause' || change === 'revoke') {
      await vi.waitFor(() => expect(runtime.request({ action: 'list' })).toMatchObject({
        tasks: [{ lastStatus: 'error', lastError: change === 'pause' ? 'wecom_schedule_cancelled' : 'wecom_schedule_group_unavailable' }],
      }));
    }
  } finally {
    release.resolve();
    await mutation;
    runtime.stop();
    scheduler.setScheduleAuthorityStore(null);
  }
});

it.each([16_000, 31_000])('does not start a schedule queued past the gateway deadline (%i ms)', async delay => {
  const { port, credential } = await managedCore();
  // Let the real HTTP event loop run while we advance only the server clock.
  vi.useRealTimers();
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const fork = vi.spyOn(pool, 'forkWorker').mockReturnValue(true);
  const post = vi.spyOn(turns, 'triggerSessionTurn');
  const lookup = vi.spyOn(turns, 'lookupNativeScheduleRegistration');
  const created = vi.spyOn(sessions, 'createSession');
  const release = Promise.withResolvers<void>();
  const mutation = withBotTurnMutation(app, () => release.promise);
  const expired = [Promise.withResolvers<never>(), Promise.withResolvers<never>()];
  // Keep the signed requests open even when the gateway stops listening.
  // Socket close can arrive after admission wakes up.
  const requests: Promise<Response>[] = [];
  const core = new WecomHttpCore(`http://127.0.0.1:${port}`, (async (url: string, init: RequestInit) => {
    const response = fetchDaemonIpc(port, new URL(url).pathname, init, credential);
    const timeout = expired[requests.length];
    requests.push(response);
    return timeout ? Promise.race([response, timeout.promise]) : response;
  }) as typeof fetch);
  const execution = run(core);
  try {
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    clock.mockReturnValue(start + 15_000);
    expired[0].reject(new Error('POST timed out'));
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    clock.mockReturnValue(start + delay);
    if (delay > 30_000) {
      expired[1].reject(new Error('lookup timed out'));
      await execution;
    }
  } finally {
    release.resolve();
    await mutation;
  }
  await execution;
  const responses = await Promise.all(requests);
  expect(responses.map(r => r.status)).toEqual([504, 404]);
  expect(created).not.toHaveBeenCalled();
  expect(fork).not.toHaveBeenCalled();
  expect(pool.getActiveSessionsRegistry()?.size).toBe(0);
  expect(leases.lookup(app, 'wecom-schedule:' + runId)).toBeUndefined();
});

it.each([false, true])('retires an admission that expires during receipt persistence (auto-worktree=%s)', async auto => {
  const { port, credential } = await managedCore(auto);
  const fork = vi.spyOn(pool, 'forkWorker').mockReturnValue(false);
  const create = vi.spyOn(worktrees, 'maybeCreateDefaultWorktree').mockRejectedValue(new Error('unexpected Git launch'));
  const persist = receipts.recordPending;
  vi.spyOn(receipts, 'recordPending').mockImplementationOnce((...args) => {
    persist(...args);
    vi.setSystemTime(Date.now() + 31_000);
  });
  const core = new WecomHttpCore(`http://127.0.0.1:${port}`, (async (url: string, init: RequestInit) =>
    fetchDaemonIpc(port, new URL(url).pathname, init, credential)) as typeof fetch);
  await run(core);
  const lease = leases.lookup(app, 'wecom-schedule:' + runId)!;
  expect(receipts.lookup(lease.sessionId, lease.triggerId)?.result.status).toBe('failed');
  expect(sessions.getSessionFresh(lease.sessionId)?.status).toBe('closed');
  expect(pool.findActiveBySessionId(lease.sessionId)).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  expect(fork).not.toHaveBeenCalled();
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
