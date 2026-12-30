import { describe, expect, it, vi } from 'vitest';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import type { PluginLoopbackTargetResult } from '../src/core/plugins/webhooks/service-target.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGatewayOptions,
} from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES,
  type ImUserBridgeFeatures,
  type ImUserBridgeInboundPollRequest,
  type ImUserBridgeMembersRequest,
  type ImUserBridgeReactRequest,
  type ImUserBridgeSendRequest,
} from '../src/core/plugins/im-user-bridge/protocol.js';

const RUNTIME_ENDPOINTS = {
  members: '/botmux/im-user-bridge/members',
  emojis: '/botmux/im-user-bridge/emojis',
  media: '/botmux/im-user-bridge/media',
} as const;

function makeBridgeRecord(
  id: string,
  extra?: { capabilities?: Array<'status' | 'send' | 'react' | 'inbound'> },
): InstalledPluginRecord {
  const capabilities = extra?.capabilities ?? ['status', 'send', 'react', 'inbound'];
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: `/mock/plugins/${id}` },
    manifest: { schemaVersion: 1, id, displayName: `Bridge ${id}`, service: { mode: 'manual' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'manual' },
      imUserBridge: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities,
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
          ...(capabilities.includes('react') ? { react: '/botmux/im-user-bridge/react' } : {}),
          ...(capabilities.includes('inbound') ? { inboundPoll: '/botmux/im-user-bridge/inbound/poll' } : {}),
        },
      },
    },
    installedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeRegistry(records: Record<string, InstalledPluginRecord>): PluginRegistryFile {
  return { schemaVersion: 1, plugins: records };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function readyStatusBody(features?: ImUserBridgeFeatures) {
  return {
    ok: true,
    platform: 'lark',
    ready: true,
    authenticated: true,
    capabilities: ['status', 'send', 'react', 'inbound'],
    features: features ?? {
      mentions: true,
      emojis: true,
      react: true,
      endpoints: RUNTIME_ENDPOINTS,
    },
  };
}

function makeSlowlorisResponse(
  headers: Record<string, string>,
  status = 200,
): { response: Response; getCancelCount: () => number } {
  let cancelCount = 0;
  const stream = new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueue or close to simulate a stalled half-open stream.
    },
    cancel() {
      cancelCount += 1;
    },
  });
  return {
    response: new Response(stream, { status, headers }),
    getCancelCount: () => cancelCount,
  };
}

const BASE_SEND: ImUserBridgeSendRequest = {
  platform: 'lark',
  sessionId: 'sess-hardening',
  chatId: 'oc_hardening_chat',
  scope: 'chat',
  text: 'hello',
};

const BASE_REACT: ImUserBridgeReactRequest = {
  platform: 'lark',
  sessionId: 'sess-hardening',
  chatId: 'oc_hardening_chat',
  messageId: 'om_hardening_msg',
  emojiType: 'THUMBSUP',
  action: 'add',
};

const BASE_MEMBERS: ImUserBridgeMembersRequest = {
  platform: 'lark',
  sessionId: 'sess-hardening',
  chatId: 'oc_hardening_chat',
  scope: 'chat',
  chatType: 'group',
};

const BASE_POLL: ImUserBridgeInboundPollRequest = {
  platform: 'lark',
  sessionId: 'sess-hardening',
  since: 'now',
  waitSec: 10,
  limit: 20,
};

function makeTarget(port = 45101, token = 'bridge_test_token_0123456789abcdefghijk'): PluginLoopbackTargetResult {
  return {
    ok: true,
    host: '127.0.0.1',
    port,
    token,
    pid: 4242,
    processStart: 'proc-start-1',
  };
}

function makeGateway(
  request: NonNullable<ImUserBridgeGatewayOptions['request']>,
  overrides: Partial<ImUserBridgeGatewayOptions> = {},
) {
  return createImUserBridgeGateway({
    readRegistry: () => makeRegistry({ 'bridge-a': makeBridgeRecord('bridge-a') }),
    resolveTarget: () => makeTarget(),
    request,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  });
}

