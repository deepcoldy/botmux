import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as connectNet, type Socket } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Session } from '../src/types.js';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import { createImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  clearRootMessageAnchorCacheForTests,
  forwardDaemonProxyResponse,
  handleDashboardImUserBridgeHttp,
  handleImUserBridgeMembersRequest,
  handleImUserBridgeStatusRequest,
  handleSendAsUserRequest,
  readBoundedJsonBodyWithSize,
  type ImUserBridgeApiDeps,
} from '../src/dashboard/im-user-bridge-api.js';
import { ControlCsrfTokens, CONTROL_CSRF_HEADER } from '../src/dashboard/control-csrf.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import type { PluginLoopbackTargetResult } from '../src/core/plugins/webhooks/service-target.js';
import { sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as import('node:net').AddressInfo).port;
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function httpJson(port: number, opts: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: opts.method,
      path: opts.path,
      headers: {
        ...(rawBody !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(rawBody)) } : {}),
        ...(opts.headers ?? {}),
      },
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (rawBody !== undefined) req.end(rawBody);
    else req.end();
  });
}

function makeSession(overrides: Partial<Session>): Session {
  return {
    sessionId: 'sess-thread-1',
    larkAppId: 'cli_demo_app',
    chatId: 'oc_real_chat_1',
    chatType: 'group',
    rootMessageId: 'om_real_root_1',
    scope: 'thread',
    status: 'active',
    cliType: 'claude-code',
    workingDir: '/tmp',
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    ...overrides,
  } as Session;
}

function makeBridgeRecord(id: string): InstalledPluginRecord {
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: '/tmp/bridge' },
    manifest: { schemaVersion: 1, id, displayName: `Bridge ${id}`, service: { mode: 'manual' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'manual' },
      imUserBridge: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send', 'react'],
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
          react: '/botmux/im-user-bridge/react',
        },
      },
    },
    installedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

const ADMIN_IDENTITY: DashboardRequestIdentity = {
  kind: 'legacy-dashboard',
  authSessionId: 'legacy:admin-1',
  canManageHost: true,
  legacyAuthed: true,
  allowOwnerActor: true,
  workbenchOnly: false,
};

const WORKBENCH_IDENTITY: DashboardRequestIdentity = {
  kind: 'feishu-h5',
  authSessionId: 'h5:viewer-1',
  canManageHost: false,
  legacyAuthed: false,
  allowOwnerActor: false,
  workbenchOnly: true,
};

async function awaitWithin<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForServerConnections(server: Server, expected: number): Promise<void> {
  const deadline = Date.now() + 1_500;
  let count = -1;
  while (Date.now() < deadline) {
    count = await new Promise<number>((resolve, reject) => {
      server.getConnections((error, current) => error ? reject(error) : resolve(current));
    });
    if (count === expected) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`server connection count remained ${count}, expected ${expected}`);
}

interface RawHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  socket: Socket;
}

/** Sends a deliberately incomplete keep-alive request and resolves only when the server closes the socket. */
function sendKeepAliveRawRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
  partialBody: string,
  contentLength: number | 'chunked' = 200,
): Promise<RawHttpResponse> {
  return new Promise<RawHttpResponse>((resolve, reject) => {
    const socket = connectNet(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        reject(new Error('response ended before HTTP headers'));
        return;
      }
      const headerLines = raw.slice(0, headerEnd).split('\r\n');
      const status = Number(headerLines[0]?.split(' ')[1] ?? 0);
      const responseHeaders: Record<string, string> = {};
      for (const line of headerLines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          responseHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      resolve({ status, headers: responseHeaders, body: raw.slice(headerEnd + 4), socket });
    };
    socket.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on('close', finish);
    socket.on('error', reject);
    const requestHeaders = {
      host: `127.0.0.1:${port}`,
      'content-type': 'application/json',
      ...(contentLength === 'chunked'
        ? { 'transfer-encoding': 'chunked' }
        : { 'content-length': String(contentLength) }),
      connection: 'keep-alive',
      ...headers,
    };
    const requestHead = `POST ${path} HTTP/1.1\r\n`
      + Object.entries(requestHeaders).map(([name, value]) => `${name}: ${value}`).join('\r\n')
      + '\r\n\r\n';
    socket.write(requestHead + partialBody);
  });
}

