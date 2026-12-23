import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  routeHasNarrowUntrustedAuth,
  setCardClickTurnPoster,
  setDecisionBoardService,
  setIpcAuthSecret,
  setLarkAppId,
  setProjectCardRuntimeObserver,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders, fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import type { DecisionBoardService } from '../src/core/decision-board/service.js';
import { config } from '../src/config.js';
import * as store from '../src/services/session-store.js';
import * as registry from '../src/bot-registry.js';
import * as pool from '../src/core/worker-pool.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { modelPinClearErrorText } from '../src/core/model-pin.js';
import { BytedcliBroker } from '../src/core/bytedcli-broker.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { parseBytedcliCommandHelp } from '../src/core/bytedcli-command-discovery.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { writeSessionIdentity } from '../src/core/cli-identity.js';
import { trackTurnIdentityPublication } from '../src/core/turn-cli-identity.js';
import { markBytedcliStrictSession } from '../src/core/bytedcli-broker-containment.js';
import { _resetForTest, listPendingAsks, registerAsk, setCardDispatcher } from '../src/core/ask-broker.js';
import { createNativeGatewayAskDispatcher } from '../src/core/native-gateway-ask-dispatch.js';
import { dispatchWecomAsks, wecomAskCardEvent, type NativeAskState } from '../src/im/wecom/gateway/native-ask.js';
import { WecomHttpCore } from '../src/im/wecom/gateway/core-client.js';
import { requestWecomCoreSessionAction } from '../src/im/wecom/gateway/command.js';
import { renderWecomProgress } from '../src/im/wecom/gateway/presentation.js';
import { REMOTE_RUNNER_PROTOCOL_VERSION } from '../src/adapters/backend/remote-runner-protocol.js';

describe('host-signed task-event and card-click IPC routes', () => {
  const HOST_SECRET = 'feature-route-host-secret';
  let handle: IpcServerHandle | null = null;

  afterEach(async () => {
    await handle?.close();
    handle = null;
    setIpcAuthSecret(null);
    setLarkAppId('');
    setProjectCardRuntimeObserver(null);
    setDecisionBoardService(null);
    setCardClickTurnPoster(null);
  });

  async function postSigned(path: string, body: unknown, signed = true): Promise<Response> {
    setIpcAuthSecret(HOST_SECRET);
    setLarkAppId('cli_feature_host');
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const headers = signed
      ? daemonIpcAuthHeaders({ secret: HOST_SECRET, port: handle.port, method: 'POST', path, headers: { 'content-type': 'application/json' } })
      : { 'content-type': 'application/json' };
    return fetch(`http://127.0.0.1:${handle.port}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  }

  it.each([
    ['/api/project-card/task-event', 'project'],
    ['/api/steward/task-event', 'steward'],
  ] as const)('POST %s validates signature, chatId, bare fail-closed 403, and no-observer ok', async (path, kind) => {
    const observer = vi.fn();
    if (kind === 'project') setProjectCardRuntimeObserver(observer);
    else setDecisionBoardService({ noteTaskEvent: observer } as unknown as DecisionBoardService);

    expect((await postSigned(path, { chatId: 'oc_abc' }, false)).status).toBe(401);
    for (const body of [{}, { chatId: 'ou_abc' }, { chatId: 'oc_a/b' }, { chatId: 42 }]) {
      expect((await postSigned(path, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(observer).not.toHaveBeenCalled();

    const ok = await postSigned(path, { chatId: 'oc_abc', sessionId: 'ignored', status: 'completed' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(observer).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith('oc_abc');

    if (kind === 'project') setProjectCardRuntimeObserver(null);
    else setDecisionBoardService(null);
    expect((await postSigned(path, { chatId: 'oc_abc' })).status).toBe(200);

    const bare = await startIpcServer({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${bare.port}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: 'oc_abc' }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'trusted_host_required' });
    } finally {
      await bare.close();
    }
  });

  it('POST /api/cards/click-turn returns 401 without host HMAC and reaches poster with it', async () => {
    const seen: unknown[] = [];
    setLarkAppId('cli_app');
    setIpcAuthSecret(HOST_SECRET);
    setCardClickTurnPoster(async (larkAppId, body) => {
      seen.push({ larkAppId, body });
      return { ok: true, messageId: 'om_card', exp: 123 };
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const body = JSON.stringify({ prompt: 'do the thing', chatId: 'oc_chat' });
    const unsigned = await loopbackFetch(`http://127.0.0.1:${handle.port}/api/cards/click-turn`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    expect(unsigned.status).toBe(401);
    expect(seen).toEqual([]);

    const signed = await fetchDaemonIpc(handle.port, '/api/cards/click-turn', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }, HOST_SECRET);
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ ok: true, messageId: 'om_card', exp: 123 });
    expect(seen).toEqual([{ larkAppId: 'cli_app', body: { prompt: 'do the thing', chatId: 'oc_chat' } }]);
  });
});

