import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { handleWecomConnectionsApi } from '../src/dashboard/wecom/api.js';
import { WecomDashboardConfig } from '../src/dashboard/wecom/config.js';
import { readIsolationEnforceableFor } from '../src/core/dashboard-ipc-server.js';
import { handleWecomSessionApi, mergeWecomSessionSnapshot } from '../src/dashboard/wecom/session-api.js';
import { WecomTerminalFront } from '../src/dashboard/wecom/terminal.js';
import { requestWecomOnboardingTips, requestWecomSessionControl } from '../src/dashboard/wecom/gateway-control-client.js';
import { selectSessionPage } from '../src/dashboard/session-pagination.js';
import { verifyTerminalControlGrant } from '../src/core/terminal-control-grant.js';
import { parseWecomConfig } from '../src/im/wecom/config/config.js';
import { readWecomConfigPaths, registerWecomConfig, wecomConfigId } from '../src/im/wecom/config/discovery.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { startWecomGatewayControl } from '../src/im/wecom/gateway/gateway-control.js';
import type { TriggerRequest } from '../src/services/trigger-types.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
  });
  return (server.address() as { port: number }).port;
}

describe('WeCom Dashboard management, session, and config APIs', () => {
  it('handleWecomConnectionsApi enforces hostAdmin/CSRF, hash IDs, and error redaction', async () => {
    const response = () => ({ writeHead: vi.fn(), end: vi.fn() }) as any as ServerResponse & { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    const manager = { list: vi.fn(async () => []), start: vi.fn(), stop: vi.fn() };
    for (const method of ['GET', 'POST']) {
      const res = response();
      await handleWecomConnectionsApi({ method } as IncomingMessage, res, new URL('http://localhost/api/wecom/connections'), { manager, hostAdmin: false, csrfValid: true });
      expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
    }
    const noCsrf = response();
    await handleWecomConnectionsApi({ method: 'POST' } as IncomingMessage, noCsrf, new URL(`http://localhost/api/wecom/connections/${'a'.repeat(64)}/start`), { manager, hostAdmin: true, csrfValid: false });
    expect(noCsrf.writeHead).toHaveBeenCalledWith(403, expect.anything());
    expect(manager.list).not.toHaveBeenCalled();
    expect(manager.start).not.toHaveBeenCalled();

    const id = 'a'.repeat(64);
    const mgr2 = { list: vi.fn(async () => []), start: vi.fn(async () => ({ id })), stop: vi.fn(async () => ({ id })) } as any;
    const ok = response();
    await handleWecomConnectionsApi({ method: 'POST' } as IncomingMessage, ok, new URL(`http://localhost/api/wecom/connections/${id}/start`), { manager: mgr2, hostAdmin: true, csrfValid: true });
    expect(mgr2.start).toHaveBeenCalledExactlyOnceWith(id);
    expect(ok.writeHead).toHaveBeenCalledWith(202, expect.anything());
    const invalid = response();
    await handleWecomConnectionsApi({ method: 'POST' } as IncomingMessage, invalid, new URL('http://localhost/api/wecom/connections/credential-file/stop'), { manager: mgr2, hostAdmin: true, csrfValid: true });
    expect(invalid.writeHead).toHaveBeenCalledWith(404, expect.anything());
    expect(mgr2.stop).not.toHaveBeenCalled();

    const errRes = response();
    await handleWecomConnectionsApi({ method: 'GET' } as IncomingMessage, errRes, new URL('http://localhost/api/wecom/connections'), {
      manager: { list: async () => { throw new Error('sensitive-secret /private/credential-path'); }, start: vi.fn(), stop: vi.fn() },
      hostAdmin: true, csrfValid: true,
    });
    const body = String(errRes.end.mock.calls[0][0]);
    expect(body).toContain('wecom_operation_failed');
    expect(body).not.toContain('sensitive-secret');
    expect(body).not.toContain('/private');
  });

  it('unified WeCom session API enforces admin/CSRF, forwards reads, scopes closed totals, and CAS-patches config', async () => {
    const response = () => ({ status: 0, body: '', writeHead(status: number) { this.status = status; }, end(body: string) { this.body = body; } });
    const request = vi.fn(async () => Response.json({ ok: true }));
    const terminal = vi.fn(), control = vi.fn();
    for (const hostAdmin of [false, true]) {
      const res = response(); let csrf = 0;
      await handleWecomSessionApi({ method: 'POST' } as any, res as any, new URL('http://localhost/api/sessions/wecom%3Aopaque/close'), {
        hostAdmin, csrfValid: () => { csrf++; return false; }, readBody: async () => ({}), sessions: { request, terminal }, terminal: { control },
      });
      expect(request).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      expect(csrf).toBe(hostAdmin ? 1 : 0);
      if (!hostAdmin) expect(res.status).toBe(403);
    }

    const readRes = response();
    expect(await handleWecomSessionApi({ method: 'GET' } as any, readRes as any, new URL('http://localhost/api/sessions/wecom%3Aopaque/insight/turn/2?offset=0&limit=40000'), {
      hostAdmin: true, csrfValid: () => false, readBody: async () => ({}), sessions: { request, terminal: vi.fn() }, terminal: { control: vi.fn() },
    })).toBe(true);
    expect(request.mock.calls[0]?.slice(0, 3)).toEqual(['wecom:opaque', 'insight/turn/2', {}]);
    expect(String((request.mock.calls as any)[0][3])).toBe('offset=0&limit=40000');
    expect(readRes.status).toBe(200);

    const legacy = [{ sessionId: 'lark', status: 'closed', lastMessageAt: 1 }];
    const privateRows = [{ sessionId: 'wecom:private', status: 'closed', lastMessageAt: 2 }];
    for (const admin of [false, true]) {
      for (const complete of [false, true]) {
        const merged = mergeWecomSessionSnapshot(legacy, admin, { sessions: privateRows, complete });
        const page = selectSessionPage(merged.sessions, new URLSearchParams('view=closed'));
        expect(page.closedTotal).toBe(admin ? 2 : 1);
        expect(merged.wecomSessionIds).toEqual(admin && complete ? ['wecom:private'] : undefined);
      }
    }

    const root = mkdtempSync(join(tmpdir(), 'wecom-config-editor-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'config.json');
    const cfg = { botId: 'fixture-native-bot', secretFile: join(root, 'private-secret'), allowedUsers: ['fixture-real-user'], coreUrl: 'http://127.0.0.1:9944', stateDir: join(root, 'bridge'), managedCore: { botId: 'local_fixture', cli: 'codex', backend: 'pty', workingDirectory: root, stateDir: join(root, 'core'), port: 9944 } };
    writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
    const service = new WecomDashboardConfig(root), id = wecomConfigId(file), previous = service.get(id);
    await expect(service.patch(id, { ...previous, editable: undefined } as any)).rejects.toThrow('wecom_invalid_configuration');
    const update = { revision: previous.revision, displayName: 'fixture local display', cli: 'claude-code', backend: 'tmux', model: 'fixture-model', workingDirectory: root };
    await service.patch(id, update);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved).toMatchObject({ displayName: 'fixture local display', botId: cfg.botId, secretFile: cfg.secretFile, allowedUsers: cfg.allowedUsers, stateDir: cfg.stateDir, managedCore: { ...cfg.managedCore, cli: 'claude-code', backend: 'tmux', model: 'fixture-model' } });
    await expect(service.patch(id, { ...update, model: 'stale' })).rejects.toThrow('wecom_configuration_changed');
    expect(JSON.stringify(service.get(id))).not.toContain(cfg.secretFile);
    expect(service.get(id)).toMatchObject({ allowedUsers: cfg.allowedUsers });
  });
});

describe('WecomTerminalFront HTTP, grants, and WebSocket revocation', () => {
  it('enforces host-admin auth, isolates leases per source, and revokes WebSockets on binding change or session logout', async () => {
    const secret = 'fixture-terminal-secret';
    const claims: any[] = [];
    const requests: IncomingMessage[] = [];
    const wss = new WebSocketServer({ noServer: true });
    cleanups.push(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); });
    const upstream = createServer((req, res) => {
      requests.push(req);
      claims.push(verifyTerminalControlGrant(secret, req.headers['x-botmux-terminal-control'] as string, 'shared-native'));
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('fixture terminal');
    });
    upstream.on('upgrade', (req, socket, head) => {
      requests.push(req);
      wss.handleUpgrade(req, socket, head, ws => { ws.send('ready'); });
    });
    const upstreamPort = await listen(upstream);
    const state = { binding: 'boot-one' };
    const live = new Set(['login-a', 'login-b']);
    const front = new WecomTerminalFront({
      secret, audit: { append() {} },
      sessions: { terminal: async id => ({ nativeSessionId: 'shared-native', proxyPort: upstreamPort, binding: id + state.binding }) },
      resolveActor: req => {
        const auth = req.headers['x-test-login'];
        if (typeof auth !== 'string') return null;
        return { kind: auth === 'h5' ? 'feishu-h5' : 'legacy-dashboard', userId: auth, authSessionId: auth, expiresAt: Date.now() + 60000, terminalCapability: 'controlled' as const };
      },
      isAuthSessionLive: id => live.has(id),
    });
    const dashboard = createServer(async (req, res) => { await front.http(req, res, new URL(req.url!, 'http://localhost')); });
    dashboard.on('upgrade', (req, socket, head) => { void front.upgrade(req, socket, head); });
    const port = await listen(dashboard);
    const base = `http://127.0.0.1:${port}`;

    expect((await fetch(`${base}/wecom-terminal/source-a/`)).status).toBe(403);
    expect((await fetch(`${base}/wecom-terminal/source-a/`, { headers: { 'x-test-login': 'h5' } })).status).toBe(403);
    expect(claims).toHaveLength(0);

    const headersA = { 'x-test-login': 'login-a' };
    expect(await (await fetch(`${base}/wecom-terminal/source-a/`, { headers: headersA })).text()).toBe('fixture terminal');
    expect(claims.at(-1)).toMatchObject({ ok: true, claims: { scope: 'read', sessionId: 'shared-native' } });
    expect((await front.control({ method: 'POST', headers: headersA } as any, 'source-a', 'takeover', new URLSearchParams('acq=fixture-acquisition'))).status).toBe(200);
    await fetch(`${base}/wecom-terminal/source-a/`, { headers: headersA });
    expect(claims.at(-1)).toMatchObject({ ok: true, claims: { scope: 'write' } });
    await fetch(`${base}/wecom-terminal/source-b/`, { headers: headersA });
    expect(claims.at(-1)).toMatchObject({ ok: true, claims: { scope: 'read' } });
    expect((await fetch(`${base}/wecom-terminal/source-a/?token=foreign`, { headers: headersA })).status).toBe(403);

    const connect = async (login: string) => {
      const ws = new WebSocket(`${base.replace('http:', 'ws:')}/wecom-terminal/source-a/`, { headers: { 'x-test-login': login } });
      cleanups.push(() => ws.terminate());
      await once(ws, 'message');
      return ws;
    };
    const wsA = await connect('login-a');
    const wsB = await connect('login-b');
    live.delete('login-a');
    front.releaseByAuthSession('login-a');
    await vi.waitFor(() => expect(wsA.readyState).toBe(WebSocket.CLOSED), { timeout: 1500, interval: 25 });
    expect(wsB.readyState).toBe(WebSocket.OPEN);

    const closedB = once(wsB, 'close');
    state.binding = 'boot-two';
    await closedB;
    expect(wsB.readyState).toBe(WebSocket.CLOSED);
  });
});

