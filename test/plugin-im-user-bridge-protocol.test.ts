import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanPluginContributions } from '../src/core/plugins/convention-scanner.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { materializePlugin, readMaterializedPlugin } from '../src/core/plugins/materializer.js';
import {
  pluginCardActionTokenPath,
  pluginImUserBridgeTokenPath,
  pluginPrivateDir,
  pluginWebhookTokenPath,
} from '../src/core/plugins/paths.js';
import {
  getOrCreatePluginImUserBridgeToken,
  readPluginImUserBridgeToken,
} from '../src/core/plugins/card-actions/auth.js';
import { loadPluginServiceDefinition } from '../src/core/plugins/runtime.js';
import { resolvePluginServiceSpec, serviceUrls } from '../src/core/plugins/service-manager.js';
import {
  parsePluginImUserBridgeContribution,
  PLUGIN_IM_USER_BRIDGE_TOKEN_ENV,
} from '../src/core/plugins/im-user-bridge/protocol.js';
import { collectReservedPluginCallbackEndpoints } from '../src/core/plugins/webhooks/protocol.js';

function createBridgePluginPackage(root: string, opts: {
  id?: string;
  withService?: boolean;
  port?: number;
  pm2Env?: Record<string, string>;
  urlsFn?: string;
  imUserBridgeJson?: unknown;
  webhooksJson?: unknown;
} = {}): void {
  const id = opts.id ?? 'demo-user-bridge';
  const withService = opts.withService ?? true;
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: `botmux-plugin-${id}`,
    version: '1.0.0',
    keywords: ['botmux-plugin'],
    botmux: {
      schemaVersion: 1,
      id,
      displayName: 'Demo User Bridge',
      ...(withService ? { service: { mode: 'manual' } } : {}),
    },
  }, null, 2));

  if (withService) {
    mkdirSync(join(root, 'dist', 'service'), { recursive: true });
    const portLine = opts.port !== undefined ? `port: ${opts.port},` : '';
    const urlsLine = opts.urlsFn ? `urls: ${opts.urlsFn},` : '';
    writeFileSync(
      join(root, 'dist', 'service', 'index.js'),
      `export default {\n  mode: 'manual',\n  ${portLine}\n  pm2: { script: './service/server.js', env: ${JSON.stringify(opts.pm2Env ?? {})} },\n  ${urlsLine}\n};\n`,
    );
    writeFileSync(join(root, 'dist', 'service', 'server.js'), 'setInterval(() => {}, 60000);\n');
  }

  if (opts.imUserBridgeJson !== undefined) {
    mkdirSync(join(root, 'dist', 'im-user-bridge'), { recursive: true });
    writeFileSync(
      join(root, 'dist', 'im-user-bridge', 'index.json'),
      JSON.stringify(opts.imUserBridgeJson, null, 2),
    );
  }

  if (opts.webhooksJson !== undefined) {
    mkdirSync(join(root, 'dist', 'webhooks'), { recursive: true });
    writeFileSync(
      join(root, 'dist', 'webhooks', 'index.json'),
      JSON.stringify(opts.webhooksJson, null, 2),
    );
  }
}

