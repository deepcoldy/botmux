import { EventEmitter } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parsePluginCognitionHealthSnapshot,
  parsePluginCognitionTelemetryContribution,
  PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV,
  PLUGIN_COGNITION_TELEMETRY_MAX_TITLE_CHARS,
  PLUGIN_COGNITION_TELEMETRY_MAX_TOP_ITEMS,
  PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV,
} from '../src/core/plugins/cognition-telemetry/protocol.js';
import {
  getOrCreatePluginCognitionTelemetryToken,
  readPluginCognitionTelemetryToken,
} from '../src/core/plugins/card-actions/auth.js';
import { scanPluginContributions } from '../src/core/plugins/convention-scanner.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { materializePlugin } from '../src/core/plugins/materializer.js';
import { pluginCognitionTelemetryTokenPath, pluginPrivateDir } from '../src/core/plugins/paths.js';
import { resolvePluginServiceSpec, serviceUrls } from '../src/core/plugins/service-manager.js';
import {
  collectReservedPluginCallbackEndpoints,
  upstreamPathMatchesReservedEndpoint,
} from '../src/core/plugins/webhooks/protocol.js';
import { ControlCsrfTokens, CONTROL_CSRF_HEADER } from '../src/dashboard/control-csrf.js';
import { createPluginServiceProxyHandler } from '../src/dashboard/plugin-service-proxy.js';
import { createPluginWebhookRouteHandler } from '../src/dashboard/plugin-webhook-routes.js';
import { readPluginRegistry } from '../src/services/plugin-registry-store.js';

const pluginId = 'cognition-demo';
const endpoint = '/internal/cognition/health';
const declaration = {
  schemaVersion: 1 as const,
  endpoint,
};

function makeFakeReqRes(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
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

function makeValidHealthSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    observedAt: 1_734_400_000_000,
    trustLevel: 'L1',
    openLoops: {
      totalActive: 4,
      byStatus: {
        watching: 1,
        nudged: 1,
        waiting_human: 1,
        escalated: 1,
      },
      overdueCount: 1,
      topItems: [
        {
          loopId: 'loop-1',
          kind: 'commitment',
          title: 'Follow up on release checklist',
          status: 'waiting_human',
          dueAt: '2026-12-18T09:00:00Z',
        },
      ],
    },
    wikiHealth: {
      lintStatus: 'pass',
      lintErrorCount: 0,
      indexLines: 142,
      indexBytes: 9800,
      pendingInboxNotes: 3,
      lastCompiledAt: '2026-12-17T06:00:00Z',
      revision: 'a1b2c3d',
    },
    shadowMetrics: {
      windowDays: 7,
      precisionRate: 0.875,
      quietDayFalseNudges: 0,
      dailyBudgetUsed: 2,
      dailyBudgetLimit: 5,
    },
    ...overrides,
  };
}

