import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { once } from 'node:events';
import type { Session } from '../src/types.js';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGatewayOptions,
} from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  parseImUserBridgeStatusResponse,
  PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES,
  type ImUserBridgeAttachment,
  type ImUserBridgeFeatures,
  type ImUserBridgeSendRequest,
} from '../src/core/plugins/im-user-bridge/protocol.js';
import {
  handleDashboardImUserBridgeHttp,
  handleImUserBridgeMembersRequest,
  handleSendAsUserRequest,
  parseImUserBridgeMembersClientBody,
  parseSendAsUserClientBody,
  type ImUserBridgeApiDeps,
} from '../src/dashboard/im-user-bridge-api.js';
import { ControlCsrfTokens, CONTROL_CSRF_HEADER } from '../src/dashboard/control-csrf.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';

const ADMIN_IDENTITY: DashboardRequestIdentity = {
  kind: 'legacy-dashboard',
  authSessionId: 'legacy:admin-v03',
  canManageHost: true,
  legacyAuthed: true,
  allowOwnerActor: true,
  workbenchOnly: false,
};

const RUNTIME_ENDPOINTS = {
  members: '/botmux/im-user-bridge/members',
  emojis: '/botmux/im-user-bridge/emojis',
  media: '/botmux/im-user-bridge/media',
} as const;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

