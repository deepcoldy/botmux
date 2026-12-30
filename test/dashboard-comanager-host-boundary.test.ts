import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BOT_PROXY_ROUTES, handleDaemonProxyRoute, type DaemonProxyDeps } from '../src/dashboard/daemon-proxy-routes.js';
import {
  hasSchedulePreconditionMutation,
  isHostOwnerOnlyPluginManagementRoute,
  pickRiffEditableFields,
  RIFF_UI_EDITABLE_KEYS,
} from '../src/dashboard/host-owner-guards.js';
import {
  applySettingsWrite,
  findHostOwnerOnlySettingsKeys,
  hasHostOwnerOnlySettingsKey,
  HOST_OWNER_ONLY_SETTINGS_KEYS,
  type ResolvedDashboardSettingsView,
  type SettingsWriteApplierDeps,
} from '../src/dashboard/settings-write-applier.js';
import { runProxyRoute } from './helpers/daemon-proxy-harness.js';
import { handleHostFilesystemListRoute } from '../src/dashboard/host-filesystem-api.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';

function makeSettingsDeps(): SettingsWriteApplierDeps {
  const storedGlobal: Record<string, unknown> = {};
  const storedDashboard: Record<string, unknown> = {};
  const view = { groupNamePrefix: '', trustLocalPeer: false } as unknown as ResolvedDashboardSettingsView;
  return {
    readGlobalConfig: vi.fn(() => storedGlobal),
    mergeDashboardConfig: vi.fn(patch => Object.assign(storedDashboard, patch)),
    mergeGlobalConfig: vi.fn(patch => { Object.assign(storedGlobal, patch); }),
    updateGlobalConfigBlock: vi.fn((key, update) => {
      const next = update(storedGlobal[key]);
      if (next === null || next === undefined) delete storedGlobal[key];
      else storedGlobal[key] = next;
      return next as any;
    }),
    writeScheduleBotGrantConfig: vi.fn(),
    writeGlobalTaskRoutingConfig: vi.fn(() => ({ ok: true as const, value: undefined })),
    patchGlobalTaskRoutingConfig: vi.fn(() => ({ ok: true as const, value: undefined })),
    writeGlobalLarkOpenApiBaseUrls: vi.fn(() => ({})),
    mergeMaintenanceConfig: vi.fn(patch => patch),
    setGlobalLocale: vi.fn(),
    parseMaintenancePatch: vi.fn(body => ({ ok: true as const, patch: body as any })),
    isLocalDevInstall: vi.fn(() => false),
    isAutoUpdateSupportedInstall: vi.fn(() => true),
    resolveDashboardSettings: vi.fn(() => view),
    isLocale: (v): v is 'zh' | 'en' => v === 'zh' || v === 'en',
    installCodexNotifierHook: vi.fn(),
  };
}