describe('plugin cognition telemetry protocol, service env & security boundaries', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-cognition-telemetry-'));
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
    mkdirSync(join(root, 'dist', 'cognition-telemetry'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `botmux-plugin-${pluginId}`,
      version: '1.0.0',
      keywords: ['botmux-plugin'],
      botmux: manifest,
    }));
    writeFileSync(
      join(root, 'dist', 'cognition-telemetry', 'index.json'),
      JSON.stringify(options.contribution ?? declaration),
    );
    if (withService) {
      mkdirSync(join(root, 'dist', 'service'));
      writeFileSync(
        join(root, 'dist', 'service', 'index.js'),
        'export default { port: 40281, pm2: { script: "./service/server.js" } };\n',
      );
    }
    if (options.webhooks) {
      mkdirSync(join(root, 'dist', 'webhooks'));
      writeFileSync(join(root, 'dist', 'webhooks', 'index.json'), JSON.stringify(options.webhooks));
    }
    return root;
  }

  it('installs, materializes, and reserves the cognition telemetry endpoint from proxy/webhook routing', () => {
    const { record } = installLocalPlugin(createPackage());
    expect(readPluginRegistry().plugins[pluginId]?.contributions?.cognitionTelemetry).toEqual(declaration);
    expect(materializePlugin(pluginId).cognitionTelemetry).toEqual(declaration);

    const reserved = collectReservedPluginCallbackEndpoints(record.contributions);
    expect(reserved).toContain(endpoint);
    expect(reserved.some(ep => upstreamPathMatchesReservedEndpoint('/INTERNAL/cognition/%68ealth/', ep))).toBe(true);

    // Tampered registry record missing endpoint fails closed to '/'.
    const tamperedReserved = collectReservedPluginCallbackEndpoints({ cognitionTelemetry: {} });
    expect(tamperedReserved).toContain('/');
    expect(tamperedReserved.some(ep => upstreamPathMatchesReservedEndpoint('/anything', ep))).toBe(true);
  });

  it('rejects cognition telemetry registration without a host service', () => {
    const source = createPackage({ withService: false });
    expect(() => scanPluginContributions(join(source, 'dist'), { schemaVersion: 1, id: pluginId }))
      .toThrow('plugin_cognition_telemetry_service_required');
  });

  it.each([
    'https://example.invalid/health',
    '//example.invalid/health',
    '/',
    '/internal/health/',
    '/v1/%2Fhealth',
    '/x/../health',
    '/health?q=1',
    '/health#frag',
    '/health/%61',
  ])('rejects invalid cognition telemetry endpoint %s', (badEndpoint) => {
    const source = createPackage({
      contribution: { schemaVersion: 1, endpoint: badEndpoint },
    });
    expect(() => installLocalPlugin(source)).toThrow('invalid_plugin_cognition_telemetry_endpoint');
  });

  it('validates contribution schemaVersion and plain-object boundaries', () => {
    expect(() => parsePluginCognitionTelemetryContribution(null)).toThrow('invalid_plugin_cognition_telemetry');
    expect(() => parsePluginCognitionTelemetryContribution([])).toThrow('invalid_plugin_cognition_telemetry');
    expect(() => parsePluginCognitionTelemetryContribution({ schemaVersion: 2, endpoint }))
      .toThrow('invalid_plugin_cognition_telemetry_schema');
    const inherited = Object.create({ schemaVersion: 1, endpoint });
    expect(() => parsePluginCognitionTelemetryContribution(inherited))
      .toThrow('invalid_plugin_cognition_telemetry');
    expect(parsePluginCognitionTelemetryContribution({ schemaVersion: 1, endpoint, ignored: true }))
      .toEqual({ schemaVersion: 1, endpoint });
  });

  it('blocks overlapping webhook routes at install/runtime and blocks Dashboard service proxy access with 403', async () => {
    const overlapping = createPackage({
      webhooks: { schemaVersion: 1, routes: [{ path: '/hooks', prefix: true, endpoint: '/internal' }] },
    });
    expect(() => installLocalPlugin(overlapping)).toThrow('plugin_webhook_route_reserved_endpoint:/hooks');

    const { record } = installLocalPlugin(createPackage());
    const csrfTokens = new ControlCsrfTokens();
    const csrfToken = csrfTokens.mint('auth-sess-1');

    const proxyHandler = createPluginServiceProxyHandler({
      getInstalledPlugin: id => (id === pluginId ? record : undefined),
      resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 40281, token: 'T'.repeat(43), pid: process.pid, processStart: '1' }),
      csrfTokens,
    });
    for (const url of [
      `/api/plugins/${pluginId}/service/internal/cognition/health`,
      `/api/plugins/${pluginId}/service/INTERNAL/Cognition/%68ealth/`,
    ]) {
      const { req, res, getStatus, getJson } = makeFakeReqRes({
        method: 'GET',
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

    // Tampered registry routing an external webhook into cognition telemetry fails closed.
    const tamperedRecord = {
      ...record,
      contributions: {
        ...record.contributions,
        webhooks: { schemaVersion: 1 as const, routes: [{ path: '/ext', endpoint }] },
      },
    };
    const webhookHandler = createPluginWebhookRouteHandler({
      getInstalledPlugin: id => (id === pluginId ? tamperedRecord : undefined),
      resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 40281, token: 'T'.repeat(43), pid: process.pid, processStart: '1' }),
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

  it('injects dedicated 0600 telemetry token, scrubs forged public env, and requires fixed top-level port', () => {
    const { record } = installLocalPlugin(createPackage());
    const definition = {
      port: 40281,
      pm2: {
        script: './service/server.js',
        env: {
          [PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]: 'forged-telemetry-token',
          [PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]: '/forged',
        },
      },
      urls: ({ env }: { env: Record<string, string> }) => ({
        openUrl: `http://127.0.0.1:40281/?tokenExposed=${Boolean(env[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV])}&ep=${env[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]}`,
      }),
    };
    const env = resolvePluginServiceSpec(record, definition).external.env;
    expect(env[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]).not.toBe('forged-telemetry-token');
    expect(env[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]).not.toBe(env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN);
    expect(env[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]).toBe(endpoint);
    expect(readPluginCognitionTelemetryToken(pluginId)).toBe(env[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]);
    expect(serviceUrls(record, definition).openUrl).toContain('tokenExposed=false');
    expect(serviceUrls(record, definition).openUrl).toContain(`ep=${endpoint}`);

    const tokenFile = lstatSync(pluginCognitionTelemetryTokenPath(pluginId));
    expect(tokenFile.isFile()).toBe(true);
    expect(tokenFile.isSymbolicLink()).toBe(false);
    if (process.platform !== 'win32') expect(tokenFile.mode & 0o777).toBe(0o600);

    // A plugin without cognitionTelemetry must have forged env vars scrubbed completely.
    const serviceOnly = { ...record, contributions: { service: record.contributions?.service } };
    const serviceOnlyEnv = resolvePluginServiceSpec(serviceOnly, definition).external.env;
    expect(serviceOnlyEnv[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]).toBeUndefined();
    expect(serviceOnlyEnv[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]).toBeUndefined();

    // Missing top-level fixed port is rejected even when pm2.env.PORT is set.
    expect(() => resolvePluginServiceSpec(record, {
      ...definition,
      port: undefined,
      pm2: { ...definition.pm2, env: { ...definition.pm2.env, PORT: '40281' } },
    })).toThrow(`plugin_cognition_telemetry_fixed_port_required:${pluginId}`);

    // Token reader rejects missing and symlinked files without minting.
    expect(() => readPluginCognitionTelemetryToken('missing-telemetry-plugin'))
      .toThrow('plugin_cognition_telemetry_token_missing:missing-telemetry-plugin');
    const symlinkPlugin = 'symlink-telemetry-plugin';
    mkdirSync(pluginPrivateDir(symlinkPlugin), { recursive: true, mode: 0o700 });
    const targetToken = join(home, 'external-token');
    writeFileSync(targetToken, getOrCreatePluginCognitionTelemetryToken(pluginId), { mode: 0o600 });
    symlinkSync(targetToken, pluginCognitionTelemetryTokenPath(symlinkPlugin));
    expect(() => readPluginCognitionTelemetryToken(symlinkPlugin))
      .toThrow(`unsafe_plugin_cognition_telemetry_token:${symlinkPlugin}`);
  });

  it('parses valid full snapshots including optional presence and observationStream while stripping unknown fields', () => {
    const raw = makeValidHealthSnapshot({
      extraField: 'must-be-dropped',
      presence: {
        mode: 'focus',
        deferringNudges: true,
        deferredCount: 2,
        updatedAt: '2026-12-17T06:30:00Z',
        extraPresence: 'drop',
      },
      observationStream: {
        eventsIngested: 120,
        eventsDeduplicated: 14,
        droppedReported: 1,
        lastDeliveryAt: '2026-12-17T06:40:00Z',
        extraObs: 'drop',
      },
    });
    const parsed = parsePluginCognitionHealthSnapshot(raw);
    expect(parsed).toEqual({
      schemaVersion: 1,
      observedAt: 1_734_400_000_000,
      trustLevel: 'L1',
      openLoops: {
        totalActive: 4,
        byStatus: { watching: 1, nudged: 1, waiting_human: 1, escalated: 1 },
        overdueCount: 1,
        topItems: [
          {
            loopId: 'loop-1',
            kind: 'commitment',
            title: 'Follow up on release checklist',
            status: 'waiting_human',
            dueAt: '2026-12-18T09:00:00Z',
          },
        ],
      },
      wikiHealth: {
        lintStatus: 'pass',
        lintErrorCount: 0,
        indexLines: 142,
        indexBytes: 9800,
        pendingInboxNotes: 3,
        lastCompiledAt: '2026-12-17T06:00:00Z',
        revision: 'a1b2c3d',
      },
      shadowMetrics: {
        windowDays: 7,
        precisionRate: 0.875,
        quietDayFalseNudges: 0,
        dailyBudgetUsed: 2,
        dailyBudgetLimit: 5,
      },
      presence: {
        mode: 'focus',
        deferringNudges: true,
        deferredCount: 2,
        updatedAt: '2026-12-17T06:30:00Z',
      },
      observationStream: {
        eventsIngested: 120,
        eventsDeduplicated: 14,
        droppedReported: 1,
        lastDeliveryAt: '2026-12-17T06:40:00Z',
      },
    });
    expect(Object.hasOwn(parsed, 'extraField')).toBe(false);
  });

  it('rejects malformed snapshots, invalid bounds/enums, and prototype-inherited properties', () => {
    expect(() => parsePluginCognitionHealthSnapshot(null)).toThrow('invalid_cognition_telemetry_snapshot');
    expect(() => parsePluginCognitionHealthSnapshot(makeValidHealthSnapshot({ schemaVersion: 2 })))
      .toThrow('invalid_cognition_telemetry_schema');

    const badPayloads: unknown[] = [
      makeValidHealthSnapshot({ observedAt: -1 }),
      makeValidHealthSnapshot({ observedAt: 1.5 }),
      makeValidHealthSnapshot({ observedAt: Number.NaN }),
      makeValidHealthSnapshot({ trustLevel: 'L9' }),
      makeValidHealthSnapshot({
        openLoops: { totalActive: -1, byStatus: { watching: 0, nudged: 0, waiting_human: 0, escalated: 0 }, overdueCount: 0, topItems: [] },
      }),
      makeValidHealthSnapshot({
        openLoops: { totalActive: 1, byStatus: { watching: 0, nudged: 0, waiting_human: 0 }, overdueCount: 0, topItems: [] },
      }),
      makeValidHealthSnapshot({
        openLoops: { totalActive: 1, byStatus: { watching: 0, nudged: 0, waiting_human: 0, escalated: 0 }, overdueCount: 0, topItems: 'not-array' },
      }),
      makeValidHealthSnapshot({
        openLoops: {
          totalActive: 1,
          byStatus: { watching: 1, nudged: 0, waiting_human: 0, escalated: 0 },
          overdueCount: 0,
          topItems: [{ loopId: 'l1', kind: 'bogus', title: 'ok', status: 'watching' }],
        },
      }),
      makeValidHealthSnapshot({
        openLoops: {
          totalActive: 1,
          byStatus: { watching: 1, nudged: 0, waiting_human: 0, escalated: 0 },
          overdueCount: 0,
          topItems: [{ loopId: 'l1', kind: 'watch', title: 'ok', status: 'bogus' }],
        },
      }),
      makeValidHealthSnapshot({
        wikiHealth: { lintStatus: 'broken', lintErrorCount: 0, indexLines: 10, indexBytes: 100, pendingInboxNotes: 0 },
      }),
      makeValidHealthSnapshot({
        shadowMetrics: { windowDays: 7, precisionRate: 1.01, dailyBudgetUsed: 0, dailyBudgetLimit: 5 },
      }),
      makeValidHealthSnapshot({
        shadowMetrics: { windowDays: 7, precisionRate: -0.1, dailyBudgetUsed: 0, dailyBudgetLimit: 5 },
      }),
      makeValidHealthSnapshot({
        shadowMetrics: { windowDays: 7, precisionRate: Number.NaN, dailyBudgetUsed: 0, dailyBudgetLimit: 5 },
      }),
      makeValidHealthSnapshot({
        presence: { mode: 'sleeping', deferringNudges: false },
      }),
      makeValidHealthSnapshot({
        presence: { mode: 'focus', deferringNudges: 'yes' },
      }),
      makeValidHealthSnapshot({
        observationStream: { eventsIngested: 1, eventsDeduplicated: -1, droppedReported: 0 },
      }),
    ];
    for (const payload of badPayloads) {
      expect(() => parsePluginCognitionHealthSnapshot(payload)).toThrow('invalid_cognition_telemetry_snapshot');
    }

    // Prototype-inherited object must be rejected fail-closed.
    const inherited = Object.create(makeValidHealthSnapshot());
    expect(() => parsePluginCognitionHealthSnapshot(inherited)).toThrow('invalid_cognition_telemetry_snapshot');
  });

  it('caps topItems, strips control chars without splitting surrogate pairs, and redacts sensitive callback secrets', () => {
    const manyItems = Array.from({ length: PLUGIN_COGNITION_TELEMETRY_MAX_TOP_ITEMS + 8 }, (_, idx) => ({
      loopId: `loop-${idx}`,
      kind: 'watch',
      title: idx === 0
        ? `\u0000Review\r\n\tplan\u0007 ${'🚀'.repeat(PLUGIN_COGNITION_TELEMETRY_MAX_TITLE_CHARS + 10)}`
        : idx === 1
          ? 'Open http://127.0.0.1:9999/?viewToken=LIVE_SECRET_TOKEN'
          : idx === 2
            ? 'Check http://127.0.0.1:9768/oauth/callback?c\u0000ode=OBFUSCATED_SECRET'
            : idx === 3
              ? 'Visit http://192.168.1.5:9768/workbench?t=DASH_ADMIN_SECRET'
              : `Normal item ${idx}`,
      status: 'watching',
      ...(idx === 4 ? { dueAt: 'http://127.0.0.1:9999/?token=SECRET_IN_DUE' } : {}),
    }));

    const parsed = parsePluginCognitionHealthSnapshot(makeValidHealthSnapshot({
      openLoops: {
        totalActive: manyItems.length,
        byStatus: { watching: manyItems.length, nudged: 0, waiting_human: 0, escalated: 0 },
        overdueCount: 0,
        topItems: manyItems,
      },
      wikiHealth: {
        lintStatus: 'pass',
        lintErrorCount: 0,
        indexLines: 50,
        indexBytes: 2048,
        pendingInboxNotes: 0,
        revision: 'http://127.0.0.1:9768/?t=REV_SECRET',
        lastCompiledAt: '\u00002026-12-17T06:00:00Z\u0007',
      },
    }));

    expect(parsed.openLoops.topItems).toHaveLength(PLUGIN_COGNITION_TELEMETRY_MAX_TOP_ITEMS);
    expect(parsed.openLoops.topItems[0]!.title).toMatch(/^Review plan 🚀+$/u);
    expect(Array.from(parsed.openLoops.topItems[0]!.title).length).toBe(PLUGIN_COGNITION_TELEMETRY_MAX_TITLE_CHARS);
    expect(() => encodeURIComponent(parsed.openLoops.topItems[0]!.title)).not.toThrow();

    expect(parsed.openLoops.topItems[1]!.title).toBe('[redacted]');
    expect(parsed.openLoops.topItems[2]!.title).toBe('[redacted]');
    expect(parsed.openLoops.topItems[3]!.title).toBe('[redacted]');
    expect(parsed.openLoops.topItems[4]!.dueAt).toBeUndefined();
    expect(parsed.wikiHealth.revision).toBeUndefined();
    expect(parsed.wikiHealth.lastCompiledAt).toBe('2026-12-17T06:00:00Z');

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain('SECRET');

    // Sensitive secret embedded in loopId is rejected outright.
    expect(() => parsePluginCognitionHealthSnapshot(makeValidHealthSnapshot({
      openLoops: {
        totalActive: 1,
        byStatus: { watching: 1, nudged: 0, waiting_human: 0, escalated: 0 },
        overdueCount: 0,
        topItems: [{
          loopId: '/s/abc?token=LEAKED_SECRET',
          kind: 'watch',
          title: 'Safe title',
          status: 'watching',
        }],
      },
    }))).toThrow('invalid_cognition_telemetry_snapshot');
  });

  it('fails closed on tampered/malformed cognitionTelemetry endpoints in reserved callback fencing and service-manager env', async () => {
    const { record } = installLocalPlugin(createPackage());
    const csrfTokens = new ControlCsrfTokens();
    const csrfToken = csrfTokens.mint('auth-sess-tampered');
    const definition = {
      port: 40281,
      pm2: {
        script: './service/server.js',
        env: {
          [PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]: 'forged-token',
          [PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]: '/forged',
        },
      },
      urls: ({ env }: { env: Record<string, string> }) => ({
        openUrl: `http://127.0.0.1:40281/?ep=${env[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV] ?? 'none'}`,
      }),
    };

    const tamperedContributions: unknown[] = [
      null,
      {},
      { schemaVersion: 1, endpoint: '/internal/cognition/health?bar=1' },
      { schemaVersion: 1, endpoint: '/internal/cognition/health#frag' },
      { schemaVersion: 1, endpoint: '/./health' },
      { schemaVersion: 1, endpoint: '//evil.com/x' },
      { schemaVersion: 1, endpoint: '/health/%61' },
      { schemaVersion: 1, endpoint: '/' },
      { schemaVersion: 1, endpoint: '/internal/cognition/health/' },
    ];

    for (const tampered of tamperedContributions) {
      const reserved = collectReservedPluginCallbackEndpoints({
        cognitionTelemetry: tampered as never,
      });
      expect(reserved).toContain('/');
      expect(reserved.some(ep => upstreamPathMatchesReservedEndpoint('/internal/cognition/health', ep))).toBe(true);

      const tamperedRecord = {
        ...record,
        contributions: {
          ...record.contributions,
          cognitionTelemetry: tampered as never,
        },
      };

      // Service proxy must fail closed with 403 even when the tampered endpoint has query/fragment/dot segments or is null.
      const proxyHandler = createPluginServiceProxyHandler({
        getInstalledPlugin: id => (id === pluginId ? tamperedRecord : undefined),
        resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 40281, token: 'T'.repeat(43), pid: process.pid, processStart: '1' }),
        csrfTokens,
      });
      const url = `/api/plugins/${pluginId}/service/internal/cognition/health`;
      const { req, res, getStatus, getJson } = makeFakeReqRes({
        method: 'GET',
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
          authSessionId: 'auth-sess-tampered',
        } as never,
      });
      expect(handled).toBe(true);
      expect(getStatus()).toBe(403);
      expect(getJson()).toEqual({ ok: false, error: 'plugin_internal_endpoint_forbidden' });

      // service-manager must never inject unvalidated endpoints or telemetry tokens.
      const specEnv = resolvePluginServiceSpec(tamperedRecord, definition).external.env;
      expect(specEnv[PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV]).toBeUndefined();
      expect(specEnv[PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV]).toBeUndefined();
      expect(serviceUrls(tamperedRecord, definition).openUrl).toContain('ep=none');
    }
  });

  it('strips lone UTF-16 surrogates while preserving astral pairs and normalizes -0 to +0', () => {
    const parsed = parsePluginCognitionHealthSnapshot({
      schemaVersion: 1,
      observedAt: -0,
      trustLevel: 'L0',
      openLoops: {
        totalActive: -0,
        byStatus: { watching: -0, nudged: -0, waiting_human: -0, escalated: -0 },
        overdueCount: -0,
        topItems: [
          {
            loopId: 'loop-\uD800-1-\uDC00',
            kind: 'watch',
            title: 'Keep \uD800 astral 🚀 pair \uDC00 clean',
            status: 'watching',
            dueAt: '2026-12-18\uD800T00:00:00Z',
          },
          {
            loopId: 'loop-secret',
            kind: 'question',
            title: 'http://127.0.0.1:9999/?t\uD800oken=LONE_SURROGATE_SECRET',
            status: 'watching',
          },
        ],
      },
      wikiHealth: {
        lintStatus: 'unknown',
        lintErrorCount: -0,
        indexLines: -0,
        indexBytes: -0,
        pendingInboxNotes: -0,
        revision: 'abc\uD800123',
        lastCompiledAt: '2026-12-17\uDC00T00:00:00Z',
      },
      shadowMetrics: {
        windowDays: -0,
        precisionRate: -0,
        quietDayFalseNudges: -0,
        dailyBudgetUsed: -0,
        dailyBudgetLimit: -0,
      },
      presence: {
        mode: 'unknown',
        deferringNudges: false,
        deferredCount: -0,
      },
      observationStream: {
        eventsIngested: -0,
        eventsDeduplicated: -0,
        droppedReported: -0,
      },
    });

    expect(parsed.openLoops.topItems[0]!.loopId).toBe('loop--1-');
    expect(parsed.openLoops.topItems[0]!.title).toBe('Keep astral 🚀 pair clean');
    expect(() => encodeURIComponent(parsed.openLoops.topItems[0]!.title)).not.toThrow();
    expect(() => encodeURIComponent(parsed.openLoops.topItems[0]!.loopId)).not.toThrow();
    expect(parsed.openLoops.topItems[0]!.dueAt).toBe('2026-12-18T00:00:00Z');
    expect(parsed.openLoops.topItems[1]!.title).toBe('[redacted]');
    expect(parsed.wikiHealth.revision).toBe('abc123');
    expect(parsed.wikiHealth.lastCompiledAt).toBe('2026-12-17T00:00:00Z');
    expect(JSON.stringify(parsed)).not.toContain('LONE_SURROGATE_SECRET');

    // Lone-surrogate-only title must be rejected.
    expect(() => parsePluginCognitionHealthSnapshot(makeValidHealthSnapshot({
      openLoops: {
        totalActive: 1,
        byStatus: { watching: 1, nudged: 0, waiting_human: 0, escalated: 0 },
        overdueCount: 0,
        topItems: [{ loopId: 'l1', kind: 'watch', title: '\uD800\uDC01', status: 'watching' }],
      },
    }))).not.toThrow(); // valid pair U+10001
    expect(() => parsePluginCognitionHealthSnapshot(makeValidHealthSnapshot({
      openLoops: {
        totalActive: 1,
        byStatus: { watching: 1, nudged: 0, waiting_human: 0, escalated: 0 },
        overdueCount: 0,
        topItems: [{ loopId: 'l1', kind: 'watch', title: '\uD800\uD801', status: 'watching' }],
      },
    }))).toThrow('invalid_cognition_telemetry_snapshot');

    // Every numeric zero must be normalized to +0 (never -0).
    const zeros = [
      parsed.observedAt,
      parsed.openLoops.totalActive,
      parsed.openLoops.byStatus.watching,
      parsed.openLoops.byStatus.nudged,
      parsed.openLoops.byStatus.waiting_human,
      parsed.openLoops.byStatus.escalated,
      parsed.openLoops.overdueCount,
      parsed.wikiHealth.lintErrorCount,
      parsed.wikiHealth.indexLines,
      parsed.wikiHealth.indexBytes,
      parsed.wikiHealth.pendingInboxNotes,
      parsed.shadowMetrics.windowDays,
      parsed.shadowMetrics.precisionRate,
      parsed.shadowMetrics.quietDayFalseNudges,
      parsed.shadowMetrics.dailyBudgetUsed,
      parsed.shadowMetrics.dailyBudgetLimit,
      parsed.presence?.deferredCount,
      parsed.observationStream?.eventsIngested,
      parsed.observationStream?.eventsDeduplicated,
      parsed.observationStream?.droppedReported,
    ];
    for (const num of zeros) {
      expect(Object.is(num, 0)).toBe(true);
    }
  });
});