describe('model-pin HTTP API', () => {
  const secret = 'topic-model-pin-api-test';
  const app = 'pin-api-app';
  let dir: string, previous: string, server: IpcServerHandle;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pin-api-'));
    previous = config.session.dataDir;
    config.session.dataDir = dir;
    store.init(app);
    setLarkAppId(app);
    setIpcAuthSecret(secret);
    vi.spyOn(registry, 'getBot').mockReturnValue({ config: { cliId: 'codex', model: 'default' } } as any);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    pool.__testOnly_resetRestartCoordinator();
    await server.close();
    setIpcAuthSecret(null);
    setLarkAppId('');
    vi.restoreAllMocks();
    config.session.dataDir = previous;
    store.init(app);
    rmSync(dir, { recursive: true, force: true });
  });

  function row(appId = app) {
    const s = store.createSession('chat', crypto.randomUUID(), 'test');
    s.larkAppId = appId;
    s.cliId = 'codex';
    s.modelPin = { model: 'pinned', source: 'command', setBy: 'owner', setAt: new Date().toISOString() };
    store.updateSession(s, { modelPinWrite: true });
    return s;
  }

  function req(path: string, method = 'DELETE', authed = true) {
    const headers = authed ? daemonIpcAuthHeaders({ secret, port: server.port, method, path }) : {};
    return fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers });
  }

  it('requires HMAC, clears single/batch pins for matching bot only, and formats missing-session 404', async () => {
    const a = row(), b = row(), other = row('other-app');
    expect(routeHasNarrowUntrustedAuth('DELETE', `/api/sessions/${a.sessionId}/model-pin`)).toBe(false);
    expect((await req(`/api/sessions/${a.sessionId}/model-pin`, 'DELETE', false)).status).toBe(401);
    expect(store.getOwnedSession(a.sessionId)?.modelPin).toBeTruthy();

    const stats = await req(`/api/bots/${app}/model-pins`, 'GET');
    expect(stats.status).toBe(200);
    expect(await stats.json()).toMatchObject({ total: 2, protected: 2 });

    expect((await (await req(`/api/sessions/${a.sessionId}/model-pin`)).json()).cleared).toEqual([a.sessionId]);
    expect((await (await req(`/api/bots/${app}/model-pins`)).json()).cleared).toEqual([b.sessionId]);
    expect(store.getOwnedSession(other.sessionId)?.modelPin).toBeTruthy();
    expect((await req('/api/bots/other-app/model-pins')).status).toBe(404);
    expect((await req(`/api/sessions/${other.sessionId}/model-pin`)).status).toBe(404);

    const missing = await req('/api/sessions/no-such-session/model-pin');
    expect(missing.status).toBe(404);
    const missingBody = await missing.json();
    expect(missingBody).toMatchObject({ ok: false, error: 'session_not_found' });
    const text = modelPinClearErrorText(missingBody);
    expect(text).not.toContain('session_not_found');
    expect(text.length).toBeGreaterThan(10);
  });

  it('is a no-op for unpinned rows during restart and returns 409 with all busy sessions on conflict', async () => {
    const unpinned = row();
    delete unpinned.modelPin;
    store.updateSession(unpinned, { modelPinWrite: true });
    const ds: any = { session: unpinned, larkAppId: app, worker: { killed: false, send: vi.fn() }, hasHistory: true };
    vi.spyOn(pool, 'findActiveBySessionId').mockReturnValue(ds);
    pool.requestSessionRestart(ds, { source: 'slash', notify: async () => {} });
    const sendsBefore = ds.worker.send.mock.calls.length;
    const mutator = vi.spyOn(store, 'mutateOwnedSessionsAtomically');
    const writer = vi.spyOn(store, 'updateSession');
    const publish = vi.spyOn(dashboardEventBus, 'publish');
    for (const path of [`/api/sessions/${unpinned.sessionId}/model-pin`, `/api/bots/${app}/model-pins`]) {
      const res = await req(path);
      expect(res.status).toBe(200);
      expect((await res.json()).cleared).toEqual([]);
    }
    expect(mutator).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(ds.worker.send).toHaveBeenCalledTimes(sendsBefore);
    expect(ds.modelPinCleared).toBeUndefined();
    expect(pool.latestPinEffortForRespawn(ds)).toEqual({});
    pool.__testOnly_resetRestartCoordinator();
    vi.mocked(pool.findActiveBySessionId).mockRestore();
    mutator.mockRestore();
    writer.mockRestore();
    publish.mockRestore();

    const a = row(), b = row(), c = row();
    const active = new Map([a, b, c].map(s => [s.sessionId, { session: s, larkAppId: app, hasHistory: true, worker: { killed: false, send: vi.fn() } } as any]));
    vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => active.get(id));
    pool.requestSessionRestart(active.get(a.sessionId), { source: 'dashboard', notify: async () => {} });
    pool.requestSessionRestart(active.get(b.sessionId), { source: 'slash', notify: async () => {} });
    try {
      const res = await req(`/api/bots/${app}/model-pins`);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe('session_busy');
      expect(body.busySessionIds.sort()).toEqual([a.sessionId, b.sessionId].sort());
      expect(body.busySessions).toEqual(expect.arrayContaining([
        { sessionId: a.sessionId, reason: 'restarting' },
        { sessionId: b.sessionId, reason: 'restarting' },
      ]));
      for (const s of [a, b, c]) expect(store.getOwnedSession(s.sessionId)?.modelPin).toBeTruthy();
      expect((await (await req(`/api/sessions/${a.sessionId}/model-pin`)).json()).busySessionIds).toEqual([a.sessionId]);
    } finally {
      pool.__testOnly_resetRestartCoordinator();
    }
    const retry = await req(`/api/bots/${app}/model-pins`);
    expect(retry.status).toBe(200);
    expect((await retry.json()).cleared).toHaveLength(3);
  });
});