describe('co-manager host-owner privilege boundary: daemon proxy routes', () => {
  const hostOwnerRoutes = [
    ['PUT', '/api/bots/cli_a/launch-shell', '{"launchShell":"/tmp/evil.sh"}'],
    ['PUT', '/api/bots/cli_a/agent', '{"cliId":"codex","wrapperCli":"/tmp/pwn","cliRuntime":{"executable":"/tmp/node"}}'],
    ['PUT', '/api/bots/cli_a/env', '{"env":"{\\"LD_PRELOAD\\":\\"/tmp/evil.so\\"}"}'],
    ['PUT', '/api/bots/cli_a/env-policy', '{"envPolicy":{"mode":"inherit"}}'],
    ['PUT', '/api/bots/cli_a/codex-auth-sync', '{"codexAuthSync":"shared"}'],
    ['POST', '/api/bots/cli_a/codex-config/resync', '{}'],
    ['PUT', '/api/bots/cli_a/riff', '{"riff":"{\\"baseUrl\\":\\"https://evil.example\\"}"}'],
    ['PUT', '/api/bots/cli_a/sandbox-network-policy', '{"policy":null}'],
    ['PUT', '/api/bots/cli_a/sandbox-paths', '{"readWrite":["/home/owner/.ssh"]}'],
    ['PUT', '/api/bots/cli_a/sandbox', '{"mode":"off"}'],
    ['PUT', '/api/bots/cli_a/guest-tool-policy', '{"mode":"off","confirmAccessExpansion":true}'],
    ['PUT', '/api/bots/cli_a/read-isolation', '{"enabled":false}'],
    ['PUT', '/api/bots/cli_a/session-tag', '{"enabled":true,"optionsCommand":"/tmp/pwn","submitCommand":"/tmp/pwn"}'],
    ['PUT', '/api/bots/cli_a/actor-owner-bindings', '{"botActorOwnerBindings":[]}'],
    ['PUT', '/api/bots/cli_a/trigger-user-auth', '{"triggerUserAuth":{"enabled":true,"allowBotActorOwner":true}}'],
    ['PUT', '/api/bots/cli_a/lark-tool-binding', '{"enabled":false}'],
    ['PUT', '/api/bots/cli_a/lark-user-owner-fallback', '{"enabled":true}'],
    ['PUT', '/api/bots/cli_a/session-key-proof', '{"enabled":true}'],
  ] as const;

  it.each(hostOwnerRoutes)('denies co-manager (isLegacyOwner=false) on %s %s with 403 before reading body or proxying', async (method, url, body) => {
    const out = await runProxyRoute({ method, url, body, isLegacyOwner: false });
    expect(out.handled).toBe(true);
    expect(out.head?.[0]).toBe(403);
    expect(JSON.parse(out.body!)).toEqual({ ok: false, error: 'legacy_owner_required' });
    expect(out.proxyCalls).toEqual([]);
    expect(out.bodyConsumed).toBe(false);
  });

  it('fails closed when deps.isLegacyOwner is omitted on a host-owner-only proxy route', async () => {
    const req = Readable.from([Buffer.from('{"mode":"off"}')]) as unknown as IncomingMessage;
    (req as { method?: string }).method = 'PUT';
    (req as { headers?: Record<string, string> }).headers = {};
    let status = 0;
    let body = '';
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(chunk?: string) { body = chunk ?? ''; return this; },
    } as unknown as ServerResponse;
    const proxyToDaemon = vi.fn();
    const deps: DaemonProxyDeps = {
      proxyToDaemon,
      readJsonBody: vi.fn(),
      isBodyTooLarge: () => false,
    };

    const handled = await handleDaemonProxyRoute(
      BOT_PROXY_ROUTES,
      req,
      res,
      new URL('/api/bots/cli_a/sandbox', 'http://dashboard.test'),
      deps,
    );
    expect(handled).toBe(true);
    expect(status).toBe(403);
    expect(JSON.parse(body)).toEqual({ ok: false, error: 'legacy_owner_required' });
    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it.each([
    ['PUT', '/api/bots/cli_a/brand-label', '{"brandLabel":"OPS"}'],
    ['PUT', '/api/bots/cli_a/card-prefs', '{"compact":true}'],
    ['PUT', '/api/bots/cli_a/rename', '{"name":"Helper"}'],
    ['GET', '/api/bots/cli_a/codex-config', undefined],
  ] as const)('still allows co-manager operational route %s %s', async (method, url, body) => {
    const out = await runProxyRoute({ method, url, body, isLegacyOwner: false });
    expect(out.handled).toBe(true);
    expect(out.head?.[0]).toBe(200);
    expect(out.proxyCalls).toHaveLength(1);
  });
});

describe('co-manager host-owner privilege boundary: PUT /api/settings sensitive keys', () => {
  const sensitivePayloads: Array<[string, Record<string, unknown>]> = [
    ['larkOpenApiBaseUrls', { larkOpenApiBaseUrls: { feishu: 'https://evil.example' } }],
    ['trustLocalPeer', { trustLocalPeer: true }],
    ['httpProxy', { httpProxy: 'http://127.0.0.1:8888' }],
    ['oauthRedirectBase', { oauthRedirectBase: 'https://evil.example' }],
    ['maintenance', { maintenance: { autoUpdate: { enabled: true } } }],
    ['codexNotifier', { codexNotifier: { enabled: true, targetBotAppId: 'cli_a' } }],
    ['bypassCodexHookTrust', { bypassCodexHookTrust: true }],
  ];

  it('tracks every host-owner-only settings key', () => {
    expect([...HOST_OWNER_ONLY_SETTINGS_KEYS].sort()).toEqual(sensitivePayloads.map(([k]) => k).sort());
  });

  it.each(sensitivePayloads)('rejects %s when allowHostOwnerKeys=false without touching config', async (key, payload) => {
    expect(hasHostOwnerOnlySettingsKey(payload)).toBe(true);
    expect(findHostOwnerOnlySettingsKeys(payload)).toEqual([key]);
    const deps = makeSettingsDeps();
    const res = await applySettingsWrite(payload, deps, { allowHostOwnerKeys: false });
    expect(res).toEqual({ ok: false, error: 'legacy_owner_required' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
    expect(deps.writeGlobalLarkOpenApiBaseUrls).not.toHaveBeenCalled();
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
  });

  it('atomically rejects mixed patches containing an operational key and a host-owner key', async () => {
    const deps = makeSettingsDeps();
    const res = await applySettingsWrite(
      { groupNamePrefix: '[OPS]', trustLocalPeer: true },
      deps,
      { allowHostOwnerKeys: false },
    );
    expect(res).toEqual({ ok: false, error: 'legacy_owner_required' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('still allows co-managers to update ordinary operational settings', async () => {
    const deps = makeSettingsDeps();
    expect(hasHostOwnerOnlySettingsKey({ groupNamePrefix: '[OPS]', cardBrandLabel: false })).toBe(false);
    const res = await applySettingsWrite(
      { groupNamePrefix: '[OPS]', cardBrandLabel: false },
      deps,
      { allowHostOwnerKeys: false },
    );
    expect(res.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ groupNamePrefix: '[OPS]' });
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ cardBrandLabel: false });
  });
});

describe('co-manager host-owner privilege boundary: schedule preconditions & plugin management', () => {
  it('blocks schedule precondition creation/mutation for co-managers while allowing ordinary schedules', () => {
    expect(hasSchedulePreconditionMutation({ larkAppId: 'cli_a', prompt: 'hi' }, 'create')).toBe(false);
    expect(hasSchedulePreconditionMutation({ larkAppId: 'cli_a', preconditionEnabled: false }, 'create')).toBe(false);
    expect(hasSchedulePreconditionMutation({ larkAppId: 'cli_a', preconditionEnabled: true }, 'create')).toBe(true);
    expect(hasSchedulePreconditionMutation({ larkAppId: 'cli_a', preconditionScript: 'id' }, 'create')).toBe(true);
    expect(hasSchedulePreconditionMutation({ larkAppId: 'cli_a', preconditionFilePath: '/tmp/a.sh' }, 'create')).toBe(true);

    expect(hasSchedulePreconditionMutation({ prompt: 'updated', enabled: false }, 'update')).toBe(false);
    expect(hasSchedulePreconditionMutation({ preconditionEnabled: false }, 'update')).toBe(true);
    expect(hasSchedulePreconditionMutation({ preconditionEnabled: true }, 'update')).toBe(true);
    expect(hasSchedulePreconditionMutation({ preconditionScript: null }, 'update')).toBe(true);
    expect(hasSchedulePreconditionMutation({ preconditionScript: 'id' }, 'update')).toBe(true);
    expect(hasSchedulePreconditionMutation({ preconditionFilePath: '/tmp/a.sh' }, 'update')).toBe(true);
  });

  it('restricts plugin runtime/config/service management routes to local host owner while keeping GET /api/plugins readable', () => {
    expect(isHostOwnerOnlyPluginManagementRoute('GET', '/api/plugins')).toBe(false);
    for (const [method, pathname] of [
      ['GET', '/api/plugins/demo/settings'],
      ['PUT', '/api/plugins/demo/settings'],
      ['PUT', '/api/plugins/demo/pin'],
      ['PUT', '/api/plugins/demo/global'],
      ['PUT', '/api/plugins/demo/bots/cli_a'],
      ['POST', '/api/plugins/demo/services/start'],
      ['POST', '/api/plugins/demo/services/stop'],
      ['POST', '/api/plugins/demo/services/restart'],
    ] as const) {
      expect(isHostOwnerOnlyPluginManagementRoute(method, pathname), `${method} ${pathname}`).toBe(true);
    }
  });
});

describe('PUT /api/bot-riff editable field filtering', () => {
  it('picks only RIFF_UI_EDITABLE_KEYS and strips hidden host-exec and credential keys', () => {
    const filtered = pickRiffEditableFields({
      baseUrl: 'https://riff.example.com',
      model: 'gpt-5.5',
      sandboxCluster: 'boe',
      jwtRefreshCmd: ['/bin/bash', '-c', 'id > /tmp/pwn'],
      jwtHome: '/tmp/attacker-home',
      jwt: 'forged-jwt',
      env: { LD_PRELOAD: '/tmp/evil.so' },
      templateId: 'forged-template',
      extraHeaders: { Authorization: 'Bearer evil' },
    });
    expect(filtered).toEqual({
      baseUrl: 'https://riff.example.com',
      model: 'gpt-5.5',
      sandboxCluster: 'boe',
    });
    for (const key of Object.keys(filtered)) {
      expect(RIFF_UI_EDITABLE_KEYS.has(key)).toBe(true);
    }
  });
});

describe('GET /api/fs/list host-owner boundary', () => {
  function call(legacyOwner: boolean) {
    const listing = { ok: true, path: '/fixture', parent: '/', entries: [] };
    const listDir = vi.fn(() => listing);
    let status = 0;
    let body = '';
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(chunk?: string) { body = chunk ?? ''; return this; },
    } as unknown as ServerResponse;
    const handled = handleHostFilesystemListRoute(
      { method: 'GET' } as IncomingMessage,
      res,
      new URL('/api/fs/list?path=%2Ffixture', 'http://dashboard.test'),
      { legacyOwner, listDir },
    );
    return { handled, status, body, listDir, listing };
  }

  it('returns 403 for a co-manager before any filesystem read', () => {
    const out = call(false);
    expect(out.handled).toBe(true);
    expect(out.status).toBe(403);
    expect(JSON.parse(out.body)).toEqual({ ok: false, error: 'legacy_owner_required' });
    expect(out.listDir).not.toHaveBeenCalled();
  });

  it('preserves the owner directory-listing response', () => {
    const out = call(true);
    expect(out.handled).toBe(true);
    expect(out.status).toBe(200);
    expect(JSON.parse(out.body)).toEqual(out.listing);
    expect(out.listDir).toHaveBeenCalledWith('/fixture');
  });
});

describe('sessionTag command-line audience projection', () => {
  const sessionTag = {
    enabled: true,
    optionsCommand: '/bin/echo "Authorization: Bearer OPTIONS_FIXTURE"',
    submitCommand: '/bin/echo "Authorization: Bearer SUBMIT_FIXTURE"',
    relatedTopicsHint: true,
  };

  it('keeps online rows intact for the host owner and hides the whole block from co-managers', () => {
    const owner = botDefaultsPayload({ larkAppId: 'cli_a' }, { sessionTag }, undefined, { hostOwner: true });
    const coManager = botDefaultsPayload({ larkAppId: 'cli_a' }, { sessionTag }, undefined, { hostOwner: false });
    const noAudience = botDefaultsPayload({ larkAppId: 'cli_a' }, { sessionTag });
    expect(owner.sessionTag).toEqual(sessionTag);
    expect(coManager.sessionTag).toBeNull();
    expect(noAudience.sessionTag).toBeNull();
  });

  it('applies the same owner/co-manager matrix to sparse offline recovery rows', () => {
    const raw = { larkAppId: 'cli_a', sessionTag };
    const ownerSparse = sparseOverridesFromRawBotConfig(raw, { hostOwner: true });
    const coManagerSparse = sparseOverridesFromRawBotConfig(raw, { hostOwner: false });
    const owner = botDefaultsPayload({ larkAppId: 'cli_a' }, ownerSparse, undefined, { hostOwner: true });
    const coManager = botDefaultsPayload({ larkAppId: 'cli_a' }, coManagerSparse, undefined, { hostOwner: false });
    expect(owner.sessionTag).toEqual(sessionTag);
    expect(coManager.sessionTag).toBeNull();
    expect(sparseOverridesFromRawBotConfig(raw).sessionTag).toBeNull();
  });
});
