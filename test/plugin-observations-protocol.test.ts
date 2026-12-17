import { EventEmitter } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAsyncTriggerSettledObservation,
  buildImMessageObservation,
  buildScheduleSettledObservation,
  buildTriggerSessionObservation,
  buildVcActivityObservation,
  buildVcTranscriptObservation,
} from '../src/core/plugins/observations/emitters.js';
import {
  buildObservationBatchPayload,
  containsSensitiveCallbackSecret,
  parsePluginObservationsContribution,
  PLUGIN_OBSERVATIONS_ENDPOINT_ENV,
  PLUGIN_OBSERVATIONS_MAX_BODY_BYTES,
  PLUGIN_OBSERVATIONS_TEXT_PREVIEW_MAX_CHARS,
  PLUGIN_OBSERVATIONS_TOKEN_ENV,
  projectObservationEventForPlugin,
  sanitizeObservationMeta,
  sanitizeObservationTextPreview,
} from '../src/core/plugins/observations/protocol.js';
import { scanPluginContributions } from '../src/core/plugins/convention-scanner.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { materializePlugin } from '../src/core/plugins/materializer.js';
import { pluginPrivateDir } from '../src/core/plugins/paths.js';
import { resolvePluginServiceSpec, serviceUrls } from '../src/core/plugins/service-manager.js';
import {
  collectReservedPluginCallbackEndpoints,
  upstreamPathMatchesReservedEndpoint,
} from '../src/core/plugins/webhooks/protocol.js';
import { createPluginServiceProxyHandler } from '../src/dashboard/plugin-service-proxy.js';
import { createPluginWebhookRouteHandler } from '../src/dashboard/plugin-webhook-routes.js';
import { ControlCsrfTokens, CONTROL_CSRF_HEADER } from '../src/dashboard/control-csrf.js';
import { readPluginRegistry } from '../src/services/plugin-registry-store.js';

const pluginId = 'obs-demo';
const endpoint = '/internal/observations';
const declaration = {
  schemaVersion: 1 as const,
  endpoint,
  sources: ['im.message', 'vc.meeting', 'schedule.run', 'trigger.result'] as const,
  maxBatchSize: 16,
};

function makeFakeReqRes(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}) {
  const req = new EventEmitter() as IncomingMessage & { complete: boolean; socket: { remoteAddress: string } };
  req.method = opts.method;
  req.url = opts.url;
  req.headers = { host: '127.0.0.1:18900', ...(opts.headers ?? {}) };
  req.rawHeaders = Object.entries(req.headers).flatMap(([k, v]) => [k, String(v)]);
  req.complete = true;
  req.socket = { remoteAddress: '127.0.0.1' } as unknown as IncomingMessage['socket'];
  (req as unknown as { pause: () => void }).pause = () => {};

  let statusCode = 0;
  let responseBody = '';
  const responseHeaders: Record<string, string> = {};
  const res = new EventEmitter() as ServerResponse;
  res.headersSent = false;
  res.writableEnded = false;
  res.writeHead = ((status: number, headers?: Record<string, string>) => {
    statusCode = status;
    res.headersSent = true;
    if (headers) Object.assign(responseHeaders, headers);
    return res;
  }) as ServerResponse['writeHead'];
  res.end = ((chunk?: string | Buffer) => {
    if (chunk) responseBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    res.writableEnded = true;
    res.emit('finish');
    return res;
  }) as ServerResponse['end'];

  return {
    req,
    res,
    getStatus: () => statusCode,
    getJson: () => (responseBody ? JSON.parse(responseBody) : undefined),
  };
}

