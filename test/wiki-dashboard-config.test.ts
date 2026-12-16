import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardGlobalConfig, GlobalConfig, MaintenanceConfig } from '../src/global-config.js';
import {
  applySettingsWrite,
  type ResolvedDashboardSettingsView,
  type SettingsWriteApplierDeps,
} from '../src/dashboard/settings-write-applier.js';
import { redactSettingsForPublic } from '../src/dashboard/public-redact.js';
import {
  botDefaultsPayload,
  botStatusPayload,
  botSummaryPayload,
  mergeBotOncallFields,
  sparseOverridesFromRawBotConfig,
} from '../src/dashboard/bot-payload.js';
import { CompiledWikiSettingsRow, parseSettings } from '../src/dashboard/web/settings-page.js';
import { botModifiedSectionIds, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { CompiledWikiSection } from '../src/dashboard/web/bot-defaults-page.js';
import { BotProfileRequestContext } from '../src/dashboard/web/wecom-bot-config.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { ui } from '../src/dashboard/web/ui.js';
import * as botRegistry from '../src/bot-registry.js';
import * as compiledWikiStore from '../src/services/compiled-wiki-config-store.js';
import * as botConfigStore from '../src/services/bot-config-store.js';
import type { ProtectedMcpCapabilityConfigMap } from '../src/core/protected-mcp-capabilities.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) { this.opts = opts; }
  }
  return { Client: FakeClient };
});

function makeSettingsDeps(
  hostContext: {
    homeDir?: string;
    dataDir?: string;
    loadedBotsConfigPath?: string;
    extraDenyRoots?: readonly string[];
  },
  initialGlobal: GlobalConfig = {},
): {
  deps: SettingsWriteApplierDeps;
  storedGlobal: GlobalConfig;
} {
  const storedDashboard: DashboardGlobalConfig = {};
  const storedMaintenance: MaintenanceConfig = {};
  const storedGlobal: GlobalConfig = { ...initialGlobal };

  const resolveSettings = (): ResolvedDashboardSettingsView => ({
    groupNamePrefix: '',
    groupOwnerNotice: true,
    botToBotSerialInput: true,
    worktreeRoot: '',
    sessionTmpRoot: '',
    sessionTmpIdleMaxDays: 0,
    publicReadOnly: false,
    trustLocalPeer: false,
    openTerminalInFeishu: false,
    taskProgressInCard: false,
    taskProgressMinSteps: 3,
    enableLocalCliOpen: false,
    localCliOpenMode: 'attach',
    chatBotDiscovery: true,
    herdrTraexPlugin: { enabled: false, source: '', ref: '', recommendedSource: '', recommendedRef: '' },
    codexRpcInput: false,
    autoUpgradeCodexSessions: false,
    reapOrphanTmuxServers: false,
    tmuxOrphanSessionSweep: true,
    tmuxOrphanSessionBareWrapperKill: false,
    bypassCodexHookTrust: true,
    hideCodexRateLimitModelNudge: true,
    cardBrandLabel: true,
    stuckCardInitiatorKeys: true,
    codexNotifier: {
      enabled: false,
      targetBotAppId: null,
      notifyWhen: 'locked_only',
      platformSupported: true,
      hookInstalled: false,
    },
    hostOverloadAlert: {
      enabled: false,
      targetBotAppId: null,
      enterLoadRatio: 1.5,
      enterMemUsedFrac: 0.92,
    },
    noVisibleOutputHint: false,
    crossPrincipalInterruption: false,
    vcMeetingAgent: { enabled: true },
    maintenance: storedMaintenance,
    localDevInstall: false,
    workflow: { enabled: false },
    executionConcurrency: null,
    promptCache: null,
    providerRecovery: null,
    compiledWiki: storedGlobal.compiledWiki ?? null,
    sessionCleanup: { enabled: false, olderThanHours: 168, intervalMinutes: 60 },
    multiTopic: { enabled: false },
    taskRouting: { enabled: false },
  });

  const deps: SettingsWriteApplierDeps = {
    readGlobalConfig: vi.fn(() => storedGlobal),
    mergeDashboardConfig: vi.fn((patch) => {
      Object.assign(storedDashboard, patch);
      return storedDashboard;
    }),
    mergeGlobalConfig: vi.fn((patch) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete (storedGlobal as Record<string, unknown>)[k];
        else (storedGlobal as Record<string, unknown>)[k] = v;
      }
    }),
    writeCodexNotifierConfig: vi.fn(),
    writeHostOverloadAlertConfig: vi.fn(),
    writeScheduleBotGrantConfig: vi.fn(),
    writeGlobalTaskRoutingConfig: vi.fn(() => ({ ok: true as const, value: undefined })),
    patchGlobalTaskRoutingConfig: vi.fn(() => ({ ok: true as const, value: undefined })),
    writeGlobalLarkOpenApiBaseUrls: vi.fn(() => ({})),
    mergeMaintenanceConfig: vi.fn((patch) => {
      Object.assign(storedMaintenance, patch);
      return storedMaintenance;
    }),
    setGlobalLocale: vi.fn(),
    parseMaintenancePatch: vi.fn(() => ({ ok: true as const, patch: {} })),
    isLocalDevInstall: vi.fn(() => false),
    isAutoUpdateSupportedInstall: vi.fn(() => true),
    resolveDashboardSettings: vi.fn(resolveSettings),
    isLocale: (v: unknown): v is 'zh' | 'en' => v === 'zh' || v === 'en',
    compiledWikiHostContext: hostContext,
  };

  return { deps, storedGlobal };
}