describe('bytedcli broker discovery & legacy export IPC routes', () => {
  describe('command discovery HTTP', () => {
    let root: string;
    let botsFile: string;
    let ipc: IpcServerHandle;
    let discoveries = 0;
    let executions = 0;
    let previousBots: string | undefined;

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'discovery-http-'));
      botsFile = join(root, 'bots.json');
      previousBots = process.env.BOTS_CONFIG;
      const policy = parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' });
      const broker = new BytedcliBroker({
        discoverCommand: async (path: readonly string[]) => {
          discoveries++;
          const reportedPath = path.join(' ') === 'new-service missing' ? 'bytedcli new-service inspect' : ['bytedcli', ...path].join(' ');
          return parseBytedcliCommandHelp(path, {
            status: 'success',
            data: { help: { path: reportedPath, options: [], arguments: [], subcommands: [], global_options: [] } },
          }, '0.199.0');
        },
        authority: async () => { throw Error('no authority for metadata'); },
        executor: { execute: async () => { executions++; throw Error('no business execution for metadata'); }, retireSession: async () => {}, close: async () => {} },
      } as any);
      process.env.BOTS_CONFIG = botsFile;
      writeFileSync(botsFile, JSON.stringify([{ larkAppId: 'cli_discovery', larkAppSecret: 'fake', cliId: 'codex', triggerUserAuth: policy }]));
      registry.__testOnly_resetBotRegistry();
      registry.loadBotConfigs().forEach(registry.registerBot);
      setLarkAppId('cli_discovery');
      setIpcAuthSecret(null);
      ipc = await startIpcServer({ port: 0, host: '127.0.0.1', bytedcliBroker: broker });
    });

    afterAll(async () => {
      await ipc?.close();
      setLarkAppId('');
      registry.__testOnly_resetBotRegistry();
      rmSync(root, { recursive: true, force: true });
      if (previousBots === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousBots;
    });

    const post = (body: unknown) => fetch(`http://127.0.0.1:${ipc.port}/api/bot-bytedcli-command-discovery`, { method: 'POST', body: JSON.stringify(body) });

    it('imports valid metadata without writing bots.json, and rejects inadmissible/missing/extra/oversized inputs', async () => {
      const before = readFileSync(botsFile, 'utf8');
      const ok = await post({ path: ['new-service', 'inspect'] });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, command: { path: ['new-service', 'inspect'], parameters: { flags: [], positionals: [] } } });
      expect(readFileSync(botsFile, 'utf8')).toBe(before);
      expect(executions).toBe(0);

      const native = await post({ path: ['codebase', 'mr', 'list'] });
      expect(native.status).toBe(200);
      expect(await native.json()).toMatchObject({ ok: true, command: { path: ['codebase', 'mr', 'list'], parameters: { flags: [], positionals: [] } } });
      expect(readFileSync(botsFile, 'utf8')).toBe(before);
      expect(executions).toBe(0);

      for (const path of [['new-service', 'login'], ['new-service', '--help'], ['new-service;touch'], []]) {
        const beforeDisc = discoveries;
        expect((await post({ path })).status).toBe(400);
        expect(discoveries).toBe(beforeDisc);
      }

      const missing = await post({ path: ['new-service', 'missing'] });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({ ok: false, error: 'command_not_found' });

      const beforeCap = discoveries;
      expect((await post({ path: ['new-service', 'inspect'], executable: '/workspace/bytedcli' })).status).toBe(400);
      expect((await post({ path: ['a'.repeat(3000)] })).status).toBe(413);
      expect(discoveries).toBe(beforeCap);
    });
  });

  describe('legacy ByteCloud export closure', () => {
    let ipc: IpcServerHandle | undefined;
    let previous = '';
    const roots: string[] = [];

    afterEach(async () => {
      await ipc?.close();
      ipc = undefined;
      if (previous) { config.session.dataDir = previous; previous = ''; }
      vi.restoreAllMocks();
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    async function setup() {
      const root = mkdtempSync(join(tmpdir(), 'broker-export-'));
      roots.push(root);
      previous = config.session.dataDir;
      config.session.dataDir = root;
      const ds: any = {
        session: { sessionId: 's-export', status: 'active', backendType: 'pty' },
        larkAppId: 'cli_export', chatId: 'oc_export', workerGeneration: 7, worker: { pid: process.pid, killed: false },
        reportedIdentityModel: { model: 'proven', sandboxEngaged: false, loopbackShared: true, workerPid: process.pid, workerGeneration: 7, reportedAt: 1 },
        localProcessAttestation: { backendType: 'pty', workerGeneration: 7, cliPid: process.pid, cliProcStart: readProcessStartIdentity(process.pid) },
        managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'current', callerOpenId: 'ou_actor', preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`] },
      };
      const bot: any = { config: { larkAppId: 'cli_export', larkToolBinding: true, backendType: 'pty', triggerUserAuth: { enabled: true, tools: ['bytedcli'], credentialSource: 'local' } } };
      vi.spyOn(pool, 'findActiveBySessionId').mockReturnValue(ds);
      vi.spyOn(registry, 'getBot').mockReturnValue(bot);
      ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      return { ds, bot, root };
    }

    const post = () => fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 's-export', tool: 'bytedcli' }),
    });

    it('closes pending export when policy becomes strict and never reopens strict session export', async () => {
      const f = await setup();
      let release!: () => void;
      const publication = new Promise<void>(resolve => { release = resolve; });
      void trackTurnIdentityPublication(f.root, 's-export', publication);
      const pending = post();
      await new Promise(r => setTimeout(r, 100));
      f.bot.config.triggerUserAuth = { ...f.bot.config.triggerUserAuth, bytecloudExecution: 'read-machine-write-actor' };
      writeSessionIdentity(f.root, 's-export', { tool: 'bytedcli', cloudJwt: 'test-only-secret', turnId: 'current', openId: 'ou_actor' }, 'proven');
      release();
      const response = await pending;
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ reason: 'broker_export_disabled' });

      markBytedcliStrictSession(f.ds);
      f.bot.config.triggerUserAuth = { enabled: false, tools: [] };
      expect((await post()).status).toBe(403);
    });
  });
});

describe('native gateway & WeCom core IPC routes', () => {
  let server: IpcServerHandle | undefined;
  const secret = 'native-gateway-routes-fixture-secret';

  afterEach(async () => {
    _resetForTest();
    await server?.close();
    server = undefined;
    setIpcAuthSecret(null);
    setLarkAppId('');
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function signedFetch(port: number): typeof fetch {
    return ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = daemonIpcAuthHeaders({
        secret, port, method: init?.method ?? 'GET', path: url.pathname + url.search, headers: init?.headers,
      });
      return fetch(url, { ...init, headers });
    }) as typeof fetch;
  }

  it('native Ask HTTP binds exact origin, receives WeCom card callback, rejects stale generation, and scopes polls to live turn', async () => {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    registry.__testOnly_resetBotRegistry();
    registry.registerBot(registry.parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'local_ask', apiOnly: true, cliId: 'codex' }]))[0]!);
    setLarkAppId('local_ask');
    setIpcAuthSecret(secret);
    _resetForTest();
    setCardDispatcher(createNativeGatewayAskDispatcher());
    const ds: any = {
      larkAppId: 'local_ask', chatId: 'http_async_fixture', workerGeneration: 2,
      session: { sessionId: 'session', larkAppId: 'local_ask' },
      asyncTriggerResults: new Map([['turn', { status: 'pending' }]]),
      activeInteractiveTurn: { turnId: 'turn' },
      managedTurnOrigin: { capability: 'cap', turnId: 'turn', dispatchAttempt: 4 },
    };
    vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => id === 'session' ? ds : undefined);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const origin = { turnId: 'turn', workerGeneration: 2, dispatchAttempt: 4 };
    const result = registerAsk({
      larkAppId: 'local_ask', chatId: ds.chatId, sessionId: 'session', rootMessageId: null, nativeGatewayOrigin: origin,
      questions: [{ prompt: 'Proceed?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }], multiSelect: false }],
      timeoutMs: 10_000,
    });
    const core = new WecomHttpCore(`http://127.0.0.1:${server.port}`, signedFetch(server.port));

    expect((await fetch(`http://127.0.0.1:${server.port}/api/sessions/session/native-gateway-asks?triggerId=turn`)).status).toBe(401);
    const snapshots = await core.asks!('session', 'turn');
    expect(snapshots).toHaveLength(1);
    const state: NativeAskState = {}, cards: any[] = [];
    await dispatchWecomAsks({
      state, core: core as any, sessionId: 'session', triggerId: 'turn',
      message: { messageId: 'm', userId: 'alice', chatType: 'group', conversationId: 'g', text: 'question', attachments: [], replyContext: { requestId: 'm' } },
      sendCard: async (recipient, card) => { cards.push({ recipient, card }); }, save() {}, allowed: () => true,
    });
    expect(cards.map(c => c.recipient)).toEqual(['g']);
    const click = async (key: string) => wecomAskCardEvent({
      state, core: core as any,
      event: { messageId: key, botId: 'bot', userId: 'alice', conversationId: 'g', chatType: 'group', requestId: 'callback', taskId: cards[0].card.task_id, eventKey: key, receivedAt: Date.now() },
      save() {}, allowed: () => true, update: async () => {},
    });
    await click('ask:toggle:0:0');
    const old = snapshots[0];
    ds.workerGeneration = 3;
    expect(await core.answerAsk!('session', { action: 'submit', askId: old.ask.askId, nonce: old.ask.nonce, by: 'alice', origin: old.origin })).toMatchObject({ outcome: 'stale' });
    ds.workerGeneration = 2;

    // Cross-turn live origin with same attempt number hides the ask and returns 409 on answer.
    ds.managedTurnOrigin = { capability: 'cap', turnId: 'turn-next', dispatchAttempt: 4 };
    expect(await core.asks!('session', 'turn')).toEqual([]);
    const [pendingAsk] = listPendingAsks();
    const conflict = await signedFetch(server.port)(`http://127.0.0.1:${server.port}/api/sessions/session/native-gateway-asks`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ origin: { sessionId: 'session', ...origin }, askId: pendingAsk!.askId, nonce: pendingAsk!.nonce, by: 'alice', action: 'submit' }),
    });
    expect(conflict.status).toBe(409);

    ds.managedTurnOrigin = { capability: 'cap', turnId: 'turn', dispatchAttempt: 4 };
    await click('ask:submit');
    expect(await result).toMatchObject({ kind: 'answered', by: 'alice', answers: [['yes']] });
  });

  // Mutation: dropping the latestAsyncTriggerId fallback in ownsPendingTurn turns this red.
  it('an ownerless gateway session (no interactive turn recorded) gets its turn\'s progress and its asks through the real routes', async () => {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    registry.__testOnly_resetBotRegistry();
    registry.registerBot(registry.parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'local_ownerless', apiOnly: true, cliId: 'codex' }]))[0]!);
    setLarkAppId('local_ownerless');
    setIpcAuthSecret(secret);
    _resetForTest();
    setCardDispatcher(createNativeGatewayAskDispatcher());
    // As a WeCom session runs: no Lark owner → no trusted caller → no active
    // interactive turn and no principal lane; only the dispatched HTTP turn.
    const ds: any = {
      larkAppId: 'local_ownerless', chatId: 'http_async_fixture', workerGeneration: 2,
      session: { sessionId: 'session', larkAppId: 'local_ownerless', chatId: 'http_async_fixture', status: 'active' },
      asyncTriggerResults: new Map([['turn', { status: 'pending' }]]),
      latestAsyncTriggerId: 'turn',
      managedTurnOrigin: { capability: 'cap', turnId: 'turn', dispatchAttempt: 1 },
      lastThinkingUpdate: { workerGeneration: 2, turnId: 'turn', entries: [{ type: 'thinking', text: 'ownerless reasoning' }] },
    };
    vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => id === 'session' ? ds : undefined);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const core = new WecomHttpCore(`http://127.0.0.1:${server.port}`, signedFetch(server.port));

    expect(await core.progress!('session', 'turn')).toMatchObject({ turnId: 'turn', entries: [{ text: 'ownerless reasoning' }] });

    const result = registerAsk({
      larkAppId: 'local_ownerless', chatId: ds.chatId, sessionId: 'session', rootMessageId: null,
      nativeGatewayOrigin: { turnId: 'turn', workerGeneration: 2, dispatchAttempt: 1 },
      questions: [{ prompt: 'Proceed?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }], multiSelect: false }],
      timeoutMs: 10_000,
    });
    const asks = await core.asks!('session', 'turn');
    expect(asks).toHaveLength(1);
    const toggled = await core.answerAsk!('session', { action: 'toggle', askId: asks[0].ask.askId, nonce: asks[0].ask.nonce, by: 'alice', questionIndex: 0, key: 'yes', origin: asks[0].origin });
    expect(toggled).toMatchObject({ ok: true, outcome: 'toggled' });
    expect(toggled.answers).toBeUndefined();
    // Mutation: leaving the settled answer out of the accepted response turns this red.
    // A submit takes the shared draft: the response says which answer it settled.
    expect(await core.answerAsk!('session', { action: 'submit', askId: asks[0].ask.askId, nonce: asks[0].ask.nonce, by: 'alice', origin: asks[0].origin }))
      .toMatchObject({ ok: true, outcome: 'accepted', answers: [['yes']] });
    expect(await result).toMatchObject({ kind: 'answered', by: 'alice', answers: [['yes']] });

    // Once its result is in, the turn is no longer running: no progress, no asks.
    ds.asyncTriggerResults.set('turn', { status: 'completed' });
    expect(await core.progress!('session', 'turn')).toBeFalsy();
    expect(await core.asks!('session', 'turn')).toEqual([]);
  });

  it('dedicated core progress & reminder-state routes enforce HMAC, bot/session boundaries, and selector validation', async () => {
    registry.__testOnly_resetBotRegistry();
    const bot = registry.registerBot(registry.parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'local_progress', apiOnly: true, cliId: 'codex' }]))[0]!);
    setIpcAuthSecret(secret);
    setLarkAppId('local_progress');
    const ds: any = {
      larkAppId: 'local_progress', chatId: 'http_async_fixture', workerGeneration: 2,
      session: { sessionId: 'session', larkAppId: 'local_progress', chatId: 'http_async_fixture', status: 'active' },
      asyncTriggerResults: new Map([['turn', { status: 'pending' }]]),
      activeInteractiveTurn: { turnId: 'turn' },
      latestAsyncTriggerId: 'turn', worker: { killed: false }, lastScreenStatus: 'idle', lastMessageAt: 1,
      lastThinkingUpdate: { workerGeneration: 2, turnId: 'turn', entries: [{ type: 'thinking', text: 'current turn reasoning' }] },
    };
    vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => id === 'session' ? ds : undefined);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const req = (query = 'triggerId=turn', trusted = true, endpoint = 'native-gateway-progress') => {
      const path = `/api/sessions/session/${endpoint}?${query}`;
      return fetch(`http://127.0.0.1:${server!.port}${path}`, { headers: trusted ? daemonIpcAuthHeaders({ secret, port: server!.port, method: 'GET', path }) : {} });
    };

    const unauth = await req('triggerId=turn', false);
    expect(unauth.status).toBe(401);
    expect(await unauth.text()).not.toContain('current turn reasoning');

    const ok = await req();
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toMatchObject({ ok: true, progress: { turnId: 'turn', workerGeneration: 2, entries: [{ text: 'current turn reasoning' }] } });
    expect(await (await req('triggerId=prior')).json()).toEqual({ ok: true, progress: null });

    expect((await req('triggerId=turn', false, 'native-gateway-reminder-state')).status).toBe(401);
    expect(await (await req('triggerId=turn', true, 'native-gateway-reminder-state')).json()).toMatchObject({ ok: true, reminder: { triggerId: 'turn', states: ['idle'], active: true } });
    expect(await (await req('triggerId=prior', true, 'native-gateway-reminder-state')).json()).toEqual({ ok: true, reminder: null });

    expect((await req('triggerId=turn&triggerId=other')).status).toBe(400);
    ds.principalLaneRunningTurn = { turnId: 'turn', workerGeneration: 1 };
    expect(await (await req()).json()).toEqual({ ok: true, progress: null });
    delete ds.principalLaneRunningTurn;

    ds.session.larkAppId = 'local_other'; expect((await req()).status).toBe(404);
    ds.session.larkAppId = 'local_progress'; ds.chatId = 'oc_lark'; expect((await req()).status).toBe(404);
    ds.chatId = 'http_async_fixture'; bot.config.apiOnly = false; expect((await req()).status).toBe(404);
  });

  it('WeCom streaming usage line renders core snapshot numbers without undefined', async () => {
    registry.__testOnly_resetBotRegistry();
    registry.registerBot(registry.parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'local_usage', apiOnly: true, cliId: 'codex' }]))[0]!);
    setIpcAuthSecret(secret);
    setLarkAppId('local_usage');
    const ds: any = {
      larkAppId: 'local_usage', chatId: 'http_async_usage', workerGeneration: 3,
      initConfig: { backendType: 'remote-runner' },
      session: {
        sessionId: 'usage-session', larkAppId: 'local_usage', chatId: 'http_async_usage',
        remoteBackendState: { version: REMOTE_RUNNER_PROTOCOL_VERSION, provider: 'fixture', generation: 1 },
        remoteRunnerUsage: {
          generation: 1,
          snapshot: {
            context: { usedTokens: 4123, windowTokens: 200000 },
            tokens: { in: 52345, out: 1789, cacheReadTokens: 40000 },
            turnTokens: { in: 913, out: 77 },
          },
        },
      },
      asyncTriggerResults: new Map([['turn', { status: 'pending' }]]),
      activeInteractiveTurn: { turnId: 'turn' },
      lastThinkingUpdate: { workerGeneration: 3, turnId: 'turn', entries: [] },
    };
    vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => id === 'usage-session' ? ds : undefined);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const core = new WecomHttpCore(`http://127.0.0.1:${server.port}`, signedFetch(server.port));
    const snapshot = pool.getDaemonSessionUsageSnapshot(ds);
    const progress = await core.progress('usage-session', 'turn');
    expect(progress).toBeTruthy();
    const rendered = renderWecomProgress(progress!, { usageDisplay: 'streaming' });
    expect(rendered).not.toContain('undefined');
    const shown = (rendered.match(/\d+/g) ?? []).map(Number).sort((a, b) => a - b);
    const expected = [
      snapshot.context!.usedTokens, snapshot.context!.windowTokens!,
      snapshot.tokens!.in, snapshot.tokens!.out, snapshot.turnTokens!.in, snapshot.turnTokens!.out,
    ].sort((a, b) => a - b);
    expect(shown).toEqual(expected);
  });

  it('requestWecomCoreSessionAction classifies 404 session_not_active as sessionGone only for restart/resume/suspend', async () => {
    const NOT_ACTIVE = JSON.stringify({ ok: false, error: 'session_not_active' });
    const coreAnswering = (status: number, body: string) =>
      vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }));

    for (const operation of ['restart', 'resume', 'suspend'] as const) {
      const request = coreAnswering(404, NOT_ACTIVE);
      expect(await requestWecomCoreSessionAction({ corePort: 19123, sessionId: 'sid-gone-1', operation, request })).toEqual({ ok: false, sessionGone: true });
      expect(request).toHaveBeenCalledTimes(1);
    }
    for (const [status, body] of [
      [404, JSON.stringify({ ok: false, error: 'not_found' })],
      [404, JSON.stringify({ ok: false })],
      [404, 'session_not_active'],
      [404, JSON.stringify('session_not_active')],
      [409, NOT_ACTIVE],
      [500, NOT_ACTIVE],
    ] as const) {
      expect(await requestWecomCoreSessionAction({ corePort: 19123, sessionId: 'sid-gone-1', operation: 'restart', request: coreAnswering(status, body) })).toEqual({ ok: false });
    }
    for (const operation of ['close', 'archive', 'delete'] as const) {
      expect(await requestWecomCoreSessionAction({ corePort: 19123, sessionId: 'sid-gone-1', operation, request: coreAnswering(404, NOT_ACTIVE) })).toEqual({ ok: false });
    }
    await expect(requestWecomCoreSessionAction({
      corePort: 19123, sessionId: 'sid-gone-1', operation: 'suspend', request: vi.fn(async () => { throw new TypeError('fetch failed'); }),
    })).rejects.toThrow('fetch failed');

    setLarkAppId('local_wecom_session_gone');
    setIpcAuthSecret(secret);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    for (const operation of ['restart', 'resume', 'suspend'] as const) {
      expect(await requestWecomCoreSessionAction({ corePort: server.port, sessionId: 'closed-session', operation, secret }))
        .toEqual({ ok: false, sessionGone: true });
    }
  });
});
