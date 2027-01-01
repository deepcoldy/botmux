import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect as connectNet, type Socket } from 'node:net';
import { once } from 'node:events';
import type { Session } from '../src/types.js';
import type {
  ImUserBridgeGateway,
  ImUserBridgeProbeEntry,
} from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  handleDashboardImUserBridgeHttp,
  handleImUserBridgeStatusRequest,
  handleReactAsUserRequest,
  handleSendAsUserRequest,
  parseReactAsUserClientBody,
  parseSendAsUserClientBody,
  type ImUserBridgeApiDeps,
} from '../src/dashboard/im-user-bridge-api.js';
import type { ImUserBridgeAttachment } from '../src/core/plugins/im-user-bridge/protocol.js';
import { ControlCsrfTokens, CONTROL_CSRF_HEADER } from '../src/dashboard/control-csrf.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';

const ADMIN_IDENTITY: DashboardRequestIdentity = {
  kind: 'legacy-dashboard',
  authSessionId: 'legacy:admin-v02',
  canManageHost: true,
  legacyAuthed: true,
  allowOwnerActor: true,
  workbenchOnly: false,
};

const IMAGE: ImUserBridgeAttachment = {
  kind: 'image',
  name: 'hello.png',
  mimeType: 'image/png',
  dataBase64: Buffer.from('hello').toString('base64'),
  size: 5,
  width: 10,
  height: 10,
};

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
        ...(rawBody !== undefined
          ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(rawBody)) }
          : {}),
        ...(opts.headers ?? {}),
      },
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(rawBody);
  });
}

