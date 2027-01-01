import { describe, expect, it, vi } from 'vitest';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGatewayOptions,
} from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  ImUserBridgePollError,
  parseImUserBridgeAttachments,
  parseImUserBridgeErrorBody,
  parseImUserBridgeRetryAfterMs,
  parseImUserBridgeStatusResponse,
  PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS,
  PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES,
  PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES,
  PLUGIN_IM_USER_BRIDGE_MAX_RETRY_AFTER_MS,
  type ImUserBridgeAttachment,
  type ImUserBridgeSendRequest,
} from '../src/core/plugins/im-user-bridge/protocol.js';

function bridgeRecord(id: string): InstalledPluginRecord {
  return {
    id,
    packageName: `botmux-plugin-${id}`,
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

function imageAttachment(overrides: Partial<ImUserBridgeAttachment> = {}): ImUserBridgeAttachment {
  return {
    kind: 'image',
    name: 'picture.png',
    mimeType: 'image/png',
    dataBase64: Buffer.from('hello').toString('base64'),
    size: 5,
    width: 20,
    height: 10,
    ...overrides,
  };
}

function sendPayload(attachments?: ImUserBridgeAttachment[]): ImUserBridgeSendRequest {
  return {
    platform: 'lark',
    sessionId: 'sess-1',
    chatId: 'oc_1',
    scope: 'chat',
    text: attachments?.length ? '' : 'hello',
    ...(attachments ? { attachments } : {}),
  };
}

function gatewayWithRequest(
  request: NonNullable<ImUserBridgeGatewayOptions['request']>,
  options: Partial<ImUserBridgeGatewayOptions> = {},
) {
  const registry: PluginRegistryFile = {
    schemaVersion: 1,
    plugins: { 'bridge-a': bridgeRecord('bridge-a') },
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

describe('imUserBridge v0.2 protocol capabilities and attachment bounds', () => {
  it('keeps legacy status responses unchanged and safely clamps advertised feature limits', () => {
    const legacy = parseImUserBridgeStatusResponse({
      ok: true,
      platform: 'lark',
      ready: true,
      authenticated: true,
      capabilities: ['status', 'send', 'react'],
    }, 'lark', ['status', 'send', 'react']);
    expect(legacy.features).toBeUndefined();
    expect(legacy.capabilities).toEqual(['status', 'send', 'react']);

    const enhanced = parseImUserBridgeStatusResponse({
      ok: true,
      ready: true,
      authenticated: true,
      features: {
        image: true,
        file: false,
        quote: true,
        react: true,
        maxImageBytes: Number.MAX_SAFE_INTEGER,
        maxFileBytes: -10,
        maxAttachments: 2.9,
      },
    }, 'lark', ['status', 'send', 'react']);
    expect(enhanced.features).toEqual({
      image: true,
      file: false,
      quote: true,
      react: true,
      maxImageBytes: PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES,
      maxFileBytes: 1,
      maxAttachments: 2,
    });
    expect(parseImUserBridgeStatusResponse({
      ok: true,
      ready: true,
      authenticated: true,
      features: 'not-an-object',
    }, 'lark', ['status', 'send']).features).toBeUndefined();
  });

  it('parses open_id app provenance without trusting a plugin-supplied reaction identity', () => {
    const parsed = parseImUserBridgeStatusResponse({
      ok: true,
      ready: true,
      authenticated: true,
      user: {
        id: 'ou_same', name: 'Same App', openIdAppId: 'cli_demo_app', reactionOpenId: 'ou_forged',
      },
    }, 'lark', ['status', 'send', 'react']);
    expect(parsed.user).toEqual({ id: 'ou_same', name: 'Same App', openIdAppId: 'cli_demo_app' });

    const invalid = parseImUserBridgeStatusResponse({
      ok: true,
      ready: true,
      authenticated: true,
      user: { id: 'ou_cross', name: 'Cross App', openIdAppId: 'not-an-app' },
    }, 'lark', ['status', 'send', 'react']);
    expect(invalid.user).toEqual({ id: 'ou_cross', name: 'Cross App' });
  });

  it('normalizes safe attachments and rejects traversal, malformed MIME/base64, and inconsistent metadata', () => {
    const parsed = parseImUserBridgeAttachments([imageAttachment({ name: '  picture.png  ', mimeType: 'IMAGE/PNG' })]);
    expect(parsed).toEqual({
      ok: true,
      value: [imageAttachment({ name: 'picture.png', mimeType: 'image/png' })],
    });

    const invalidCases: Array<{ attachment: ImUserBridgeAttachment; code: string }> = [
      { attachment: imageAttachment({ name: '../secret.png' }), code: 'invalid_attachment_name' },
      { attachment: imageAttachment({ name: 'folder/secret.png' }), code: 'invalid_attachment_name' },
      { attachment: imageAttachment({ name: 'bad\u0000.png' }), code: 'invalid_attachment_name' },
      { attachment: imageAttachment({ mimeType: 'text/plain' }), code: 'invalid_attachment_mime_type' },
      { attachment: imageAttachment({ dataBase64: 'data:image/png;base64,aGVsbG8=' }), code: 'invalid_attachment_base64' },
      { attachment: imageAttachment({ dataBase64: 'not base64!' }), code: 'invalid_attachment_base64' },
      { attachment: imageAttachment({ dataBase64: '' }), code: 'invalid_attachment_base64' },
      { attachment: imageAttachment({ size: 4 }), code: 'invalid_attachment_size' },
      { attachment: imageAttachment({ width: 0 }), code: 'invalid_attachment_dimensions' },
      { attachment: imageAttachment({ kind: 'file', mimeType: 'application/octet-stream' }), code: 'invalid_attachment_dimensions' },
    ];
    for (const { attachment, code } of invalidCases) {
      expect(parseImUserBridgeAttachments([attachment]), code).toEqual({ ok: false, code });
    }
    expect(parseImUserBridgeAttachments(
      Array.from({ length: PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS + 1 }, () => imageAttachment()),
    )).toEqual({ ok: false, code: 'too_many_attachments' });
  });

  it('enforces protocol-wide per-image and decoded-total limits before gateway transport', () => {
    const tooLargeImage = Buffer.alloc(PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES + 1, 1).toString('base64');
    expect(parseImUserBridgeAttachments([
      imageAttachment({ dataBase64: tooLargeImage, size: PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES + 1 }),
    ])).toEqual({ ok: false, code: 'attachment_too_large' });

    const eachBytes = Math.floor(PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES / 2) + 1;
    const dataBase64 = Buffer.alloc(eachBytes, 2).toString('base64');
    const files = Array.from({ length: 3 }, (_, index): ImUserBridgeAttachment => ({
      kind: 'file',
      name: `part-${index}.bin`,
      mimeType: 'application/octet-stream',
      dataBase64,
      size: eachBytes,
    }));
    expect(parseImUserBridgeAttachments(files)).toEqual({
      ok: false,
      code: 'attachments_total_too_large',
    });
  });

  it('fails closed for old plugins and enforces runtime feature kinds and per-plugin limits', async () => {
    const sentBodies: any[] = [];
    let features: Record<string, unknown> | undefined;
    const request = vi.fn(async (url: string, init: any) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse({
          ok: true,
          ready: true,
          authenticated: true,
          capabilities: ['status', 'send', 'react'],
          ...(features ? { features } : {}),
        });
      }
      if (url.endsWith('/send')) {
        sentBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, messageId: `om_${sentBodies.length}` });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const gateway = gatewayWithRequest(request);

    const oldPluginResult = await gateway.send('lark', sendPayload([imageAttachment()]), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(oldPluginResult).toMatchObject({ ok: false, status: 400, code: 'attachment_image_unsupported' });
    expect(sentBodies).toHaveLength(0);

    const legacyText = await gateway.send('lark', sendPayload(), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(legacyText.ok).toBe(true);

    features = { image: true, file: false, maxImageBytes: 4 };
    const tooLarge = await gateway.send('lark', sendPayload([imageAttachment()]), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(tooLarge).toMatchObject({ ok: false, status: 400, code: 'attachment_too_large' });

    const unsupportedFile = await gateway.send('lark', sendPayload([
      imageAttachment({ kind: 'file', mimeType: 'application/octet-stream', width: undefined, height: undefined }),
    ]), { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' });
    expect(unsupportedFile).toMatchObject({ ok: false, status: 400, code: 'attachment_file_unsupported' });

    const smallImage = imageAttachment({ dataBase64: Buffer.from('four').toString('base64'), size: 4 });
    const supported = await gateway.send('lark', sendPayload([smallImage]), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(supported.ok).toBe(true);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]).toMatchObject({ text: '', attachments: [smallImage] });
  });

  it('uses independent attachment body/timeout budgets and forwards optional react actions compatibly', async () => {
    const reactBodies: any[] = [];
    const request = vi.fn(async (url: string, init: any) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse({
          ok: true,
          ready: true,
          authenticated: true,
          capabilities: ['status', 'send', 'react'],
          features: { image: true },
        });
      }
      if (url.endsWith('/react')) {
        reactBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true });
      }
      if (url.endsWith('/send')) return jsonResponse({ ok: true, messageId: 'om_attachment' });
      throw new Error(`unexpected URL: ${url}`);
    });
    const gateway = gatewayWithRequest(request, { requestMaxBytes: 1 });

    const attachmentResult = await gateway.send('lark', sendPayload([imageAttachment()]), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(attachmentResult.ok).toBe(true);
    const textResult = await gateway.send('lark', sendPayload(), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(textResult).toMatchObject({ ok: false, status: 413 });

    const reactGateway = gatewayWithRequest(async (url: string, init: any) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse({
          ok: true,
          ready: true,
          authenticated: true,
          capabilities: ['status', 'send', 'react'],
          features: { react: true },
        });
      }
      if (url.endsWith('/react')) {
        reactBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    await reactGateway.react('lark', {
      platform: 'lark', chatId: 'oc_1', messageId: 'om_1', emojiType: 'THUMBSUP', action: 'remove',
    }, { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' });
    await reactGateway.react('lark', {
      platform: 'lark', chatId: 'oc_1', messageId: 'om_1', emojiType: 'THUMBSUP',
    }, { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' });
    await reactGateway.react('lark', {
      platform: 'lark', chatId: 'oc_1', messageId: 'om_1', emojiType: 'THUMBSUP', action: 'add',
    }, { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' });
    expect(reactBodies[0].action).toBe('remove');
    expect(reactBodies[1]).not.toHaveProperty('action');
    expect(reactBodies[2]).not.toHaveProperty('action');

    const hangingGateway = gatewayWithRequest(async (url: string, init: any) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse({
          ok: true,
          ready: true,
          authenticated: true,
          capabilities: ['status', 'send'],
          features: { image: true },
        });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), { once: true });
      });
    }, { sendWithAttachmentsTimeoutMs: 5 });
    const timedOut = await hangingGateway.send('lark', sendPayload([imageAttachment()]), {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(timedOut).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });
  });

  it('cancels a pending status probe via AbortSignal without dispatching /react', async () => {
    const bodies: unknown[] = [];
    let resolveFirst!: (response: Response) => void;
    const first = new Promise<Response>(resolve => { resolveFirst = resolve; });
    let probes = 0;
    const ready = () => jsonResponse({ ok: true, ready: true, authenticated: true, features: { react: true } });
    const gateway = gatewayWithRequest(async (url, init) => {
      if (url.endsWith('/react')) {
        bodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true });
      }
      return ++probes === 1 ? first : ready();
    });
    const controller = new AbortController();
    const onDispatch = vi.fn();
    const pending = gateway.react('lark', {
      platform: 'lark', chatId: 'oc_test', messageId: 'om_test',
      emojiType: 'OnIt', action: 'add', turnKey: 'turn-abort',
    }, {
      enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a',
      signal: controller.signal, onDispatch,
    });
    await vi.waitFor(() => expect(probes).toBe(1));
    controller.abort();
    resolveFirst(ready());
    const outcome = await pending;
    expect(outcome).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });
    expect(onDispatch).not.toHaveBeenCalled();
    expect(bodies).toEqual([]);
  });

  it('parses bounded retryAfterMs from JSON error bodies and HTTP Retry-After headers on pollInbound', async () => {
    const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    expect(parseImUserBridgeRetryAfterMs({ ok: false, retryAfterMs: 12_345 }, '99', nowMs)).toBe(12_345);
    expect(parseImUserBridgeRetryAfterMs({ ok: false, retryAfterMs: 999_999 }, undefined, nowMs))
      .toBe(PLUGIN_IM_USER_BRIDGE_MAX_RETRY_AFTER_MS);
    expect(parseImUserBridgeRetryAfterMs({ ok: false, retryAfterMs: -5 }, '15', nowMs)).toBe(15_000);
    expect(parseImUserBridgeRetryAfterMs(undefined, '2.5', nowMs)).toBe(2_500);
    expect(parseImUserBridgeRetryAfterMs(undefined, 'Wed, 30 Dec 2026 12:00:30 GMT', nowMs)).toBe(30_000);
    expect(parseImUserBridgeRetryAfterMs(undefined, 'Wed, 30 Dec 2026 11:59:00 GMT', nowMs)).toBe(0);
    expect(parseImUserBridgeRetryAfterMs(undefined, 'invalid-date', nowMs)).toBeUndefined();
    expect(parseImUserBridgeErrorBody(
      { ok: false, code: 'inbound_rate_limited', message: 'slow down', retryAfterMs: 18_000 },
      'fallback', 'fallback',
    )).toEqual({ ok: false, code: 'inbound_rate_limited', message: 'slow down', retryAfterMs: 18_000 });
    const err = new ImUserBridgePollError('inbound_rate_limited', { status: 429, retryAfterMs: 18_000 });
    expect(err.message).toBe('inbound_rate_limited');
    expect(err.code).toBe('inbound_rate_limited');
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(18_000);

    const record: InstalledPluginRecord = {
      ...bridgeRecord('bridge-inbound'),
      contributions: {
        ...bridgeRecord('bridge-inbound').contributions,
        imUserBridge: {
          schemaVersion: 1,
          platforms: ['lark'],
          capabilities: ['status', 'inbound'],
          endpoints: { status: '/status', inboundPoll: '/inbound/poll' },
        },
      },
    };
    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({ schemaVersion: 1, plugins: { 'bridge-inbound': record } }),
      resolveTarget: () => ({
        ok: true,
        target: { host: '127.0.0.1', port: 18972, token: 'test-only-bridge-token' },
      }),
      now: () => nowMs,
      request: async () => new Response(
        JSON.stringify({ ok: false, code: 'inbound_rate_limited', message: 'rate limited' }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '22' } },
      ),
    });
    const outcome = await gateway.pollInbound('lark', {
      platform: 'lark', sessionId: 'personal-substitute:cli_test', since: 'now', waitSec: 5,
    }, { enabledPluginIds: ['bridge-inbound'], bridgePluginId: 'bridge-inbound' });
    expect(outcome).toMatchObject({
      ok: false, status: 429, code: 'inbound_rate_limited', retryAfterMs: 22_000,
    });
  });

  it.each(['disabled', 'unready', 'unauthenticated', 'no-react', 'offline'])('never issues a write to an unavailable selected plugin (%s)', async reason => {
    const posts = vi.fn();
    const gateway = gatewayWithRequest(async (url) => {
      if (url.endsWith('/react')) posts();
      if (reason === 'offline') throw new Error('offline');
      return jsonResponse({ ok: true, ready: reason !== 'unready', authenticated: reason !== 'unauthenticated',
        capabilities: reason === 'no-react' ? ['status', 'send'] : ['status', 'send', 'react'], features: { react: true } });
    });
    const result = await gateway.react('lark', {
      platform: 'lark', chatId: 'oc_example', messageId: 'om_source', emojiType: 'OnIt', action: 'add', turnKey: 'turn-a',
    }, { enabledPluginIds: ['bridge-a'], bridgePluginId: reason === 'disabled' ? 'bridge-b' : 'bridge-a' });
    expect(result.ok).toBe(false);
    expect(posts).not.toHaveBeenCalled();
  });

  it('requires explicit support for turn-bound adds and preserves safe reaction handles end to end', async () => {
    let feature: boolean | undefined;
    let reactionId: unknown = 'rx_plugin';
    const bodies: unknown[] = [];
    const gateway = gatewayWithRequest(async (url, init) => {
      if (url.endsWith('/react')) {
        bodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, reactionId });
      }
      return jsonResponse({ ok: true, ready: true, authenticated: true, features: { react: feature } });
    });
    const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' };
    const add = { platform: 'lark', chatId: 'oc_example', messageId: 'om_source', emojiType: 'OnIt', turnKey: 'turn-a' };
    expect((await gateway.react('lark', add, opts)).ok).toBe(false);
    feature = false;
    expect((await gateway.react('lark', add, opts)).ok).toBe(false);
    expect(bodies).toEqual([]);
    feature = true;
    const result = await gateway.react('lark', add, opts);
    expect(result).toMatchObject({ ok: true, reactionId });
    const remove = { ...add, action: 'remove' as const, reactionId: 'rx_plugin' };
    await gateway.react('lark', remove, opts);
    expect(bodies).toEqual([{ ...add, action: 'add' }, remove]);
    for (reactionId of ['../unsafe', '', 'test-only-bridge-token', 12]) {
      expect((await gateway.react('lark', add, opts)).ok).toBe(false);
    }
  });

  it('fails closed for react remove unless the plugin advertises features.react', async () => {
    const reactBodies: any[] = [];
    let reactFeature: boolean | undefined;
    const request = vi.fn(async (url: string, init: any) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse({
          ok: true,
          ready: true,
          authenticated: true,
          capabilities: ['status', 'send', 'react'],
          ...(reactFeature === undefined ? {} : { features: { react: reactFeature } }),
        });
      }
      if (url.endsWith('/react')) {
        reactBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const gateway = gatewayWithRequest(request);
    const removeRequest = {
      platform: 'lark' as const,
      chatId: 'oc_1',
      messageId: 'om_1',
      emojiType: 'THUMBSUP',
      action: 'remove' as const,
    };
    const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' };

    // Legacy plugin without a features descriptor: remove is rejected before /react.
    const legacyRemove = await gateway.react('lark', removeRequest, opts);
    expect(legacyRemove).toMatchObject({ ok: false, status: 400, code: 'react_remove_unsupported' });
    expect(reactBodies).toHaveLength(0);

    // A features descriptor that explicitly narrows react also rejects.
    reactFeature = false;
    const narrowedRemove = await gateway.react('lark', removeRequest, opts);
    expect(narrowedRemove).toMatchObject({ ok: false, status: 400, code: 'react_remove_unsupported' });
    expect(reactBodies).toHaveLength(0);

    // Enhanced plugin advertising features.react: remove reaches the plugin with the field.
    reactFeature = true;
    const enhancedRemove = await gateway.react('lark', removeRequest, opts);
    expect(enhancedRemove).toMatchObject({ ok: true, status: 200 });
    expect(reactBodies).toHaveLength(1);
    expect(reactBodies[0].action).toBe('remove');

    // Add on the same legacy-shaped wire stays v1-compatible (action omitted).
    reactFeature = undefined;
    const legacyAdd = await gateway.react('lark', {
      platform: 'lark', chatId: 'oc_1', messageId: 'om_1', emojiType: 'THUMBSUP',
    }, opts);
    expect(legacyAdd).toMatchObject({ ok: true, status: 200 });
    expect(reactBodies).toHaveLength(2);
    expect(reactBodies[1]).not.toHaveProperty('action');
  });

  it('narrows v1 quote-send and react-add when features explicitly disable them', async () => {
    const sendBodies: any[] = [];
    const reactBodies: any[] = [];
    const request = vi.fn(async (url: string, init: any) => {
      if (url.endsWith('/status?platform=lark')) {
        return jsonResponse({
          ok: true,
          ready: true,
          authenticated: true,
          capabilities: ['status', 'send', 'react'],
          features: { quote: false, react: false },
        });
      }
      if (url.endsWith('/send')) {
        sendBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, messageId: 'om_quoted' });
      }
      if (url.endsWith('/react')) {
        reactBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const gateway = gatewayWithRequest(request);
    const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a' };

    // Quote/reply is a v1 operation, but an explicit features.quote=false narrows it.
    const quoteSend = await gateway.send('lark', {
      platform: 'lark',
      sessionId: 'sess-1',
      chatId: 'oc_1',
      scope: 'chat',
      text: 'reply body',
      replyToMessageId: 'om_target',
    }, opts);
    expect(quoteSend).toMatchObject({ ok: false, status: 400, code: 'quote_unsupported' });
    expect(sendBodies).toHaveLength(0);

    // React add on a plugin that explicitly disables react is rejected before /react.
    const reactAdd = await gateway.react('lark', {
      platform: 'lark', chatId: 'oc_1', messageId: 'om_1', emojiType: 'THUMBSUP', action: 'add',
    }, opts);
    expect(reactAdd).toMatchObject({ ok: false, status: 400, code: 'react_unsupported' });
    expect(reactBodies).toHaveLength(0);

    // Control: a plain text send without quote/attachments keeps the fast path.
    const plainSend = await gateway.send('lark', sendPayload(), opts);
    expect(plainSend).toMatchObject({ ok: true, status: 200 });
    expect(sendBodies).toHaveLength(1);
  });
});