describe('imUserBridge gateway timeout budget normalization and strict deadline controller', () => {
  it('fails closed on NaN, zero, sub-1ms, and negative timeoutMs across all entrypoints without sending requests or emitting TimeoutNaNWarning', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(`${warning.name}:${warning.message}`);
    };
    process.on('warning', onWarning);

    try {
      const request = vi.fn(async () => jsonResponse({ ok: true, messageId: 'om_should_not_send' }));
      const gateway = makeGateway(request);

      for (const badTimeout of [Number.NaN, 0, -0, -1, -500, 0.4, Number.NEGATIVE_INFINITY]) {
        const probe = await gateway.probeStatus('lark', ['bridge-a'], { timeoutMs: badTimeout });
        expect(probe.available).toBe(true);
        expect(probe.bridges).toHaveLength(1);
        expect(probe.bridges[0]).toMatchObject({
          pluginId: 'bridge-a',
          ready: false,
          authenticated: false,
          reason: 'plugin_im_user_bridge_timeout',
        });

        const sendRes = await gateway.send('lark', BASE_SEND, {
          enabledPluginIds: ['bridge-a'],
          bridgePluginId: 'bridge-a',
          timeoutMs: badTimeout,
        });
        expect(sendRes).toMatchObject({
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
        });
        if (!sendRes.ok) {
          expect(sendRes.providerAttempted).not.toBe(true);
        }

        const reactRes = await gateway.react('lark', BASE_REACT, {
          enabledPluginIds: ['bridge-a'],
          bridgePluginId: 'bridge-a',
          timeoutMs: badTimeout,
        });
        expect(reactRes).toMatchObject({
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
        });

        const membersRes = await gateway.members('lark', BASE_MEMBERS, {
          enabledPluginIds: ['bridge-a'],
          bridgePluginId: 'bridge-a',
          timeoutMs: badTimeout,
        });
        expect(membersRes).toMatchObject({
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
        });

        const emojisRes = await gateway.emojis('lark', {
          enabledPluginIds: ['bridge-a'],
          bridgePluginId: 'bridge-a',
          timeoutMs: badTimeout,
        });
        expect(emojisRes).toMatchObject({
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
        });

        const mediaRes = await gateway.emojiMedia('lark', 'emoji_smile.png', {
          enabledPluginIds: ['bridge-a'],
          bridgePluginId: 'bridge-a',
          timeoutMs: badTimeout,
        });
        expect(mediaRes).toMatchObject({
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
        });

        const pollRes = await gateway.pollInbound('lark', BASE_POLL, {
          enabledPluginIds: ['bridge-a'],
          bridgePluginId: 'bridge-a',
          timeoutMs: badTimeout,
        });
        expect(pollRes).toMatchObject({
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
        });
      }

      expect(request).not.toHaveBeenCalled();
      expect(warnings.filter(w => w.includes('TimeoutNaN') || w.includes('TimeoutOverflow'))).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('caps +Infinity timeoutMs to configured maximum and still executes valid requests', async () => {
    const request = vi.fn(async (url: string) => {
      if (url.includes('/send')) {
        return jsonResponse({ ok: true, platform: 'lark', messageId: 'om_inf_ok' });
      }
      return jsonResponse(readyStatusBody());
    });
    const gateway = makeGateway(request);

    const outcome = await gateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      timeoutMs: Number.POSITIVE_INFINITY,
    });
    expect(outcome).toMatchObject({
      ok: true,
      status: 200,
      pluginId: 'bridge-a',
      result: { ok: true, platform: 'lark', messageId: 'om_inf_ok' },
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('blocks pollInbound before dispatching HTTP request when remaining budget reaches zero during resolveTarget', async () => {
    let clock = 10_000;
    const request = vi.fn(async () => jsonResponse({ ok: true, platform: 'lark', messages: [] }));
    const resolveTarget = vi.fn(() => {
      // Simulate time elapsing past the 500ms budget while resolving target.
      clock += 600;
      return makeTarget();
    });
    const gateway = makeGateway(request, {
      now: () => clock,
      resolveTarget,
    });

    const outcome = await gateway.pollInbound('lark', BASE_POLL, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      timeoutMs: 500,
    });

    expect(outcome).toMatchObject({
      ok: false,
      status: 504,
      code: 'plugin_im_user_bridge_timeout',
      pluginId: 'bridge-a',
    });
    expect(resolveTarget).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('imUserBridge gateway streaming abort binding and unconsumed body cleanup', () => {
  it('aborts and cancels Slowloris half-open response streams within deadline across probe, send, react, members, emojiMedia, and pollInbound', async () => {
    const cancelTrackers: Record<string, () => number> = {};

    const gateway = makeGateway(
      async (url) => {
        if (url.includes('/status')) {
          if (url.includes('platform=lark') && !cancelTrackers.probeOnly) {
            return jsonResponse(readyStatusBody());
          }
          const slow = makeSlowlorisResponse({ 'content-type': 'application/json' });
          cancelTrackers.status = slow.getCancelCount;
          return slow.response;
        }
        if (url.includes('/send')) {
          const slow = makeSlowlorisResponse({ 'content-type': 'application/json' });
          cancelTrackers.send = slow.getCancelCount;
          return slow.response;
        }
        if (url.includes('/react')) {
          const slow = makeSlowlorisResponse({ 'content-type': 'application/json' });
          cancelTrackers.react = slow.getCancelCount;
          return slow.response;
        }
        if (url.includes(RUNTIME_ENDPOINTS.members)) {
          const slow = makeSlowlorisResponse({ 'content-type': 'application/json' });
          cancelTrackers.members = slow.getCancelCount;
          return slow.response;
        }
        if (url.includes(RUNTIME_ENDPOINTS.media)) {
          const slow = makeSlowlorisResponse({ 'content-type': 'image/png' });
          cancelTrackers.media = slow.getCancelCount;
          return slow.response;
        }
        if (url.includes('/inbound/poll')) {
          const slow = makeSlowlorisResponse({ 'content-type': 'application/json' });
          cancelTrackers.inbound = slow.getCancelCount;
          return slow.response;
        }
        throw new Error(`unexpected URL: ${url}`);
      },
      { statusTimeoutMs: 500 },
    );

    const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a', timeoutMs: 40 };

    const sendRes = await gateway.send('lark', BASE_SEND, opts);
    expect(sendRes).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', providerAttempted: true });
    expect(cancelTrackers.send()).toBe(1);

    const reactRes = await gateway.react('lark', BASE_REACT, opts);
    expect(reactRes).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });
    expect(cancelTrackers.react()).toBe(1);

    const membersRes = await gateway.members('lark', BASE_MEMBERS, opts);
    expect(membersRes).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });
    expect(cancelTrackers.members()).toBe(1);

    const mediaRes = await gateway.emojiMedia('lark', 'emoji_slow.png', opts);
    expect(mediaRes).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });
    expect(cancelTrackers.media()).toBe(1);

    const pollRes = await gateway.pollInbound('lark', BASE_POLL, opts);
    expect(pollRes).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });
    expect(cancelTrackers.inbound()).toBe(1);

    // Now test Slowloris directly on /status probe.
    cancelTrackers.probeOnly = () => 1;
    const probeRes = await gateway.probeStatus('lark', ['bridge-a'], { timeoutMs: 40 });
    expect(probeRes.bridges[0]).toMatchObject({
      pluginId: 'bridge-a',
      ready: false,
      authenticated: false,
      reason: 'plugin_im_user_bridge_timeout',
    });
    expect(cancelTrackers.status()).toBe(1);
  });

  it('aborts Slowloris error response body in runFeaturedOperation instead of hanging', async () => {
    let cancelCount = 0;
    const gateway = makeGateway(async (url) => {
      if (url.includes('/status')) return jsonResponse(readyStatusBody());
      return new Response(
        new ReadableStream<Uint8Array>({
          start() {},
          cancel() {
            cancelCount += 1;
          },
        }),
        { status: 500, headers: { 'content-type': 'application/json' } },
      );
    });

    const outcome = await gateway.emojis('lark', {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      timeoutMs: 40,
    });
    expect(outcome).toMatchObject({
      ok: false,
      status: 504,
      code: 'plugin_im_user_bridge_timeout',
    });
    expect(cancelCount).toBe(1);
  });

  it('cancels unconsumed response body exactly once when emojiMedia rejects an invalid Content-Type', async () => {
    let cancelCount = 0;
    const gateway = makeGateway(async (url) => {
      if (url.includes('/status')) return jsonResponse(readyStatusBody());
      if (url.includes(RUNTIME_ENDPOINTS.media)) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<html>not an image</html>'));
          },
          cancel() {
            cancelCount += 1;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const outcome = await gateway.emojiMedia('lark', 'emoji_bad_type.png', {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(outcome).toMatchObject({
      ok: false,
      status: 502,
      code: 'invalid_plugin_im_user_bridge_emoji_media',
    });
    expect(cancelCount).toBe(1);
  });

  for (const route of ['send', 'emojiMedia', 'redirect'] as const) {
    it(`settles ${route} even if cancelling the unread response stalls (#6842)`, async () => {
      vi.useFakeTimers();
      let rejectCancel!: (error: Error) => void;
      const stalled = new Promise<void>((_, reject) => { rejectCancel = reject; });
      const cancel = vi.fn(() => stalled);
      const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
        status: route === 'redirect' ? 302 : 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES + 1),
        },
      });
      // A closed stream ignores duplicate calls without re-entering its source.
      const cancelBody = vi.spyOn(response.body!, 'cancel');
      const gateway = makeGateway(async url => url.includes('/status')
        ? jsonResponse(readyStatusBody()) : response, { responseMaxBytes: 1_024 });
      const opts = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a', timeoutMs: 100 };
      try {
        const result = route === 'emojiMedia'
          ? gateway.emojiMedia('lark', 'emoji_huge.png', opts)
          : gateway.send('lark', BASE_SEND, opts);
        // Declared sizes fail before opening a reader. Redirect cleanup must
        // finish before the operation deadline without pinning the internal
        // cancellation grace duration.
        await vi.advanceTimersByTimeAsync(route === 'redirect' ? opts.timeoutMs - 1 : 0);
        const outcome = await Promise.race([result, Promise.resolve('pending')]);
        expect(cancelBody).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(response.body?.locked).toBe(false);
        expect(outcome).toMatchObject(route === 'emojiMedia'
          ? { ok: false, status: 413, code: 'plugin_im_user_bridge_media_too_large' }
          : {
              ok: false, status: 502, providerAttempted: true,
              code: route === 'redirect' ? 'plugin_im_user_bridge_redirect' : 'plugin_im_user_bridge_response_too_large',
            });
      } finally {
        cancelBody.mockRestore();
        rejectCancel(new Error('late cancellation failure'));
        vi.useRealTimers();
      }
    });
  }

  it('cancels stream and returns 413 when chunked emojiMedia exceeds byte limit without content-length', async () => {
    let cancelCount = 0;
    const gateway = makeGateway(async (url) => {
      if (url.includes('/status')) return jsonResponse(readyStatusBody());
      const chunk = new Uint8Array(64 * 1024);
      let pushed = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pushed > PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES + chunk.byteLength) {
            controller.close();
            return;
          }
          pushed += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelCount += 1;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const outcome = await gateway.emojiMedia('lark', 'emoji_huge.png', {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(outcome).toMatchObject({
      ok: false,
      status: 413,
      code: 'plugin_im_user_bridge_media_too_large',
    });
    expect(cancelCount).toBe(1);
  });
});

describe('imUserBridge gateway probe timeout state machine and TimeoutError classification', () => {
  it('classifies native AbortSignal.timeout() TimeoutError and post-abort ECONNRESET as plugin_im_user_bridge_timeout', async () => {
    const timeoutErrorGateway = makeGateway(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(init.signal?.reason ?? new DOMException('timed out', 'TimeoutError'));
      }, { once: true });
    }));

    const nativeTimeoutProbe = await timeoutErrorGateway.probeStatus('lark', ['bridge-a'], {
      signal: AbortSignal.timeout(25),
    });
    expect(nativeTimeoutProbe.bridges).toEqual([
      expect.objectContaining({
        pluginId: 'bridge-a',
        ready: false,
        authenticated: false,
        reason: 'plugin_im_user_bridge_timeout',
      }),
    ]);

    const econnresetGateway = makeGateway(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        reject(err);
      }, { once: true });
    }), { statusTimeoutMs: 30 });

    const resetProbe = await econnresetGateway.probeStatus('lark', ['bridge-a']);
    expect(resetProbe.bridges).toEqual([
      expect.objectContaining({
        pluginId: 'bridge-a',
        ready: false,
        authenticated: false,
        reason: 'plugin_im_user_bridge_timeout',
      }),
    ]);
  });

  it('classifies a TimeoutError-named transport rejection without an aborted signal', async () => {
    const timeoutNameGateway = makeGateway(async () => {
      throw Object.assign(new Error('upstream timeout'), { name: 'TimeoutError' });
    });

    const probe = await timeoutNameGateway.probeStatus('lark', ['bridge-a'], {});
    expect(probe.bridges).toEqual([
      expect.objectContaining({
        pluginId: 'bridge-a',
        ready: false,
        authenticated: false,
        reason: 'plugin_im_user_bridge_timeout',
      }),
    ]);
  });

  it('returns 504 plugin_im_user_bridge_timeout on auto-selection when all candidates time out, while preserving 503 bridge_not_ready for mixed states', async () => {
    const hangingTransport: NonNullable<ImUserBridgeGatewayOptions['request']> = async (_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('socket reset on timeout'), { code: 'ECONNRESET' }));
        }, { once: true });
      })
    );

    const allTimeoutGateway = makeGateway(hangingTransport, {
      readRegistry: () => makeRegistry({
        'bridge-a': makeBridgeRecord('bridge-a'),
        'bridge-b': makeBridgeRecord('bridge-b'),
      }),
      statusTimeoutMs: 30,
    });

    const autoOpts = { enabledPluginIds: ['bridge-a', 'bridge-b'] };
    const sendTimeout = await allTimeoutGateway.send('lark', BASE_SEND, autoOpts);
    expect(sendTimeout).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });

    const reactTimeout = await allTimeoutGateway.react('lark', BASE_REACT, autoOpts);
    expect(reactTimeout).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });

    const membersTimeout = await allTimeoutGateway.members('lark', BASE_MEMBERS, autoOpts);
    expect(membersTimeout).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });

    const pollTimeout = await allTimeoutGateway.pollInbound('lark', BASE_POLL, autoOpts);
    expect(pollTimeout).toMatchObject({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' });

    // Mixed: bridge-a times out while bridge-b explicitly reports not logged in -> 503 bridge_not_ready.
    const mixedGateway = makeGateway(
      async (url, init) => {
        if (init.headers?.['x-botmux-plugin-id'] === 'bridge-b') {
          return jsonResponse({
            ok: true,
            platform: 'lark',
            ready: false,
            authenticated: false,
            reason: 'not_logged_in',
          });
        }
        return hangingTransport(url, init);
      },
      {
        readRegistry: () => makeRegistry({
          'bridge-a': makeBridgeRecord('bridge-a'),
          'bridge-b': makeBridgeRecord('bridge-b'),
        }),
        statusTimeoutMs: 30,
      },
    );

    const mixedSend = await mixedGateway.send('lark', BASE_SEND, autoOpts);
    expect(mixedSend).toMatchObject({ ok: false, status: 503, code: 'bridge_not_ready' });
  });
});

