import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanPluginContributions } from '../src/core/plugins/convention-scanner.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { materializePlugin } from '../src/core/plugins/materializer.js';
import { pluginServiceStatePath, pluginPrivateDir } from '../src/core/plugins/paths.js';
import { resolvePluginServiceSpec, serviceUrls } from '../src/core/plugins/service-manager.js';
import {
  collectReservedPluginCallbackEndpoints,
  upstreamPathMatchesReservedEndpoint,
} from '../src/core/plugins/webhooks/protocol.js';
import { readPluginRegistry, upsertInstalledPlugin } from '../src/services/plugin-registry-store.js';
import { readFleetDurableProcessIdentity } from '../src/utils/process-identity.js';

const pluginId = 'intent-demo';
const appId = 'cli_intent_test';
const endpoint = '/internal/classify';
const declaration = { schemaVersion: 1, endpoint };

describe('substitute intent plugin', () => {
  let home: string;
  let server: Server | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-substitute-intent-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTS_CONFIG', join(home, 'bots.json'));
  });

  afterEach(async () => {
    const activeServer = server;
    if (activeServer?.listening) {
      activeServer.closeAllConnections();
      await new Promise<void>(resolve => activeServer.close(() => resolve()));
    }
    server = undefined;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function createPackage(options: { withService?: boolean; contribution?: unknown; webhooks?: unknown } = {}): string {
    const root = join(home, 'source');
    const withService = options.withService ?? true;
    const manifest = { schemaVersion: 1, id: pluginId, ...(withService ? { service: { mode: 'manual' } } : {}) };
    mkdirSync(join(root, 'dist', 'substitute-intent'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `botmux-plugin-${pluginId}`, version: '1.0.0', keywords: ['botmux-plugin'], botmux: manifest,
    }));
    writeFileSync(join(root, 'dist', 'substitute-intent', 'index.json'), JSON.stringify(options.contribution ?? declaration));
    if (withService) {
      mkdirSync(join(root, 'dist', 'service'));
      writeFileSync(join(root, 'dist', 'service', 'index.js'),
        'export default { port: 40121, pm2: { script: "./service/server.js" } };\n');
    }
    if (options.webhooks) {
      mkdirSync(join(root, 'dist', 'webhooks'));
      writeFileSync(join(root, 'dist', 'webhooks', 'index.json'), JSON.stringify(options.webhooks));
    }
    return root;
  }

  function setBotPluginEnabled(enabled: boolean, selected: string | null = pluginId): void {
    writeFileSync(join(home, 'bots.json'), JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fixture-only', plugins: enabled ? [pluginId] : [],
      ...(selected ? { substituteIntentPlugin: selected } : {}),
    }]));
  }

  async function startClassifier(reply: (response: ServerResponse) => void) {
    const requests: Array<{ method?: string; path?: string; authorization?: string; body: unknown }> = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        requests.push({
          method: req.method, path: req.url, authorization: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
        reply(res);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const { record } = installLocalPlugin(createPackage());
    const spec = resolvePluginServiceSpec(record, { port, pm2: { script: './service/server.js' } });
    writeFileSync(pluginServiceStatePath(pluginId), JSON.stringify({
      pluginId, status: 'online', pid: process.pid, processStart: readFleetDurableProcessIdentity(process.pid), port,
    }));
    setBotPluginEnabled(true);
    return { requests, token: spec.external.env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN };
  }

  it('installs and materializes the callback and reserves it from proxy routing', () => {
    const { record } = installLocalPlugin(createPackage());
    expect(readPluginRegistry().plugins[pluginId]?.contributions?.substituteIntent).toEqual(declaration);
    expect(materializePlugin(pluginId).substituteIntent).toEqual(declaration);
    const endpoints = collectReservedPluginCallbackEndpoints(record.contributions);
    expect(endpoints.some(candidate => upstreamPathMatchesReservedEndpoint('/INTERNAL/%63lassify/', candidate))).toBe(true);
  });

  it('keeps the classifier and IM bridge callbacks and credentials independent in one service', () => {
    const source = createPackage();
    const bridgeDir = join(source, 'dist', 'im-user-bridge');
    const endpoints = { status: '/bridge/status', send: '/bridge/send' };
    mkdirSync(bridgeDir);
    writeFileSync(join(bridgeDir, 'index.json'), JSON.stringify({
      schemaVersion: 1, platforms: ['lark'], capabilities: ['status', 'send'], endpoints,
    }));

    const { record } = installLocalPlugin(source);
    const reserved = collectReservedPluginCallbackEndpoints(record.contributions);
    expect(reserved).toEqual(expect.arrayContaining([endpoint, endpoints.status, endpoints.send]));
    const { env } = resolvePluginServiceSpec(record, {
      port: 40121, pm2: { script: './service/server.js' },
    }).external;
    expect(env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN).not.toBe(env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN);
  });

  it('rejects callback registration without a host service', () => {
    const source = createPackage({ withService: false });
    expect(() => scanPluginContributions(join(source, 'dist'), { schemaVersion: 1, id: pluginId }))
      .toThrow('plugin_substitute_intent_service_required');
  });

  it.each(['https://example.invalid/classify', '//example.invalid/classify', '/v1/%2Fclassify', '/x/../classify', '/classify?q=1'])(
    'rejects the invalid callback endpoint %s', (path) => {
      const source = createPackage({ contribution: { schemaVersion: 1, endpoint: path } });
      expect(() => installLocalPlugin(source)).toThrow('invalid_plugin_substitute_intent_endpoint');
    },
  );

  it('rejects a public webhook prefix routed to the classifier', () => {
    const source = createPackage({
      webhooks: { schemaVersion: 1, routes: [{ path: '/hooks', prefix: true, endpoint: '/internal' }] },
    });
    expect(() => installLocalPlugin(source)).toThrow('plugin_webhook_route_reserved_endpoint:/hooks');
  });

  it('injects a dedicated private token only into the contributed service', () => {
    const { record } = installLocalPlugin(createPackage());
    const definition = {
      port: 40121,
      pm2: { script: './service/server.js', env: { BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN: 'forged' } },
      urls: ({ env }: { env: Record<string, string> }) => ({
        openUrl: `http://127.0.0.1:40121/?tokenExposed=${Boolean(env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN)}`,
      }),
    };
    const env = resolvePluginServiceSpec(record, definition).external.env;
    expect(env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN).not.toBe(env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN);
    expect(env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_ENDPOINT).toBe(endpoint);
    expect(serviceUrls(record, definition).openUrl).toContain('tokenExposed=false');
    const tokenFile = lstatSync(join(pluginPrivateDir(pluginId), 'substitute-intent.token'));
    if (process.platform !== 'win32') expect(tokenFile.mode & 0o777).toBe(0o600);
    const serviceOnly = { ...record, contributions: { service: record.contributions?.service } };
    expect(resolvePluginServiceSpec(serviceOnly, definition).external.env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN).toBeUndefined();
    expect(() => resolvePluginServiceSpec(record, { ...definition, port: undefined }))
      .toThrow('plugin_substitute_intent_fixed_port_required');
  });

  it('sends only the schema and text to the selected enabled loopback plugin', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    const { requests, token } = await startClassifier(res => res.end(JSON.stringify({ action: 'ignore' })));
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe('classifier_ignore');
    expect(requests).toEqual([{
      method: 'POST', path: endpoint, authorization: `Bearer ${token}`, body: { schemaVersion: 1, text: 'hello' },
    }]);

    setBotPluginEnabled(true, null);
    expect(await classifySubstituteIntent(appId, pluginId, 'private')).toBe('classifier_unavailable');
    expect(requests).toHaveLength(1);

    setBotPluginEnabled(false);
    expect(await classifySubstituteIntent(appId, pluginId, 'private')).toBe('classifier_unavailable');
    expect(requests).toHaveLength(1);
  });

  it.each([
    { status: 200, body: '{"action":"handle"}', reason: 'classifier_handle' },
    { status: 200, body: '{"action":"uncertain"}', reason: 'classifier_uncertain' },
    { status: 200, body: '{"action":"delete"}', reason: 'classifier_invalid' },
    { status: 200, body: '{"action":"ignore","other":"field"}', reason: 'classifier_invalid' },
    { status: 200, body: '[{"action":"ignore"}]', reason: 'classifier_invalid' },
    { status: 200, body: 'x'.repeat(8_192), reason: 'classifier_invalid' },
    { status: 422, body: '', reason: 'classifier_invalid' },
    { status: 504, body: '', reason: 'classifier_timeout' },
    { status: 503, body: '', reason: 'classifier_unavailable' },
    { status: 307, body: '', reason: 'classifier_unavailable' },
  ])('maps callback status $status to $reason', async ({ status, body, reason }) => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    const { requests } = await startClassifier(res => {
      res.writeHead(status, status === 307 ? { location: '/redirected' } : {});
      res.end(body);
    });
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe(reason);
    expect(requests).toHaveLength(1);
  });

  it('discards an ignore response if the bot deselects the classifier during the request', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    await startClassifier(res => {
      setBotPluginEnabled(true, null);
      res.end(JSON.stringify({ action: 'ignore' }));
    });
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe('classifier_unavailable');
  });

  it('discards an ignore response from a service stopped during the request', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    await startClassifier(res => {
      rmSync(pluginServiceStatePath(pluginId));
      res.end(JSON.stringify({ action: 'ignore' }));
    });
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe('classifier_unavailable');
  });

  it('discards an ignore response if the registered callback changes during the request', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    await startClassifier(res => {
      const record = readPluginRegistry().plugins[pluginId];
      upsertInstalledPlugin({
        ...record,
        contributions: { ...record.contributions, substituteIntent: { schemaVersion: 1, endpoint: '/replaced' } },
      });
      res.end(JSON.stringify({ action: 'ignore' }));
    });
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe('classifier_unavailable');
  });

  it('discards an ignore response if the authentication token changes during the request', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    await startClassifier(res => {
      writeFileSync(join(pluginPrivateDir(pluginId), 'substitute-intent.token'), 'R'.repeat(43));
      res.end(JSON.stringify({ action: 'ignore' }));
    });
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe('classifier_unavailable');
  });

  it('allows four concurrent requests and frees an aborted slot', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    const held: ServerResponse[] = [];
    let receivedFour!: () => void;
    const fourArrived = new Promise<void>(resolve => { receivedFour = resolve; });
    const { requests } = await startClassifier(res => {
      if (held.length === 4) {
        res.end(JSON.stringify({ action: 'handle' }));
        return;
      }
      held.push(res);
      if (held.length === 4) receivedFour();
    });
    const controller = new AbortController();
    const first = classifySubstituteIntent(appId, pluginId, 'item 1', controller.signal);
    const pending = [first, ...[2, 3, 4].map(id => classifySubstituteIntent(appId, pluginId, `item ${id}`))];
    try {
      await fourArrived;
      expect(await classifySubstituteIntent(appId, pluginId, 'excess')).toBe('classifier_unavailable');
      expect(requests).toHaveLength(4);

      controller.abort();
      expect(await first).toBe('classifier_timeout');
      expect(await classifySubstituteIntent(appId, pluginId, 'after abort')).toBe('classifier_handle');
      expect(requests).toHaveLength(5);
    } finally {
      for (const res of held) res.end(JSON.stringify({ action: 'handle' }));
      await Promise.all(pending);
    }
  });

  it('applies the deadline to a response that sends headers and stalls', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    await startClassifier(res => {
      res.writeHead(200);
      res.flushHeaders();
    });
    expect(await classifySubstituteIntent(appId, pluginId, 'hello')).toBe('classifier_timeout');
  });

  it('skips transport for ineligible text and cancelled requests', async () => {
    const { classifySubstituteIntent } = await import('../src/core/plugins/substitute-intent/gateway.js');
    const { requests } = await startClassifier(res => res.end(JSON.stringify({ action: 'ignore' })));
    expect(await classifySubstituteIntent(appId, pluginId, '    ')).toBe('empty_or_long');
    expect(await classifySubstituteIntent(appId, pluginId, 'x'.repeat(1501))).toBe('empty_or_long');
    expect(await classifySubstituteIntent(appId, pluginId, 'hello', AbortSignal.abort())).toBe('classifier_timeout');
    expect(requests).toEqual([]);
  });
});
