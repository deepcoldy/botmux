import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config as hostConfig } from '../src/config.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';
import { setScheduleAuthorityStore } from '../src/core/scheduler.js';
import { handleWecomConnectionsApi } from '../src/dashboard/wecom/api.js';
import { requestWecomSchedule } from '../src/dashboard/wecom/gateway-control-client.js';
import { WecomDashboardSessions, wecomCoreIdentity } from '../src/dashboard/wecom/sessions.js';
import { registerWecomConfig, wecomConfigId } from '../src/im/wecom/config/discovery.js';
import { wecomBotRoot } from '../src/im/wecom/config/runtime.js';
import type { WecomScheduleRequest, WecomScheduleResult } from '../src/im/wecom/contract/gateway-control.js';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { startWecomGatewayControl } from '../src/im/wecom/gateway/gateway-control.js';
import { startWecomSchedules } from '../src/im/wecom/gateway/schedules.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const secret = 'test-wecom-local-gateway-key';

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wecom-sch-api-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const births = new Map<number, string>();
  const proofs = new Map<number, object>();
  const sources = await Promise.all([0, 1].map(async n => {
    const file = join(root, n ? 'second.json' : 'config.json');
    const id = wecomConfigId(file);
    const botId = 'bot-' + n, coreBotId = 'local_bot_' + n, boot = 'boot-' + n;
    const corePid = 500 + n, pid = 700 + n, port = 23001 + n;
    const stateDir = join(root, 'core-' + n);
    const config = {
      botId, displayName: 'Example ' + n, secretEnv: 'FIXTURE_SECRET', allowedUsers: ['owner'],
      coreUrl: 'http://127.0.0.1:' + port,
      managedCore: { cli: 'codex', backend: 'pty' as const, workingDirectory: root, port, stateDir, botId: coreBotId },
    };
    writeFileSync(file, JSON.stringify(config));
    await registerWecomConfig(file, root);
    births.set(pid, 'gateway-birth-' + n);
    births.set(corePid, 'core-birth-' + n);
    proofs.set(port, { coreOnly: true, coreBotId, bootInstanceId: boot, pid: corePid, processStart: births.get(corePid) });
    mkdirSync(join(stateDir, 'dashboard-daemons'), { recursive: true });
    writeFileSync(join(stateDir, 'dashboard-daemons', coreBotId + '.json'), JSON.stringify({
      larkAppId: coreBotId, ipcPort: port, bootInstanceId: boot, pid: corePid, lastHeartbeat: Date.now(),
    }));
    const coreIdentity = wecomCoreIdentity(config), instanceId = 'instance-' + n;
    const bridge = new WecomBridge({
      botId, connectionId: id, coreIdentity, allowedUsers: config.allowedUsers, stateFile: join(stateDir, 'state.json'),
      policy: () => ({ allowedUsers: config.allowedUsers, workingDirectory: root }),
      transport: { send: vi.fn(), reply: vi.fn() }, core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn() },
    });
    const schedules = vi.fn((request: WecomScheduleRequest): WecomScheduleResult =>
      request.action === 'list'
        ? { ok: true, groups: [{ chatId: 'group-' + n, name: 'Group', revision: 'd'.repeat(64) }], tasks: [], timeZone: 'Asia/Shanghai' }
        : request.action === 'create' ? { ok: true, task: {
          id: 'task', revision: 'e'.repeat(64), enabled: true, createdAt: new Date().toISOString(),
          name: request.name!, prompt: request.prompt!, chatId: request.chatId!, schedule: request.schedule!,
          parsed: { kind: 'cron', display: request.schedule!, expr: request.schedule! },
        } }
        : { ok: true });
    const gateway = await startWecomGatewayControl({
      bridge, instanceId, coreIdentity, secret, coreAction: vi.fn(), verifyCoreBoot: async id => id === boot, schedules,
    });
    cleanup.push(() => gateway.stop());
    const runtime = {
      version: 1, configId: id, instanceId, pid, processStart: births.get(pid), connection: 'connected',
      phase: 'running', updatedAt: Date.now(), control: { port: gateway.port, instanceId },
    };
    mkdirSync(wecomBotRoot(botId, root), { recursive: true });
    const runtimeFile = join(wecomBotRoot(botId, root), 'runtime.json');
    writeFileSync(runtimeFile, JSON.stringify(runtime));
    return { file, config, schedules, bridge, runtimeFile, runtime, corePid, target: { port: gateway.port, instanceId, coreIdentity, expectedCoreBootId: boot } };
  }));
  const schedules = new WecomDashboardSessions({
    root, gatewaySecret: secret, readParentPid: pid => pid + 200,
    runtime: {
      readIdentity: pid => births.get(pid), readPidNamespace: () => undefined,
      readCommandLine: () => undefined, pidExists: pid => births.has(pid),
    },
    fetchCore: async (port, path) => Response.json(path === '/healthz' ? { ok: true } : proofs.get(port)),
  });
  async function call(id?: string, input: Record<string, unknown> = {}, hostAdmin = true, csrfValid = true) {
    const url = new URL('/api/wecom/schedules' + (id ? '/' + id : ''), 'http://localhost');
    let status = 0, body = '', cache = '';
    const res = {
      writeHead: (code: number) => { status = code; }, end: (chunk: string) => { body = chunk; },
      setHeader: (name: string, value: string) => { if (name === 'cache-control') cache = value; },
    } as unknown as ServerResponse;
    await handleWecomConnectionsApi({ method: id ? 'POST' : 'GET' } as IncomingMessage, res, url,
      { hostAdmin, csrfValid, schedules, readBody: async () => input });
    return { status, body: JSON.parse(body), cache };
  }
  return { sources, call, births };
}