describe('updateBotCompiledWikiConfig and chat /config negative guard', () => {
  let sandboxDir: string;
  let fakeHome: string;
  let configDir: string;
  let botsPath: string;
  let wikiDir: string;
  let deniedBySandboxDir: string;
  let prevBotsConfig: string | undefined;

  async function setupRegisteredBot(
    extraBotFields: Record<string, unknown> = {},
    additionalBots: Array<Record<string, unknown>> = [],
  ) {
    writeFileSync(botsPath, JSON.stringify([{
      larkAppId: 'cli_wiki_test',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      ...extraBotFields,
    }, ...additionalBots], null, 2));
    process.env.BOTS_CONFIG = botsPath;
    botRegistry.__testOnly_resetBotRegistry();
    const loaded = botRegistry.loadBotConfigs();
    for (const botCfg of loaded) {
      botRegistry.registerBot(botCfg);
    }
    return { registry: botRegistry, wikiStore: compiledWikiStore, botConfigStore };
  }

  beforeEach(() => {
    prevBotsConfig = process.env.BOTS_CONFIG;
    sandboxDir = mkdtempSync(join(tmpdir(), 'botmux-wiki-cfg-'));
    fakeHome = join(sandboxDir, 'home');
    configDir = join(sandboxDir, 'cfg');
    botsPath = join(configDir, 'bots.json');
    wikiDir = join(sandboxDir, 'team-wiki');
    deniedBySandboxDir = join(sandboxDir, 'secret-vault');
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(join(fakeHome, '.botmux'), { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(wikiDir, { recursive: true });
    mkdirSync(deniedBySandboxDir, { recursive: true });
  });

  afterEach(() => {
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('persists valid compiledWiki (with and without bounds), syncs in-memory state, and clears via null', async () => {
    const { registry, wikiStore } = await setupRegisteredBot();

    const saved = await wikiStore.updateBotCompiledWikiConfig(
      'cli_wiki_test',
      { compiledWiki: { root: wikiDir } },
      { homeDir: fakeHome },
    );
    expect(saved).toEqual({ ok: true, compiledWiki: { root: wikiDir } });
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toEqual({ root: wikiDir });
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0].compiledWiki).toEqual({ root: wikiDir });

    const withBounds = await wikiStore.updateBotCompiledWikiConfig(
      'cli_wiki_test',
      { root: wikiDir, maxIndexLines: 120, maxIndexBytes: 8192 },
      { homeDir: fakeHome },
    );
    expect(withBounds).toEqual({
      ok: true,
      compiledWiki: { root: wikiDir, maxIndexLines: 120, maxIndexBytes: 8192 },
    });
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toEqual({
      root: wikiDir,
      maxIndexLines: 120,
      maxIndexBytes: 8192,
    });
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0].compiledWiki).toEqual({
      root: wikiDir,
      maxIndexLines: 120,
      maxIndexBytes: 8192,
    });

    const cleared = await wikiStore.updateBotCompiledWikiConfig(
      'cli_wiki_test',
      { compiledWiki: null },
      { homeDir: fakeHome },
    );
    expect(cleared).toEqual({ ok: true, compiledWiki: null });
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toBeUndefined();
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0]).not.toHaveProperty('compiledWiki');

    // Also supports raw null directly.
    await wikiStore.updateBotCompiledWikiConfig('cli_wiki_test', { root: wikiDir }, { homeDir: fakeHome });
    const clearedRaw = await wikiStore.updateBotCompiledWikiConfig('cli_wiki_test', null, { homeDir: fakeHome });
    expect(clearedRaw).toEqual({ ok: true, compiledWiki: null });
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toBeUndefined();
  });

  it('rejects invalid compiledWiki payloads without mutating bots.json or memory', async () => {
    const { registry, wikiStore } = await setupRegisteredBot();

    for (const bad of [
      undefined,
      '~/wiki',
      123,
      [],
      {},
      { root: '' },
      { root: 'relative/wiki' },
      { root: `${wikiDir}/../escape` },
      { root: wikiDir, unknownKey: true },
      { root: wikiDir, maxIndexLines: -1 },
      { root: wikiDir, maxIndexLines: 0 },
      { root: wikiDir, maxIndexLines: 201 },
      { root: wikiDir, maxIndexLines: 9999 },
      { root: wikiDir, maxIndexLines: 1.5 },
      { root: wikiDir, maxIndexBytes: 0 },
      { root: wikiDir, maxIndexBytes: 500 },
      { root: wikiDir, maxIndexBytes: 16385 },
      { root: wikiDir, maxIndexBytes: 999999 },
      { root: wikiDir, maxIndexBytes: Number.NaN },
      { compiledWiki: { root: wikiDir }, unexpectedSibling: 1 },
      { compiledWiki: 'not-an-object' },
    ]) {
      const res = await wikiStore.updateBotCompiledWikiConfig('cli_wiki_test', bad, { homeDir: fakeHome });
      expect(res, JSON.stringify(bad)).toEqual({ ok: false, reason: 'invalid_compiled_wiki' });
    }
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toBeUndefined();
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0]).not.toHaveProperty('compiledWiki');
  });

  it('rejects denied host roots, symlinks to sensitive dirs, config dir, and bot sandbox deny paths', async () => {
    const { registry, wikiStore } = await setupRegisteredBot({
      sandboxPaths: { deny: [deniedBySandboxDir] },
    });

    const symlinkToSsh = join(sandboxDir, 'innocent-wiki-link');
    symlinkSync(join(fakeHome, '.ssh'), symlinkToSsh);

    for (const deniedRoot of [
      '/',
      fakeHome,
      join(fakeHome, '.ssh'),
      join(fakeHome, '.botmux'),
      '~/.ssh',
      '~/.botmux',
      symlinkToSsh,
      deniedBySandboxDir,
      join(deniedBySandboxDir, 'nested'),
      configDir,
      botsPath,
    ]) {
      const res = await wikiStore.updateBotCompiledWikiConfig(
        'cli_wiki_test',
        { compiledWiki: { root: deniedRoot } },
        { homeDir: fakeHome },
      );
      expect(res, deniedRoot).toEqual({ ok: false, reason: 'compiled_wiki_denied_root' });
    }

    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toBeUndefined();
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0]).not.toHaveProperty('compiledWiki');
  });

  it('rejects built-in and adapter-effective Relay/Seed credential roots for another CLI', async () => {
    const relayCustomRoot = join(sandboxDir, 'relay-custom-root');
    const seedPackage = join(sandboxDir, 'seed-package');
    const seedBin = join(seedPackage, 'dist', 'cli.js');
    const seedDataRoot = join(seedPackage, '.claude-runtime');
    mkdirSync(seedPackage, { recursive: true });
    mkdirSync(dirname(seedBin), { recursive: true });
    writeFileSync(seedBin, '// probe adapter executable\n');
    const previousRelayConfig = process.env.RELAY_CONFIG_DIR;
    process.env.RELAY_CONFIG_DIR = relayCustomRoot;
    try {
      const { wikiStore } = await setupRegisteredBot({}, [
        { larkAppId: 'cli_relay_test', larkAppSecret: 'secret', cliId: 'relay' },
        { larkAppId: 'cli_seed_test', larkAppSecret: 'secret', cliId: 'seed', cliPathOverride: seedBin },
      ]);
      for (const root of [
        join(fakeHome, '.relay'),
        join(fakeHome, '.seed'),
        join(fakeHome, '.claude-runtime'),
        relayCustomRoot,
        seedDataRoot,
      ]) {
        const result = await wikiStore.updateBotCompiledWikiConfig(
          'cli_wiki_test',
          { compiledWiki: { root } },
          { homeDir: fakeHome },
        );
        expect(result, root).toEqual({ ok: false, reason: 'compiled_wiki_denied_root' });
      }
      expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0]).not.toHaveProperty('compiledWiki');
    } finally {
      if (previousRelayConfig === undefined) delete process.env.RELAY_CONFIG_DIR;
      else process.env.RELAY_CONFIG_DIR = previousRelayConfig;
    }
  });

  it('rejects relative deny entries instead of anchoring them to the Dashboard cwd', async () => {
    const { wikiStore } = await setupRegisteredBot({ sandboxPaths: { deny: ['private'] } });
    const root = join(sandboxDir, 'session', 'private', 'wiki');
    mkdirSync(root, { recursive: true });
    const result = await wikiStore.updateBotCompiledWikiConfig(
      'cli_wiki_test',
      { compiledWiki: { root } },
      { homeDir: fakeHome },
    );
    expect(result).toEqual({ ok: false, reason: 'invalid_compiled_wiki' });
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0]).not.toHaveProperty('compiledWiki');
  });

  it('rejects $HOME/bots when dataDir is $HOME/data, bytedcli store, and global protectedMcpCapabilities paths', async () => {
    const { registry, wikiStore } = await setupRegisteredBot();
    const protectedMcpCapabilities: ProtectedMcpCapabilityConfigMap = {
      vault: {
        enabled: true,
        allowedPluginIds: ['demo-plugin'],
        secret: { source: 'file', path: 'mcp-secret-wiki/token.txt' },
        containmentProfile: 'local-stdio-secret-v1',
        isolation: {
          protectedHomePaths: ['mcp-protected-dir'],
        },
      },
    };
    const homeBots = join(fakeHome, 'bots');
    const bytedcliDir = join(fakeHome, '.local', 'share', 'bytedcli');
    const mcpSecretWiki = join(fakeHome, 'mcp-secret-wiki');
    const mcpProtectedDir = join(fakeHome, 'mcp-protected-dir');
    mkdirSync(homeBots, { recursive: true });
    mkdirSync(bytedcliDir, { recursive: true });
    mkdirSync(mcpSecretWiki, { recursive: true });
    mkdirSync(mcpProtectedDir, { recursive: true });

    for (const deniedRoot of [
      homeBots,
      bytedcliDir,
      '~/.local/share/bytedcli',
      mcpSecretWiki,
      mcpProtectedDir,
      join(mcpProtectedDir, 'sub'),
    ]) {
      const res = await wikiStore.updateBotCompiledWikiConfig(
        'cli_wiki_test',
        { compiledWiki: { root: deniedRoot } },
        {
          homeDir: fakeHome,
          dataDir: join(fakeHome, 'data'),
          protectedMcpCapabilities,
        },
      );
      expect(res, deniedRoot).toEqual({ ok: false, reason: 'compiled_wiki_denied_root' });
    }
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toBeUndefined();
  });

  it('rejects unregistered bots', async () => {
    const { wikiStore } = await setupRegisteredBot();
    const res = await wikiStore.updateBotCompiledWikiConfig(
      'cli_unknown_bot',
      { compiledWiki: { root: wikiDir } },
      { homeDir: fakeHome },
    );
    expect(res).toEqual({ ok: false, reason: 'bot_not_registered' });
  });

  it('keeps chat /config set strictly closed for compiledWiki', async () => {
    const { registry, botConfigStore } = await setupRegisteredBot();

    expect(botConfigStore.findConfigField('compiledWiki')).toBeUndefined();
    expect(botConfigStore.findConfigField('compiled-wiki')).toBeUndefined();
    expect(botConfigStore.findConfigField('compiledwiki')).toBeUndefined();
    expect(botConfigStore.settableFieldKeys()).not.toContain('compiledWiki');
    expect(botConfigStore.CONFIG_FIELDS.some(f => (f.configKey as string) === 'compiledWiki')).toBe(false);

    const directAttempt = await botConfigStore.applyConfigField(
      'cli_wiki_test',
      {
        key: 'compiledWiki',
        configKey: 'compiledWiki' as any,
        kind: 'json',
        label: 'compiledWiki',
        effect: 'next-session',
      },
      { root: wikiDir },
    );
    expect(directAttempt.ok).toBe(false);
    expect(registry.getBot('cli_wiki_test').config.compiledWiki).toBeUndefined();
    expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0]).not.toHaveProperty('compiledWiki');
  });
});