/** Resolves when the given abort signal fires; resolves immediately if already aborted. */
function waitForSignalAbort(signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

describe('Dashboard imUserBridge API (/api/im-user-bridge/status & POST /api/sessions/:sessionId/send-as-user)', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    clearRootMessageAnchorCacheForTests();
    while (servers.length > 0) {
      await closeServer(servers.pop());
    }
  });

  it('returns available:false with zero probes when no bridge plugin is enabled, and marks apiOnly/virtual/doc sessions unsupported', async () => {
    const sessions: Record<string, Session> = {
      'sess-api-only': makeSession({ sessionId: 'sess-api-only', larkAppId: 'cli_apionly' }),
      'sess-virtual': makeSession({ sessionId: 'sess-virtual', chatId: 'http_async_123' }),
      'sess-headless': makeSession({ sessionId: 'sess-headless', chatId: 'headless_abc' }),
      'sess-doc': makeSession({ sessionId: 'sess-doc', chatId: 'doc:doxcn123' }),
      'sess-regular': makeSession({ sessionId: 'sess-regular', scope: 'chat', chatId: 'oc_regular_1' }),
    };

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: {} }),
    });

    const apiServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/im-user-bridge/status') {
        await handleImUserBridgeStatusRequest(req, res, url, {
          gateway,
          findSessionRecord: sid => sessions[sid],
          resolveEnabledPluginIds: () => [],
          resolveBotInfo: appId => ({
            appId,
            botName: appId === 'cli_apionly' ? 'ApiBot' : 'RegularBot',
            apiOnly: appId === 'cli_apionly',
            mentionMode: 'always',
          }),
          resolveChatMode: async () => 'group',
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(apiServer);
    const port = await listen(apiServer);

    const bare = await httpJson(port, { method: 'GET', path: '/api/im-user-bridge/status?platform=lark' });
    expect(bare.status).toBe(200);
    expect(bare.json).toEqual({ ok: true, available: false, bridges: [] });

    for (const sid of ['sess-api-only', 'sess-virtual', 'sess-headless', 'sess-doc']) {
      const res = await httpJson(port, {
        method: 'GET',
        path: `/api/im-user-bridge/status?platform=lark&sessionId=${sid}`,
      });
      expect(res.status).toBe(200);
      expect(res.json.available).toBe(false);
      expect(res.json.sessionContext.supported).toBe(false);
      expect(res.json.sessionContext.canSend).toBe(false);
    }

    const regular = await httpJson(port, {
      method: 'GET',
      path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-regular',
    });
    expect(regular.status).toBe(200);
    expect(regular.json.available).toBe(false);
    expect(regular.json.sessionContext).toMatchObject({
      supported: true,
      platform: 'lark',
      scope: 'chat',
      requireMention: true,
      botName: 'RegularBot',
      canSend: false,
    });
  });

  it('scopes session-less bridge readiness to the requested Bot appId', async () => {
    const enabledFor = vi.fn(() => []);
    const apiServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handleImUserBridgeStatusRequest(req, res, url, {
        gateway: createImUserBridgeGateway({ readRegistry: () => ({ schemaVersion: 1, plugins: {} }) }),
        resolveEnabledPluginIds: enabledFor,
      });
    });
    servers.push(apiServer);
    const port = await listen(apiServer);
    const status = await httpJson(port, { method: 'GET', path: '/api/im-user-bridge/status?platform=lark&appId=cli_substitute' });
    expect(status.status).toBe(200);
    expect(enabledFor).toHaveBeenCalledWith('cli_substitute');
    const invalid = await httpJson(port, { method: 'GET', path: '/api/im-user-bridge/status?platform=lark&appId=not-an-app' });
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe('invalid_app_id');
  });

  it('fences the real plugin send when owner authority closes during the status probe', async () => {
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>(resolve => { releaseStatus = resolve; });
    let markStatusStarted!: () => void;
    const statusStarted = new Promise<void>(resolve => { markStatusStarted = resolve; });
    let sendCalls = 0;
    const bridge = createServer(async (req, res) => {
      if (req.url?.startsWith('/botmux/im-user-bridge/status')) {
        markStatusStarted();
        await statusGate;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true,
          user: { id: 'u_owner', name: 'Owner' }, capabilities: ['status', 'send'] }));
        return;
      }
      if (req.url?.endsWith('/send')) {
        sendCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: 'om_after_close' }));
        return;
      }
      res.writeHead(404); res.end();
    });
    servers.push(bridge);
    const port = await listen(bridge);
    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: (): PluginLoopbackTargetResult => ({ ok: true, host: '127.0.0.1', port,
        token: 'fixture_token', pid: 1001, processStart: 'st' }),
    });
    let current = true;
    const providerRequestNotDelivered = vi.fn();
    const pending = sendSubstituteOwnerFinal({
      bot: { plugins: ['bridge-a'], substituteMode: { replyAsOwner: true } },
      global: { plugins: [] }, sessionId: 'sess-close-race', chatId: 'oc_chat',
      target: { mode: 'plain', chatId: 'oc_chat' }, text: 'answer', clientRequestId: 'close-race',
      gateway,
      assertCurrent: () => { if (!current) throw new Error('closed'); },
      effectHooks: { beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered },
    });
    await statusStarted;
    current = false;
    releaseStatus();
    await expect(pending).rejects.toMatchObject({ code: 'session_not_current' });
    expect(sendCalls).toBe(0);
    expect(providerRequestNotDelivered).toHaveBeenCalledTimes(1);
  });

  it('keeps a real upstream 503 after /send uncertain instead of clearing the attempt', async () => {
    let sendCalls = 0;
    const bridge = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/botmux/im-user-bridge/status')) {
        res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true,
          user: { id: 'u_owner', name: 'Owner' }, capabilities: ['status', 'send'] }));
        return;
      }
      if (req.url?.endsWith('/send')) {
        sendCalls += 1;
        res.writeHead(503);
        res.end(JSON.stringify({ ok: false, code: 'upstream_unavailable', message: 'unavailable' }));
        return;
      }
      res.writeHead(404); res.end();
    });
    servers.push(bridge);
    const port = await listen(bridge);
    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: (): PluginLoopbackTargetResult => ({ ok: true, host: '127.0.0.1', port,
        token: 'fixture_token', pid: 1001, processStart: 'st' }),
    });
    const effectHooks = { beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn() };
    await expect(sendSubstituteOwnerFinal({
      bot: { plugins: ['bridge-a'], substituteMode: { replyAsOwner: true } },
      global: { plugins: [] }, sessionId: 'sess-upstream-503', chatId: 'oc_chat',
      target: { mode: 'plain', chatId: 'oc_chat' }, text: 'answer', clientRequestId: 'upstream-503',
      gateway, effectHooks,
    })).rejects.toMatchObject({ name: 'SubstituteOwnerSendError' });
    expect(sendCalls).toBe(1);
    expect(effectHooks.providerRequestStarted).toHaveBeenCalledTimes(1);
    expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
  });

  it('does not enter /send when the authority fence itself crosses the send deadline', async () => {
    let now = 0;
    let sendCalls = 0;
    const bridge = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/botmux/im-user-bridge/status')) {
        res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true,
          user: { id: 'u_owner', name: 'Owner' }, capabilities: ['status', 'send'] }));
        return;
      }
      if (req.url?.endsWith('/send')) {
        sendCalls += 1;
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: 'om_after_deadline' }));
        return;
      }
      res.writeHead(404); res.end();
    });
    servers.push(bridge);
    const port = await listen(bridge);
    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: (): PluginLoopbackTargetResult => ({ ok: true, host: '127.0.0.1', port,
        token: 'fixture_token', pid: 1001, processStart: 'st' }),
      now: () => now,
      sendTimeoutMs: 100,
    });
    const effectHooks = {
      beforeProviderEffect: vi.fn(),
      providerRequestStarted: vi.fn(() => { now = 150; }),
      providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      bot: { plugins: ['bridge-a'], substituteMode: { replyAsOwner: true } },
      global: { plugins: [] }, sessionId: 'sess-deadline-fence', chatId: 'oc_chat',
      target: { mode: 'plain', chatId: 'oc_chat' }, text: 'answer', clientRequestId: 'deadline-fence',
      gateway, effectHooks,
    })).rejects.toMatchObject({ code: 'plugin_im_user_bridge_timeout' });
    expect(sendCalls).toBe(0);
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledTimes(1);
  });

  it('forwards an oversized reply.md through the real owner attachment path without a 413', async () => {
    const requests: any[] = [];
    const bridge = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/botmux/im-user-bridge/status')) {
        res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true,
          user: { id: 'u_owner', name: 'Owner' }, capabilities: ['status', 'send'],
          features: { file: true, maxFileBytes: 200_000, maxAttachments: 1 } }));
        return;
      }
      if (req.url?.endsWith('/send')) {
        for await (const chunk of req) requests.push(chunk);
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: 'om_owner_file' }));
        return;
      }
      res.writeHead(404); res.end();
    });
    servers.push(bridge);
    const port = await listen(bridge);
    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: (): PluginLoopbackTargetResult => ({ ok: true, host: '127.0.0.1', port,
        token: 'fixture_token', pid: 1001, processStart: 'st' }),
    });
    const bytes = Buffer.alloc(140_000, 120);
    await expect(sendSubstituteOwnerFinal({
      bot: { plugins: ['bridge-a'], substituteMode: { replyAsOwner: true } },
      global: { plugins: [] }, sessionId: 'sess-owner-file', chatId: 'oc_chat',
      target: { mode: 'plain', chatId: 'oc_chat' }, text: 'reply.md', clientRequestId: 'owner-file',
      attachments: [{ kind: 'file', name: 'reply.md', mimeType: 'text/markdown',
        dataBase64: bytes.toString('base64'), size: bytes.length }],
      gateway,
    })).resolves.toEqual({ messageId: 'om_owner_file', pluginId: 'bridge-a' });
    const body = JSON.parse(Buffer.concat(requests).toString('utf8'));
    expect(body.text).toBe('reply.md');
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0]).toMatchObject({ kind: 'file', name: 'reply.md', size: 140_000 });
    expect(Buffer.from(body.attachments[0].dataBase64, 'base64').equals(bytes)).toBe(true);
  });

  it('runs a full mock loopback bridge closed loop: authoritative target resolution, anchor enrichment, anti-tampering, and non-sensitive audit logging', async () => {
    const bridgeToken = 'mock_bridge_loopback_token_0123456789abcdef';
    const sentPayloads: Array<{ headers: Record<string, string | string[] | undefined>; body: any }> = [];

    const mockBridgeServer = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${bridgeToken}` || req.headers['x-botmux-plugin-id'] !== 'bridge-a') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'invalid_token', message: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/botmux/im-user-bridge/status')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          platform: 'lark',
          ready: true,
          authenticated: true,
          user: { id: 'u_alice', name: 'Alice' },
          capabilities: ['status', 'send'],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/botmux/im-user-bridge/send') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        sentPayloads.push({ headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          platform: 'lark',
          messageId: `om_sent_${sentPayloads.length}`,
          openMessageId: `om_sent_${sentPayloads.length}`,
          senderName: 'Alice',
          sentAt: 1795981234567,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(mockBridgeServer);
    const bridgePort = await listen(mockBridgeServer);

    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: { 'bridge-a': makeBridgeRecord('bridge-a') },
    };
    const gateway = createImUserBridgeGateway({
      readRegistry: () => registry,
      resolveTarget: (id): PluginLoopbackTargetResult => (
        id === 'bridge-a'
          ? { ok: true, host: '127.0.0.1', port: bridgePort, token: bridgeToken, pid: 1001, processStart: 'st' }
          : { ok: false, status: 503, error: 'plugin_service_unavailable' }
      ),
    });

    const auditLogs: string[] = [];
    const fetchAnchor = vi.fn(async () => ({
      createTimeMs: 1795980000000,
      senderName: 'TopicStarter',
      textSnippet: 'Original topic question',
    }));

    const session = makeSession({
      sessionId: 'sess-e2e-1',
      larkAppId: 'cli_bot_1',
      chatId: 'oc_authoritative_chat',
      rootMessageId: 'om_authoritative_root',
      scope: 'thread',
      chatType: 'group',
    });

    const deps: ImUserBridgeApiDeps = {
      gateway,
      findSessionRecord: sid => (sid === session.sessionId ? session : undefined),
      resolveEnabledPluginIds: () => ['bridge-a'],
      resolveBotInfo: () => ({
        appId: 'cli_bot_1',
        botName: 'CoderBot',
        botOpenId: 'ou_bot_authoritative',
        mentionMode: 'always',
      }),
      resolveChatMode: async () => 'topic',
      fetchMessageDetail: async (_appId, messageId) => {
        if (messageId === 'om_reply_target') {
          return {
            items: [{
              message_id: 'om_reply_target',
              chat_id: 'oc_authoritative_chat',
              root_id: 'om_authoritative_root',
              thread_id: 'omt_authoritative_root',
            }],
          };
        }
        if (messageId === 'om_authoritative_root') {
          return {
            items: [{
              message_id: 'om_authoritative_root',
              chat_id: 'oc_authoritative_chat',
              thread_id: 'omt_authoritative_root',
            }],
          };
        }
        return { items: [] };
      },
      fetchRootMessageAnchor: fetchAnchor,
      log: {
        info: msg => auditLogs.push(msg),
        warn: msg => auditLogs.push(msg),
        error: msg => auditLogs.push(msg),
      },
    };

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/im-user-bridge/status') {
        await handleImUserBridgeStatusRequest(req, res, url, deps);
        return;
      }
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), deps);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    // 1. Status reflects ready bridge and topic session context (requireMention: false, canSend: true).
    const statusRes = await httpJson(ipcPort, {
      method: 'GET',
      path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-e2e-1',
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.json).toMatchObject({
      ok: true,
      available: true,
      sessionContext: {
        supported: true,
        platform: 'lark',
        scope: 'thread',
        chatType: 'group',
        chatMode: 'topic',
        requireMention: false,
        botName: 'CoderBot',
        canSend: true,
      },
    });
    expect(statusRes.json.bridges[0]).toMatchObject({
      pluginId: 'bridge-a',
      ready: true,
      authenticated: true,
      user: { id: 'u_alice', name: 'Alice' },
    });

    // 2. Anti-tampering: client attempting to override chatId/scope/rootMessageId/appId is rejected with 400.
    for (const tampered of [
      { text: 'hi', chatId: 'oc_attacker_chat' },
      { text: 'hi', scope: 'chat' },
      { text: 'hi', rootMessageId: 'om_attacker_root' },
      { text: 'hi', appId: 'cli_other' },
      { text: 'hi', platform: 'slack' },
    ]) {
      const bad = await httpJson(ipcPort, {
        method: 'POST',
        path: '/api/sessions/sess-e2e-1/send-as-user',
        body: tampered,
      });
      expect(bad.status).toBe(400);
      expect(bad.json.code).toBe('forbidden_target_override');
    }
    expect(sentPayloads).toHaveLength(0);

    // 3. Empty and oversized text rejected.
    const emptyRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-e2e-1/send-as-user',
      body: { text: '   \n\t  ' },
    });
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.json.code).toBe('empty_text');

    const longRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-e2e-1/send-as-user',
      body: { text: 'a'.repeat(8001) },
    });
    expect(longRes.status).toBe(400);
    expect(longRes.json.code).toBe('text_too_long');

    // 4. Legitimate send succeeds with authoritative target + rootMessageAnchor + safe audit log.
    const secretContent = 'Top-secret user message text 987654';
    const okRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-e2e-1/send-as-user',
      body: {
        text: secretContent,
        mentionBot: true,
        replyToMessageId: 'om_reply_target',
        replyToAnchor: { createTimeMs: 1795980001000, senderName: 'Bob', textSnippet: 'Check this' },
        clientRequestId: 'req_e2e_1',
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.json).toEqual({
      ok: true,
      pluginId: 'bridge-a',
      platform: 'lark',
      messageId: 'om_sent_1',
      openMessageId: 'om_sent_1',
      senderName: 'Alice',
      sentAt: 1795981234567,
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].body).toEqual({
      platform: 'lark',
      sessionId: 'sess-e2e-1',
      chatId: 'oc_authoritative_chat',
      scope: 'thread',
      rootMessageId: 'om_authoritative_root',
      rootMessageAnchor: {
        createTimeMs: 1795980000000,
        senderName: 'TopicStarter',
        textSnippet: 'Original topic question',
      },
      replyToMessageId: 'om_reply_target',
      replyToAnchor: {
        createTimeMs: 1795980001000,
        senderName: 'Bob',
        textSnippet: 'Check this',
      },
      text: secretContent,
      mentionBot: {
        enabled: true,
        botName: 'CoderBot',
        botOpenId: 'ou_bot_authoritative',
        appId: 'cli_bot_1',
      },
      clientRequestId: 'req_e2e_1',
    });

    // Audit log records metadata only and NEVER leaks message text or bearer token.
    expect(auditLogs.length).toBe(1);
    expect(auditLogs[0]).toContain('action=send-as-user');
    expect(auditLogs[0]).toContain('sessionId=sess-e2e-1');
    expect(auditLogs[0]).toContain('messageId=om_sent_1');
    expect(auditLogs[0]).not.toContain(secretContent);
    expect(auditLogs[0]).not.toContain(bridgeToken);

    // 5. Anchor fetch failure degrades gracefully and still forwards rootMessageId.
    fetchAnchor.mockRejectedValueOnce(new Error('lark_timeout'));
    const fallbackRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-e2e-1/send-as-user',
      body: { text: 'Still works without anchor' },
    });
    expect(fallbackRes.status).toBe(200);
    expect(sentPayloads[1].body.rootMessageId).toBe('om_authoritative_root');
    expect(sentPayloads[1].body.rootMessageAnchor).toBeUndefined();
  });

  it('requires explicit bridgePluginId when multiple bridges are ready, and enforces admin + CSRF/Origin checks at the Dashboard HTTP layer', async () => {
    const startMockBridge = async (pluginId: string, token: string) => {
      const srv = createServer(async (req, res) => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'not_authenticated', message: `expired ${token}` }));
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            platform: 'lark',
            ready: true,
            authenticated: true,
            user: { id: `u_${pluginId}`, name: `User ${pluginId}` },
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: `om_from_${pluginId}` }));
      });
      servers.push(srv);
      return listen(srv);
    };

    const tokenA = 'token_bridge_a_0123456789abcdefghijklmnopqr';
    const tokenB = 'token_bridge_b_0123456789abcdefghijklmnopqr';
    const portA = await startMockBridge('bridge-a', tokenA);
    const portB = await startMockBridge('bridge-b', tokenB);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({
        schemaVersion: 1,
        plugins: {
          'bridge-a': makeBridgeRecord('bridge-a'),
          'bridge-b': makeBridgeRecord('bridge-b'),
        },
      }),
      resolveTarget: id => (
        id === 'bridge-a'
          ? { ok: true, host: '127.0.0.1', port: portA, token: tokenA, pid: 1, processStart: 'a' }
          : { ok: true, host: '127.0.0.1', port: portB, token: tokenB, pid: 2, processStart: 'b' }
      ),
    });

    const session = makeSession({ sessionId: 'sess-multi', scope: 'chat', chatId: 'oc_multi' });
    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), {
          gateway,
          findSessionRecord: sid => (sid === session.sessionId ? session : undefined),
          resolveEnabledPluginIds: () => ['bridge-a', 'bridge-b'],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'MultiBot', mentionMode: 'always' }),
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    const csrfTokens = new ControlCsrfTokens();
    const validCsrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);
    let activeIdentity: DashboardRequestIdentity | null = WORKBENCH_IDENTITY;

    const dashServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const handled = await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: activeIdentity,
        csrfTokens,
        ownerOf: sid => (sid === 'sess-multi' ? 'cli_demo_app' : undefined),
        proxyToDaemon: async (_appId, path, init) => {
          const resp = await httpJson(ipcPort, {
            method: String(init.method ?? 'GET'),
            path,
            body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
          });
          return new Response(JSON.stringify(resp.json), {
            status: resp.status,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(dashServer);
    const dashPort = await listen(dashServer);

    // Non-admin H5 identity denied on both status and send-as-user.
    const h5Status = await httpJson(dashPort, { method: 'GET', path: '/api/im-user-bridge/status' });
    expect(h5Status.status).toBe(403);
    const h5Send = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/sessions/sess-multi/send-as-user',
      headers: { host: `127.0.0.1:${dashPort}`, origin: `http://127.0.0.1:${dashPort}`, [CONTROL_CSRF_HEADER]: validCsrf },
      body: { text: 'hello' },
    });
    expect(h5Send.status).toBe(403);
    expect(h5Send.json.code).toBe('admin_required');

    // Switch to admin identity: foreign Origin on GET status & non-GET status method rejected; missing CSRF/foreign Origin on POST rejected.
    activeIdentity = ADMIN_IDENTITY;
    const foreignStatus = await httpJson(dashPort, {
      method: 'GET',
      path: '/api/im-user-bridge/status',
      headers: { host: `127.0.0.1:${dashPort}`, origin: 'https://evil.example' },
    });
    expect(foreignStatus.status).toBe(403);
    expect(foreignStatus.json.code).toBe('control_origin_forbidden');

    const postStatus = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/im-user-bridge/status',
      headers: { host: `127.0.0.1:${dashPort}` },
    });
    expect(postStatus.status).toBe(405);

    const noCsrf = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/sessions/sess-multi/send-as-user',
      headers: { host: `127.0.0.1:${dashPort}`, origin: `http://127.0.0.1:${dashPort}` },
      body: { text: 'hello' },
    });
    expect(noCsrf.status).toBe(403);

    const foreignOrigin = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/sessions/sess-multi/send-as-user',
      headers: {
        host: `127.0.0.1:${dashPort}`,
        origin: 'https://evil.example',
        [CONTROL_CSRF_HEADER]: validCsrf,
      },
      body: { text: 'hello' },
    });
    expect(foreignOrigin.status).toBe(403);

    const adminHeaders = {
      host: `127.0.0.1:${dashPort}`,
      origin: `http://127.0.0.1:${dashPort}`,
      'sec-fetch-site': 'same-origin',
      [CONTROL_CSRF_HEADER]: validCsrf,
    };

    // Ambiguous when 2 bridges are ready and bridgePluginId omitted.
    const ambiguous = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/sessions/sess-multi/send-as-user',
      headers: adminHeaders,
      body: { text: 'which bridge?' },
    });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.json.code).toBe('ambiguous_bridge_plugin');
    expect(ambiguous.json.candidates).toEqual(['bridge-a', 'bridge-b']);

    // Explicit bridgePluginId routes cleanly to bridge-b.
    const explicit = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/sessions/sess-multi/send-as-user',
      headers: adminHeaders,
      body: { text: 'via b', bridgePluginId: 'bridge-b' },
    });
    expect(explicit.status).toBe(200);
    expect(explicit.json.pluginId).toBe('bridge-b');
    expect(explicit.json.messageId).toBe('om_from_bridge-b');
  });

  it('remaps upstream plugin 401 to 503 and redacts any leaked token in plugin error response', async () => {
    const leakedToken = 'sensitive_upstream_token_0123456789abcdefgh';
    const errServer = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        code: 'user_session_expired',
        message: `expired credential ${leakedToken} Bearer OtherSecretToken999`,
      }));
    });
    servers.push(errServer);
    const errPort = await listen(errServer);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-err': makeBridgeRecord('bridge-err') } }),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: errPort,
        token: leakedToken,
        pid: 1,
        processStart: 's',
      }),
    });

    const outcome = await gateway.send(
      'lark',
      {
        platform: 'lark',
        sessionId: 'sess-1',
        chatId: 'oc_1',
        scope: 'chat',
        text: 'hello',
      },
      { enabledPluginIds: ['bridge-err'], bridgePluginId: 'bridge-err' },
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(503);
      expect(outcome.code).toBe('user_session_expired');
      expect(outcome.message).not.toContain(leakedToken);
      expect(outcome.message).not.toContain('OtherSecretToken999');
    }
  });

  it('enforces authoritative omt_ thread_id session binding on replyToMessageId (rejects quote-only, cross-thread, null root thread_id, cross-chat; allows thread-only & root)', async () => {
    const bridgeToken = 'reply_bind_bridge_token_0123456789abcdefghij';
    const sentPayloads: any[] = [];
    const bridgeServer = createServer(async (req, res) => {
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        sentPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: `om_ok_${sentPayloads.length}` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true }));
    });
    servers.push(bridgeServer);
    const bridgePort = await listen(bridgeServer);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: bridgePort,
        token: bridgeToken,
        pid: 1,
        processStart: 's',
      }),
    });

    const threadSession = makeSession({
      sessionId: 'sess-thread-bind',
      chatId: 'oc_chat_1',
      rootMessageId: 'om_root_1',
      scope: 'thread',
    });
    const chatSession = makeSession({
      sessionId: 'sess-chat-bind',
      chatId: 'oc_chat_2',
      rootMessageId: 'om_chat_seed',
      scope: 'chat',
    });

    const messageTable: Record<string, any> = {
      // Thread-only reply (e.g. after root withdrawal): carries omt_1 without root_id -> MUST ALLOW.
      om_thread_only: { message_id: 'om_thread_only', chat_id: 'oc_chat_1', thread_id: 'omt_1' },
      // Quote-only bubble in regular chat: carries root_id matching om_root_1, NO thread_id -> MUST REJECT.
      om_quote_only: { message_id: 'om_quote_only', chat_id: 'oc_chat_1', root_id: 'om_root_1' },
      // Cross-thread reply: carries a different omt_ thread_id (even if root_id were set) -> MUST REJECT.
      om_cross_thread: { message_id: 'om_cross_thread', chat_id: 'oc_chat_1', root_id: 'om_root_1', thread_id: 'omt_other' },
      // Root message itself (may not have thread_id yet on brand-new topic) -> MUST ALLOW.
      om_root_1: { message_id: 'om_root_1', chat_id: 'oc_chat_1' },
      om_other_chat: { message_id: 'om_other_chat', chat_id: 'oc_foreign_chat', thread_id: 'omt_1' },
      om_top_level_outside_thread: { message_id: 'om_top_level_outside_thread', chat_id: 'oc_chat_1' },
      om_deleted: { message_id: 'om_deleted', chat_id: 'oc_chat_1', thread_id: 'omt_1', deleted: true },
      om_same_chat_2: { message_id: 'om_same_chat_2', chat_id: 'oc_chat_2' },
    };

    let resolvedRootThreadId: string | null = 'omt_1';

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        const sid = decodeURIComponent(m[1]);
        await handleSendAsUserRequest(req, res, sid, {
          gateway,
          findSessionRecord: id => (id === threadSession.sessionId ? threadSession : id === chatSession.sessionId ? chatSession : undefined),
          resolveEnabledPluginIds: () => ['bridge-a'],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'BindBot', mentionMode: 'always' }),
          fetchRootMessageAnchor: async () => undefined,
          fetchMessageDetail: async (_appId, messageId) => {
            if (messageId === 'om_lookup_error') throw new Error('lark_timeout');
            const item = messageTable[messageId];
            return { items: item ? [item] : [] };
          },
          fetchMessageThreadId: async (_appId, rootId) => (
            rootId === 'om_root_1' ? resolvedRootThreadId : null
          ),
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    // Rejected cases (fail closed with 400 reply_target_not_in_session, zero plugin sends).
    for (const badId of [
      'om_quote_only',
      'om_cross_thread',
      'om_other_chat',
      'om_top_level_outside_thread',
      'om_deleted',
      'om_nonexistent',
      'om_lookup_error',
      'not_om_prefix',
    ]) {
      const rejected = await httpJson(ipcPort, {
        method: 'POST',
        path: '/api/sessions/sess-thread-bind/send-as-user',
        body: { text: 'bad reply', replyToMessageId: badId, bridgePluginId: 'bridge-a' },
      });
      expect(rejected.status, `expected 400 for replyToMessageId=${badId}`).toBe(400);
      expect(rejected.json.code).toBe('reply_target_not_in_session');
    }
    expect(sentPayloads).toHaveLength(0);

    // Fail-closed when session root's omt_ thread_id resolves to null.
    resolvedRootThreadId = null;
    const nullRootThread = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-thread-bind/send-as-user',
      body: { text: 'root thread unresolved', replyToMessageId: 'om_thread_only', bridgePluginId: 'bridge-a' },
    });
    expect(nullRootThread.status).toBe(400);
    expect(nullRootThread.json.code).toBe('reply_target_not_in_session');
    expect(sentPayloads).toHaveLength(0);

    // Allowed: thread-only reply (no root_id, matching omt_1 thread_id).
    resolvedRootThreadId = 'omt_1';
    const okThreadOnly = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-thread-bind/send-as-user',
      body: { text: 'thread only reply', replyToMessageId: 'om_thread_only', bridgePluginId: 'bridge-a' },
    });
    expect(okThreadOnly.status).toBe(200);

    // Allowed: replying directly to the thread's own root message.
    const okThreadRoot = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-thread-bind/send-as-user',
      body: { text: 'reply to root', replyToMessageId: 'om_root_1', bridgePluginId: 'bridge-a' },
    });
    expect(okThreadRoot.status).toBe(200);

    // Allowed: chat-scope session replying to a message in the same chat; cross-chat rejected.
    const okChatReply = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-chat-bind/send-as-user',
      body: { text: 'same chat', replyToMessageId: 'om_same_chat_2', bridgePluginId: 'bridge-a' },
    });
    expect(okChatReply.status).toBe(200);

    const badChatReply = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-chat-bind/send-as-user',
      body: { text: 'other chat', replyToMessageId: 'om_thread_only', bridgePluginId: 'bridge-a' },
    });
    expect(badChatReply.status).toBe(400);
    expect(badChatReply.json.code).toBe('reply_target_not_in_session');
    expect(sentPayloads).toHaveLength(3);
  });

  it('aborts proxyToDaemon immediately on browser disconnect for both send-as-user and status at the Dashboard edge', async () => {
    const csrfTokens = new ControlCsrfTokens();
    const validCsrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);

    let activeSignal: AbortSignal | undefined;
    let proxyStarted!: () => void;
    let proxyStartedPromise = new Promise<void>(resolve => { proxyStarted = resolve; });
    let proxyAborted!: () => void;
    let proxyAbortedPromise = new Promise<void>(resolve => { proxyAborted = resolve; });

    const resetBarriers = () => {
      activeSignal = undefined;
      proxyStartedPromise = new Promise<void>(resolve => { proxyStarted = resolve; });
      proxyAbortedPromise = new Promise<void>(resolve => { proxyAborted = resolve; });
    };

    const dashServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: () => 'cli_demo_app',
        proxyToDaemon: (_appId, _path, init) => {
          const signal = init.signal ?? undefined;
          activeSignal = signal;
          proxyStarted();
          return new Promise<Response>((_resolve, reject) => {
            if (signal?.aborted) {
              proxyAborted();
              reject(new DOMException('aborted', 'AbortError'));
              return;
            }
            signal?.addEventListener('abort', () => {
              proxyAborted();
              reject(new DOMException('aborted', 'AbortError'));
            }, { once: true });
          });
        },
      });
    });
    servers.push(dashServer);
    const dashPort = await listen(dashServer);

    // 1. POST /api/sessions/:id/send-as-user disconnect must abort well before the 20s timeout.
    const payload = JSON.stringify({ text: 'abort me on disconnect', bridgePluginId: 'bridge-a' });
    const sendReq = httpRequest({
      host: '127.0.0.1',
      port: dashPort,
      method: 'POST',
      path: '/api/sessions/sess-disconnect/send-as-user',
      headers: {
        host: `127.0.0.1:${dashPort}`,
        origin: `http://127.0.0.1:${dashPort}`,
        'sec-fetch-site': 'same-origin',
        [CONTROL_CSRF_HEADER]: validCsrf,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
      agent: false,
    });
    sendReq.on('error', () => { /* expected ECONNRESET on client destroy */ });
    sendReq.end(payload);

    await awaitWithin(proxyStartedPromise, 1_500, 'send-as-user proxy start');
    expect(activeSignal).toBeDefined();
    expect(activeSignal?.aborted).toBe(false);

    sendReq.destroy();
    await awaitWithin(proxyAbortedPromise, 1_500, 'send-as-user abort on browser disconnect');
    expect(activeSignal?.aborted).toBe(true);

    // 2. GET /api/im-user-bridge/status?sessionId=... disconnect must abort well before the 8s timeout.
    resetBarriers();
    const statusReq = httpRequest({
      host: '127.0.0.1',
      port: dashPort,
      method: 'GET',
      path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-disconnect',
      headers: {
        host: `127.0.0.1:${dashPort}`,
        origin: `http://127.0.0.1:${dashPort}`,
        'sec-fetch-site': 'same-origin',
      },
      agent: false,
    });
    statusReq.on('error', () => { /* expected ECONNRESET on client destroy */ });
    statusReq.end();

    await awaitWithin(proxyStartedPromise, 1_500, 'status proxy start');
    expect(activeSignal).toBeDefined();
    expect(activeSignal?.aborted).toBe(false);

    statusReq.destroy();
    await awaitWithin(proxyAbortedPromise, 1_500, 'status abort on browser disconnect');
    expect(activeSignal?.aborted).toBe(true);
  });

  it('classifies parent-deadline expiry during replyToMessageId verification as 504 even before parentSignal.aborted fires', async () => {
    const session = makeSession({
      sessionId: 'sess-race',
      chatId: 'oc_race',
      rootMessageId: 'om_race_root',
      scope: 'thread',
    });

    let fakeNow = 10_000;
    let mode: 'throw_at_deadline' | 'exhaust_before_root_thread' = 'throw_at_deadline';

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), {
          findSessionRecord: id => (id === session.sessionId ? session : undefined),
          resolveEnabledPluginIds: () => [],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'RaceBot', mentionMode: 'always' }),
          sendDeadlineMs: 5_000,
          now: () => fakeNow,
          fetchMessageDetail: async () => {
            // Advance logical clock right onto parentDeadlineAt while real 5s timer has NOT fired yet.
            fakeNow += 5_000;
            if (mode === 'throw_at_deadline') {
              throw new Error('sub_timeout');
            }
            return {
              items: [{ message_id: 'om_in_thread', chat_id: 'oc_race', thread_id: 'omt_race' }],
            };
          },
          fetchMessageThreadId: async () => 'omt_race',
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    // 1. Sub-call rejects in catch right as parentDeadlineAt is reached (before parentSignal.aborted flips).
    mode = 'throw_at_deadline';
    const catchRace = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-race/send-as-user',
      body: { text: 'race catch', replyToMessageId: 'om_in_thread' },
    });
    expect(catchRace.status).toBe(504);
    expect(catchRace.json.code).toBe('plugin_im_user_bridge_timeout');

    // 2. Detail succeeds right at parentDeadlineAt so rootResolveBudgetMs <= 0 (before parentSignal.aborted flips).
    mode = 'exhaust_before_root_thread';
    const budgetExhaustedRace = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-race/send-as-user',
      body: { text: 'race budget', replyToMessageId: 'om_in_thread' },
    });
    expect(budgetExhaustedRace.status).toBe(504);
    expect(budgetExhaustedRace.json.code).toBe('plugin_im_user_bridge_timeout');
  });

  it('enforces end-to-end send deadline: skips anchor when tight, stops before send on expiry, and refuses late send responses', async () => {
    const bridgeToken = 'deadline_bridge_token_0123456789abcdefghijk';
    let pluginSendHits = 0;
    // Segment 3 barrier: hold the plugin POST open until the caller's deadline
    // aborts the loopback fetch, so in-flight expiry is driven by the real abort
    // chain instead of a fixed 300ms-mock-delay vs 80ms-deadline ordering guess.
    let holdPluginResponseUntilAbort = false;

    const bridgeServer = createServer(async (req, res) => {
      if (req.method === 'POST') {
        pluginSendHits += 1;
        if (holdPluginResponseUntilAbort) {
          await new Promise<void>(resolve => {
            if (res.destroyed) {
              resolve();
              return;
            }
            res.on('close', () => resolve());
          });
          // The deadline already aborted the gateway request; the late 200 must
          // never be written to the closed socket.
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: `om_deadline_late_${pluginSendHits}` }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: `om_deadline_${pluginSendHits}` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true }));
    });
    servers.push(bridgeServer);
    const bridgePort = await listen(bridgeServer);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: bridgePort,
        token: bridgeToken,
        pid: 1,
        processStart: 's',
      }),
    });

    const session = makeSession({
      sessionId: 'sess-deadline',
      chatId: 'oc_deadline',
      rootMessageId: 'om_deadline_root',
      scope: 'thread',
    });

    const fetchAnchorMock = vi.fn(async () => ({
      createTimeMs: 1795980000000,
      senderName: 'Starter',
      textSnippet: 'Hello',
    }));
    // Segment 2 barrier: block the reply-target detail fetch until the
    // verification abort signal fires. The returned item is a complete,
    // session-matching target (including thread_id), so the deadline is the
    // only reason verification rejects.
    let detailHoldUntilAbort = false;
    let currentDeadlineMs = 1200;

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), {
          gateway,
          findSessionRecord: id => (id === session.sessionId ? session : undefined),
          resolveEnabledPluginIds: () => ['bridge-a'],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'DeadlineBot', mentionMode: 'always' }),
          fetchRootMessageAnchor: fetchAnchorMock,
          fetchMessageDetail: async (_appId, _messageId, options) => {
            if (detailHoldUntilAbort) {
              await waitForSignalAbort(options?.signal);
            }
            return {
              items: [{
                message_id: 'om_reply_slow',
                chat_id: 'oc_deadline',
                root_id: 'om_deadline_root',
                thread_id: 'omt_deadline_thread',
              }],
            };
          },
          sendDeadlineMs: currentDeadlineMs,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    // 1. Tight budget (<= 3000ms): skips decorative anchor enrichment and reserves budget for plugin send.
    currentDeadlineMs = 1200;
    detailHoldUntilAbort = false;
    holdPluginResponseUntilAbort = false;
    const tightRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-deadline/send-as-user',
      body: { text: 'tight budget ok', bridgePluginId: 'bridge-a' },
    });
    expect(tightRes.status).toBe(200);
    expect(fetchAnchorMock).not.toHaveBeenCalled();
    expect(pluginSendHits).toBe(1);

    // 2. Total deadline expires during pre-send check: returns 504 and NEVER invokes plugin send.
    //    The detail mock is released by the abort signal itself; there is no competing 220ms timer.
    currentDeadlineMs = 80;
    detailHoldUntilAbort = true;
    holdPluginResponseUntilAbort = false;
    const preExpiredRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-deadline/send-as-user',
      body: { text: 'expired before send', replyToMessageId: 'om_reply_slow', bridgePluginId: 'bridge-a' },
    });
    expect(preExpiredRes.status).toBe(504);
    expect(preExpiredRes.json.code).toBe('plugin_im_user_bridge_timeout');
    expect(pluginSendHits).toBe(1);

    // 3. Total deadline expires while plugin POST /send is in-flight: aborts & returns 504, never accepts late 200.
    currentDeadlineMs = 80;
    detailHoldUntilAbort = false;
    holdPluginResponseUntilAbort = true;
    const inflightExpiredRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-deadline/send-as-user',
      body: { text: 'expired during send', bridgePluginId: 'bridge-a' },
    });
    expect(inflightExpiredRes.status).toBe(504);
    expect(inflightExpiredRes.json.code).toBe('plugin_im_user_bridge_timeout');
    expect(inflightExpiredRes.json.ok).toBe(false);
    expect(pluginSendHits).toBe(2);
  });

  it('classifies a verification sub-deadline abort as 504 while the parent deadline predicate is still false', async () => {
    // Regression for #4309: verifyReplyTargetInSession arms its own sub-deadline
    // for the reply-target fetch. That sub-timer can fire a moment before the
    // outer deadline's wall-clock predicate flips (integer-ms clock rounding and
    // timer ordering under load). The abort is a deadline expiry by construction
    // and must surface as 504 plugin_im_user_bridge_timeout, never as the 400
    // reply_target_not_in_session classification from the catch block.
    //
    // The ordering is forced with a wide margin instead of relying on the ~1ms
    // natural inversion: the injected logical clock keeps parentDeadlineAt 5000
    // fake-ms ahead (and the real outer timer is 5000ms), while the handler
    // derives a 25ms verification budget that drives a real sub-deadline timer.
    const bridgeToken = 'sub_race_bridge_token_0123456789abcdefghijk';
    let pluginSendHits = 0;

    const bridgeServer = createServer((req, res) => {
      if (req.method === 'POST') {
        pluginSendHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: 'om_sub_race_sent' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true }));
    });
    servers.push(bridgeServer);
    const bridgePort = await listen(bridgeServer);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: bridgePort,
        token: bridgeToken,
        pid: 1,
        processStart: 's',
      }),
    });

    const session = makeSession({
      sessionId: 'sess-sub-deadline-race',
      chatId: 'oc_sub_deadline_race',
      rootMessageId: 'om_sub_race_root',
      scope: 'thread',
    });

    const clockStart = 2_000_000;
    const parentDeadlineMs = 5_000;
    const verifyBudgetMs = 25;
    let fakeNow = clockStart;

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), {
          gateway,
          findSessionRecord: id => {
            // Advance the logical clock to parentDeadlineAt - verifyBudgetMs so
            // the handler derives a short verify budget while parentDeadlineAt
            // stays verifyBudgetMs ahead on the injected clock.
            fakeNow = clockStart + parentDeadlineMs - verifyBudgetMs;
            return id === session.sessionId ? session : undefined;
          },
          resolveEnabledPluginIds: () => ['bridge-a'],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'SubRaceBot', mentionMode: 'always' }),
          sendDeadlineMs: parentDeadlineMs,
          now: () => fakeNow,
          fetchMessageDetail: async (_appId, _messageId, options) => {
            // Keep the detail fetch pending until the verification sub-signal
            // aborts; the abort chain, not the mock resolving, drives the result.
            await waitForSignalAbort(options?.signal);
            return {
              items: [{
                message_id: 'om_sub_race_reply',
                chat_id: 'oc_sub_deadline_race',
                root_id: 'om_sub_race_root',
                thread_id: 'omt_sub_race_thread',
              }],
            };
          },
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    const raceRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-sub-deadline-race/send-as-user',
      body: { text: 'sub deadline race', replyToMessageId: 'om_sub_race_reply', bridgePluginId: 'bridge-a' },
    });
    expect(raceRes.status).toBe(504);
    expect(raceRes.json.code).toBe('plugin_im_user_bridge_timeout');
    expect(pluginSendHits).toBe(0);
  });

  it('classifies an exhausted root-thread resolve budget as 504 when the verify sub-budget expires before the parent deadline', async () => {
    // Review R2 for #4705: after the reply detail returns a valid in-session
    // target, the thread-scope root thread-id lookup passes through a budget
    // gate (`rootResolveBudgetMs <= 0`). When the verify sub-budget (2500ms)
    // is the binding cap while the parent deadline (5000ms here, 18s in
    // production) is still alive, the old ternary returned not_in_session and
    // the handler answered 400. A exhausted verify window is a deadline
    // expiry by construction, so it must be 504; the root lookup and the plugin
    // send must never start. Genuine target mismatches still use the explicit
    // not_in_session returns and stay 400.
    const bridgeToken = 'root_budget_bridge_token_0123456789abcdefghijk';
    let pluginSendHits = 0;
    const fetchThreadIdMock = vi.fn(async () => 'omt_should_not_be_called');

    const bridgeServer = createServer((req, res) => {
      if (req.method === 'POST') {
        pluginSendHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: 'om_root_budget_sent' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, platform: 'lark', ready: true, authenticated: true }));
    });
    servers.push(bridgeServer);
    const bridgePort = await listen(bridgeServer);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-a': makeBridgeRecord('bridge-a') } }),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: bridgePort,
        token: bridgeToken,
        pid: 1,
        processStart: 's',
      }),
    });

    const session = makeSession({
      sessionId: 'sess-root-budget',
      chatId: 'oc_root_budget',
      rootMessageId: 'om_root_budget_root',
      scope: 'thread',
    });
    const replyMessageId = 'om_root_budget_reply';

    const clockStart = 3_000_000;
    const parentDeadlineMs = 5_000;
    const verifyBudgetMs = 2_500;
    let fakeNow = clockStart;

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), {
          gateway,
          findSessionRecord: id => (id === session.sessionId ? session : undefined),
          resolveEnabledPluginIds: () => ['bridge-a'],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'RootBudgetBot', mentionMode: 'always' }),
          sendDeadlineMs: parentDeadlineMs,
          now: () => fakeNow,
          fetchMessageDetail: async () => {
            // The detail return consumes the whole 2500ms verify budget on the
            // injected clock while the 5000ms parent deadline stays 2500ms
            // ahead; the real sub/parent timers do not fire during this fast
            // mock sequence and are cleared by the handler/verify finallys.
            fakeNow = clockStart + verifyBudgetMs;
            return {
              items: [{
                message_id: replyMessageId,
                chat_id: 'oc_root_budget',
                root_id: 'om_root_budget_root',
                thread_id: 'omt_root_budget_thread',
              }],
            };
          },
          fetchMessageThreadId: fetchThreadIdMock,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    const rootBudgetRes = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-root-budget/send-as-user',
      body: { text: 'root budget exhausted', replyToMessageId: replyMessageId, bridgePluginId: 'bridge-a' },
    });
    expect(rootBudgetRes.status).toBe(504);
    expect(rootBudgetRes.json.code).toBe('plugin_im_user_bridge_timeout');
    expect(fetchThreadIdMock).not.toHaveBeenCalled();
    expect(pluginSendHits).toBe(0);
  });

  it('returns 504 daemon_timeout instead of hanging when daemon proxy times out (including stalled response body and post-abort resolution) across status, members, send-as-user, and react-as-user', async () => {
    const csrfTokens = new ControlCsrfTokens();
    const validCsrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);

    let mode: 'stalled_body' | 'late_resolve_after_abort' | 'oversized_stream' = 'stalled_body';
    let cancelledStreams = 0;
    let cancelledLateBodies = 0;

    const dashServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const handled = await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: () => 'cli_demo_app',
        proxyTimeoutMs: 60,
        maxProxyResponseBytes: 256,
        proxyToDaemon: async (_appId, _path, init) => {
          if (mode === 'stalled_body') {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"partial":'));
                // Never closes — simulates daemon stalling after sending headers.
              },
              cancel() {
                cancelledStreams += 1;
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (mode === 'late_resolve_after_abort') {
            // Deliberately ignores init.signal until after abort fires, then resolves
            // with a Response — reproduces the old silent `return true` connection hang.
            await waitForSignalAbort(init.signal ?? undefined);
            const lateBody = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"ok":true}'));
                // Never closes: the late response must still be cancelled after abort.
              },
              cancel() {
                cancelledLateBodies += 1;
              },
            });
            return new Response(lateBody, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const oversized = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('x'.repeat(512)));
              controller.close();
            },
            cancel() {
              cancelledStreams += 1;
            },
          });
          return new Response(oversized, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(dashServer);
    const dashPort = await listen(dashServer);

    const adminHeaders = {
      host: `127.0.0.1:${dashPort}`,
      origin: `http://127.0.0.1:${dashPort}`,
      'sec-fetch-site': 'same-origin',
      [CONTROL_CSRF_HEADER]: validCsrf,
    };

    const routes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-1' },
      { method: 'POST', path: '/api/im-user-bridge/members', body: { sessionId: 'sess-1' } },
      { method: 'POST', path: '/api/sessions/sess-1/send-as-user', body: { text: 'hello' } },
      { method: 'POST', path: '/api/sessions/sess-1/react-as-user', body: { messageId: 'om_1', emojiType: 'THUMBSUP' } },
    ];

    // 1. Headers sent, body stalls -> all 4 proxy routes return 504 daemon_timeout and cancel stream.
    mode = 'stalled_body';
    for (const route of routes) {
      const beforeCancelled = cancelledStreams;
      const resp = await awaitWithin(
        httpJson(dashPort, { ...route, headers: adminHeaders }),
        1_500,
        `stalled body timeout on ${route.path}`,
      );
      expect(resp.status, route.path).toBe(504);
      expect(resp.json, route.path).toMatchObject({ ok: false, error: 'daemon_timeout', code: 'daemon_timeout' });
      expect(cancelledStreams, route.path).toBeGreaterThan(beforeCancelled);
    }

    // 2. proxyToDaemon resolves after timeout abort -> must still write 504, never hang silently.
    mode = 'late_resolve_after_abort';
    for (const route of routes) {
      const resp = await awaitWithin(
        httpJson(dashPort, { ...route, headers: adminHeaders }),
        1_500,
        `late resolve after abort on ${route.path}`,
      );
      expect(resp.status, route.path).toBe(504);
      expect(resp.json, route.path).toMatchObject({ ok: false, error: 'daemon_timeout', code: 'daemon_timeout' });
    }
    expect(cancelledLateBodies).toBeGreaterThanOrEqual(routes.length);

    // 3. Oversized daemon proxy response body fails closed with 502 daemon_response_too_large.
    mode = 'oversized_stream';
    const oversizedResp = await awaitWithin(
      httpJson(dashPort, {
        method: 'GET',
        path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-1',
        headers: adminHeaders,
      }),
      1_500,
      'oversized daemon response',
    );
    expect(oversizedResp.status).toBe(502);
    expect(oversizedResp.json).toMatchObject({
      ok: false,
      code: 'daemon_response_too_large',
      error: 'daemon_response_too_large',
    });
  });

  it('does not write any error response when the client disconnects during proxy forwarding', async () => {
    const fakeRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead: vi.fn(),
      end: vi.fn(),
    });

    let capturedSignal: AbortSignal | undefined;
    let proxyStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => { proxyStarted = resolve; });

    const forwarding = forwardDaemonProxyResponse({
      res: fakeRes as unknown as ServerResponse,
      owner: 'cli_demo_app',
      path: '/api/im-user-bridge/status?sessionId=sess-1',
      init: { method: 'GET' },
      timeoutMs: 5_000,
      timeoutReason: 'daemon_status_timeout',
      timeoutMessage: '查询桥接状态失败',
      unreachableMessage: '查询桥接状态失败',
      proxyToDaemon: (_owner, _path, init) => {
        capturedSignal = init.signal ?? undefined;
        proxyStarted();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('client_disconnected', 'AbortError'));
          }, { once: true });
        });
      },
    });

    await awaitWithin(startedPromise, 1_000, 'proxy start');
    expect(capturedSignal?.aborted).toBe(false);

    // Simulate client disconnect: close event fires while response has not ended.
    fakeRes.destroyed = true;
    fakeRes.emit('close');

    await awaitWithin(forwarding, 1_000, 'forwardDaemonProxyResponse after client disconnect');
    expect(capturedSignal?.aborted).toBe(true);
    expect(fakeRes.writeHead).not.toHaveBeenCalled();
    expect(fakeRes.end).not.toHaveBeenCalled();
    expect(fakeRes.listenerCount('close')).toBe(0);
  });

  it('aborts readBoundedJsonBodyWithSize immediately on AbortSignal and removes all stream listeners', async () => {
    // 1. Pre-aborted signal rejects immediately without attaching any listeners.
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('already_aborted', 'AbortError'));
    const untouchedStream = Object.assign(new PassThrough(), { headers: {} }) as unknown as IncomingMessage;
    await expect(readBoundedJsonBodyWithSize(untouchedStream, 1024, preAborted.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    for (const event of ['data', 'end', 'error', 'aborted', 'close']) {
      expect(untouchedStream.listenerCount(event), `pre-aborted listener ${event}`).toBe(0);
    }

    // 2. Mid-stream abort rejects immediately, pauses the stream, and detaches every listener.
    const controller = new AbortController();
    const slowStream = Object.assign(new PassThrough(), { headers: {} }) as unknown as IncomingMessage;
    const readPromise = readBoundedJsonBodyWithSize(slowStream, 1024, controller.signal);
    slowStream.write('{"text":"partial');
    expect(slowStream.listenerCount('data')).toBeGreaterThan(0);

    controller.abort(new DOMException('body_timeout', 'TimeoutError'));
    await expect(readPromise).rejects.toMatchObject({ name: 'TimeoutError', message: 'body_timeout' });

    for (const event of ['data', 'end', 'error', 'aborted', 'close']) {
      expect(slowStream.listenerCount(event), `post-abort listener ${event}`).toBe(0);
    }
    // Writing further chunks after abort must not throw or resurrect buffered state.
    slowStream.write(' trailing"}');
    slowStream.end();
  });

  it('aborts handleSendAsUserRequest on stalled request body and accounts for elapsed body-read time in the send deadline timer', async () => {
    const session = makeSession({
      sessionId: 'sess-slow-body',
      chatId: 'oc_slow_body',
      scope: 'chat',
    });
    const sendSpy = vi.fn(async () => ({
      ok: true as const,
      status: 200 as const,
      pluginId: 'bridge-a',
      result: { ok: true as const, platform: 'lark', messageId: 'om_never' },
    }));
    const gateway = {
      send: sendSpy,
      react: vi.fn(),
      probeStatus: vi.fn(),
      listCandidates: vi.fn(() => []),
    } as unknown as ReturnType<typeof createImUserBridgeGateway>;

    let findSessionHits = 0;
    let fakeNow = 50_000;
    let bodyReadAdvanceMs = 0;
    let useCustomReadBody = false;

    const ipcServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && m) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(m[1]), {
          gateway,
          findSessionRecord: id => {
            findSessionHits += 1;
            return id === session.sessionId ? session : undefined;
          },
          resolveEnabledPluginIds: () => ['bridge-a'],
          resolveBotInfo: () => ({ appId: 'cli_demo_app', botName: 'SlowBodyBot', mentionMode: 'always' }),
          sendDeadlineMs: 80,
          ...(useCustomReadBody
            ? {
                now: () => fakeNow,
                readBody: async () => {
                  fakeNow += bodyReadAdvanceMs;
                  return { text: 'delayed body', bridgePluginId: 'bridge-a' };
                },
              }
            : {}),
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(ipcServer);
    const ipcPort = await listen(ipcServer);

    // 1. Slow client sends partial body and stalls: handler times out with 504 and closes the keep-alive socket.
    useCustomReadBody = false;
    const stalledResp = await awaitWithin(
      sendKeepAliveRawRequest(
        ipcPort,
        '/api/sessions/sess-slow-body/send-as-user',
        {},
        '{"text":"stalled',
      ),
      1_500,
      'stalled body 504 timeout and keep-alive close',
    );
    expect(stalledResp.status).toBe(504);
    expect(stalledResp.headers.connection).toBe('close');
    expect(JSON.parse(stalledResp.body).code).toBe('plugin_im_user_bridge_timeout');
    expect(findSessionHits).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();
    await waitForServerConnections(ipcServer, 0);

    // 2. Body read consumes the entire sendDeadlineMs budget on the logical clock:
    //    post-body re-arming sees 0 remaining ms and immediately aborts with 504 (never giving a fresh full deadline).
    useCustomReadBody = true;
    bodyReadAdvanceMs = 80;
    const budgetConsumedResp = await httpJson(ipcPort, {
      method: 'POST',
      path: '/api/sessions/sess-slow-body/send-as-user',
      body: { text: 'ignored by custom readBody' },
    });
    expect(budgetConsumedResp.status).toBe(504);
    expect(budgetConsumedResp.json.code).toBe('plugin_im_user_bridge_timeout');
    expect(findSessionHits).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it.each(['stalled', 'chunked'] as const)('closes a %s members request on the daemon keep-alive socket', async mode => {
    const findSessionRecord = vi.fn(() => undefined);
    const server = createServer((req, res) => {
      if (mode === 'chunked') return handleImUserBridgeMembersRequest(req, res, { findSessionRecord });

      // Only advance the handler's deadline. The network and the outer
      // timeout run on real time, including when the handler fails to close.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const handling = handleImUserBridgeMembersRequest(req, res, { findSessionRecord });
        vi.advanceTimersByTime(13_000);
        return handling;
      } finally {
        vi.useRealTimers();
      }
    });
    servers.push(server);
    const port = await listen(server);
    const path = '/api/im-user-bridge/members';
    const limit = 32 * 1024;
    // Send exactly the limit, then one more byte, with no terminating chunk.
    const chunks = `${limit.toString(16)}\r\n${'a'.repeat(limit)}\r\n1\r\nb\r\n`;
    const response = await awaitWithin(
      mode === 'chunked'
        ? sendKeepAliveRawRequest(port, path, {}, chunks, 'chunked')
        : sendKeepAliveRawRequest(port, path, {}, '{"sessionId":"unfinished'),
      1_500,
      `members ${mode} body and keep-alive close`,
    );
    expect(response.status).toBe(mode === 'chunked' ? 413 : 504);
    expect(JSON.parse(response.body)).toMatchObject({
      ok: false,
      code: mode === 'chunked' ? 'body_too_large' : 'plugin_im_user_bridge_timeout',
    });
    expect(response.headers.connection).toBe('close');
    expect(response.socket.destroyed).toBe(true);
    await waitForServerConnections(server, 0);
    expect(findSessionRecord).not.toHaveBeenCalled();
  });

  it('bounds stalled Dashboard request-body reads and stops without responding after client disconnect', async () => {
    const csrfTokens = new ControlCsrfTokens();
    const validCsrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);
    const adminHeaders = {
      host: '',
      origin: '',
      'sec-fetch-site': 'same-origin',
      [CONTROL_CSRF_HEADER]: validCsrf,
    };
    let proxyHits = 0;

    const dashServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const handled = await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: () => 'cli_demo_app',
        proxyTimeoutMs: 60,
        proxyToDaemon: async () => {
          proxyHits += 1;
          return new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(dashServer);
    const dashPort = await listen(dashServer);
    adminHeaders.host = `127.0.0.1:${dashPort}`;
    adminHeaders.origin = `http://127.0.0.1:${dashPort}`;

    const stalledBodyResp = await awaitWithin(
      sendKeepAliveRawRequest(
        dashPort,
        '/api/im-user-bridge/members',
        adminHeaders,
        '{"sessionId":"sess-1"',
      ),
      1_500,
      'Dashboard request-body timeout and keep-alive close',
    );
    expect(stalledBodyResp.status).toBe(408);
    expect(stalledBodyResp.headers.connection).toBe('close');
    expect(JSON.parse(stalledBodyResp.body)).toMatchObject({ ok: false, code: 'request_timeout' });
    expect(proxyHits).toBe(0);
    await waitForServerConnections(dashServer, 0);

    const tooLargeBodyResp = await awaitWithin(
      sendKeepAliveRawRequest(
        dashPort,
        '/api/im-user-bridge/members',
        adminHeaders,
        '',
        1024 * 1024,
      ),
      1_500,
      'oversized request-body close',
    );
    expect(tooLargeBodyResp.status).toBe(413);
    expect(tooLargeBodyResp.headers.connection).toBe('close');
    expect(JSON.parse(tooLargeBodyResp.body)).toMatchObject({ code: 'body_too_large' });
    expect(proxyHits).toBe(0);
    await waitForServerConnections(dashServer, 0);

    let disconnectResponse: ServerResponse | undefined;
    let disconnectHandlerDone: Promise<boolean> | undefined;
    let disconnectBodyReceived!: () => void;
    const disconnectBodyReceivedPromise = new Promise<void>(resolve => {
      disconnectBodyReceived = resolve;
    });
    const disconnectServer = createServer((req, res) => {
      disconnectResponse = res;
      req.once('data', () => disconnectBodyReceived());
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      disconnectHandlerDone = handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: () => 'cli_demo_app',
        proxyTimeoutMs: 5_000,
        proxyToDaemon: async () => new Response('{}', { status: 200 }),
      });
    });
    servers.push(disconnectServer);
    const disconnectPort = await listen(disconnectServer);

    const disconnectReq = httpRequest({
      host: '127.0.0.1',
      port: disconnectPort,
      method: 'POST',
      path: '/api/im-user-bridge/members',
      headers: {
        host: `127.0.0.1:${disconnectPort}`,
        origin: `http://127.0.0.1:${disconnectPort}`,
        'sec-fetch-site': 'same-origin',
        [CONTROL_CSRF_HEADER]: validCsrf,
        'content-type': 'application/json',
        'content-length': '200',
      },
      agent: false,
    });
    disconnectReq.on('error', () => { /* client-side disconnect is expected */ });
    disconnectReq.write('{"sessionId":"sess-1"');
    await awaitWithin(disconnectBodyReceivedPromise, 1_500, 'server received disconnect body');
    disconnectReq.destroy();

    await awaitWithin(disconnectHandlerDone ?? Promise.resolve(true), 1_500, 'disconnect body handler');
    expect(disconnectResponse?.headersSent).toBe(false);
    expect(disconnectResponse?.writableEnded).toBe(false);
    await waitForServerConnections(disconnectServer, 0);
  });
});