describe('WeCom gateway control, config discovery, and native command triggers', () => {
  it('gateway control requires full signature and instance/core binding and deduplicates requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-control-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const bridge = new WecomBridge({
      botId: 'test', allowedUsers: ['user'], stateFile: join(dir, 'state.json'),
      transport: { reply: async () => {}, send: async () => {} },
      core: { trigger: async () => ({ ok: true, target: { kind: 'turn', sessionId: 'sid' }, triggerId: 'turn' }), result: async () => ({ ok: true, state: 'completed' }), interrupt: async () => {} },
    });
    await bridge.receive({ messageId: 'event', userId: 'user', conversationId: 'chat', chatType: 'single', text: 'test', attachments: [], replyContext: { requestId: 'event' } });
    await bridge.tick();
    const action = vi.fn(async () => ({ ok: true }));
    const server = await startWecomGatewayControl({ bridge, instanceId: 'instance', coreIdentity: 'core', secret: 'private-test-key', coreAction: action });
    cleanups.push(() => server.stop());
    const input = { port: server.port, instanceId: 'instance', coreIdentity: 'core', sessionId: 'sid', operation: 'close' as const, requestId: 'close', expectedGeneration: 'turn' };
    expect((await requestWecomSessionControl(input, 'wrong-key')).ok).toBe(false);
    expect((await requestWecomSessionControl({ ...input, instanceId: 'stale' }, 'private-test-key')).ok).toBe(false);
    expect((await requestWecomSessionControl({ ...input, coreIdentity: 'other' }, 'private-test-key')).ok).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(await requestWecomSessionControl(input, 'private-test-key')).toEqual({ ok: true, status: 'completed' });
    expect(await requestWecomSessionControl(input, 'private-test-key')).toEqual({ ok: true, status: 'completed' });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('sends onboarding tips only once to the paired owner while the signed target and live policy still match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-tips-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const send = vi.fn(async (_to: string, _text: string) => {});
    const policy = { allowedUsers: ['owner'], blockedUsers: [] as string[] };
    const bridge = new WecomBridge({
      botId: 'test', allowedUsers: ['owner'], policy: () => policy, stateFile: join(dir, 'state.json'),
      transport: { reply: vi.fn(), send }, core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn() },
    });
    const secret = 'private-test-key';
    const server = await startWecomGatewayControl({ bridge, instanceId: 'instance', coreIdentity: 'core', secret, coreAction: vi.fn() });
    cleanups.push(() => server.stop());
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');
    const input = { port: server.port, instanceId: 'instance', coreIdentity: 'core', ownerHash: hash('owner') };
    expect(await requestWecomOnboardingTips(input, 'wrong-key')).toBe(false);
    expect(await requestWecomOnboardingTips({ ...input, instanceId: 'stale' }, secret)).toBe(false);
    expect(await requestWecomOnboardingTips({ ...input, coreIdentity: 'other' }, secret)).toBe(false);
    expect(await requestWecomOnboardingTips({ ...input, ownerHash: hash('guest') }, secret)).toBe(false);
    policy.allowedUsers = ['replacement'];
    expect(await requestWecomOnboardingTips(input, secret)).toBe(false);
    policy.allowedUsers = ['owner'];
    policy.blockedUsers = ['owner'];
    expect(await requestWecomOnboardingTips(input, secret)).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // A policy with more than one allowed user no longer has a unique pairing owner.
    policy.blockedUsers = [];
    policy.allowedUsers = ['owner', 'second'];
    expect(await requestWecomOnboardingTips(input, secret)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    policy.allowedUsers = ['owner'];

    // The wire contract requires a 64-hex owner digest; a malformed hash is rejected before the bridge.
    expect(await requestWecomOnboardingTips({ ...input, ownerHash: 'not-a-sha256' }, secret)).toBe(false);
    expect(send).not.toHaveBeenCalled();

    policy.blockedUsers = [];
    expect(await requestWecomOnboardingTips(input, secret)).toBe(true);
    await requestWecomOnboardingTips(input, secret);
    expect(send).toHaveBeenCalledExactlyOnceWith('owner', expect.stringMatching(/\S/));
  });

  it('claims the one tips attempt before sending and never retries a failed or concurrent delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-tips-failure-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    let attempts = 0;
    const send = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('platform_ack_lost');
    });
    const policy = { allowedUsers: ['owner'], blockedUsers: [] as string[] };
    const bridge = new WecomBridge({
      botId: 'test', allowedUsers: ['owner'], policy: () => policy, stateFile: join(dir, 'state.json'),
      transport: { reply: vi.fn(), send }, core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn() },
    });
    const secret = 'private-test-key';
    const server = await startWecomGatewayControl({ bridge, instanceId: 'instance', coreIdentity: 'core', secret, coreAction: vi.fn() });
    cleanups.push(() => server.stop());
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');
    const input = { port: server.port, instanceId: 'instance', coreIdentity: 'core', ownerHash: hash('owner') };

    // First send rejects after the attempt was claimed: the uncertain delivery is never retried.
    expect(await requestWecomOnboardingTips(input, secret)).toBe(false);
    expect(await requestWecomOnboardingTips(input, secret)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    // Concurrent entry after the claim still produces a single frame.
    const concurrent = await Promise.all([
      requestWecomOnboardingTips(input, secret),
      requestWecomOnboardingTips(input, secret),
      requestWecomOnboardingTips(input, secret),
    ]);
    expect(concurrent).toEqual([false, false, false]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('config discovery handles corrupt indices, concurrent registration, and deduplicated damage logging', async () => {
    const root1 = mkdtempSync(join(tmpdir(), 'wecom-discovery-'));
    cleanups.push(() => rmSync(root1, { recursive: true, force: true }));
    const index1 = join(root1, 'config-registry.json');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(index1, 'broken');
    for (let i = 0; i < 5; i++) expect(readWecomConfigPaths(root1)).toEqual([join(root1, 'config.json')]);
    expect(errSpy).toHaveBeenCalledTimes(1);
    await expect(registerWecomConfig(join(root1, 'custom.json'), root1)).rejects.toThrow('wecom_registry_invalid');
    expect(readFileSync(index1, 'utf8')).toBe('broken');
    writeFileSync(index1, JSON.stringify({ version: 1, paths: [] }));
    readWecomConfigPaths(root1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    writeFileSync(index1, 'broken again');
    readWecomConfigPaths(root1);
    readWecomConfigPaths(root1);
    expect(errSpy).toHaveBeenCalledTimes(2);

    const root2 = mkdtempSync(join(tmpdir(), 'wecom-discovery-'));
    cleanups.push(() => rmSync(root2, { recursive: true, force: true }));
    mkdirSync(join(root2, 'unscanned'));
    writeFileSync(join(root2, 'unscanned', 'hidden.json'), '{}');
    // Wide concurrent fan-out: every registration serializes on the same
    // config-registry lock and performs a durable fsync write inside it. The
    // old 100ms lock-wait budget turned this shape into FILE_LOCK_TIMEOUT on a
    // loaded CI runner (two registrations already reproduced it); all
    // registrations must succeed and every path must land exactly once.
    const concurrentFiles = Array.from({ length: 12 }, (_, i) => join(root2, `concurrent-${i}.json`));
    await Promise.all(concurrentFiles.map(file => registerWecomConfig(file, root2)));
    const expectedPaths = [join(root2, 'config.json'), ...concurrentFiles];
    expect(readWecomConfigPaths(root2)).toEqual(expect.arrayContaining(expectedPaths));
    expect(readWecomConfigPaths(root2)).toHaveLength(expectedPaths.length);
  });

  it('waits for a healthy lock holder past the old 100ms budget instead of timing out', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wecom-lock-hold-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const index = join(root, 'config-registry.json');
    const lockPath = `${index}.lock`;
    const heldFile = join(root, 'held.json');
    // A separate top-level holder keeps the registry lock for 250ms (longer
    // than the old 100ms wait budget) while a registration queues on it. The
    // registration must wait for the live holder and then land its path;
    // restoring `{ maxWaitMs: 100 }` in registerWecomConfig rejects here.
    let releaseHold: () => void = () => {};
    const holdReleased = new Promise<void>(resolve => { releaseHold = resolve; });
    const holder = withFileLock(index, () => holdReleased);
    const waitForLockFile = async () => {
      for (let i = 0; i < 100 && !existsSync(lockPath); i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(existsSync(lockPath)).toBe(true);
    };
    await waitForLockFile();
    const registration = registerWecomConfig(heldFile, root);
    registration.catch(() => { /* observed below; keeps the mutation rejection handled */ });
    await new Promise(resolve => setTimeout(resolve, 250));
    releaseHold();
    await holder;
    await registration;
    expect(readWecomConfigPaths(root)).toContain(heldFile);
  });

  it('WeCom native command triggers render scoped templates, freeze admitted requests, and reject forbidden commands', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wecom-command-trigger-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'config.json');
    writeFileSync(file, JSON.stringify({ botId: 'native-bot', secretEnv: 'FAKE_SECRET', allowedUsers: ['alice'], coreUrl: 'http://127.0.0.1:19443', managedCore: { botId: 'local_commands', cli: 'codex', backend: 'pty', workingDirectory: root, stateDir: join(root, 'core'), port: 19443, botConfig: { senderTag: false } } }));
    const service = new WecomDashboardConfig(root), id = wecomConfigId(file);
    const read = () => parseWecomConfig(JSON.parse(readFileSync(file, 'utf8')));
    const trigger = vi.fn(async (_req: TriggerRequest) => ({ ok: true, triggerId: 'turn', target: { kind: 'turn' as const, sessionId: 'session' } }));
    const bridge = new WecomBridge({ botId: 'native-bot', allowedUsers: ['alice'], stateFile: join(root, 'bridge.json'), policy: () => ({ ...read(), senderTag: false }), transport: { reply: async () => {}, send: async () => {} }, core: { trigger, result: async () => ({ ok: true, state: 'completed', output: { content: 'done' } }), interrupt: async () => {} } });
    const receive = (messageId: string, text: string, conversationId = 'native-group', userId = 'alice') =>
      bridge.receive({ messageId, text, conversationId, userId, chatType: 'group', replyContext: { requestId: messageId }, attachments: [] });
    const patch = (change: Record<string, unknown>) => service.patch(id, { revision: service.get(id).revision, ...change });

    await patch({ commandTriggers: { enabled: true, commands: [{ cmd: '/Solve', prompt: 'Solve this: {args}' }], chats: ['native-group'] } });
    await receive('first', '/SOLVE preserve CASE');
    await patch({ commandTriggers: { enabled: false, commands: [{ cmd: '/solve', prompt: 'changed' }] } });
    await bridge.tick();
    expect(trigger.mock.calls[0][0].envelope.rawText).toBe('Solve this: preserve CASE');
    await receive('disabled', '/solve ignored');
    await bridge.tick();
    expect(trigger).toHaveBeenCalledTimes(1);
    await patch({ commandTriggers: { enabled: true, commands: [{ cmd: '/solve', prompt: 'New template' }], chats: ['native-group'], excludedChats: ['native-group'] } });
    await receive('excluded', '/solve ignored');
    await bridge.tick();
    expect(trigger).toHaveBeenCalledTimes(1);
    await patch({ commandTriggers: { enabled: true, commands: [{ cmd: '/solve', prompt: 'New template' }], chats: ['native-group'] } });
    await receive('outsider', '/solve no', 'native-group', 'mallory');
    await receive('other-group', '/solve no', 'other');
    await bridge.tick();
    expect(trigger).toHaveBeenCalledTimes(1);
    await receive('second', '/solve additional input');
    await bridge.tick();
    expect(trigger.mock.calls[1][0].envelope.rawText).toBe('New template\n\nadditional input');
    expect(trigger.mock.calls[1][0].target.sessionId).toBe('session');
    // WeCom delivers group messages with the bot mention in the text.
    await receive('mention', '@native-bot /solve with a mention');
    await bridge.tick();
    expect(trigger.mock.calls[2][0].envelope.rawText).toBe('New template\n\nwith a mention');

    await patch({ botConfig: { customPassthroughCommands: ['/native-command'] }, commandTriggers: null });
    for (const cmd of ['/stop', '/model', '/native-command', '/bad command']) {
      await expect(patch({ commandTriggers: { enabled: true, commands: [{ cmd, prompt: 'request' }] } })).rejects.toThrow('wecom_invalid_configuration');
    }
    await expect(patch({ commandTriggers: { enabled: true, commands: [{ cmd: '/solve', prompt: 'x'.repeat(9000) }] } })).rejects.toThrow('wecom_invalid_configuration');
    expect(read().commandTriggers).toBeUndefined();
    expect(service.commandTriggers(id, ['/solve', '/stop', '/native-command'])).toMatchObject({
      results: [{ cmd: '/solve', kind: null }, { cmd: '/stop', kind: 'daemon' }, { cmd: '/native-command', kind: 'passthrough' }],
    });
  });

  it('reports qodercli readIsolationSupported as false on darwin in both Dashboard IPC and WeCom config', () => {
    // Dashboard IPC helper gates qodercli via qoderReadIsolationRedirectSupported.
    expect(readIsolationEnforceableFor({ cliId: 'qodercli' }, 'darwin')).toBe(false);
    expect(readIsolationEnforceableFor({ cliId: 'qodercli' }, 'linux')).toBe(true);
    expect(readIsolationEnforceableFor({ cliId: 'codex' }, 'darwin')).toBe(true);
    expect(readIsolationEnforceableFor({ cliId: 'atomcode' }, 'darwin')).toBe(true);
    expect(readIsolationEnforceableFor({ cliId: 'qodercli', wrapperCli: 'custom' }, 'linux')).toBe(false);

    // WeCom Dashboard config runtime() applies the same platform gate.
    const root = mkdtempSync(join(tmpdir(), 'wecom-qoder-platform-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const qoderFile = join(root, 'config.json');
    writeFileSync(qoderFile, JSON.stringify({
      botId: 'qoder-wecom-bot',
      secretEnv: 'FAKE_SECRET',
      allowedUsers: ['alice'],
      coreUrl: 'http://127.0.0.1:19445',
      managedCore: {
        botId: 'local_qoder',
        cli: 'qodercli',
        backend: 'pty',
        workingDirectory: root,
        stateDir: join(root, 'core-qoder'),
        port: 19445,
      },
    }));
    const codexFile = join(root, 'codex.json');
    writeFileSync(codexFile, JSON.stringify({
      botId: 'codex-wecom-bot',
      secretEnv: 'FAKE_SECRET',
      allowedUsers: ['alice'],
      coreUrl: 'http://127.0.0.1:19446',
      managedCore: {
        botId: 'local_codex',
        cli: 'codex',
        backend: 'pty',
        workingDirectory: root,
        stateDir: join(root, 'core-codex'),
        port: 19446,
      },
    }));
    writeFileSync(join(root, 'config-registry.json'), JSON.stringify({ version: 1, paths: [qoderFile, codexFile] }));

    const service = new WecomDashboardConfig(root, () => ({}));
    const qoderId = wecomConfigId(qoderFile);
    const codexId = wecomConfigId(codexFile);

    const origDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      expect(service.get(qoderId).runtime?.readIsolationSupported).toBe(false);
      expect(service.get(codexId).runtime?.readIsolationSupported).toBe(true);

      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      expect(service.get(qoderId).runtime?.readIsolationSupported).toBe(true);
      expect(service.get(codexId).runtime?.readIsolationSupported).toBe(true);
    } finally {
      if (origDesc) Object.defineProperty(process, 'platform', origDesc);
    }
  });
});