function sendKeepAliveRawRequest(
  port: number,
  path: string,
  partialBody: string,
  contentLength = 128,
): Promise<{ status: number; headers: Record<string, string>; body: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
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
      const headers: Record<string, string> = {};
      for (const line of headerLines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      resolve({ status, headers, body: raw.slice(headerEnd + 4), socket });
    };
    socket.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on('close', finish);
    socket.on('error', reject);
    const request = [
      `POST ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Content-Type: application/json',
      `Content-Length: ${contentLength}`,
      'Connection: keep-alive',
      '',
      '',
    ].join('\r\n');
    socket.write(request + partialBody);
  });
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-v02',
    larkAppId: 'cli_demo_app',
    chatId: 'oc_v02_chat',
    chatType: 'group',
    scope: 'chat',
    status: 'active',
    cliType: 'claude-code',
    workingDir: '/tmp',
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    ...overrides,
  } as Session;
}

function messageDetail(messageId: string, chatId = 'oc_v02_chat', extra: Record<string, unknown> = {}) {
  return {
    items: [{
      message_id: messageId,
      chat_id: chatId,
      msg_type: 'text',
      body: { content: JSON.stringify({ text: 'server supplied snippet' }) },
      create_time: '1795980001000',
      sender: { id: 'ou_sender', sender_type: 'user', sender_name: 'Server Sender' },
      ...extra,
    }],
  };
}

function fakeGateway() {
  const bridge: ImUserBridgeProbeEntry = {
    pluginId: 'bridge-a',
    displayName: 'Bridge A',
    platform: 'lark',
    ready: true,
    authenticated: true,
    capabilities: ['status', 'send', 'react'],
    features: { image: true, file: true, quote: true, react: true, maxAttachments: 3 },
  };
  const send = vi.fn(async () => ({
    ok: true as const,
    status: 200 as const,
    pluginId: 'bridge-a',
    result: { ok: true as const, platform: 'lark', messageId: 'om_sent_v02' },
  }));
  const react = vi.fn(async () => ({ ok: true as const, status: 200 as const, pluginId: 'bridge-a' }));
  const probeStatus = vi.fn(async () => ({ platform: 'lark', available: true, bridges: [bridge] }));
  const gateway = {
    send,
    react,
    probeStatus,
    listCandidates: vi.fn(() => []),
  } as unknown as ImUserBridgeGateway;
  return { gateway, send, react, probeStatus };
}

function apiDeps(session: Session, gateway: ImUserBridgeGateway): ImUserBridgeApiDeps {
  return {
    gateway,
    findSessionRecord: id => id === session.sessionId ? session : undefined,
    resolveEnabledPluginIds: () => ['bridge-a'],
    resolveBotInfo: () => ({ appId: session.larkAppId, botName: 'Demo Bot', mentionMode: 'always' }),
    resolveChatMode: async () => 'group',
    fetchRootMessageAnchor: async () => undefined,
    fetchMessageDetail: async (_appId, messageId) => messageDetail(messageId),
  };
}

describe('imUserBridge v0.2 Dashboard and daemon API behavior', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) await closeServer(servers.pop());
  });

  async function startDaemonApi(deps: ImUserBridgeApiDeps): Promise<number> {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/im-user-bridge/status') {
        await handleImUserBridgeStatusRequest(req, res, url, deps);
        return;
      }
      const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(send-as-user|react-as-user)$/);
      if (req.method === 'POST' && match) {
        const sessionId = decodeURIComponent(match[1]);
        if (match[2] === 'send-as-user') await handleSendAsUserRequest(req, res, sessionId, deps);
        else await handleReactAsUserRequest(req, res, sessionId, deps);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    return listen(server);
  }

  it('exposes runtime features and sends attachment-only messages with a server-derived reply anchor', async () => {
    const session = makeSession();
    const { gateway, send } = fakeGateway();
    const deps = apiDeps(session, gateway);
    const fetchDetail = vi.fn(deps.fetchMessageDetail!);
    deps.fetchMessageDetail = fetchDetail;
    const port = await startDaemonApi(deps);

    const status = await httpJson(port, {
      method: 'GET',
      path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-v02',
    });
    expect(status.status).toBe(200);
    expect(status.json.bridges[0].features).toEqual({
      image: true, file: true, quote: true, react: true, maxAttachments: 3,
    });

    const response = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/send-as-user',
      body: {
        text: '',
        attachments: [IMAGE],
        replyToMessageId: 'om_quote_target',
        replyToAnchor: { senderName: 'Client Supplied', textSnippet: 'client supplied snippet' },
        bridgePluginId: 'bridge-a',
      },
    });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ ok: true, pluginId: 'bridge-a', messageId: 'om_sent_v02' });
    expect(send).toHaveBeenCalledTimes(1);
    const [, payload] = send.mock.calls[0];
    expect(payload).toMatchObject({
      sessionId: 'sess-v02',
      chatId: 'oc_v02_chat',
      text: '',
      attachments: [IMAGE],
      replyToMessageId: 'om_quote_target',
      replyToAnchor: {
        createTimeMs: 1795980001000,
        senderName: 'Server Sender',
        textSnippet: 'server supplied snippet',
      },
    });
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  it('derives reactionOpenId only for a same-app ou_ identity and strips plugin assertions', async () => {
    const session = makeSession();
    const { gateway, probeStatus } = fakeGateway();
    const base = (await probeStatus()).bridges[0]!;
    probeStatus.mockResolvedValue({
      platform: 'lark',
      available: true,
      bridges: [
        {
          ...base,
          pluginId: 'same-app',
          user: { id: 'ou_same', name: 'Same', openIdAppId: 'cli_demo_app' },
        },
        {
          ...base,
          pluginId: 'cross-app',
          user: { id: 'ou_cross', name: 'Cross', openIdAppId: 'cli_other_app' },
        },
        {
          ...base,
          pluginId: 'unproven',
          user: { id: 'ou_unproven', name: 'Unproven', reactionOpenId: 'ou_forged' },
        },
      ],
    });
    const port = await startDaemonApi(apiDeps(session, gateway));
    const status = await httpJson(port, {
      method: 'GET', path: '/api/im-user-bridge/status?platform=lark&sessionId=sess-v02',
    });
    expect(status.status).toBe(200);
    expect(status.json.bridges.map((bridge: any) => bridge.user)).toEqual([
      { id: 'ou_same', name: 'Same', reactionOpenId: 'ou_same' },
      { id: 'ou_cross', name: 'Cross' },
      { id: 'ou_unproven', name: 'Unproven' },
    ]);
  });

  it('keeps text-only validation and bounded body behavior while allowing attachments with empty text', () => {
    expect(parseSendAsUserClientBody({ text: '', attachments: [IMAGE] })).toMatchObject({
      ok: true,
      value: { text: '', attachments: [IMAGE] },
    });
    expect(parseSendAsUserClientBody({ text: '  ', attachments: [] })).toMatchObject({
      ok: false,
      code: 'empty_text',
    });
    expect(parseSendAsUserClientBody({ text: '', attachments: [IMAGE], chatId: 'oc_other' })).toMatchObject({
      ok: false,
      code: 'forbidden_target_override',
    });
    expect(parseSendAsUserClientBody({ text: '', attachments: [{ ...IMAGE, name: '../x.png' }] })).toMatchObject({
      ok: false,
      code: 'invalid_attachment_name',
    });
  });

  it('reacts with default add and explicit remove, forwards anchors, and rejects cross-session targets', async () => {
    const session = makeSession();
    const { gateway, react } = fakeGateway();
    const deps = apiDeps(session, gateway);
    deps.fetchMessageDetail = async (_appId, messageId) => (
      messageId === 'om_cross_chat' ? messageDetail(messageId, 'oc_other_chat') : messageDetail(messageId)
    );
    const port = await startDaemonApi(deps);

    const added = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      body: { messageId: 'om_react_target', emojiType: 'THUMBSUP', bridgePluginId: 'bridge-a' },
    });
    expect(added.status).toBe(200);
    const removed = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      body: { messageId: 'om_react_target', emojiType: 'DONE', action: 'remove' },
    });
    expect(removed.status).toBe(200);
    expect(react).toHaveBeenCalledTimes(2);
    expect(react.mock.calls[0][1]).toMatchObject({
      chatId: 'oc_v02_chat',
      messageId: 'om_react_target',
      emojiType: 'THUMBSUP',
      action: 'add',
      messageAnchor: { senderName: 'Server Sender', textSnippet: 'server supplied snippet' },
    });
    expect(react.mock.calls[1][1].action).toBe('remove');

    const crossChat = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      body: { messageId: 'om_cross_chat', emojiType: 'THUMBSUP' },
    });
    expect(crossChat.status).toBe(400);
    expect(crossChat.json.code).toBe('react_target_not_in_session');
    expect(react).toHaveBeenCalledTimes(2);
  });

  it('enforces thread membership for reactions and strictly validates emoji/action/host fields', async () => {
    const session = makeSession({ scope: 'thread', rootMessageId: 'om_root' });
    const { gateway, react } = fakeGateway();
    const deps = apiDeps(session, gateway);
    deps.resolveChatMode = async () => 'topic';
    deps.fetchMessageDetail = async (_appId, messageId) => messageDetail(messageId, 'oc_v02_chat', {
      thread_id: 'omt_other',
    });
    deps.fetchMessageThreadId = async () => 'omt_current';
    const port = await startDaemonApi(deps);

    const response = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      body: { messageId: 'om_other_thread', emojiType: 'THUMBSUP' },
    });
    expect(response.status).toBe(400);
    expect(response.json.code).toBe('react_target_not_in_session');
    expect(react).not.toHaveBeenCalled();

    for (const body of [
      { messageId: 'om_1', emojiType: 'THUMBSUP!' },
      { messageId: 'om_1', emojiType: 'THUMBSUP', action: 'toggle' },
      { messageId: 'om_1', emojiType: 'THUMBSUP', chatId: 'oc_attacker' },
      { messageId: 'om_1', emojiType: 'THUMBSUP', messageAnchor: { senderName: 'forged' } },
    ]) {
      expect(parseReactAsUserClientBody(body).ok).toBe(false);
    }
    expect(parseReactAsUserClientBody({ messageId: 'om_1', emojiType: 'THUMBSUP' })).toMatchObject({
      ok: true,
      value: { action: 'add' },
    });
  });

  it('applies the same Dashboard admin/CSRF/origin boundary to send and react and uses attachment-only body limits', async () => {
    const csrfTokens = new ControlCsrfTokens();
    const csrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);
    const proxy = vi.fn(async () => new Response(JSON.stringify({ ok: true, pluginId: 'bridge-a' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    let identity: DashboardRequestIdentity | null = ADMIN_IDENTITY;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const handled = await handleDashboardImUserBridgeHttp(req, res, url, {
        identity,
        csrfTokens,
        ownerOf: sid => sid === 'sess-v02' ? 'cli_demo_app' : undefined,
        proxyToDaemon: proxy,
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(server);
    const port = await listen(server);
    const validHeaders = {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'sec-fetch-site': 'same-origin',
      [CONTROL_CSRF_HEADER]: csrf,
    };

    const noCsrf = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      headers: { host: validHeaders.host, origin: validHeaders.origin },
      body: { messageId: 'om_1', emojiType: 'THUMBSUP' },
    });
    expect(noCsrf.status).toBe(403);
    expect(proxy).not.toHaveBeenCalled();

    const foreign = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      headers: { ...validHeaders, origin: 'https://invalid.example' },
      body: { messageId: 'om_1', emojiType: 'THUMBSUP' },
    });
    expect(foreign.status).toBe(403);

    const reacted = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      headers: validHeaders,
      body: { messageId: 'om_1', emojiType: 'THUMBSUP', bridgePluginId: 'bridge-a' },
    });
    expect(reacted.status).toBe(200);
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(proxy.mock.calls[0][1]).toBe('/api/sessions/sess-v02/react-as-user');
    expect(JSON.parse(String(proxy.mock.calls[0][2].body))).toEqual({
      messageId: 'om_1', emojiType: 'THUMBSUP', action: 'add', bridgePluginId: 'bridge-a',
    });

    const sent = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/send-as-user',
      headers: validHeaders,
      body: { text: '', attachments: [IMAGE], bridgePluginId: 'bridge-a' },
    });
    expect(sent.status).toBe(200);
    expect(proxy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(proxy.mock.calls[1][2].body))).toMatchObject({ text: '', attachments: [IMAGE] });

    const oversizedText = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/send-as-user',
      headers: validHeaders,
      body: { text: 'hello', padding: 'x'.repeat(33 * 1024) },
    });
    expect(oversizedText.status).toBe(413);
    expect(proxy).toHaveBeenCalledTimes(2);

    const oversizedAttachmentRequest = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/send-as-user',
      headers: { ...validHeaders, 'content-length': String(38 * 1024 * 1024 + 1) },
    });
    expect(oversizedAttachmentRequest.status).toBe(413);
    expect(proxy).toHaveBeenCalledTimes(2);

    identity = { ...ADMIN_IDENTITY, canManageHost: false };
    const nonAdmin = await httpJson(port, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      headers: validHeaders,
      body: { messageId: 'om_1', emojiType: 'THUMBSUP' },
    });
    expect(nonAdmin.status).toBe(403);
  });

  it('aborts stalled request bodies in react-as-user with 504 and returns 504 daemon_timeout when react-as-user proxy body stalls', async () => {
    const session = makeSession();
    const { gateway, react } = fakeGateway();
    const deps = apiDeps(session, gateway);
    deps.reactDeadlineMs = 60;
    const daemonPort = await startDaemonApi(deps);

    const stalledBodyResp = await sendKeepAliveRawRequest(
      daemonPort,
      '/api/sessions/sess-v02/react-as-user',
      '{"messageId":"om_1"',
    );
    expect(stalledBodyResp.status).toBe(504);
    expect(stalledBodyResp.headers.connection).toBe('close');
    expect(JSON.parse(stalledBodyResp.body)).toMatchObject({
      ok: false,
      code: 'plugin_im_user_bridge_timeout',
    });
    expect(react).not.toHaveBeenCalled();
    if (!stalledBodyResp.socket.destroyed) await once(stalledBodyResp.socket, 'close');

    const csrfTokens = new ControlCsrfTokens();
    const csrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);
    const dashServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: sid => sid === 'sess-v02' ? 'cli_demo_app' : undefined,
        proxyTimeoutMs: 60,
        proxyToDaemon: async () => new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      });
    });
    servers.push(dashServer);
    const dashPort = await listen(dashServer);

    const proxyTimeout = await httpJson(dashPort, {
      method: 'POST',
      path: '/api/sessions/sess-v02/react-as-user',
      headers: {
        host: `127.0.0.1:${dashPort}`,
        origin: `http://127.0.0.1:${dashPort}`,
        'sec-fetch-site': 'same-origin',
        [CONTROL_CSRF_HEADER]: csrf,
      },
      body: { messageId: 'om_1', emojiType: 'THUMBSUP' },
    });
    expect(proxyTimeout.status).toBe(504);
    expect(proxyTimeout.json).toMatchObject({ ok: false, error: 'daemon_timeout', code: 'daemon_timeout' });
  });
});