function bridgeRecord(id: string): InstalledPluginRecord {
  return {
    id,
    packageName: `bridge-package-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: '/tmp/bridge' },
    manifest: { schemaVersion: 1, id, displayName: id, service: { mode: 'manual' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'manual' },
      imUserBridge: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send', 'react'],
        endpoints: { status: '/status', send: '/send', react: '/react' },
      },
    },
    installedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function gatewayWithRequest(
  request: NonNullable<ImUserBridgeGatewayOptions['request']>,
  pluginIds: string[] = ['bridge-a'],
  options: Partial<ImUserBridgeGatewayOptions> = {},
) {
  const registry: PluginRegistryFile = {
    schemaVersion: 1,
    plugins: Object.fromEntries(pluginIds.map(id => [id, bridgeRecord(id)])),
  };
  return createImUserBridgeGateway({
    readRegistry: () => registry,
    resolveTarget: () => ({
      ok: true,
      host: '127.0.0.1',
      port: 45123,
      token: 'test-only-bridge-token',
      pid: 1,
      processStart: 'start',
    }),
    request,
    ...options,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function readyStatus(features?: ImUserBridgeFeatures) {
  return {
    ok: true,
    platform: 'lark',
    ready: true,
    authenticated: true,
    capabilities: ['status', 'send', 'react'],
    ...(features ? { features } : {}),
  };
}

function inlineImage(): ImUserBridgeAttachment {
  return {
    kind: 'image',
    name: 'inline.png',
    mimeType: 'image/png',
    dataBase64: PNG_BYTES.toString('base64'),
    size: PNG_BYTES.byteLength,
    // RFC-4122 UUID, matching the composer generator and the upstream Open
    // Lark ComposedImageSchema.id / placeholder grammar.
    inlineId: '11111111-1111-4111-8111-111111111111',
  };
}

function baseSend(): ImUserBridgeSendRequest {
  return {
    platform: 'lark',
    sessionId: 'sess-v03',
    chatId: 'oc_v03',
    scope: 'chat',
    text: 'hello',
    mentionBot: { enabled: false, appId: 'cli_bridge_test' },
  };
}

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

interface RawHttpResult {
  status: number;
  headers: import('node:http').IncomingHttpHeaders;
  bytes: Buffer;
  json: any;
}

function httpRaw(port: number, opts: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<RawHttpResult> {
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
        const bytes = Buffer.concat(chunks);
        const text = bytes.toString('utf8');
        let json: any = null;
        if (text && res.headers['content-type']?.includes('application/json')) {
          try { json = JSON.parse(text); } catch { json = null; }
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(rawBody);
  });
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-v03',
    larkAppId: 'cli_bridge_test',
    chatId: 'oc_v03',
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

describe('imUserBridge v0.3 runtime protocol and composer behavior', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) await closeServer(servers.pop());
  });

  it('parses only runtime booleans and omits each invalid feature endpoint independently', () => {
    const parsed = parseImUserBridgeStatusResponse({
      ok: true,
      ready: true,
      authenticated: true,
      features: {
        mentions: true,
        emojis: false,
        richText: 'true',
        postTitle: 1,
        inlineImages: true,
        endpoints: {
          members: RUNTIME_ENDPOINTS.members,
          emojis: '/outside/emojis',
          media: '/botmux/im-user-bridge/media/',
        },
      },
    }, 'lark', ['status', 'send']);
    expect(parsed.features).toEqual({
      mentions: true,
      emojis: false,
      inlineImages: true,
      endpoints: { members: RUNTIME_ENDPOINTS.members },
    });

    const invalidPaths = [
      '/',
      '/botmux/im-user-bridge/',
      '/botmux/im-user-bridge/../members',
      '/botmux/im-user-bridge//members',
      '/botmux/im-user-bridge/members?x=1',
      '/botmux/im-user-bridge/members#x',
      '/botmux/im-user-bridge/members\\x',
      'botmux/im-user-bridge/members',
      '/other/members',
    ];
    for (const invalid of invalidPaths) {
      const result = parseImUserBridgeStatusResponse({
        ok: true,
        ready: true,
        authenticated: true,
        features: {
          mentions: true,
          emojis: true,
          endpoints: { members: invalid, emojis: RUNTIME_ENDPOINTS.emojis },
        },
      }, 'lark', ['status', 'send']);
      expect(result.features?.mentions, invalid).toBe(true);
      expect(result.features?.emojis, invalid).toBe(true);
      expect(result.features?.endpoints, invalid).toEqual({ emojis: RUNTIME_ENDPOINTS.emojis });
    }
  });

  it('validates and normalizes new send fields without changing the legacy parsed shape', () => {
    expect(parseSendAsUserClientBody({ text: ' hello ' })).toEqual({
      ok: true,
      value: { text: 'hello' },
    });
    const parsed = parseSendAsUserClientBody({
      text: ' body ',
      editorType: 'post',
      title: '  Post\nTitle  ',
      mentions: [{ id: ' user_1 ', name: ' Member\u0001One ', isAll: false }],
      emojis: [{ key: ' emoji_smile.png ', label: ' Smile\u0002 ' }],
      attachments: [inlineImage()],
      mentionBot: true,
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        text: 'body',
        editorType: 'post',
        title: 'Post Title',
        mentions: [{ id: 'user_1', name: 'Member One', isAll: false }],
        emojis: [{ key: 'emoji_smile.png', label: 'Smile' }],
        attachments: [inlineImage()],
        mentionBot: true,
      },
    });

    const invalidCases: Array<{ body: Record<string, unknown>; code: string }> = [
      { body: { text: 'x', editorType: 'html' }, code: 'invalid_editor_type' },
      { body: { text: 'x', title: 'a'.repeat(257) }, code: 'title_too_long' },
      { body: { text: 'x', mentions: Array.from({ length: 51 }, () => ({ id: 'u', name: 'n' })) }, code: 'invalid_mentions' },
      { body: { text: 'x', mentions: [{ id: '\u0000', name: 'n' }] }, code: 'invalid_mention' },
      { body: { text: 'x', mentions: [{ id: 'u', name: 'n', isAll: 'yes' }] }, code: 'invalid_mention' },
      { body: { text: 'x', emojis: Array.from({ length: 101 }, () => ({ key: 'k', label: 'l' })) }, code: 'invalid_emojis' },
      { body: { text: 'x', emojis: [{ key: 'k', label: '' }] }, code: 'invalid_emoji' },
      { body: { text: 'x', attachments: [{ ...inlineImage(), inlineId: 'img_1733600000_1_abcde' }] }, code: 'invalid_attachment_inline_id' },
      { body: { text: 'x', attachments: [{ ...inlineImage(), kind: 'file', mimeType: 'application/octet-stream' }] }, code: 'invalid_attachment_inline_id' },
    ];
    for (const { body, code } of invalidCases) {
      expect(parseSendAsUserClientBody(body), code).toMatchObject({ ok: false, code });
    }
    expect(parseImUserBridgeMembersClientBody({ sessionId: 'sess-v03', chatId: 'oc_other' })).toMatchObject({
      ok: false,
      code: 'forbidden_target_override',
    });
    expect(parseImUserBridgeMembersClientBody({ sessionId: 'sess-v03', unknown: true })).toMatchObject({
      ok: false,
      code: 'forbidden_target_override',
    });
  });

  it('keeps the old send wire exact, forwards enhanced fields, and rejects unsupported behavior before send', async () => {
    const sentBodies: any[] = [];
    let statusHits = 0;
    let features: ImUserBridgeFeatures | undefined;
    const gateway = gatewayWithRequest(async (url, init) => {
      if (url.endsWith('/status?platform=lark')) {
        statusHits += 1;
        return jsonResponse(readyStatus(features));
      }
      if (url.endsWith('/send')) {
        sentBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, messageId: `om_${sentBodies.length}` });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' };

    const legacy = await gateway.send('lark', baseSend(), opts);
    expect(legacy.ok).toBe(true);
    expect(statusHits).toBe(0);
    expect(sentBodies).toEqual([baseSend()]);

    features = {
      image: true,
      mentions: true,
      emojis: true,
      richText: true,
      postTitle: true,
      inlineImages: true,
      endpoints: RUNTIME_ENDPOINTS,
    };
    const enhanced: ImUserBridgeSendRequest = {
      ...baseSend(),
      editorType: 'post',
      title: 'Title',
      mentions: [{ id: 'user_1', name: 'Member One' }, { id: 'all', name: 'All', isAll: true }],
      emojis: [{ key: 'emoji_smile.png', label: 'Smile' }],
      attachments: [inlineImage()],
    };
    const enhancedResult = await gateway.send('lark', enhanced, opts);
    expect(enhancedResult.ok).toBe(true);
    expect(sentBodies[1]).toEqual(enhanced);

    const unsupportedCases: Array<{
      patch: Partial<ImUserBridgeFeatures>;
      payload: Partial<ImUserBridgeSendRequest>;
      code: string;
    }> = [
      { patch: { mentions: false }, payload: { mentions: [] }, code: 'mentions_unsupported' },
      { patch: { emojis: false }, payload: { emojis: [] }, code: 'emojis_unsupported' },
      { patch: { richText: false }, payload: { editorType: 'rich' }, code: 'rich_text_unsupported' },
      { patch: { richText: false }, payload: { editorType: 'markdown' }, code: 'rich_text_unsupported' },
      { patch: { postTitle: false }, payload: { title: 'Title' }, code: 'post_title_unsupported' },
      { patch: { postTitle: false }, payload: { editorType: 'post' }, code: 'post_title_unsupported' },
      { patch: { inlineImages: false }, payload: { attachments: [inlineImage()] }, code: 'attachment_inline_image_unsupported' },
    ];
    for (const testCase of unsupportedCases) {
      features = {
        image: true,
        mentions: true,
        emojis: true,
        richText: true,
        postTitle: true,
        inlineImages: true,
        ...testCase.patch,
      };
      const before = sentBodies.length;
      const result = await gateway.send('lark', { ...baseSend(), ...testCase.payload }, opts);
      expect(result, testCase.code).toMatchObject({ ok: false, status: 400, code: testCase.code });
      expect(sentBodies, testCase.code).toHaveLength(before);
    }
  });

  it('allows a title-only Post without requiring unrelated rich-text formatting support', async () => {
    const sentBodies: any[] = [];
    const gateway = gatewayWithRequest(async (url, init) => {
      if (url.endsWith('/status?platform=lark')) return jsonResponse(readyStatus({ postTitle: true }));
      if (url.endsWith('/send')) {
        sentBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, messageId: 'om_post_title_only' });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const payload = { ...baseSend(), editorType: 'post' as const, title: 'Title only' };
    const outcome = await gateway.send('lark', payload, {
      enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a',
    });
    expect(outcome.ok).toBe(true);
    expect(sentBodies).toEqual([payload]);
  });

  it('forwards enhanced daemon sends with mentionBot and leaves a subsequent legacy payload unchanged', async () => {
    const sentBodies: any[] = [];
    const gateway = gatewayWithRequest(async (url, init) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse(readyStatus({
          image: true,
          mentions: true,
          emojis: true,
          richText: true,
          postTitle: true,
          inlineImages: true,
          endpoints: RUNTIME_ENDPOINTS,
        }));
      }
      if (url.endsWith('/send')) {
        sentBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, platform: 'lark', messageId: `om_${sentBodies.length}` });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const session = makeSession();
    const daemon = createServer(async (req, res) => {
      const match = req.url?.match(/^\/api\/sessions\/([^/]+)\/send-as-user$/);
      if (req.method === 'POST' && match) {
        await handleSendAsUserRequest(req, res, decodeURIComponent(match[1]), {
          gateway,
          findSessionRecord: id => id === session.sessionId ? session : undefined,
          resolveEnabledPluginIds: () => ['bridge-a'],
          resolveBotInfo: appId => ({ appId, mentionMode: 'always' }),
          resolveChatMode: async () => 'group',
          fetchRootMessageAnchor: async () => undefined,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(daemon);
    const port = await listen(daemon);

    const enhanced = await httpRaw(port, {
      method: 'POST',
      path: '/api/sessions/sess-v03/send-as-user',
      body: {
        text: ' enhanced ',
        editorType: 'post',
        title: ' Title ',
        mentions: [{ id: 'user_1', name: 'Member One' }],
        emojis: [{ key: 'emoji_smile.png', label: 'Smile' }],
        attachments: [inlineImage()],
        mentionBot: true,
        bridgePluginId: 'bridge-a',
        clientRequestId: 'request_v03',
      },
    });
    expect(enhanced.status).toBe(200);
    expect(sentBodies[0]).toEqual({
      platform: 'lark',
      sessionId: 'sess-v03',
      chatId: 'oc_v03',
      scope: 'chat',
      text: 'enhanced',
      editorType: 'post',
      title: 'Title',
      mentions: [{ id: 'user_1', name: 'Member One' }],
      emojis: [{ key: 'emoji_smile.png', label: 'Smile' }],
      attachments: [inlineImage()],
      mentionBot: { enabled: true, appId: 'cli_bridge_test' },
      clientRequestId: 'request_v03',
    });

    const legacy = await httpRaw(port, {
      method: 'POST',
      path: '/api/sessions/sess-v03/send-as-user',
      body: { text: 'legacy', bridgePluginId: 'bridge-a' },
    });
    expect(legacy.status).toBe(200);
    expect(sentBodies[1]).toEqual({
      platform: 'lark',
      sessionId: 'sess-v03',
      chatId: 'oc_v03',
      scope: 'chat',
      text: 'legacy',
      mentionBot: { enabled: false, appId: 'cli_bridge_test' },
    });
  });

  it('sanitizes members, forces p2p mention-all off, and fails closed on missing features or ambiguity', async () => {
    const memberBodies: any[] = [];
    let features: ImUserBridgeFeatures = { mentions: true, endpoints: RUNTIME_ENDPOINTS };
    const request = async (url: string, init: any): Promise<Response> => {
      if (url.endsWith('/status?platform=lark')) return jsonResponse(readyStatus(features));
      if (url.endsWith(RUNTIME_ENDPOINTS.members)) {
        memberBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({
          ok: true,
          members: [
            { id: ' user_1 ', name: ' Member\u0001One ', enName: ' Member One ', pinyin: ' member ', kind: 'user' },
            { id: 'user_1', name: 'Duplicate', kind: 'user' },
            { id: 'bad', name: 'Bad', kind: 'other' },
            { id: 'bot_1', name: 'Bot Member', kind: 'bot' },
          ],
          supportsMentionAll: true,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    };
    const gateway = gatewayWithRequest(request);
    const payload = {
      platform: 'lark',
      sessionId: 'sess-v03',
      chatId: 'oc_v03',
      scope: 'chat' as const,
      chatType: 'group' as const,
      q: 'Member',
      limit: 25,
    };
    const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' };
    const group = await gateway.members('lark', payload, opts);
    expect(group).toMatchObject({
      ok: true,
      result: {
        ok: true,
        members: [
          { id: 'user_1', name: 'Member One', enName: 'Member One', pinyin: 'member', kind: 'user' },
          { id: 'bot_1', name: 'Bot Member', kind: 'bot' },
        ],
        supportsMentionAll: true,
      },
    });
    expect(memberBodies[0]).toEqual(payload);

    const p2p = await gateway.members('lark', { ...payload, chatType: 'p2p' }, opts);
    expect(p2p).toMatchObject({ ok: true, result: { supportsMentionAll: false } });

    features = { mentions: true, endpoints: { emojis: RUNTIME_ENDPOINTS.emojis } };
    const before = memberBodies.length;
    const missingEndpoint = await gateway.members('lark', payload, opts);
    expect(missingEndpoint).toMatchObject({ ok: false, status: 400, code: 'mentions_unsupported' });
    expect(memberBodies).toHaveLength(before);

    const ambiguousGateway = gatewayWithRequest(request, ['bridge-a', 'bridge-b']);
    const ambiguous = await ambiguousGateway.members('lark', payload, { enabledPluginIds: ['bridge-a', 'bridge-b'] });
    expect(ambiguous).toMatchObject({ ok: false, status: 409, code: 'ambiguous_bridge_plugin' });
    expect(memberBodies).toHaveLength(before);
  });

  it('derives member targets from owned sessions and rejects every client target override', async () => {
    const memberBodies: any[] = [];
    const gateway = gatewayWithRequest(async (url, init) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse(readyStatus({ mentions: true, endpoints: RUNTIME_ENDPOINTS }));
      }
      if (url.endsWith(RUNTIME_ENDPOINTS.members)) {
        memberBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({
          ok: true,
          members: [{ id: 'user_1', name: 'Member One', kind: 'user' }],
          supportsMentionAll: true,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const sessions = [
      makeSession(),
      makeSession({ sessionId: 'sess-p2p', chatId: 'oc_p2p', chatType: 'p2p' }),
    ];
    const deps: ImUserBridgeApiDeps = {
      gateway,
      findSessionRecord: id => sessions.find(session => session.sessionId === id),
      resolveEnabledPluginIds: () => ['bridge-a'],
      resolveBotInfo: appId => ({ appId, mentionMode: 'always' }),
      resolveChatMode: async () => 'group',
    };
    const daemon = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/api/im-user-bridge/members') {
        await handleImUserBridgeMembersRequest(req, res, deps);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(daemon);
    const daemonPort = await listen(daemon);

    const csrfTokens = new ControlCsrfTokens();
    const csrf = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);
    const dashboard = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: sid => sessions.some(session => session.sessionId === sid) ? 'cli_bridge_test' : undefined,
        proxyToDaemon: async (_owner, path, init) => {
          const result = await httpRaw(daemonPort, {
            method: String(init.method ?? 'POST'),
            path,
            body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
          });
          return new Response(JSON.stringify(result.json), {
            status: result.status,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
    });
    servers.push(dashboard);
    const dashboardPort = await listen(dashboard);
    const validHeaders = {
      host: `127.0.0.1:${dashboardPort}`,
      origin: `http://127.0.0.1:${dashboardPort}`,
      'sec-fetch-site': 'same-origin',
      [CONTROL_CSRF_HEADER]: csrf,
    };

    const group = await httpRaw(dashboardPort, {
      method: 'POST',
      path: '/api/im-user-bridge/members',
      headers: validHeaders,
      body: { sessionId: 'sess-v03', pluginId: 'bridge-a', q: ' Member\u0001 ', limit: 1000 },
    });
    expect(group.status).toBe(200);
    expect(group.json).toEqual({
      ok: true,
      members: [{ id: 'user_1', name: 'Member One', kind: 'user' }],
      supportsMentionAll: true,
    });
    expect(memberBodies[0]).toEqual({
      platform: 'lark',
      sessionId: 'sess-v03',
      chatId: 'oc_v03',
      scope: 'chat',
      chatType: 'group',
      q: 'Member',
      limit: 100,
    });

    const p2p = await httpRaw(dashboardPort, {
      method: 'POST',
      path: '/api/im-user-bridge/members',
      headers: validHeaders,
      body: { sessionId: 'sess-p2p', pluginId: 'bridge-a' },
    });
    expect(p2p.status).toBe(200);
    expect(p2p.json.supportsMentionAll).toBe(false);
    expect(memberBodies[1]).toMatchObject({ chatId: 'oc_p2p', chatType: 'p2p', scope: 'chat' });

    const before = memberBodies.length;
    for (const override of [
      { chatId: 'oc_other' },
      { platform: 'lark' },
      { scope: 'thread' },
      { rootMessageId: 'om_other' },
      { root: {} },
      { unknown: true },
    ]) {
      const rejected = await httpRaw(dashboardPort, {
        method: 'POST',
        path: '/api/im-user-bridge/members',
        headers: validHeaders,
        body: { sessionId: 'sess-v03', ...override },
      });
      expect(rejected.status).toBe(400);
      expect(rejected.json.code).toBe('forbidden_target_override');
    }
    expect(memberBodies).toHaveLength(before);

    const noCsrf = await httpRaw(dashboardPort, {
      method: 'POST',
      path: '/api/im-user-bridge/members',
      headers: { host: validHeaders.host, origin: validHeaders.origin },
      body: { sessionId: 'sess-v03' },
    });
    expect(noCsrf.status).toBe(403);
    expect(memberBodies).toHaveLength(before);
  });

  it('serves a bounded sanitized emoji catalog with Dashboard admin and origin checks', async () => {
    let emojiHits = 0;
    let features: ImUserBridgeFeatures = { emojis: true, endpoints: RUNTIME_ENDPOINTS };
    const gateway = gatewayWithRequest(async (url) => {
      if (url.endsWith('/status?platform=lark')) return jsonResponse(readyStatus(features));
      if (url.endsWith(`${RUNTIME_ENDPOINTS.emojis}?platform=lark`)) {
        emojiHits += 1;
        return jsonResponse({
          ok: true,
          emojis: [
            { key: 'emoji_smile.png', label: ' Smile\u0001 ', iconKey: ' smile ', skinKeys: ['light', 'light', '', 'dark'] },
            { key: 'emoji_missing_label.png' },
            { key: 'emoji_smile.png', label: 'Duplicate' },
            { key: 'emoji_wave.png', label: 'Wave' },
          ],
          groups: [
            { id: ' common\u0002 ', keys: ['emoji_smile.png', 'emoji_unknown.png', 'emoji_wave.png'] },
            { id: '', keys: ['emoji_smile.png'] },
          ],
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const csrfTokens = new ControlCsrfTokens();
    let identity: DashboardRequestIdentity | null = ADMIN_IDENTITY;
    const dashboard = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      await handleDashboardImUserBridgeHttp(req, res, url, {
        identity,
        csrfTokens,
        ownerOf: () => undefined,
        proxyToDaemon: async () => { throw new Error('emoji queries must stay local'); },
        statusDeps: { gateway, resolveEnabledPluginIds: () => ['bridge-a'] },
      });
    });
    servers.push(dashboard);
    const port = await listen(dashboard);
    const headers = {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'sec-fetch-site': 'same-origin',
    };

    const result = await httpRaw(port, {
      method: 'GET',
      path: '/api/im-user-bridge/emojis?pluginId=bridge-a&platform=lark',
      headers,
    });
    expect(result.status).toBe(200);
    expect(result.json).toEqual({
      ok: true,
      emojis: [
        { key: 'emoji_smile.png', label: 'Smile', iconKey: 'smile', skinKeys: ['light', 'dark'] },
        { key: 'emoji_wave.png', label: 'Wave' },
      ],
      groups: [{ id: 'common', keys: ['emoji_smile.png', 'emoji_wave.png'] }],
    });

    const foreign = await httpRaw(port, {
      method: 'GET',
      path: '/api/im-user-bridge/emojis?pluginId=bridge-a&platform=lark',
      headers: { ...headers, origin: 'https://foreign.invalid' },
    });
    expect(foreign.status).toBe(403);
    identity = { ...ADMIN_IDENTITY, canManageHost: false };
    const nonAdmin = await httpRaw(port, {
      method: 'GET',
      path: '/api/im-user-bridge/emojis?pluginId=bridge-a&platform=lark',
      headers,
    });
    expect(nonAdmin.status).toBe(403);
    identity = ADMIN_IDENTITY;

    features = { emojis: true, endpoints: { members: RUNTIME_ENDPOINTS.members } };
    const before = emojiHits;
    const missingEndpoint = await httpRaw(port, {
      method: 'GET',
      path: '/api/im-user-bridge/emojis?pluginId=bridge-a&platform=lark',
      headers,
    });
    expect(missingEndpoint.status).toBe(400);
    expect(missingEndpoint.json.code).toBe('emojis_unsupported');
    expect(emojiHits).toBe(before);
  });

  it('fails closed for bad emoji keys, redirects, non-images, spoofed images, and oversized media', async () => {
    let mediaMode: 'valid' | 'redirect' | 'json' | 'spoof' | 'tooLarge' | 'svg' = 'valid';
    const mediaUrls: string[] = [];
    const gateway = gatewayWithRequest(async (url) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse(readyStatus({ emojis: true, endpoints: RUNTIME_ENDPOINTS }));
      }
      if (url.includes(RUNTIME_ENDPOINTS.media)) {
        mediaUrls.push(url);
        if (mediaMode === 'redirect') return new Response(null, { status: 302, headers: { location: '/elsewhere' } });
        if (mediaMode === 'json') return jsonResponse({ ok: true, secret: 'upstream-secret' });
        if (mediaMode === 'spoof') {
          return new Response('{"ok":true,"secret":"upstream-secret"}', { headers: { 'content-type': 'image/png' } });
        }
        if (mediaMode === 'tooLarge') {
          return new Response(Buffer.alloc(PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES + 1, 1), {
            headers: { 'content-type': 'image/png' },
          });
        }
        if (mediaMode === 'svg') {
          return new Response(PNG_BYTES, { headers: { 'content-type': 'image/svg+xml' } });
        }
        return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png; charset=binary' } });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const csrfTokens = new ControlCsrfTokens();
    const dashboard = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      await handleDashboardImUserBridgeHttp(req, res, url, {
        identity: ADMIN_IDENTITY,
        csrfTokens,
        ownerOf: () => undefined,
        proxyToDaemon: async () => { throw new Error('media queries must stay local'); },
        statusDeps: { gateway, resolveEnabledPluginIds: () => ['bridge-a'] },
      });
    });
    servers.push(dashboard);
    const port = await listen(dashboard);
    const headers = {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'sec-fetch-site': 'same-origin',
    };
    const mediaPath = '/api/im-user-bridge/emoji-media?pluginId=bridge-a&platform=lark&key=emoji_smile.png';

    mediaMode = 'valid';
    const valid = await httpRaw(port, { method: 'GET', path: mediaPath, headers });
    expect(valid.status).toBe(200);
    expect(valid.bytes.equals(PNG_BYTES)).toBe(true);
    expect(valid.headers['content-type']).toBe('image/png');
    expect(valid.headers['x-content-type-options']).toBe('nosniff');
    expect(valid.headers['cache-control']).toBe('private, max-age=86400');
    expect(mediaUrls[0]).toBe(`http://127.0.0.1:45123${RUNTIME_ENDPOINTS.media}?key=emoji_smile.png`);

    const beforeBadKey = mediaUrls.length;
    const badKey = await httpRaw(port, {
      method: 'GET',
      path: '/api/im-user-bridge/emoji-media?pluginId=bridge-a&platform=lark&key=emoji_smile.svg',
      headers,
    });
    expect(badKey.status).toBe(400);
    expect(badKey.json.code).toBe('invalid_emoji_media_key');
    expect(mediaUrls).toHaveLength(beforeBadKey);

    const failureCases: Array<{ mode: typeof mediaMode; status: number; code: string }> = [
      { mode: 'redirect', status: 502, code: 'plugin_im_user_bridge_redirect' },
      { mode: 'json', status: 502, code: 'invalid_plugin_im_user_bridge_emoji_media' },
      { mode: 'spoof', status: 502, code: 'invalid_plugin_im_user_bridge_emoji_media' },
      { mode: 'svg', status: 502, code: 'invalid_plugin_im_user_bridge_emoji_media' },
      { mode: 'tooLarge', status: 413, code: 'plugin_im_user_bridge_media_too_large' },
    ];
    for (const testCase of failureCases) {
      mediaMode = testCase.mode;
      const result = await httpRaw(port, { method: 'GET', path: mediaPath, headers });
      expect(result.status, testCase.mode).toBe(testCase.status);
      expect(result.json?.code, testCase.mode).toBe(testCase.code);
      expect(result.bytes.toString('utf8'), testCase.mode).not.toContain('upstream-secret');
    }
  });
});