describe('plugin observations protocol & host security boundaries', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-observations-proto-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTS_CONFIG', join(home, 'bots.json'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function createPackage(options: {
    withService?: boolean;
    contribution?: unknown;
    webhooks?: unknown;
  } = {}): string {
    const root = join(home, `source-${Math.random().toString(36).slice(2, 8)}`);
    const withService = options.withService ?? true;
    const manifest = {
      schemaVersion: 1,
      id: pluginId,
      ...(withService ? { service: { mode: 'manual' } } : {}),
    };
    mkdirSync(join(root, 'dist', 'observations'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `botmux-plugin-${pluginId}`,
      version: '1.0.0',
      keywords: ['botmux-plugin'],
      botmux: manifest,
    }));
    writeFileSync(
      join(root, 'dist', 'observations', 'index.json'),
      JSON.stringify(options.contribution ?? declaration),
    );
    if (withService) {
      mkdirSync(join(root, 'dist', 'service'));
      writeFileSync(
        join(root, 'dist', 'service', 'index.js'),
        'export default { port: 40181, pm2: { script: "./service/server.js" } };\n',
      );
    }
    if (options.webhooks) {
      mkdirSync(join(root, 'dist', 'webhooks'));
      writeFileSync(join(root, 'dist', 'webhooks', 'index.json'), JSON.stringify(options.webhooks));
    }
    return root;
  }

  it('installs, materializes, and reserves the observations endpoint from proxy/webhook routing', () => {
    const { record } = installLocalPlugin(createPackage());
    expect(readPluginRegistry().plugins[pluginId]?.contributions?.observations).toEqual(declaration);
    expect(materializePlugin(pluginId).observations).toEqual(declaration);

    const reserved = collectReservedPluginCallbackEndpoints(record.contributions);
    expect(reserved).toContain(endpoint);
    expect(reserved.some(ep => upstreamPathMatchesReservedEndpoint('/INTERNAL/%6fbservations/', ep))).toBe(true);

    // Tampered registry record missing endpoint fails closed to '/'.
    const tamperedReserved = collectReservedPluginCallbackEndpoints({ observations: {} });
    expect(tamperedReserved).toContain('/');
    expect(tamperedReserved.some(ep => upstreamPathMatchesReservedEndpoint('/anything', ep))).toBe(true);
  });

  it('rejects observations registration without a host service', () => {
    const source = createPackage({ withService: false });
    expect(() => scanPluginContributions(join(source, 'dist'), { schemaVersion: 1, id: pluginId }))
      .toThrow('plugin_observations_service_required');
  });

  it.each([
    'https://example.invalid/obs',
    '//example.invalid/obs',
    '/v1/%2Fobs',
    '/x/../obs',
    '/obs?q=1',
    '/obs#frag',
    '/obs/%61',
  ])('rejects invalid observations endpoint %s', (badEndpoint) => {
    const source = createPackage({
      contribution: { schemaVersion: 1, endpoint: badEndpoint, sources: ['im.message'] },
    });
    expect(() => installLocalPlugin(source)).toThrow('invalid_plugin_observations_endpoint');
  });

  it('validates schemaVersion, sources allow-list, includeTextPreview, and maxBatchSize bounds', () => {
    expect(() => parsePluginObservationsContribution(null)).toThrow('invalid_plugin_observations');
    expect(() => parsePluginObservationsContribution({ schemaVersion: 2, endpoint, sources: ['im.message'] }))
      .toThrow('invalid_plugin_observations_schema');
    expect(() => parsePluginObservationsContribution({ schemaVersion: 1, endpoint, sources: [] }))
      .toThrow('plugin_observations_sources_required');
    expect(() => parsePluginObservationsContribution({ schemaVersion: 1, endpoint, sources: ['unknown.src'] }))
      .toThrow('invalid_plugin_observations_source');
    expect(() => parsePluginObservationsContribution({ schemaVersion: 1, endpoint, sources: ['im.message', 'im.message'] }))
      .toThrow('duplicate_plugin_observations_source:im.message');
    expect(() => parsePluginObservationsContribution({
      schemaVersion: 1, endpoint, sources: ['im.message'], includeTextPreview: 'yes',
    })).toThrow('invalid_plugin_observations_include_text_preview');
    for (const badBatch of [0, 33, -1, 1.5, '16', NaN]) {
      expect(() => parsePluginObservationsContribution({
        schemaVersion: 1, endpoint, sources: ['im.message'], maxBatchSize: badBatch,
      })).toThrow('invalid_plugin_observations_max_batch_size');
    }
    expect(parsePluginObservationsContribution({
      schemaVersion: 1,
      endpoint,
      sources: ['vc.meeting'],
      includeTextPreview: true,
      maxBatchSize: 32,
    })).toEqual({
      schemaVersion: 1,
      endpoint,
      sources: ['vc.meeting'],
      includeTextPreview: true,
      maxBatchSize: 32,
    });
  });

  it('blocks overlapping webhook routes at install time and runtime, and blocks Dashboard proxy access with 403', async () => {
    const overlapping = createPackage({
      webhooks: { schemaVersion: 1, routes: [{ path: '/hooks', prefix: true, endpoint: '/internal' }] },
    });
    expect(() => installLocalPlugin(overlapping)).toThrow('plugin_webhook_route_reserved_endpoint:/hooks');

    const { record } = installLocalPlugin(createPackage());
    const csrfTokens = new ControlCsrfTokens();
    const csrfToken = csrfTokens.mint('auth-sess-1');

    // Dashboard service proxy must reject direct and encoded access to observations endpoint with 403.
    const proxyHandler = createPluginServiceProxyHandler({
      getInstalledPlugin: id => (id === pluginId ? record : undefined),
      resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 40181, token: 'T'.repeat(43), pid: process.pid, processStart: '1' }),
      csrfTokens,
    });
    for (const url of [
      `/api/plugins/${pluginId}/service/internal/observations`,
      `/api/plugins/${pluginId}/service/INTERNAL/%6fbservations/`,
    ]) {
      const { req, res, getStatus, getJson } = makeFakeReqRes({
        method: 'POST',
        url,
        headers: {
          origin: 'http://127.0.0.1:18900',
          [CONTROL_CSRF_HEADER]: csrfToken,
        },
      });
      const handled = await proxyHandler.handle(req, res, new URL(`http://127.0.0.1:18900${url}`), {
        identity: {
          kind: 'admin',
          canManageHost: true,
          authSessionId: 'auth-sess-1',
        } as never,
      });
      expect(handled).toBe(true);
      expect(getStatus()).toBe(403);
      expect(getJson()).toEqual({ ok: false, error: 'plugin_internal_endpoint_forbidden' });
    }

    // Defense-in-depth: webhook runtime must reject a tampered registry routing into observations endpoint.
    const tamperedRecord = {
      ...record,
      contributions: {
        ...record.contributions,
        webhooks: { schemaVersion: 1 as const, routes: [{ path: '/ext', endpoint }] },
      },
    };
    const webhookHandler = createPluginWebhookRouteHandler({
      getInstalledPlugin: id => (id === pluginId ? tamperedRecord : undefined),
      resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 40181, token: 'T'.repeat(43), pid: process.pid, processStart: '1' }),
    });
    const { req, res, getStatus, getJson } = makeFakeReqRes({
      method: 'POST',
      url: `/webhook/plugin/${pluginId}/ext`,
    });
    const handled = await webhookHandler.handle(req, res);
    expect(handled).toBe(true);
    expect(getStatus()).toBe(404);
    expect(getJson()).toEqual({ ok: false, error: 'webhook_route_not_found' });
  });

  it('injects dedicated 0600 observations token, scrubs forged public env, and requires fixed port', () => {
    const { record } = installLocalPlugin(createPackage());
    const definition = {
      port: 40181,
      pm2: {
        script: './service/server.js',
        env: {
          [PLUGIN_OBSERVATIONS_TOKEN_ENV]: 'forged-token',
          [PLUGIN_OBSERVATIONS_ENDPOINT_ENV]: '/forged',
        },
      },
      urls: ({ env }: { env: Record<string, string> }) => ({
        openUrl: `http://127.0.0.1:40181/?tokenExposed=${Boolean(env[PLUGIN_OBSERVATIONS_TOKEN_ENV])}&ep=${env[PLUGIN_OBSERVATIONS_ENDPOINT_ENV]}`,
      }),
    };
    const env = resolvePluginServiceSpec(record, definition).external.env;
    expect(env[PLUGIN_OBSERVATIONS_TOKEN_ENV]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env[PLUGIN_OBSERVATIONS_TOKEN_ENV]).not.toBe(env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN);
    expect(env[PLUGIN_OBSERVATIONS_ENDPOINT_ENV]).toBe(endpoint);
    expect(serviceUrls(record, definition).openUrl).toContain('tokenExposed=false');
    expect(serviceUrls(record, definition).openUrl).toContain(`ep=${endpoint}`);

    const tokenFile = lstatSync(join(pluginPrivateDir(pluginId), 'observations.token'));
    if (process.platform !== 'win32') expect(tokenFile.mode & 0o777).toBe(0o600);

    const serviceOnly = { ...record, contributions: { service: record.contributions?.service } };
    const serviceOnlyEnv = resolvePluginServiceSpec(serviceOnly, definition).external.env;
    expect(serviceOnlyEnv[PLUGIN_OBSERVATIONS_TOKEN_ENV]).toBeUndefined();
    expect(serviceOnlyEnv[PLUGIN_OBSERVATIONS_ENDPOINT_ENV]).toBeUndefined();

    expect(() => resolvePluginServiceSpec(record, { ...definition, port: undefined }))
      .toThrow(`plugin_observations_fixed_port_required:${pluginId}`);
  });

  it('sanitizes text previews cleanly without splitting surrogate pairs and enforces fail-closed projection', () => {
    const dirty = `\u0000hello\r\n\tworld\u0007 ${'🚀'.repeat(PLUGIN_OBSERVATIONS_TEXT_PREVIEW_MAX_CHARS + 20)}`;
    const sanitized = sanitizeObservationTextPreview(dirty)!;
    expect(sanitized).toMatch(/^hello world 🚀+$/u);
    expect(Array.from(sanitized).length).toBe(PLUGIN_OBSERVATIONS_TEXT_PREVIEW_MAX_CHARS);
    // Must not end with an unpaired surrogate code unit.
    expect(() => encodeURIComponent(sanitized)).not.toThrow();
    expect(sanitizeObservationTextPreview('   \u0000\u001f  ')).toBeUndefined();

    const event = buildImMessageObservation({
      messageId: 'om_123',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
      msgType: 'text',
      createTime: '1700000000000',
      sender: { sender_id: { open_id: 'ou_alice', union_id: 'on_alice' }, sender_type: 'user' },
      textPreview: 'sensitive preview text',
    });
    expect(event.eventId).toBe('im.message:om_123');
    expect(event.actorRef).toEqual({ openId: 'ou_alice', unionId: 'on_alice', isBot: false });
    expect(projectObservationEventForPlugin(event, false).textPreview).toBeUndefined();
    expect(projectObservationEventForPlugin(event, true).textPreview).toBe('sensitive preview text');
  });

  it('splits oversized batches under 64 KiB in FIFO order and drops poison single events safely', () => {
    const makeEvt = (idx: number, previewLen = 512) => ({
      eventId: `im.message:om_${idx}`,
      ts: '2026-12-16T00:00:00.000Z',
      source: 'im.message' as const,
      channelRef: { chatId: 'oc_1' },
      kind: 'message' as const,
      state: 'info' as const,
      textPreview: 'a'.repeat(previewLen),
    });

    const built = buildObservationBatchPayload({
      deliveryId: 'd-1',
      larkAppId: 'cli_a',
      sentAt: '2026-12-16T00:00:00.000Z',
      droppedSinceLastDelivery: 2,
      events: [makeEvt(1, 300), makeEvt(2, 300), makeEvt(3, 300)],
      maxBodyBytes: 750,
    });
    expect(built).not.toBeNull();
    expect(built!.byteLength).toBeLessThanOrEqual(750);
    expect(built!.envelope.events.map(e => e.eventId)).toEqual(['im.message:om_1']);
    expect(built!.overflowEvents.map(e => e.eventId)).toEqual(['im.message:om_2', 'im.message:om_3']);
    expect(built!.droppedOversizedCount).toBe(0);

    // Poison event whose eventId alone exceeds the byte budget is dropped instead of deadlocking.
    const poison = buildObservationBatchPayload({
      deliveryId: 'd-2',
      larkAppId: 'cli_a',
      sentAt: '2026-12-16T00:00:00.000Z',
      droppedSinceLastDelivery: 1,
      events: [{ ...makeEvt(9, 0), eventId: 'x'.repeat(PLUGIN_OBSERVATIONS_MAX_BODY_BYTES + 100) }, makeEvt(10, 10)],
    });
    expect(poison!.droppedOversizedCount).toBe(1);
    expect(poison!.envelope.droppedSinceLastDelivery).toBe(2);
    expect(poison!.overflowEvents.map(e => e.eventId)).toEqual(['im.message:om_10']);
  });

  it('normalizes VC, schedule, and trigger events without leaking viewToken or raw headers', () => {
    const vcActivity = buildVcActivityObservation('mtg_1', {
      source: 'push',
      type: 'participant_joined',
      meetingId: 'mtg_1',
      itemKey: 'join:1',
      occurredAtMs: 1700000001000,
      participant: { openId: 'ou_bob', unionId: 'on_bob', name: 'Bob' },
      role: 'host',
    });
    expect(vcActivity).toMatchObject({
      eventId: 'vc:mtg_1:join:1',
      source: 'vc.meeting',
      kind: 'vc_activity',
      state: 'opened',
      channelRef: { meetingId: 'mtg_1' },
      actorRef: { openId: 'ou_bob', unionId: 'on_bob' },
    });

    const vcTranscript = buildVcTranscriptObservation('mtg_1', {
      sentenceId: 's_42',
      text: 'We will ship PR-2 today',
      revision: 3,
      speaker: { openId: 'ou_bob' },
      firstSeenAt: '2026-12-16T00:00:00.000Z',
      lastSeenAt: '2026-12-16T00:00:01.000Z',
      lastChangedAt: '2026-12-16T00:00:02.000Z',
      firstSeenPollOrdinal: 1,
      lastSeenPollOrdinal: 2,
      lastChangedPollOrdinal: 2,
      final: true,
      stable: true,
    });
    expect(vcTranscript).toMatchObject({
      eventId: 'vc:mtg_1:transcript:s_42:r3',
      kind: 'vc_transcript',
      state: 'resolved',
      textPreview: 'We will ship PR-2 today',
    });

    const sched = buildScheduleSettledObservation({
      task: {
        id: 'sch_1',
        name: 'Daily Digest',
        chatId: 'oc_digest',
        parsed: { kind: 'cron', cron: '0 9 * * *' },
      } as never,
      status: 'error',
      runId: 'run_7',
      error: new Error('worker unavailable'),
      nowMs: 1700000002000,
    });
    expect(sched).toMatchObject({
      eventId: 'schedule.run:sch_1:run_7',
      source: 'schedule.run',
      kind: 'schedule_settled',
      state: 'failed',
      channelRef: { scheduleId: 'sch_1', chatId: 'oc_digest' },
      meta: { status: 'error', scheduleKind: 'cron', runId: 'run_7' },
    });

    const triggerEvt = buildTriggerSessionObservation(
      {
        source: { type: 'webhook', connectorId: 'github', requestId: 'req_1' },
        target: { kind: 'turn', chatId: 'oc_dev' },
      },
      {
        ok: true,
        triggerId: 'trg_99',
        action: 'completed',
        target: { kind: 'turn', sessionId: 'sess_1', chatId: 'oc_dev' },
        output: { content: 'Done' },
        // Sensitive fields on TriggerResponse must never be copied into observations.
        ...({ webTerminalUrl: 'http://127.0.0.1:9999/?viewToken=SECRET', terminalErrorDetail: 'SECRET_STACK' } as object),
      },
    );
    expect(triggerEvt).toMatchObject({
      eventId: 'trigger.result:trg_99',
      source: 'trigger.result',
      kind: 'trigger_settled',
      state: 'resolved',
      channelRef: { sessionId: 'sess_1', chatId: 'oc_dev' },
    });
    expect(JSON.stringify(triggerEvt)).not.toContain('viewToken');
    expect(JSON.stringify(triggerEvt)).not.toContain('SECRET');

    const asyncEvt = buildAsyncTriggerSettledObservation({
      triggerId: 'trg_async_1',
      sessionId: 'sess_2',
      chatId: 'oc_dev',
      status: 'interrupted',
      errorCode: 'interrupted',
    });
    expect(asyncEvt).toMatchObject({
      eventId: 'trigger.result:trg_async_1',
      state: 'failed',
      meta: { ok: false, asyncStatus: 'interrupted', errorCode: 'interrupted' },
    });
  });

  it('redacts OAuth callback URLs (with or without state, bare or prose-wrapped) and ignores __proto__ meta keys', () => {
    for (const sensitive of [
      'http://127.0.0.1:9768/oauth/callback?code=SECRET',
      'http://127.0.0.1:9768?code=SECRET',
      'done http://127.0.0.1:9768?foo=1&code=SECRET',
      'done http://127.0.0.1:9768/oauth/callback?code=SECRET&state=STATE123 thanks',
      'http://127.0.0.1:9768/oauth/callback#access_token=SECRET',
      'https://dash.example.com/oauth/callback?code=SECRET&state=STATE123',
      'open http://127.0.0.1:9999/?viewToken=LIVE_TOKEN',
      'open http://127.0.0.1:9999/?cardViewToken=LIVE_CARD_TOKEN',
      'paste this: https://t-box.example.com/s/sess1?token=WRITE_SECRET please',
      'paste this: https://t-box.example.com/s/sess1?state=open&token=WRITE_SECRET please',
      'paste this: http://10.37.222.112:3000/s/sess1?token=WRITE_SECRET please',
      // Direct worker terminal write links when the proxy is unavailable are
      // root-URL capability links on LAN/private hosts (highest-privilege token).
      'http://192.168.1.5:3456?token=WRITE_SECRET',
      'http://10.0.0.7:3456/?token=WRITE_SECRET',
      'http://172.16.0.9:3456?foo=1&token=WRITE_SECRET',
      'paste this: http://192.168.1.5:3456?token=WRITE_SECRET please',
      '"http://10.0.0.7:3456/?token=WRITE_SECRET"',
      '[term](http://192.168.1.5:3456/?token=WRITE_SECRET)',
      // Non-loopback IPv6 literals (bracketed, as buildTerminalUrl emits).
      'http://[fe80::1234]:3456?token=WRITE_SECRET',
      'http://[fc00::1]:3456/health?token=WRITE_SECRET',
      'http://[::ffff:192.168.1.5]:3456?token=WRITE_SECRET',
      // The worker accepts token/viewToken under ANY path prefix.
      'http://192.168.1.5:3456/health?token=WRITE_SECRET',
      'http://10.0.0.7:3456/api/x?token=WRITE_SECRET',
      'http://192.168.1.5:3456/health?viewToken=READ_SECRET',
      // Percent-encoded parameter names are decoded by URLSearchParams.
      'http://192.168.1.5:3456/?%74oken=WRITE_SECRET',
      'http://192.168.1.5:3456/?%76iewToken=READ_SECRET',
      'http://h/?%63ardViewToken=CARD_SECRET',
      // Multiple URLs in one fragment: a later capability link must be found.
      'see https://example.com/docs,http://192.168.1.5:3456/?token=WRITE_SECRET',
      'first http://example.com/a then http://[fe80::1]:9/?%74oken=Z',
      // Public hosts with non-root paths are also accepted by worker/Dashboard auth
      // (worker binds 0.0.0.0; WEB_EXTERNAL_HOST allows public IP/DNS; neither
      // server restricts pathname).
      'http://203.0.113.10:3456/health?token=WRITE_SECRET',
      'http://terminal.example.com:3456/health?token=WRITE_SECRET',
      'http://[2001:db8::1]:3456/health?token=WRITE_SECRET',
      'http://dashboard.example.com:9768/workbench?t=DASHBOARD_SECRET',
      'http://dashboard.example.com:9768/workbench?%74=DASHBOARD_SECRET',
      // Dashboard admin token `?t=` (buildDashboardUrl emits root; auth is path-independent).
      'http://192.168.1.5:9768/?t=DASHBOARD_SECRET',
      'http://127.0.0.1:9768/?t=DASHBOARD_SECRET',
      'http://192.168.1.5:9768/workbench?t=DASHBOARD_SECRET',
      '"http://10.0.0.7:9768/?t=DASH_SECRET"',
      '"http://127.0.0.1:9768?code=SECRET"',
      '[click](http://127.0.0.1:9768/cb?code=SECRET)',
      '`http://localhost:9768/?code=SECRET`',
      '回调地址：http://127.0.0.1:9768?code=SECRET',
      'redirect=http://localhost:9768/callback?code=SECRET',
      // Relative OAuth callback paths (plain and percent-encoded).
      '/oauth/callback?code=SECRET',
      '/oauth/callback?%63ode=SECRET',
      '/auth/callback#access_token=SECRET',
      // Relative terminal/Dashboard capability links must be redacted too
      // (the absolute-only rewrite briefly regressed plain `/s/<id>?token=`).
      '/s/sess1?token=WRITE_SECRET',
      '/s/sess1?%74oken=WRITE_SECRET',
      '/s/sess1?viewToken=READ_SECRET',
      '/s/sess1?%76iewToken=READ_SECRET',
      '/s/sess1?%63ardViewToken=CARD_SECRET',
      '/workbench?t=DASHBOARD_SECRET',
      '/workbench?%74=DASHBOARD_SECRET',
      // Two relative callbacks joined by a comma in one fragment: the later
      // percent-encoded param must not be skipped by span advancement.
      '/oauth/callback?foo=1,/oauth/callback?%63ode=SECRET',
      // Scheme-less bare loopback/local authorities (legacy boundary guard).
      'localhost:9768?code=SECRET',
      'localhost:9768?state=SECRET',
      '127.0.0.1:9768?code=SECRET',
      '127.0.0.1:9768/cb?code=SECRET',
      '[::1]:9768?access_token=SECRET',
      'localhost?code=SECRET',
    ]) {
      expect(containsSensitiveCallbackSecret(sensitive)).toBe(true);
      const evt = buildImMessageObservation({
        messageId: 'om_oauth',
        chatId: 'oc_1',
        chatType: 'p2p',
        scope: 'thread',
        textPreview: sensitive,
      });
      expect(evt.textPreview).toBeUndefined();
      // Universal defense-in-depth gate inside projectObservationEventForPlugin.
      expect(projectObservationEventForPlugin({ ...evt, textPreview: sensitive }, true).textPreview).toBeUndefined();
    }

    // Benign URLs must not false-positive.
    for (const benign of [
      'https://example.com/docs?state=open',
      'https://t-box.example.com/s/sess1?state=open',
      'https://notlocalhost.example.com/?code=1',
      'check https://github.com/org/repo/pull/42',
      'https://example.com/api?page=2&lang=zh',
      'https://docs.example.com/guide#t=section-1',
      '/oauth/callback',
      '/oauth/callback?foo=1',
      '/s/sess1?mode=view',
      '/workbench?page=1',
      // Scheme-less lookalikes must not be treated as loopback authorities.
      'notlocalhost:9768?code=X',
      'evil127.0.0.1:9?code=X',
    ]) {
      expect(containsSensitiveCallbackSecret(benign)).toBe(false);
    }

    // Strict O(N) non-backtracking guarantee against adversarial ReDoS / quadratic inputs.
    const redosStart = Date.now();
    expect(containsSensitiveCallbackSecret('http://127.0.0.1/'.repeat(10_000))).toBe(false);
    expect(containsSensitiveCallbackSecret('localhost?'.repeat(10_000))).toBe(false);
    expect(containsSensitiveCallbackSecret(`https://example.com/${'&token=1'.repeat(10_000)}`)).toBe(false);
    expect(containsSensitiveCallbackSecret('/oauth/callback'.repeat(10_000))).toBe(false);
    expect(containsSensitiveCallbackSecret(`${'/oauth/callback'.repeat(10_000)}?foo=1`)).toBe(false);
    // Unclosed/malformed brackets must not make the IPv6 authority scan O(N^2).
    // 100k unclosed brackets take ~2.6s with the unbounded `[^\]]+` form but a
    // few ms with the bounded IPv6 character class.
    expect(containsSensitiveCallbackSecret('['.repeat(100_000) + 'a?foo=1')).toBe(false);
    expect(containsSensitiveCallbackSecret('['.repeat(10_000) + ']?code=1')).toBe(false);
    // A valid bracketed loopback after noise is still detected.
    expect(containsSensitiveCallbackSecret('['.repeat(100) + '[::1]:9768?code=SECRET')).toBe(true);
    expect(Date.now() - redosStart).toBeLessThan(250);

    // Schedule error & VC transcript emitters must also redact sensitive URLs.
    const schedSecret = buildScheduleSettledObservation({
      task: { id: 'sch_s', name: 'Job', chatId: 'oc_1', parsed: { kind: 'cron', cron: '0 9 * * *' } } as never,
      status: 'error',
      error: new Error('failed at http://127.0.0.1:9999/?viewToken=SECRET'),
    });
    expect(schedSecret.textPreview).toBeUndefined();

    const vcSecret = buildVcTranscriptObservation('mtg_s', {
      sentenceId: 's_sec',
      text: 'paste http://127.0.0.1:9768/oauth/callback?code=SECRET',
      revision: 1,
      speaker: { openId: 'ou_1' },
      firstSeenAt: '2026-12-16T00:00:00.000Z',
      lastSeenAt: '2026-12-16T00:00:00.000Z',
      lastChangedAt: '2026-12-16T00:00:00.000Z',
      firstSeenPollOrdinal: 1,
      lastSeenPollOrdinal: 1,
      lastChangedPollOrdinal: 1,
      final: true,
      stable: true,
    });
    expect(vcSecret.textPreview).toBeUndefined();

    // Bounded O(maxChars) sanitization handles very large strings and mid-string whitespace runs cleanly.
    const huge = `prefix ${'x'.repeat(200_000)}`;
    expect(Array.from(sanitizeObservationTextPreview(huge)!).length).toBe(PLUGIN_OBSERVATIONS_TEXT_PREVIEW_MAX_CHARS);
    expect(sanitizeObservationTextPreview(`a${' '.repeat(5_000)}hello`)).toBe('a hello');

    // Prototype keys are ignored without consuming metadata key budget, and secret-bearing values are dropped.
    const rawMeta = JSON.parse(
      '{"__proto__":"bad","constructor":"bad","oauth":"http://127.0.0.1:9768/callback?code=SECRET","term":"http://192.168.1.50:3456/health?token=SECRET","pubTerm":"http://terminal.example.com:3456/health?token=SECRET","pubV6Term":"http://[2001:db8::1]:3456/health?token=SECRET","dash":"http://192.168.1.5:9768/?t=DASH_SECRET","pubDash":"http://dashboard.example.com:9768/workbench?t=DASH_SECRET","encoded":"http://192.168.1.5:3456/?%74oken=ENC","safe":"ok"}',
    ) as Record<string, unknown>;
    const sanitizedMeta = sanitizeObservationMeta(rawMeta);
    expect(sanitizedMeta).toEqual({ safe: 'ok' });
    expect(Object.keys(sanitizedMeta!)).toEqual(['safe']);
  });
});