describe('imUserBridge manifest scanning, validation, materialization, and service-manager token isolation', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plugin-im-user-bridge-proto-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTMUX_NO_CLAIM', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('scans, deduplicates platforms, installs, and materializes dist/im-user-bridge/index.json', () => {
    const pkgDir = join(home, 'pkg-valid');
    createBridgePluginPackage(pkgDir, {
      port: 44801,
      imUserBridgeJson: {
        schemaVersion: 1,
        platforms: ['lark', 'lark', 'slack_v2'],
        capabilities: ['status', 'send', 'react'],
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
          react: '/botmux/im-user-bridge/react',
        },
      },
    });

    const scanned = scanPluginContributions(join(pkgDir, 'dist'), {
      schemaVersion: 1,
      id: 'demo-user-bridge',
      service: { mode: 'manual' },
    });
    expect(scanned?.imUserBridge).toEqual({
      schemaVersion: 1,
      platforms: ['lark', 'slack_v2'],
      capabilities: ['status', 'send', 'react'],
      endpoints: {
        status: '/botmux/im-user-bridge/status',
        send: '/botmux/im-user-bridge/send',
        react: '/botmux/im-user-bridge/react',
      },
    });

    const { record } = installLocalPlugin(pkgDir);
    expect(record.contributions?.imUserBridge).toEqual(scanned?.imUserBridge);

    materializePlugin('demo-user-bridge');
    const materialized = readMaterializedPlugin('demo-user-bridge');
    expect(materialized?.imUserBridge).toEqual(scanned?.imUserBridge);
  });

  it('allows status+send without react capability or react endpoint', () => {
    const parsed = parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send'],
      endpoints: {
        status: '/botmux/im-user-bridge/status',
        send: '/botmux/im-user-bridge/send',
      },
    });
    expect(parsed.capabilities).toEqual(['status', 'send']);
    expect(parsed.endpoints).toEqual({
      status: '/botmux/im-user-bridge/status',
      send: '/botmux/im-user-bridge/send',
    });
  });

  it('rejects missing service declaration when dist/im-user-bridge/index.json is present', () => {
    const pkgDir = join(home, 'pkg-no-service');
    createBridgePluginPackage(pkgDir, {
      id: 'no-service-bridge',
      withService: false,
      imUserBridgeJson: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send'],
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
        },
      },
    });

    expect(() => scanPluginContributions(join(pkgDir, 'dist'), {
      schemaVersion: 1,
      id: 'no-service-bridge',
    })).toThrow('plugin_im_user_bridge_service_required');
  });

  it('rejects invalid schemaVersion, invalid platforms, missing required capabilities, and missing react endpoint', () => {
    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 2,
      platforms: ['lark'],
      capabilities: ['status', 'send'],
      endpoints: { status: '/a', send: '/b' },
    })).toThrow('invalid_plugin_im_user_bridge_schema');

    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: [],
      capabilities: ['status', 'send'],
      endpoints: { status: '/a', send: '/b' },
    })).toThrow('invalid_plugin_im_user_bridge_platforms');

    for (const badPlatform of ['Lark', '-lark', '_lark', 'lark space', 'a'.repeat(33), 'lark/1']) {
      expect(() => parsePluginImUserBridgeContribution({
        schemaVersion: 1,
        platforms: [badPlatform],
        capabilities: ['status', 'send'],
        endpoints: { status: '/a', send: '/b' },
      })).toThrow('invalid_plugin_im_user_bridge_platform');
    }

    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status'],
      endpoints: { status: '/a', send: '/b' },
    })).toThrow('plugin_im_user_bridge_required_capabilities_missing');

    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['send'],
      endpoints: { status: '/a', send: '/b' },
    })).toThrow('plugin_im_user_bridge_required_capabilities_missing');

    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send', 'admin'],
      endpoints: { status: '/a', send: '/b' },
    })).toThrow('invalid_plugin_im_user_bridge_capability');

    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send', 'react'],
      endpoints: { status: '/a', send: '/b' },
    })).toThrow('plugin_im_user_bridge_react_endpoint_required');
  });

  it('rejects unsafe HTTP endpoint paths (traversal, double-slash, query, hash, control chars, root, trailing slash)', () => {
    const badPaths = [
      '/',
      '/botmux/im-user-bridge/send/',
      'botmux/im-user-bridge/send',
      '//botmux/im-user-bridge/send',
      '/botmux/../send',
      '/botmux/%2e%2e/send',
      '/botmux/%2f/send',
      '/botmux/send?x=1',
      '/botmux/send#frag',
      '/botmux/send\\other',
      '/botmux/send\nHeader: bad',
    ];
    for (const badPath of badPaths) {
      expect(() => parsePluginImUserBridgeContribution({
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send'],
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: badPath,
        },
      })).toThrow('invalid_plugin_im_user_bridge_endpoint');
    }
  });

  it('includes all imUserBridge endpoints in collectReservedPluginCallbackEndpoints and blocks overlapping webhook routes', () => {
    const reserved = collectReservedPluginCallbackEndpoints({
      imUserBridge: {
        endpoints: {
          status: '/custom-bridge/status',
          send: '/custom-bridge/send',
          react: '/custom-bridge/react',
        },
      },
    });
    expect(reserved).toContain('/botmux');
    expect(reserved).toContain('/custom-bridge/status');
    expect(reserved).toContain('/custom-bridge/send');
    expect(reserved).toContain('/custom-bridge/react');

    const pkgDir = join(home, 'pkg-webhook-overlap');
    createBridgePluginPackage(pkgDir, {
      id: 'overlap-bridge',
      port: 44802,
      imUserBridgeJson: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send', 'react'],
        endpoints: {
          status: '/custom-bridge/status',
          send: '/custom-bridge/send',
          react: '/custom-bridge/react',
        },
      },
      webhooksJson: {
        schemaVersion: 1,
        routes: [{ path: '/public-hook', endpoint: '/custom-bridge/send' }],
      },
    });

    expect(() => scanPluginContributions(join(pkgDir, 'dist'), {
      schemaVersion: 1,
      id: 'overlap-bridge',
      service: { mode: 'manual' },
    })).toThrow('plugin_webhook_route_reserved_endpoint:/public-hook');
  });

  it('enforces a fixed TCP port and injects an isolated 0600 BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN without leaking to urls()', async () => {
    const noPortDir = join(home, 'pkg-no-port');
    createBridgePluginPackage(noPortDir, {
      id: 'bridge-no-port',
      imUserBridgeJson: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send'],
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
        },
      },
    });
    const { record: noPortRecord } = installLocalPlugin(noPortDir);
    const noPortDef = (await loadPluginServiceDefinition(noPortRecord))!;
    expect(() => resolvePluginServiceSpec(noPortRecord, noPortDef)).toThrow(
      'plugin_im_user_bridge_fixed_port_required:bridge-no-port',
    );

    const fixedDir = join(home, 'pkg-fixed-port');
    createBridgePluginPackage(fixedDir, {
      id: 'bridge-fixed',
      port: 44805,
      pm2Env: {
        [PLUGIN_IM_USER_BRIDGE_TOKEN_ENV]: 'forged-bridge-token',
      },
      urlsFn: `({ host, port, env }) => ({ openUrl: 'http://' + host + ':' + port + '/?leaked=' + Boolean(env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN) })`,
      imUserBridgeJson: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: ['status', 'send'],
        endpoints: {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
        },
      },
      webhooksJson: {
        schemaVersion: 1,
        routes: [{ path: '/events' }],
      },
    });
    const { record: fixedRecord } = installLocalPlugin(fixedDir);
    const fixedDef = (await loadPluginServiceDefinition(fixedRecord))!;

    // Public urls() must never see forged or real bridge token.
    const urls = serviceUrls(fixedRecord, fixedDef);
    expect(urls.port).toBe(44805);
    expect(urls.openUrl).toContain('leaked=false');

    const spec = resolvePluginServiceSpec(fixedRecord, fixedDef);
    const bridgeToken = spec.external.env[PLUGIN_IM_USER_BRIDGE_TOKEN_ENV];
    expect(bridgeToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(bridgeToken).not.toBe('forged-bridge-token');

    const tokenFile = pluginImUserBridgeTokenPath('bridge-fixed');
    expect(existsSync(tokenFile)).toBe(true);
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(bridgeToken);
    if (process.platform !== 'win32') {
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    }

    // Isolated from card-actions.token and webhooks.token.
    const cardToken = readFileSync(pluginCardActionTokenPath('bridge-fixed'), 'utf8').trim();
    const webhookToken = readFileSync(pluginWebhookTokenPath('bridge-fixed'), 'utf8').trim();
    expect(bridgeToken).not.toBe(cardToken);
    expect(bridgeToken).not.toBe(webhookToken);
    expect(readPluginImUserBridgeToken('bridge-fixed')).toBe(bridgeToken);
  });

  it('fails closed when im-user-bridge.token is missing or replaced with a symlink', () => {
    expect(() => readPluginImUserBridgeToken('missing-token-plugin')).toThrow(
      'plugin_im_user_bridge_token_missing:missing-token-plugin',
    );

    const id = 'symlink-token-plugin';
    const privDir = pluginPrivateDir(id);
    mkdirSync(privDir, { recursive: true, mode: 0o700 });
    const decoy = join(home, 'decoy.txt');
    writeFileSync(decoy, 'a'.repeat(43));
    symlinkSync(decoy, pluginImUserBridgeTokenPath(id));

    expect(() => readPluginImUserBridgeToken(id)).toThrow(`unsafe_plugin_im_user_bridge_token:${id}`);
    expect(() => getOrCreatePluginImUserBridgeToken(id)).toThrow(`unsafe_plugin_im_user_bridge_token:${id}`);
  });
});