describe('Dashboard WeCom schedules via signed loopback control', () => {
  it('allows only the host admin and a CSRF-checked, strictly scoped mutation', async () => {
    const { sources: [a, b], call } = await fixture();
    const guessed = 'a'.repeat(64);
    expect((await call(undefined, {}, false)).status).toBe(403);
    expect((await call(guessed, { action: 'run' }, true, false)).status).toBe(403);
    expect((await call(guessed, { action: 'run' }, false)).status).toBe(403);
    const run = { action: 'run', id: 'task', expectedRevision: guessed, expectedLastRunId: null };
    expect((await call(guessed, run)).status).toBe(409);
    expect(a.schedules).not.toHaveBeenCalled();
    const list = await call();
    expect(list.cache).toBe('no-store');
    expect(list.body.bots).toMatchObject([
      { name: 'Example 0', groups: [{ chatId: 'group-0' }], timeZone: 'Asia/Shanghai' },
      { name: 'Example 1', groups: [{ chatId: 'group-1' }] },
    ]);
    expect(JSON.stringify(list.body)).not.toContain('FIXTURE_SECRET');
    const id = list.body.bots[0].connectionId;
    const draft = { action: 'create', name: 'Example', chatId: 'group-0', schedule: '0 9 * * *', prompt: '示'.repeat(8000),
      expectedGroupRevision: list.body.bots[0].groups[0].revision };
    const input = { ...draft, createRequestId: '1'.repeat(32) };
    expect((await call(id, draft)).status).toBe(400);
    expect((await call(id, { ...input, expectedGroupRevision: undefined })).status).toBe(400);
    expect((await call(id, { ...draft, createRequestId: '../bad' })).status).toBe(400);
    expect((await call(id, { action: 'pause', id: 'task', createRequestId: input.createRequestId })).status).toBe(400);
    expect((await call(id, { action: 'delete', id: 'task' })).status).toBe(400);
    for (const extra of [{ ownerOpenId: 'foreign' }, { port: b.target.port }, { chatIds: ['group-1'] }, { workingDir: '/tmp' }]) {
      expect((await call(id, { ...input, ...extra })).status).toBe(400);
    }
    expect((await call(id, input)).status).toBe(200);
    expect(a.schedules).toHaveBeenCalledTimes(2);
    expect(a.schedules).toHaveBeenLastCalledWith(input);
    expect(b.schedules).toHaveBeenCalledTimes(1);
    const logs = { action: 'logs', id: 'task', limit: 20, offset: 20 };
    expect((await call(id, logs)).status).toBe(200);
    expect(a.schedules).toHaveBeenLastCalledWith(logs);
    a.schedules.mockImplementationOnce(() => { throw new Error('private credential'); });
    const failed = await call(id, run);
    expect(failed).toMatchObject({ status: 409, body: { ok: false, error: 'wecom_schedule_uncertain' } });
    expect(a.schedules).toHaveBeenCalledTimes(4);
  });

  it('reports a thrown error after SQLite commit as unconfirmed and retries the same draft exactly once', async () => {
    const { sources: [source], call } = await fixture();
    const stateDir = source.config.managedCore.stateDir;
    const previous = hostConfig.session.dataDir;
    hostConfig.session.dataDir = stateDir;
    cleanup.push(() => { hostConfig.session.dataDir = previous; });
    const scheduler = startWecomSchedules(source.bridge, stateDir, () => true);
    cleanup.push(() => { scheduler.stop(); setScheduleAuthorityStore(null); });
    await source.bridge.receive({ chatType: 'group', conversationId: 'group-0', userId: 'owner',
      text: '/help', attachments: [], messageId: 'msg', replyContext: { requestId: 'msg' } });
    source.schedules.mockImplementation(scheduler.request);
    const bot = (await call()).body.bots[0];
    const id = bot.connectionId;
    const draft = { action: 'create', createRequestId: 'b'.repeat(32), name: 'Example',
      schedule: 'every 1h', chatId: 'group-0', prompt: 'check', expectedGroupRevision: bot.groups[0].revision };
    source.schedules.mockImplementationOnce(request => {
      const result = scheduler.request(request);
      if (!result.ok) return result;
      // A cleanup failure after COMMIT cannot prove the write failed.
      throw new Error('EIO while releasing private directory');
    });
    expect((await call(id, draft)).body).toEqual({ ok: false, error: 'wecom_schedule_uncertain' });
    const tasks = (await call()).body.bots[0].tasks;
    expect(tasks).toMatchObject([{ enabled: true, chatId: draft.chatId }]);
    expect((await call(id, draft)).body).toEqual({ ok: true, task: tasks[0] });
    expect((await call()).body.bots[0].tasks).toEqual(tasks);
  });

  it('does not retry a write or infer rejection from a missing, malformed or contradictory receipt', async () => {
    const target = { port: 23001, instanceId: 'instance', coreIdentity: 'core',
      expectedCoreBootId: 'boot', connectionId: 'c'.repeat(64) };
    const request = { action: 'create' as const, createRequestId: 'd'.repeat(32),
      name: 'Daily', schedule: 'every 1h', chatId: 'group-0', prompt: 'check', expectedGroupRevision: 'd'.repeat(64) };
    const refusal = { ok: false, error: 'wecom_schedule_group_unavailable' };
    const transport = vi.fn<() => Promise<Response>>();
    const previous = __setLoopbackTransportForTests(transport);
    cleanup.push(() => { __setLoopbackTransportForTests(previous); });
    for (const response of [
      Response.json(refusal, { status: 408 }), Response.json(refusal, { status: 500 }),
      Response.json(refusal), Response.json({ ok: true }), Response.json({ ok: false }, { status: 409 }),
      new Response('bad JSON', { status: 409 }), new Response('bad JSON'),
    ]) {
      transport.mockResolvedValueOnce(response);
      expect(await requestWecomSchedule({ ...target, request }, secret))
        .toEqual({ ok: false, error: 'wecom_schedule_uncertain' });
      expect(transport).toHaveBeenCalledTimes(1);
      transport.mockClear();
    }
    transport.mockResolvedValueOnce(Response.json(refusal, { status: 409 }));
    expect(await requestWecomSchedule({ ...target, request }, secret)).toEqual(refusal);
    transport.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await requestWecomSchedule({ ...target, request: { action: 'list' } }, secret))
      .toEqual({ ok: false, error: 'wecom_schedule_unavailable' });
  });

  it('passes edit revisions and delivery confirmations only to their intended gateway operations', async () => {
    const { sources: [source], call } = await fixture();
    const bot = (await call()).body.bots[0];
    const id = bot.connectionId;
    const update = { action: 'update', id: 'task', name: 'Example', chatId: 'group-0', schedule: 'every 1h', prompt: 'check' };
    const edit = { ...update, expectedRevision: 'e'.repeat(64), expectedGroupRevision: bot.groups[0].revision };
    const resume = { action: 'resume', id: update.id, expectedRevision: edit.expectedRevision };
    const run = { ...resume, action: 'run', expectedLastRunId: 'previous-run', confirmRunId: 'previous-run' };
    for (const bad of [update, { ...edit, expectedRevision: 42 }, { ...edit, confirmRunId: 'run' },
      { ...edit, expectedGroupRevision: 'forged' }, { ...resume, expectedGroupRevision: edit.expectedGroupRevision },
      { action: 'resume', id: update.id }, { ...resume, action: 'run' }, { ...resume, expectedLastRunId: null },
      { ...run, expectedLastRunId: '' }, { ...run, expectedLastRunId: 1 },
      { ...run, confirmRunId: '' }, { action: 'run', id: update.id }, { ...run, action: 'pause' }]) {
      expect((await call(id, bad)).status).toBe(400);
    }
    expect(source.schedules).toHaveBeenCalledTimes(1); // list only
    for (const [request, error] of [[edit, 'wecom_schedule_stale'], [resume, 'wecom_schedule_stale'],
      [run, 'wecom_schedule_delivery_uncertain']] as const) {
      source.schedules.mockReturnValueOnce({ ok: false, error });
      expect(await call(id, request)).toMatchObject({ status: 409, body: { ok: false, error } });
      expect(source.schedules).toHaveBeenLastCalledWith(request);
    }
  });

  it('isolates offline or replaced sources and rejects a stale editor after bot replacement', async () => {
    const { sources: [a, b], call, births } = await fixture();
    const id = (await call()).body.bots[0].connectionId;
    const request = { action: 'pause', id: 'same-task' };
    writeFileSync(a.runtimeFile, JSON.stringify({ ...a.runtime, connection: 'disconnected' }));
    const partial = (await call()).body;
    expect(partial.unavailableCount).toBe(1);
    expect(partial.bots.map((bot: { name: string }) => bot.name)).toEqual(['Example 1']);
    expect((await call(id, request)).status).toBe(409);
    writeFileSync(a.runtimeFile, JSON.stringify(a.runtime));
    births.set(a.corePid, 'pid-reused');
    expect((await call(id, request)).status).toBe(409);
    writeFileSync(a.file, JSON.stringify(b.config));
    expect((await call(id, request)).body.error).toBe('wecom_schedule_connection_not_found');
    expect(a.schedules).toHaveBeenCalledTimes(1);
    expect(b.schedules).toHaveBeenCalledTimes(2);
  });

  it('rejects a wrong signature, stale boot, foreign recipient, poisoned or halted gateway before dispatch', async () => {
    const { sources: [a], call } = await fixture();
    const [first, second] = (await call()).body.bots;
    const request = { action: 'delete' as const, id: 'task', expectedRevision: '1'.repeat(64) };
    const input = { ...a.target, connectionId: first.connectionId, request };
    expect((await requestWecomSchedule(input, 'wrong-key')).ok).toBe(false);
    for (const extra of [
      { instanceId: 'stale' }, { coreIdentity: 'stale' }, { expectedCoreBootId: 'stale' },
      { connectionId: second.connectionId }, { request: { ...request, extra: 'unexpected' } },
    ]) {
      expect((await requestWecomSchedule({ ...input, ...extra }, secret)).ok).toBe(false);
    }
    a.bridge.poisoned = true;
    expect((await requestWecomSchedule(input, secret)).ok).toBe(false);
    a.bridge.poisoned = false;
    a.bridge.halt();
    expect((await requestWecomSchedule(input, secret)).ok).toBe(false);
    expect(a.schedules).toHaveBeenCalledTimes(1);
  });
});