describe('applySettingsWrite for global compiledWiki', () => {
  let sandboxDir: string;
  let fakeHome: string;
  let wikiDir: string;
  let prevBotsConfig: string | undefined;

  beforeEach(() => {
    prevBotsConfig = process.env.BOTS_CONFIG;
    sandboxDir = mkdtempSync(join(tmpdir(), 'botmux-wiki-settings-'));
    fakeHome = join(sandboxDir, 'home');
    wikiDir = join(sandboxDir, 'global-wiki');
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(join(fakeHome, '.botmux'), { recursive: true });
    mkdirSync(wikiDir, { recursive: true });
  });

  afterEach(() => {
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    botRegistry.__testOnly_resetBotRegistry();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('saves valid global compiledWiki and clears it with null', async () => {
    const { deps, storedGlobal } = makeSettingsDeps({ homeDir: fakeHome, extraDenyRoots: [] });

    const setRes = await applySettingsWrite(
      { compiledWiki: { root: wikiDir, maxIndexLines: 150, maxIndexBytes: 4096 } },
      deps,
    );
    expect(setRes.ok).toBe(true);
    expect(storedGlobal.compiledWiki).toEqual({
      root: wikiDir,
      maxIndexLines: 150,
      maxIndexBytes: 4096,
    });
    if (setRes.ok) {
      expect(setRes.settings.compiledWiki).toEqual({
        root: wikiDir,
        maxIndexLines: 150,
        maxIndexBytes: 4096,
      });
    }

    const clearRes = await applySettingsWrite({ compiledWiki: null }, deps);
    expect(clearRes.ok).toBe(true);
    expect(storedGlobal.compiledWiki).toBeUndefined();
    if (clearRes.ok) {
      expect(clearRes.settings.compiledWiki).toBeNull();
    }
  });

  it('rejects invalid global compiledWiki shapes with invalid_compiledWiki', async () => {
    const { deps } = makeSettingsDeps({ homeDir: fakeHome, extraDenyRoots: [] });

    for (const bad of [
      'string',
      42,
      [],
      {},
      { root: 'relative/path' },
      { root: `${wikiDir}/../escape` },
      { root: wikiDir, extra: true },
      { root: wikiDir, maxIndexLines: -5 },
      { root: wikiDir, maxIndexLines: 0 },
      { root: wikiDir, maxIndexLines: 201 },
      { root: wikiDir, maxIndexLines: 9999 },
      { root: wikiDir, maxIndexBytes: 0 },
      { root: wikiDir, maxIndexBytes: 500 },
      { root: wikiDir, maxIndexBytes: 16385 },
      { root: wikiDir, maxIndexBytes: 999999 },
    ]) {
      const res = await applySettingsWrite({ compiledWiki: bad }, deps);
      expect(res, JSON.stringify(bad)).toEqual({ ok: false, error: 'invalid_compiledWiki' });
    }
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects denied host roots with compiled_wiki_denied_root', async () => {
    const customDenied = join(sandboxDir, 'extra-denied');
    mkdirSync(customDenied, { recursive: true });
    const symlinkToSsh = join(sandboxDir, 'link-to-ssh');
    symlinkSync(join(fakeHome, '.ssh'), symlinkToSsh);

    const { deps } = makeSettingsDeps({
      homeDir: fakeHome,
      extraDenyRoots: [customDenied],
    });

    for (const deniedRoot of [
      '/',
      fakeHome,
      '~/.ssh',
      '~/.botmux',
      '~/.relay',
      '~/.seed',
      '~/.local/share/bytedcli',
      symlinkToSsh,
      customDenied,
    ]) {
      const res = await applySettingsWrite({ compiledWiki: { root: deniedRoot } }, deps);
      expect(res, deniedRoot).toEqual({ ok: false, error: 'compiled_wiki_denied_root' });
    }
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('denies custom BOTS_CONFIG dir before loadBotConfigs() runs (resolveBotsConfigFile fallback)', async () => {
    const customCfgDir = join(sandboxDir, 'custom-bots-cfg');
    const customBotsPath = join(customCfgDir, 'bots.json');
    const nestedDir = join(customCfgDir, 'wiki-inside-cfg');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(customBotsPath, '[]');
    process.env.BOTS_CONFIG = customBotsPath;
    botRegistry.__testOnly_resetBotRegistry();
    expect(botRegistry.getLoadedConfigPath()).toBeUndefined();

    const { deps } = makeSettingsDeps({ homeDir: fakeHome });
    for (const deniedRoot of [customCfgDir, nestedDir, customBotsPath]) {
      const res = await applySettingsWrite({ compiledWiki: { root: deniedRoot } }, deps);
      expect(res, deniedRoot).toEqual({ ok: false, error: 'compiled_wiki_denied_root' });
    }
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('denies $HOME/bots when dataDir is $HOME/data and rejects protectedMcpCapabilities paths on global write', async () => {
    const protectedMcpCapabilities: ProtectedMcpCapabilityConfigMap = {
      vault: {
        enabled: true,
        allowedPluginIds: ['demo-plugin'],
        secret: { source: 'file', path: 'mcp-secret-wiki/token.txt' },
        containmentProfile: 'local-stdio-secret-v1',
        isolation: {
          protectedHomePaths: ['mcp-protected-dir'],
        },
      },
    };
    const homeBots = join(fakeHome, 'bots');
    const mcpSecretWiki = join(fakeHome, 'mcp-secret-wiki');
    const mcpProtectedDir = join(fakeHome, 'mcp-protected-dir');
    mkdirSync(homeBots, { recursive: true });
    mkdirSync(mcpSecretWiki, { recursive: true });
    mkdirSync(mcpProtectedDir, { recursive: true });

    const { deps } = makeSettingsDeps(
      { homeDir: fakeHome, dataDir: join(fakeHome, 'data') },
      { protectedMcpCapabilities },
    );

    for (const deniedRoot of [homeBots, mcpSecretWiki, mcpProtectedDir, join(mcpProtectedDir, 'nested')]) {
      const res = await applySettingsWrite({ compiledWiki: { root: deniedRoot } }, deps);
      expect(res, deniedRoot).toEqual({ ok: false, error: 'compiled_wiki_denied_root' });
    }
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('public redaction and bot payload projections for compiledWiki', () => {
  it('redactSettingsForPublic strips compiledWiki without mutating input', () => {
    const input = {
      publicReadOnly: true,
      repoPickerMode: 'all',
      compiledWiki: { root: '/srv/private/company-wiki', maxIndexLines: 100 },
    };
    const out = redactSettingsForPublic(input) as Record<string, unknown>;
    expect(out).not.toHaveProperty('compiledWiki');
    expect(JSON.stringify(out)).not.toContain('company-wiki');
    expect(out.publicReadOnly).toBe(true);
    expect(input.compiledWiki).toEqual({ root: '/srv/private/company-wiki', maxIndexLines: 100 });
  });

  it('omits compiledWiki from botSummaryPayload and botStatusPayload', () => {
    const descriptor = {
      larkAppId: 'cli_pub_check',
      botName: 'WikiBot',
      cliId: 'claude-code',
      compiledWiki: { root: '/private/wiki', maxIndexLines: 80 },
      online: true,
    };
    expect(botSummaryPayload(descriptor)).not.toHaveProperty('compiledWiki');
    expect(botStatusPayload(descriptor)).not.toHaveProperty('compiledWiki');
    expect(JSON.stringify(botSummaryPayload(descriptor))).not.toContain('/private/wiki');
    expect(JSON.stringify(botStatusPayload(descriptor))).not.toContain('/private/wiki');
  });

  it('botDefaultsPayload projects live daemon compiledWiki, degrades malformed values, and falls back to bots.json on offline/error rows', () => {
    const saved = { root: '/srv/wiki', maxIndexLines: 120, maxIndexBytes: 8192 };

    // Live daemon wins over descriptor
    expect(
      botDefaultsPayload(
        { larkAppId: 'cli_a', compiledWiki: { root: '/stale/wiki' } },
        { compiledWiki: saved },
      ).compiledWiki,
    ).toEqual(saved);

    // Explicit daemon null clears stale descriptor
    expect(
      botDefaultsPayload(
        { larkAppId: 'cli_a', compiledWiki: saved },
        { compiledWiki: null },
      ).compiledWiki,
    ).toBeNull();

    // Malformed live payload degrades safely to null
    expect(
      botDefaultsPayload(
        { larkAppId: 'cli_a', compiledWiki: saved },
        { compiledWiki: { root: 'relative/bad' } },
      ).compiledWiki,
    ).toBeNull();

    // Offline recovery via sparseOverridesFromRawBotConfig
    const offlineOverrides = sparseOverridesFromRawBotConfig({ compiledWiki: saved });
    expect(offlineOverrides.compiledWiki).toEqual(saved);
    expect(botDefaultsPayload({ larkAppId: 'cli_offline', compiledWiki: saved }, offlineOverrides).compiledWiki).toEqual(saved);
    expect(sparseOverridesFromRawBotConfig({ compiledWiki: { root: 'bad' } }).compiledWiki).toBeNull();

    // IPC error early-return row preserves descriptor fallback
    const errorRow = botDefaultsPayload({ larkAppId: 'cli_err', compiledWiki: saved }, undefined, 'http_503');
    expect(errorRow.compiledWiki).toEqual(saved);

    // Legacy daemon omitting compiledWiki falls back to descriptor
    const merged = mergeBotOncallFields({ larkAppId: 'cli_legacy', compiledWiki: saved }, { cliId: 'codex' });
    expect(merged.compiledWiki).toEqual(saved);
    expect(botDefaultsPayload(merged, { cliId: 'codex' }).compiledWiki).toEqual(saved);
  });
});

describe('Dashboard web settings parsing and CompiledWikiSection UI', () => {
  const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
  const originalLocale = ui.locale;

  afterEach(async () => {
    for (const r of activeRenderers.splice(0)) await act(async () => r.unmount());
    if (ui.locale !== originalLocale) {
      act(() => { ui.setLocale(originalLocale); });
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('parseSettings handles valid, null, absent, and malformed compiledWiki defensively', () => {
    expect(parseSettings({}).compiledWiki).toBeNull();
    expect(parseSettings({ compiledWiki: null }).compiledWiki).toBeNull();
    expect(parseSettings({ compiledWiki: { root: 'relative' } }).compiledWiki).toBeNull();
    expect(parseSettings({ compiledWiki: { root: '/ok/wiki', extra: 1 } }).compiledWiki).toBeNull();
    expect(parseSettings({
      compiledWiki: { root: '/ok/wiki', maxIndexLines: 100, maxIndexBytes: 4096 },
    }).compiledWiki).toEqual({
      root: '/ok/wiki',
      maxIndexLines: 100,
      maxIndexBytes: 4096,
    });
  });

  it('botModifiedSectionIds tracks per-bot compiledWiki overrides', () => {
    const base: BotDefaultsRow = {
      larkAppId: 'cli_mod',
      commandTriggersConfigured: false,
      blockedUsersConfigured: false,
    };
    expect(botModifiedSectionIds(base).has('compiled-wiki')).toBe(false);
    expect(botModifiedSectionIds({ ...base, compiledWiki: null }).has('compiled-wiki')).toBe(false);
    expect(
      botModifiedSectionIds({ ...base, compiledWiki: { root: '/team/wiki' } }).has('compiled-wiki'),
    ).toBe(true);
  });

  it('CompiledWikiSection saves, clears, shows inherited global default & zero-injection warning, and translates denied-root errors', async () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
    vi.stubGlobal('document', { documentElement: { lang: '', dataset: {} }, addEventListener: () => {}, removeEventListener: () => {} });
    act(() => { ui.setLocale('en'); });
    const en = createDashboardTranslator('en');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      settings: { compiledWiki: { root: '/global/wiki', maxIndexLines: 180 } },
    })));
    const request = vi.fn(async (_method: string, _url: string, body: any) => {
      if (body?.compiledWiki?.root === '/etc') {
        return { ok: false, status: 400, body: { ok: false, error: 'compiled_wiki_denied_root' } };
      }
      return { ok: true, status: 200, body: { ok: true, compiledWiki: body.compiledWiki } };
    });
    const patchBot = vi.fn();

    let renderer!: TestRenderer.ReactTestRenderer;
    const renderWith = (bot: BotDefaultsRow) => createElement(
      BotProfileRequestContext.Provider,
      { value: request as any },
      createElement(CompiledWikiSection, { bot, patchBot }),
    );

    await act(async () => {
      renderer = TestRenderer.create(renderWith({
        larkAppId: 'cli_ui_wiki',
        promptInjection: 'none',
        compiledWiki: null,
      }));
    });
    activeRenderers.push(renderer);

    // Shows inherited global default and zero-injection suppression note
    const effective = renderer.root.findByProps({ 'data-compiled-wiki-effective': true });
    expect(effective.children.join('')).toBe(en('botDefaults.compiledWikiStatusGlobal', { root: '/global/wiki' }));
    expect(renderer.root.findAllByProps({ 'data-compiled-wiki-zero-injection-note': true })).toHaveLength(1);

    // Denied root error surfaces localized message
    await act(async () => {
      renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' }).props.onChange({ currentTarget: { value: '/etc' } });
    });
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    const statusText = renderer.root.findByProps({ 'data-compiled-wiki-status': '' }).children.join('');
    expect(statusText).toContain(en('botDefaults.compiledWikiDeniedRoot'));
    expect(patchBot).not.toHaveBeenCalled();

    // Valid save sends PUT /api/bots/:appId/compiled-wiki and patches bot
    await act(async () => {
      renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' }).props.onChange({ currentTarget: { value: '/custom/wiki' } });
      renderer.root.findByProps({ 'data-input': 'compiledWikiMaxLines' }).props.onChange({ currentTarget: { value: '120' } });
      renderer.root.findByProps({ 'data-input': 'compiledWikiMaxBytes' }).props.onChange({ currentTarget: { value: '8192' } });
    });
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    expect(request).toHaveBeenLastCalledWith(
      'PUT',
      '/api/bots/cli_ui_wiki/compiled-wiki',
      { compiledWiki: { root: '/custom/wiki', maxIndexLines: 120, maxIndexBytes: 8192 } },
    );
    expect(patchBot).toHaveBeenCalledWith('cli_ui_wiki', {
      compiledWiki: { root: '/custom/wiki', maxIndexLines: 120, maxIndexBytes: 8192 },
    });

    // Clear override button sends { compiledWiki: null }
    await act(async () => {
      renderer.update(renderWith({
        larkAppId: 'cli_ui_wiki',
        promptInjection: 'default',
        compiledWiki: { root: '/custom/wiki', maxIndexLines: 120, maxIndexBytes: 8192 },
      }));
    });
    expect(renderer.root.findAllByProps({ 'data-compiled-wiki-zero-injection-note': true })).toHaveLength(0);
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'clear-compiled-wiki' }).props.onClick();
    });
    expect(request).toHaveBeenLastCalledWith(
      'PUT',
      '/api/bots/cli_ui_wiki/compiled-wiki',
      { compiledWiki: null },
    );
    expect(patchBot).toHaveBeenLastCalledWith('cli_ui_wiki', { compiledWiki: null });
  });

  it('CompiledWikiSection clears status on bot switch/edit and preserves unsaved drafts across cloned-prop refreshes', async () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
    vi.stubGlobal('document', { documentElement: { lang: '', dataset: {} }, addEventListener: () => {}, removeEventListener: () => {} });
    act(() => { ui.setLocale('en'); });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ settings: { compiledWiki: null } })));
    const request = vi.fn(async () => ({
      ok: false,
      status: 400,
      body: { ok: false, error: 'compiled_wiki_denied_root' },
    }));
    const patchBot = vi.fn();

    let renderer!: TestRenderer.ReactTestRenderer;
    const renderWith = (bot: BotDefaultsRow) => createElement(
      BotProfileRequestContext.Provider,
      { value: request as any },
      createElement(CompiledWikiSection, { bot, patchBot }),
    );

    await act(async () => {
      renderer = TestRenderer.create(renderWith({
        larkAppId: 'cli_bot_a',
        compiledWiki: { root: '/saved/a', maxIndexLines: 100, maxIndexBytes: 4096 },
      }));
    });
    activeRenderers.push(renderer);

    // Edit unsaved draft on Bot A
    await act(async () => {
      renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' }).props.onChange({ currentTarget: { value: '/draft/unsaved' } });
      renderer.root.findByProps({ 'data-input': 'compiledWikiMaxLines' }).props.onChange({ currentTarget: { value: '88' } });
    });

    // Re-render Bot A with a cloned compiledWiki object of identical primitive values -> draft must survive!
    await act(async () => {
      renderer.update(renderWith({
        larkAppId: 'cli_bot_a',
        compiledWiki: { root: '/saved/a', maxIndexLines: 100, maxIndexBytes: 4096 },
      }));
    });
    expect(renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' }).props.value).toBe('/draft/unsaved');
    expect(renderer.root.findByProps({ 'data-input': 'compiledWikiMaxLines' }).props.value).toBe('88');

    // Trigger error status on Bot A
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    expect(renderer.root.findByProps({ 'data-compiled-wiki-status': '' }).children.join('')).not.toBe('');

    // Editing an input clears the stale error status
    await act(async () => {
      renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' }).props.onChange({ currentTarget: { value: '/draft/edited' } });
    });
    expect(renderer.root.findByProps({ 'data-compiled-wiki-status': '' }).children.join('')).toBe('');

    // Trigger error status again, then switch from Bot A -> Bot B: status must clear and draft resets to Bot B
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    expect(renderer.root.findByProps({ 'data-compiled-wiki-status': '' }).children.join('')).not.toBe('');
    await act(async () => {
      renderer.update(renderWith({
        larkAppId: 'cli_bot_b',
        compiledWiki: { root: '/saved/b' },
      }));
    });
    expect(renderer.root.findByProps({ 'data-compiled-wiki-status': '' }).children.join('')).toBe('');
    expect(renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' }).props.value).toBe('/saved/b');
  });

  it('CompiledWikiSettingsRow preserves unsaved drafts across re-renders with cloned value objects', async () => {
    const onSave = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(CompiledWikiSettingsRow, {
        value: { root: '/global/saved', maxIndexLines: 150, maxIndexBytes: 8192 },
        disabled: false,
        onSave,
      }));
    });
    activeRenderers.push(renderer);

    await act(async () => {
      renderer.root.findByProps({ 'data-input': 'compiledWiki.root' }).props.onChange({ currentTarget: { value: '/global/unsaved' } });
      renderer.root.findByProps({ 'data-input': 'compiledWiki.maxIndexBytes' }).props.onChange({ currentTarget: { value: '12288' } });
    });

    // Re-render with a fresh object reference carrying identical primitive values -> draft must survive!
    await act(async () => {
      renderer.update(createElement(CompiledWikiSettingsRow, {
        value: { root: '/global/saved', maxIndexLines: 150, maxIndexBytes: 8192 },
        disabled: false,
        onSave,
      }));
    });
    expect(renderer.root.findByProps({ 'data-input': 'compiledWiki.root' }).props.value).toBe('/global/unsaved');
    expect(renderer.root.findByProps({ 'data-input': 'compiledWiki.maxIndexBytes' }).props.value).toBe('12288');
  });
});