describe('imUserBridge gateway plugin identity whitelist isolation and beforeSend TOCTOU guard', () => {
  it('blocks registry key vs record.id mismatch from invoking disabled plugins or causing duplicate-id conflicts', async () => {
    const resolvedPluginIds: string[] = [];
    const request = vi.fn(async () => jsonResponse(readyStatusBody()));

    const tamperedRegistry = makeRegistry({
      'enabled-a': makeBridgeRecord('disabled-b'),
      'enabled-c': makeBridgeRecord('disabled-b'),
    });

    const gateway = createImUserBridgeGateway({
      readRegistry: () => tamperedRegistry,
      resolveTarget: (pluginId) => {
        resolvedPluginIds.push(pluginId);
        return makeTarget();
      },
      request,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(gateway.listCandidates('lark', ['enabled-a', 'enabled-c'])).toEqual([]);

    const autoSend = await gateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['enabled-a', 'enabled-c'],
    });
    expect(autoSend).toMatchObject({ ok: false, status: 503, code: 'no_bridge_available' });

    const explicitSend = await gateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['enabled-a'],
      bridgePluginId: 'disabled-b',
    });
    expect(explicitSend).toMatchObject({ ok: false, status: 404, code: 'bridge_plugin_not_found' });

    expect(resolvedPluginIds).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('returns 503 providerAttempted=false without hitting stale port when plugin stops during async beforeSend', async () => {
    let serviceOnline = true;
    const resolveTarget = vi.fn((): PluginLoopbackTargetResult => (
      serviceOnline
        ? makeTarget(45101, 'old_token_0123456789abcdefghijklmnopqrst')
        : { ok: false, status: 503, error: 'plugin_service_offline' }
    ));
    const request = vi.fn(async () => jsonResponse({ ok: true, platform: 'lark', messageId: 'om_never' }));
    const gateway = makeGateway(request, { resolveTarget });

    const outcome = await gateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      beforeSend: async () => {
        serviceOnline = false;
      },
    });

    expect(outcome).toMatchObject({
      ok: false,
      status: 503,
      code: 'plugin_service_offline',
      pluginId: 'bridge-a',
      providerAttempted: false,
    });
    expect(resolveTarget).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
  });

  it('re-resolves port and rotates token after beforeSend and redacts both old and new tokens from error bodies', async () => {
    const oldToken = 'old_bridge_token_0123456789abcdefghijklm';
    const newToken = 'new_bridge_token_9876543210zyxwvutsrqpon';
    let currentTarget = makeTarget(45101, oldToken);
    const seenRequests: Array<{ url: string; auth?: string }> = [];

    const request = vi.fn(async (url: string, init) => {
      seenRequests.push({ url, auth: init.headers?.authorization });
      return jsonResponse({
        ok: false,
        code: 'send_failed',
        message: `leaked ${oldToken} and ${newToken}`,
      }, 500);
    });
    const gateway = makeGateway(request, {
      resolveTarget: () => currentTarget,
    });

    const outcome = await gateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      beforeSend: async () => {
        currentTarget = makeTarget(45202, newToken);
      },
    });

    expect(seenRequests).toEqual([{
      url: 'http://127.0.0.1:45202/botmux/im-user-bridge/send',
      auth: `Bearer ${newToken}`,
    }]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).not.toContain(oldToken);
      expect(outcome.message).not.toContain(newToken);
    }
  });

  it('keeps single resolveTarget when beforeSend is omitted and skips beforeSend when preflight target is offline', async () => {
    const resolveTargetOnline = vi.fn(() => makeTarget(45101));
    const request = vi.fn(async () => jsonResponse({ ok: true, platform: 'lark', messageId: 'om_single' }));
    const onlineGateway = makeGateway(request, { resolveTarget: resolveTargetOnline });

    const okRes = await onlineGateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(okRes.ok).toBe(true);
    expect(resolveTargetOnline).toHaveBeenCalledTimes(1);

    const beforeSendSpy = vi.fn();
    const offlineGateway = makeGateway(request, {
      resolveTarget: () => ({ ok: false, status: 503, error: 'plugin_service_offline' }),
    });
    const offlineRes = await offlineGateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      beforeSend: beforeSendSpy,
    });
    expect(offlineRes).toMatchObject({ ok: false, status: 503, code: 'plugin_service_offline' });
    expect(beforeSendSpy).not.toHaveBeenCalled();
  });

  it('returns a pre-provider 503 outcome when resolveTarget throws before or after beforeSend', async () => {
    const request = vi.fn(async () => jsonResponse({ ok: true, platform: 'lark', messageId: 'om_never' }));

    // Thrown resolver on the initial preflight resolution.
    const initialThrowingGateway = makeGateway(request, {
      resolveTarget: () => {
        throw new Error('resolver boom');
      },
    });
    const initialRes = await initialThrowingGateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
    });
    expect(initialRes).toMatchObject({
      ok: false,
      status: 503,
      code: 'plugin_service_unavailable',
      pluginId: 'bridge-a',
      providerAttempted: false,
    });

    // Thrown resolver on the post-fence refresh (after beforeSend completed).
    let resolveCalls = 0;
    const postFenceThrowingGateway = makeGateway(request, {
      resolveTarget: () => {
        resolveCalls += 1;
        if (resolveCalls === 2) throw new Error('resolver boom after fence');
        return makeTarget();
      },
    });
    const postFenceRes = await postFenceThrowingGateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a'],
      bridgePluginId: 'bridge-a',
      beforeSend: async () => {},
    });
    expect(postFenceRes).toMatchObject({
      ok: false,
      status: 503,
      code: 'plugin_service_unavailable',
      pluginId: 'bridge-a',
      providerAttempted: false,
    });
    expect(resolveCalls).toBe(2);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('imUserBridge shared deadlines (#6715)', () => {
  const timeout = { ok: false, status: 504, code: 'plugin_im_user_bridge_timeout' };
  const explicit = { enabledPluginIds: ['bridge-a'], bridgePluginId: 'bridge-a', timeoutMs: 100 };

  it.each(['deadline', 'abort'] as const)('stops a pending beforeSend on %s without dispatching', async cause => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const request = vi.fn(async () => jsonResponse({}));
    let clock = 0;
    const gateway = makeGateway(request, {
      now: () => clock,
      resolveTarget: () => { clock += 30; return makeTarget(); },
    });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    let fenceSignal: AbortSignal | undefined;
    try {
      const sent = gateway.send('lark', BASE_SEND, {
        ...explicit, signal: parent.signal,
        beforeSend: signal => { fenceSignal = signal; entered(); return stalled; },
      });
      await started;
      if (cause === 'abort') {
        parent.abort(new Error('caller cancelled'));
      } else {
        // Preflight consumed 30 of the original 100 ms.
        await vi.advanceTimersByTimeAsync(69);
        expect(fenceSignal?.aborted).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(fenceSignal?.aborted).toBe(true);
      expect(await sent).toMatchObject({ ...timeout, providerAttempted: false, pluginId: 'bridge-a' });
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(request).not.toHaveBeenCalled();
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('propagates an authority denial before the deadline', async () => {
    const request = vi.fn(async () => jsonResponse({}));
    const denied = new Error('authority changed');
    await expect(makeGateway(request).send('lark', BASE_SEND, {
      ...explicit, beforeSend: async () => { throw denied; },
    })).rejects.toBe(denied);
    expect(request).not.toHaveBeenCalled();
  });

  it('counts registry and target lookup against one deadline for all candidates', async () => {
    let clock = 0;
    const request = vi.fn(async () => jsonResponse(readyStatusBody()));
    const resolveTarget = vi.fn(() => { clock += 70; return makeTarget(); });
    const gateway = makeGateway(request, {
      now: () => clock, resolveTarget,
      readRegistry: () => {
        clock += 30;
        return makeRegistry({ 'bridge-a': makeBridgeRecord('bridge-a'), 'bridge-b': makeBridgeRecord('bridge-b') });
      },
    });
    const result = await gateway.send('lark', BASE_SEND, {
      enabledPluginIds: ['bridge-a', 'bridge-b'], timeoutMs: 100,
    });
    expect(result).toMatchObject(timeout);
    expect(resolveTarget).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['send', 'react', 'members', 'poll'] as const)(
    'discards a ready response arriving at the status cutoff before %s', async operation => {
      let clock = 0;
      const request = vi.fn(async () => {
        clock = 30;
        return jsonResponse(readyStatusBody());
      });
      const gateway = makeGateway(request, { now: () => clock, statusTimeoutMs: 30 });
      const opts = { enabledPluginIds: ['bridge-a'], timeoutMs: 100 };
      const result = await (operation === 'send' ? gateway.send('lark', BASE_SEND, opts)
        : operation === 'react' ? gateway.react('lark', BASE_REACT, opts)
        : operation === 'members' ? gateway.members('lark', BASE_MEMBERS, opts)
        : gateway.pollInbound('lark', BASE_POLL, opts));
      expect(result).toMatchObject(timeout);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the same status budget for a feature probe on an explicit plugin', async () => {
    let clock = 0;
    const request = vi.fn(async () => jsonResponse(readyStatusBody()));
    const gateway = makeGateway(request, {
      now: () => clock, statusTimeoutMs: 30,
      readRegistry: () => {
        clock += 30;
        return makeRegistry({ 'bridge-a': makeBridgeRecord('bridge-a') });
      },
    });
    const outcome = await gateway.send('lark', { ...BASE_SEND, mentions: [] }, explicit);
    expect(outcome).toMatchObject(timeout);
    expect(request).not.toHaveBeenCalled();
  });

  it('releases the reader when a probe exceeds the byte cap and cancellation stalls', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const cancelStarted = new Promise<void>(resolve => { entered = resolve; });
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(32)); },
      cancel() { entered(); return stalled; },
    }));
    const gateway = makeGateway(async () => response, { responseMaxBytes: 8, statusTimeoutMs: 100 });
    try {
      const result = gateway.probeStatus('lark', ['bridge-a']);
      await cancelStarted;
      await vi.advanceTimersByTimeAsync(100);
      expect(response.body?.locked).toBe(false);
      expect((await result).bridges[0]?.ready).toBe(false);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('releases selection even if transport ignores cancellation, then discards its late body', async () => {
    vi.useFakeTimers();
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { respond = resolve; });
    const request = vi.fn(() => pending);
    let clock = 0;
    const gateway = makeGateway(request, {
      statusTimeoutMs: 20, now: () => clock,
      resolveTarget: () => { clock += 5; return makeTarget(); },
    });
    const late = makeSlowlorisResponse({});
    try {
      const result = gateway.send('lark', BASE_SEND, { enabledPluginIds: ['bridge-a'], timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(14);
      expect(await Promise.race([result, Promise.resolve('pending')])).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(await Promise.race([result, Promise.resolve('pending')])).toMatchObject(timeout);
      respond(late.response);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.getCancelCount()).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      respond(late.response);
      vi.useRealTimers();
    }
  });
});
