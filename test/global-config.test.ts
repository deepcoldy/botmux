import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  clearWorkerConfig,
  configuredProtectedMcpEnvKeys,
  GROUP_NAME_PREFIX_MAX_LENGTH,
  globalVcMeetingAgentListenerBotAppId,
  globalConfigPath,
  globalTerminalEffortWritebackConfigLive,
  installGlobalConfigReadSnapshot,
  isGlobalVcMeetingAgentEnabled,
  invalidateGlobalConfigCache,
  isMultiTopicOrchestrationEnabled,
  isDispatchTaskTreeCardEnabled,
  isWorkflowFeatureEnabled,
  mergeDashboardConfig,
  mergeGlobalConfig,
  normalizeGlobalConfig,
  updateGlobalConfig,
  paneSwitchEnv,
  mergeWorkerConfig,
  readGlobalConfig,
  readGlobalTaskRoutingConfigLive,
  writeCodexNotifierConfig,
  writeHostOverloadAlertConfig,
  writeScheduleBotGrantConfig,
  ignoredScheduleBotGrantCount,
} from '../src/global-config.js';
import { resolveCodexNotifierConfig } from '../src/features/codex-notifier/config.js';
import { protectedMcpIsolationPolicy } from '../src/core/protected-mcp-capabilities.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

describe('global dashboard config', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-global-config-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
    vi.stubEnv('BOTS_CONFIG', join(home, 'bots.json'));
    vi.stubEnv('BOTMUX_WORKFLOW_ENABLED', '');
    vi.stubEnv('BOTMUX_MULTI_TOPIC_ENABLED', '');
    mkdirSync(dirname(globalConfigPath()), { recursive: true });
  });

  it.each([
    [{ volcengine: null }, { volcengine: null }],
    [{ volcengine: { mode: 'typo' }, asr: { enabled: true } }, { volcengine: null, asr: { enabled: true } }],
    [{ engine: 'volcengine', volcengine: { mode: 'agent-plan', apiKey: ' P ' } },
      { engine: 'volcengine', volcengine: { mode: 'agent-plan', apiKey: 'P' } }],
    [{ volcengine: { apiKey: '' } }, { volcengine: { apiKey: '' } }],
    [{ rate: 1.2 }, { rate: 1.2 }],
    [{ speaker: 'custom' }, { speaker: 'custom' }],
  ])('retains Volcengine denial and scalar overrides on disk, row %#', (voice, expected) => {
    writeFileSync(globalConfigPath(), JSON.stringify({ voice }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().voice).toEqual(expected);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ['botmux：', 'botmux：'],
    ['[BotMux] ', '[BotMux] '],
    ['🧰'.repeat(24), '🧰'.repeat(24)],
    [' ', undefined],
    ['bad\nlabel', undefined],
    ['x'.repeat(25), undefined],
    ['bad\ud800label', undefined],
    [true, undefined],
  ])('reads the global Codex App title prefix without changing separators, row %#', (value, expected) => {
    writeFileSync(globalConfigPath(), JSON.stringify({ codexAppTitlePrefix: value, lang: 'zh' }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig()).toMatchObject({ lang: 'zh' });
    expect(readGlobalConfig().codexAppTitlePrefix).toBe(expected);
  });

  it('defaults terminal effort writeback off and preserves unrelated keys when toggled', () => {
    expect(readGlobalConfig().dashboard?.terminalEffortWriteback === true).toBe(false);
    mergeGlobalConfig({ dashboard: { publicReadOnly: false, noVisibleOutputHint: true } });
    const enabled = mergeDashboardConfig({ terminalEffortWriteback: true });
    expect(enabled).toMatchObject({ terminalEffortWriteback: true, terminalEffortWritebackEpoch: 1,
      publicReadOnly: false, noVisibleOutputHint: true });
    expect(enabled.terminalEffortWritebackEnabledAtMs).toBeGreaterThan(0);
    mergeDashboardConfig({ terminalEffortWriteback: false });
    const again = mergeDashboardConfig({ terminalEffortWriteback: true });
    expect(again.terminalEffortWritebackEpoch).toBe(3);
    expect(mergeDashboardConfig({ terminalEffortWriteback: true }).terminalEffortWritebackEpoch).toBe(3);
    expect(globalTerminalEffortWritebackConfigLive()).toMatchObject({ enabled: true, epoch: 3 });
    mergeDashboardConfig({ terminalEffortWriteback: false });
    mergeDashboardConfig({ terminalEffortWriteback: true });
    expect(globalTerminalEffortWritebackConfigLive()).toMatchObject({ enabled: true, epoch: 5 });
  });

  it('computes updates from the latest on-disk document rather than a cached snapshot', () => {
    mergeGlobalConfig({ remoteAccess: true });
    expect(readGlobalConfig().remoteAccess).toBe(true);
    writeFileSync(globalConfigPath(), JSON.stringify({
      remoteAccess: false,
      oauthRedirectBase: null,
      futureSetting: { preserve: true },
    }));

    let observed: boolean | undefined;
    updateGlobalConfig(current => {
      observed = current.remoteAccess;
      return current.remoteAccess === undefined ? { remoteAccess: true } : {};
    });

    expect(observed).toBe(false);
    expect(JSON.parse(readFileSync(globalConfigPath(), 'utf8'))).toMatchObject({
      remoteAccess: false,
      oauthRedirectBase: null,
      futureSetting: { preserve: true },
    });
  });

  it('round-trips model queue notification while preserving other dashboard preferences', () => {
    expect(readGlobalConfig().dashboard?.modelQueueNotify === true).toBe(false);
    mergeDashboardConfig({ publicReadOnly: true, modelQueueNotify: true });
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toMatchObject({ publicReadOnly: true, modelQueueNotify: true });
    mergeDashboardConfig({ modelQueueNotify: false });
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toMatchObject({ publicReadOnly: true, modelQueueNotify: false });
  });

  it('ignores non-boolean model queue notification on disk and keeps the default off', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { modelQueueNotify: 'true' } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard?.modelQueueNotify === true).toBe(false);
  });

  it('keeps unrelated settings and the kill switch when meeting policy is malformed', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ lang: 'zh', vcMeetingAgent: { enabled: false, listenerPolicy: { rawMessages: 'false' } } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().vcMeetingAgent).toEqual({ enabled: false, listenerPolicy: { rawMessages: false, finalSummary: false, allowSummarySharing: false } });
  });

  it('round-trips global meeting listener defaults without changing consumer selection', () => {
    const listenerPolicy = { rawMessages: false, finalSummary: true, allowSummarySharing: true };
    writeFileSync(globalConfigPath(), JSON.stringify({ vcMeetingAgent: { enabled: true, listenerPolicy } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().vcMeetingAgent).toEqual({ enabled: true, listenerPolicy });
  });

  it('reads only boolean dashboard settings', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: {
        publicReadOnly: 'yes',
        openTerminalInFeishu: true,
        enableLocalCliOpen: true,
        localCliOpenMode: 'resume',
      },
    }));

    expect(readGlobalConfig().dashboard).toEqual({
      openTerminalInFeishu: true,
      enableLocalCliOpen: true,
      localCliOpenMode: 'resume',
    });
  });

  it('validates idle auto-compaction dashboard settings', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: {
        autoCompactEnabled: true,
        autoCompactThreshold: 75.4,
      },
    }));
    invalidateGlobalConfigCache();

    expect(readGlobalConfig().dashboard).toEqual({
      autoCompactEnabled: true,
      autoCompactThreshold: 75,
    });

    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { autoCompactEnabled: false, autoCompactThreshold: 101 },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toEqual({ autoCompactEnabled: false });
  });

  it('validates an absolute auto-compaction token cap in dashboard settings', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: {
        autoCompactEnabled: true,
        autoCompactThreshold: 75,
        autoCompactMaxTokens: 250_000,
      },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toEqual({
      autoCompactEnabled: true,
      autoCompactThreshold: 75,
      autoCompactMaxTokens: 250_000,
    });

    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { autoCompactEnabled: true, autoCompactMaxTokens: 0 },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toEqual({ autoCompactEnabled: true });

    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { autoCompactNotify: 'none' },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toEqual({ autoCompactNotify: 'none' });

    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { autoCompactEnabled: true, autoCompactMaxTokens: 1.5, autoCompactNotify: 'sometimes' },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard).toEqual({ autoCompactEnabled: true });
  });

  it('uses an absolute operator-provided global config path', () => {
    const shared = join(home, 'control', 'config.json');
    mkdirSync(dirname(shared), { recursive: true });
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', shared);
    writeFileSync(shared, JSON.stringify({ repoPickerMode: 'repos' }));
    invalidateGlobalConfigCache();
    expect(globalConfigPath()).toBe(shared);
    expect(readGlobalConfig().repoPickerMode).toBe('repos');
  });

  it('rejects a relative operator-provided global config path', () => {
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', 'control/config.json');
    expect(() => globalConfigPath()).toThrow(/must be absolute/);
  });

  it('reads protected MCP capabilities from machine-wide config with writes default-off', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      protectedMcpCapabilities: {
        'fixture.secret.v1': {
          allowedPluginIds: ['fixture-plugin', 'fixture-plugin'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          principal: 'verified-human-email',
          containmentProfile: 'local-stdio-secret-v1',
          isolation: {
            protectedHomePaths: ['.fixture-credential', '.fixture-credential'],
            redactEnv: ['FIXTURE_TOKEN', 'FIXTURE_TOKEN'],
          },
        },
      },
    }));
    invalidateGlobalConfigCache();

    expect(readGlobalConfig().protectedMcpCapabilities).toEqual({
      'fixture.secret.v1': {
        enabled: false,
        allowedPluginIds: ['fixture-plugin'],
        secret: { source: 'file', path: '.secrets/mcp-secret' },
        principal: 'verified-human-email',
        containmentProfile: 'local-stdio-secret-v1',
        isolation: {
          protectedHomePaths: ['.fixture-credential'],
          redactEnv: ['FIXTURE_TOKEN'],
        },
      },
    });
  });

  it('accepts the fixed egress-guard containment profile in machine-wide config', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      protectedMcpCapabilities: {
        'fixture.actor-write.v1': {
          enabled: false,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          principal: 'verified-human-email',
          containmentProfile: 'local-stdio-secret-egress-guard-v1',
        },
      },
    }));
    invalidateGlobalConfigCache();

    expect(readGlobalConfig().protectedMcpCapabilities).toEqual({
      'fixture.actor-write.v1': {
        enabled: false,
        allowedPluginIds: ['fixture-plugin'],
        secret: { source: 'file', path: '.secrets/mcp-secret' },
        principal: 'verified-human-email',
        containmentProfile: 'local-stdio-secret-egress-guard-v1',
      },
    });
  });

  it('drops malformed protected MCP capability entries without widening access', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      protectedMcpCapabilities: {
        '../escape': {
          enabled: true,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          containmentProfile: 'local-stdio-secret-v1',
        },
        'fixture.absolute-path.v1': {
          enabled: true,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          containmentProfile: 'local-stdio-secret-v1',
          isolation: { protectedHomePaths: ['/tmp/credential'] },
        },
        'fixture.bad-env.v1': {
          enabled: true,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'env', name: 'BAD-NAME' },
          containmentProfile: 'local-stdio-secret-v1',
        },
        'fixture.unknown-profile.v1': {
          enabled: true,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          containmentProfile: 'operator-composed-profile',
        },
      },
    }));
    invalidateGlobalConfigCache();

    expect(readGlobalConfig().protectedMcpCapabilities).toBeUndefined();
  });

  it('drops protected MCP capability records whose enabled flag is not boolean', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      protectedMcpCapabilities: {
        'fixture.string-enabled.v1': {
          enabled: 'true',
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/string-secret' },
          isolation: { redactEnv: ['FIXTURE_STRING_SECRET'] },
          containmentProfile: 'local-stdio-secret-v1',
        },
        'fixture.numeric-enabled.v1': {
          enabled: 1,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/numeric-secret' },
          isolation: { redactEnv: ['FIXTURE_NUMERIC_SECRET'] },
          containmentProfile: 'local-stdio-secret-v1',
        },
        'fixture.boolean-enabled.v1': {
          enabled: false,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/boolean-secret' },
          isolation: { redactEnv: ['FIXTURE_BOOLEAN_SECRET'] },
          containmentProfile: 'local-stdio-secret-v1',
        },
      },
    }));
    invalidateGlobalConfigCache();

    expect(readGlobalConfig().protectedMcpCapabilities).toEqual({
      'fixture.boolean-enabled.v1': {
        enabled: false,
        allowedPluginIds: ['fixture-plugin'],
        secret: { source: 'file', path: '.secrets/boolean-secret' },
        isolation: { redactEnv: ['FIXTURE_BOOLEAN_SECRET'] },
        containmentProfile: 'local-stdio-secret-v1',
      },
    });
    expect(configuredProtectedMcpEnvKeys()).toEqual([
      'FIXTURE_STRING_SECRET',
      'FIXTURE_NUMERIC_SECRET',
      'FIXTURE_BOOLEAN_SECRET',
    ]);
  });

  it('commits protected MCP env keys only after the complete candidate is accepted', () => {
    const capability = (redactEnv: string) => ({
      allowedPluginIds: ['fixture-plugin'],
      secret: { source: 'file', path: '.secrets/mcp-secret' },
      containmentProfile: 'local-stdio-secret-v1',
      isolation: { redactEnv: [redactEnv] },
    });
    writeFileSync(globalConfigPath(), JSON.stringify({
      lang: 'en',
      executionConcurrency: { enabled: true, totalPerBot: 1 },
      protectedMcpCapabilities: { accepted: capability('ACCEPTED_SECRET') },
    }));
    invalidateGlobalConfigCache();
    const accepted = readGlobalConfig({ fresh: true });
    expect(configuredProtectedMcpEnvKeys()).toEqual(['ACCEPTED_SECRET']);

    writeFileSync(globalConfigPath(), JSON.stringify({
      lang: 'zh',
      executionConcurrency: { enabled: true, totalPerBot: -1 },
      protectedMcpCapabilities: { rejected: capability('REJECTED_SECRET') },
    }));
    invalidateGlobalConfigCache();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(readGlobalConfig({ fresh: true })).toEqual(accepted);
      expect(configuredProtectedMcpEnvKeys()).toEqual(['ACCEPTED_SECRET']);
      expect(() => readGlobalConfig({ strict: true, fresh: true })).toThrow();
      expect(configuredProtectedMcpEnvKeys()).toEqual(['ACCEPTED_SECRET']);
    } finally {
      warn.mockRestore();
    }

    writeFileSync(globalConfigPath(), JSON.stringify({
      lang: 'zh',
      executionConcurrency: { enabled: true, totalPerBot: 2 },
      protectedMcpCapabilities: { next: capability('NEXT_SECRET') },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig({ fresh: true })).toMatchObject({
      lang: 'zh',
      executionConcurrency: { enabled: true, totalPerBot: 2 },
    });
    expect(configuredProtectedMcpEnvKeys()).toEqual(['NEXT_SECRET']);
  });

  it.skipIf(process.platform === 'win32')('strict reads fail closed when an existing config cannot be traversed', () => {
    const path = globalConfigPath();
    writeFileSync(path, JSON.stringify({ lang: 'zh' }), { mode: 0o600 });
    chmodSync(home, 0);
    let cacheDir: string | undefined;
    try {
      if (process.getuid?.() !== 0) {
        let readCode: string | undefined;
        try { readFileSync(path, 'utf8'); } catch (error) { readCode = (error as NodeJS.ErrnoException).code; }
        expect({ exists: existsSync(path), readCode }).toEqual({ exists: false, readCode: 'EACCES' });
        let strictCode: string | undefined;
        let value: unknown;
        try { value = readGlobalConfig({ strict: true, fresh: true }); }
        catch (error) { strictCode = (error as NodeJS.ErrnoException).code; }
        expect(value).toBeUndefined();
        expect(strictCode).toBe('EACCES');
      } else {
        // Root bypasses mode bits, so perform the real filesystem reads in a
        // dropped-privilege child. TSX needs a cache that child can traverse.
        cacheDir = mkdtempSync('/tmp/botmux-global-config-tsx-');
        chmodSync(cacheDir, 0o777);
        const moduleUrl = new URL('../src/global-config.ts', import.meta.url).href;
        const child = spawnSyncTsEvalWithRepoImports(`
          import { existsSync, readFileSync } from 'node:fs';
          const path = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
          let readCode;
          try { readFileSync(path, 'utf8'); } catch (error) { readCode = error.code; }
          const globalConfig = await import(${JSON.stringify(moduleUrl)});
          let value;
          let strictCode;
          try { value = globalConfig.readGlobalConfig({ strict: true, fresh: true }); }
          catch (error) { strictCode = error.code; }
          console.log(JSON.stringify({ exists: existsSync(path), readCode, value, strictCode }));
        `, {
          encoding: 'utf8',
          env: { ...process.env, BOTMUX_GLOBAL_CONFIG_FILE: path, TMPDIR: cacheDir, HOME: cacheDir, USERPROFILE: cacheDir },
          uid: 65534,
          gid: 65534,
        });
        expect(child.error).toBeUndefined();
        expect(child.status, String(child.stderr)).toBe(0);
        const report = JSON.parse(String(child.stdout).trim()) as {
          exists?: boolean;
          readCode?: string;
          value?: unknown;
          strictCode?: string;
        };
        expect(report).toMatchObject({ exists: false, readCode: 'EACCES', strictCode: 'EACCES' });
        expect(report.value).toBeUndefined();
      }
    } finally {
      chmodSync(home, 0o700);
      if (cacheDir) {
        chmodSync(cacheDir, 0o700);
        rmSync(cacheDir, { recursive: true, force: true });
      }
    }

    // Only ENOENT is an empty first-read document; this control must stay valid.
    rmSync(path);
    expect(readGlobalConfig({ strict: true, fresh: true })).toEqual({});
  });

  it('keeps matching protected MCP isolation active while the capability is disabled', () => {
    const config = {
      'fixture.secret.v1': {
        enabled: false,
        allowedPluginIds: ['fixture-plugin'],
        secret: { source: 'file' as const, path: '.secrets/mcp-secret' },
        containmentProfile: 'local-stdio-secret-v1' as const,
        isolation: {
          protectedHomePaths: ['.fixture-credential'],
          redactEnv: ['FIXTURE_TOKEN'],
        },
      },
    };

    expect(protectedMcpIsolationPolicy(['fixture-plugin'], config)).toEqual({
      protectedHomePaths: ['.secrets/mcp-secret', '.fixture-credential'],
      redactEnv: ['FIXTURE_TOKEN'],
    });
    expect(protectedMcpIsolationPolicy(['other-plugin'], config)).toEqual({
      protectedHomePaths: ['.secrets/mcp-secret'],
      redactEnv: [],
    });
  });

  it('rejects an uncoordinated global config write in primary mode', () => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    expect(() => mergeGlobalConfig({ repoPickerMode: 'repos' }))
      .toThrow('durable_config_coordinator_required');
  });

  it('round-trips the shared title mode and drops invalid values without resetting other settings', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { sessionTitleMode: 'invalid', enableLocalCliOpen: true } }));
    expect(readGlobalConfig().dashboard).toEqual({ enableLocalCliOpen: true });
    mergeDashboardConfig({ sessionTitleMode: 'summary' });
    expect(readGlobalConfig({ fresh: true }).dashboard).toEqual({ enableLocalCliOpen: true, sessionTitleMode: 'summary' });
  });

  it('drops invalid dashboard.localCliOpenMode values', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: {
        enableLocalCliOpen: true,
        localCliOpenMode: 'tmux',
      },
    }));

    expect(readGlobalConfig().dashboard).toEqual({ enableLocalCliOpen: true });
  });

  it('reads dashboard.chatBotDiscovery as a boolean (off)', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { chatBotDiscovery: false },
    }));

    expect(readGlobalConfig().dashboard).toEqual({ chatBotDiscovery: false });
  });

  it('reads a MiniMax voice engine configuration', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      voice: {
        engine: 'minimax',
        speaker: 'voice-id',
        minimax: { apiKey: 'key', model: 'speech-2.8-hd', region: 'cn' },
      },
    }));
    invalidateGlobalConfigCache();

    expect(readGlobalConfig().voice).toEqual({
      engine: 'minimax',
      speaker: 'voice-id',
      minimax: { apiKey: 'key', model: 'speech-2.8-hd', region: 'cn' },
    });
  });

  it('sanitizes a mistyped MiniMax region instead of routing on it', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      voice: { engine: 'minimax', minimax: { apiKey: 'key', region: 'cnn' } },
    }));
    invalidateGlobalConfigCache();

    // 'cnn' 既不是 'cn' 也不是 'global'：丢弃该字段（适配器兜底 global），
    // 而不是把脏值原样保留、静默打到海外端点。
    expect(readGlobalConfig().voice?.minimax).toEqual({ apiKey: 'key' });
    expect(readGlobalConfig().voice?.minimax?.region).toBeUndefined();
  });

  it('reads dashboard.noVisibleOutputHint as a boolean (on)', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { noVisibleOutputHint: true },
    }));
    expect(readGlobalConfig().dashboard).toEqual({ noVisibleOutputHint: true });
  });

  it('drops non-boolean dashboard.noVisibleOutputHint', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { noVisibleOutputHint: 'yes' },
    }));
    expect(readGlobalConfig().dashboard).toBeUndefined();
  });

  it('reads pinned plugin dashboards as a sanitized machine-wide preference', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { pinnedPlugins: ['demo-addon', 'bad/id', 'demo-addon', 'agent-chrome'] },
    }));

    expect(readGlobalConfig().dashboard?.pinnedPlugins).toEqual(['demo-addon', 'agent-chrome']);
    mergeDashboardConfig({ pinnedPlugins: ['agent-chrome'] });
    expect(readGlobalConfig().dashboard?.pinnedPlugins).toEqual(['agent-chrome']);
  });

  it('silently ignores a retired dashboard.herdrTraexPlugin residue on load and keeps it on save', () => {
    // Backward compatibility for configs written by the removed opt-in feature:
    // the residue may carry arbitrary (even malformed) shapes and must never
    // break loading or saving the rest of the config.
    const residue = { enabled: true, source: ' owner/repo ', ref: 'sha', note: 'retired' };
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { herdrTraexPlugin: residue, chatBotDiscovery: false },
    }));
    invalidateGlobalConfigCache();

    const loaded = readGlobalConfig();
    expect(loaded.dashboard).not.toHaveProperty('herdrTraexPlugin');
    expect(loaded.dashboard?.chatBotDiscovery).toBe(false);
    expect(() => normalizeGlobalConfig(JSON.parse(readFileSync(globalConfigPath(), 'utf8')))).not.toThrow();

    // Saving another dashboard field merges over the raw file: the retired key
    // is preserved losslessly (unknown-key merge) while the new value lands.
    mergeDashboardConfig({ chatBotDiscovery: true });
    const rawAfterSave = JSON.parse(readFileSync(globalConfigPath(), 'utf8')) as {
      dashboard: Record<string, unknown>;
    };
    expect(rawAfterSave.dashboard.herdrTraexPlugin).toEqual(residue);
    expect(rawAfterSave.dashboard.chatBotDiscovery).toBe(true);
    expect(readGlobalConfig().dashboard?.chatBotDiscovery).toBe(true);
    expect(readGlobalConfig().dashboard).not.toHaveProperty('herdrTraexPlugin');
  });

  it('tolerates a malformed retired herdrTraexPlugin residue without throwing', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      dashboard: { herdrTraexPlugin: 'not-an-object' },
    }));
    invalidateGlobalConfigCache();
    expect(() => readGlobalConfig()).not.toThrow();
    expect(readGlobalConfig().dashboard?.herdrTraexPlugin).toBeUndefined();
  });

  it('reads repoPickerMode as a top-level global enum', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      repoPickerMode: 'repos',
      dashboard: {
        openTerminalInFeishu: true,
      },
    }));

    expect(readGlobalConfig().repoPickerMode).toBe('repos');
  });

  it('reads worktreeRoot as a trimmed absolute or ~/-prefixed path', () => {
    for (const worktreeRoot of ['/data00/worktrees', '~/wts']) {
      writeFileSync(globalConfigPath(), JSON.stringify({ worktreeRoot: ` ${worktreeRoot} ` }));
      invalidateGlobalConfigCache();
      expect(readGlobalConfig().worktreeRoot).toBe(worktreeRoot);
    }
  });

  it('ignores relative or non-string worktreeRoot values', () => {
    for (const worktreeRoot of ['wts', '~other/wts', '   ', 42]) {
      writeFileSync(globalConfigPath(), JSON.stringify({ worktreeRoot }));
      invalidateGlobalConfigCache();
      expect(readGlobalConfig().worktreeRoot).toBeUndefined();
    }
  });

  it('round-trips sessionTmpRoot and the default-off idle retention setting', () => {
    expect(readGlobalConfig().sessionTmpRoot).toBeUndefined();
    expect(readGlobalConfig().sessionTmpIdleMaxDays).toBeUndefined();
    mergeGlobalConfig({ sessionTmpRoot: '~/session-tmp', sessionTmpIdleMaxDays: 7 });
    expect(readGlobalConfig()).toMatchObject({ sessionTmpRoot: '~/session-tmp', sessionTmpIdleMaxDays: 7 });
    expect(JSON.parse(readFileSync(globalConfigPath(), 'utf8'))).toMatchObject({ sessionTmpIdleMaxDays: 7 });
    mergeGlobalConfig({ sessionTmpRoot: null, sessionTmpIdleMaxDays: null });
    expect(readGlobalConfig().sessionTmpRoot).toBeUndefined();
    expect(readGlobalConfig().sessionTmpIdleMaxDays).toBeUndefined();
    expect(readGlobalConfig().sessionTmpRootHistory).toEqual(['~/session-tmp']);
  });

  it('keeps session temp defaults for malformed hand-edited values', () => {
    for (const [root, days] of [['relative', '7'], ['~other/tmp', -1], [42, 1.5]] as const) {
      writeFileSync(globalConfigPath(), JSON.stringify({ sessionTmpRoot: root, sessionTmpIdleMaxDays: days }));
      invalidateGlobalConfigCache();
      expect(readGlobalConfig().sessionTmpRoot).toBeUndefined();
      expect(readGlobalConfig().sessionTmpIdleMaxDays).toBeUndefined();
    }
    writeFileSync(globalConfigPath(), JSON.stringify({ sessionTmpIdleMaxDays: 0 }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().sessionTmpIdleMaxDays).toBe(0);
  });

  it('preserves separator whitespace in groupNamePrefix', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ groupNamePrefix: '  [AI] ' }));
    expect(readGlobalConfig().groupNamePrefix).toBe('  [AI] ');
  });

  it('ignores invalid groupNamePrefix values on the forgiving read path', () => {
    for (const groupNamePrefix of [
      42,
      '   ',
      'AI\n讨论·',
      'AI\u0080讨论·',
      'AI\u0085讨论·',
      'AI\u009f讨论·',
      'x'.repeat(GROUP_NAME_PREFIX_MAX_LENGTH + 1),
    ]) {
      writeFileSync(globalConfigPath(), JSON.stringify({ groupNamePrefix }));
      invalidateGlobalConfigCache();
      expect(readGlobalConfig().groupNamePrefix).toBeUndefined();
    }
  });

  it('round-trips and clears groupNamePrefix without losing unknown keys', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ futureSetting: 'keep-me' }));
    mergeGlobalConfig({ groupNamePrefix: 'AI讨论·' });
    expect(readGlobalConfig().groupNamePrefix).toBe('AI讨论·');
    expect(JSON.parse(readFileSync(globalConfigPath(), 'utf8')).futureSetting).toBe('keep-me');

    mergeGlobalConfig({ groupNamePrefix: null });
    const raw = JSON.parse(readFileSync(globalConfigPath(), 'utf8'));
    expect(readGlobalConfig().groupNamePrefix).toBeUndefined();
    expect(raw).not.toHaveProperty('groupNamePrefix');
    expect(raw.futureSetting).toBe('keep-me');
  });

  it('validates worker memory policy and preserves future sibling keys on update', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      worker: {
        memoryAdmissionEnabled: false,
        minAvailableMemoryBytes: 4 * 1024 ** 3,
        maxMemoryFullAvg10: 15.5,
        sessionMemoryMaxBytes: 8 * 1024 ** 3,
        futurePolicy: { version: 2 },
      },
    }));
    expect(readGlobalConfig().worker).toEqual({
      memoryAdmissionEnabled: false,
      minAvailableMemoryBytes: 4 * 1024 ** 3,
      maxMemoryFullAvg10: 15.5,
      sessionMemoryMaxBytes: 8 * 1024 ** 3,
    });
    mergeWorkerConfig({ maxMemoryFullAvg10: 25 });
    const raw = JSON.parse(readFileSync(globalConfigPath(), 'utf8'));
    expect(raw.worker.futurePolicy).toEqual({ version: 2 });
    expect(readGlobalConfig().worker?.maxMemoryFullAvg10).toBe(25);
    expect(readGlobalConfig().worker?.memoryAdmissionEnabled).toBe(false);

    clearWorkerConfig();
    const cleared = JSON.parse(readFileSync(globalConfigPath(), 'utf8'));
    expect(cleared.worker).toEqual({ futurePolicy: { version: 2 } });
    expect(readGlobalConfig().worker).toBeUndefined();
  });

  it('drops invalid repoPickerMode values', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ repoPickerMode: 'grouped' }));
    expect(readGlobalConfig().repoPickerMode).toBeUndefined();
  });

  it('reads global skill project trust policy and delivery default', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      skills: {
        trustProjectSkills: 'trusted',
        delivery: 'prompt',
      },
    }));

    expect(readGlobalConfig().skills).toEqual({
      trustProjectSkills: 'trusted',
      delivery: 'prompt',
    });
  });

  it('reads vcMeetingAgent.enabled as a top-level global kill-switch', () => {
    expect(isGlobalVcMeetingAgentEnabled()).toBe(true);
    mergeGlobalConfig({ vcMeetingAgent: { enabled: false } });
    expect(readGlobalConfig().vcMeetingAgent).toEqual({ enabled: false });
    expect(isGlobalVcMeetingAgentEnabled()).toBe(false);
    mergeGlobalConfig({ vcMeetingAgent: { enabled: true } });
    expect(isGlobalVcMeetingAgentEnabled()).toBe(true);
  });

  it('reads vcMeetingAgent.listenerBotAppId as the global VC listener app', () => {
    mergeGlobalConfig({ vcMeetingAgent: { enabled: true, listenerBotAppId: ' cli_listener ' } });
    expect(readGlobalConfig().vcMeetingAgent).toEqual({ enabled: true, listenerBotAppId: 'cli_listener' });
    expect(globalVcMeetingAgentListenerBotAppId()).toBe('cli_listener');
  });

  it('workflow feature defaults OFF and reads workflow.enabled as a top-level opt-in', () => {
    // No config file / no env: OFF (disabled by default).
    expect(isWorkflowFeatureEnabled()).toBe(false);
    expect(readGlobalConfig().workflow).toBeUndefined();
    // Explicit true enables; round-trips as a typed field.
    mergeGlobalConfig({ workflow: { enabled: true } });
    expect(readGlobalConfig().workflow).toEqual({ enabled: true });
    expect(isWorkflowFeatureEnabled()).toBe(true);
    // Explicit false disables again.
    mergeGlobalConfig({ workflow: { enabled: false } });
    expect(isWorkflowFeatureEnabled()).toBe(false);
  });

  it('ignores a non-boolean workflow.enabled (falls back to default OFF)', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ workflow: { enabled: 'yes' } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().workflow).toBeUndefined();
    expect(isWorkflowFeatureEnabled()).toBe(false);
  });

  it('BOTMUX_WORKFLOW_ENABLED env overrides the config file both ways', () => {
    // Config says disabled, env forces it on.
    mergeGlobalConfig({ workflow: { enabled: false } });
    expect(isWorkflowFeatureEnabled()).toBe(false);
    vi.stubEnv('BOTMUX_WORKFLOW_ENABLED', 'true');
    expect(isWorkflowFeatureEnabled()).toBe(true);
    // Config says enabled, env forces it off.
    mergeGlobalConfig({ workflow: { enabled: true } });
    vi.stubEnv('BOTMUX_WORKFLOW_ENABLED', 'false');
    expect(isWorkflowFeatureEnabled()).toBe(false);
    // Any non-truthy string ⇒ disabled; a blank env is ignored (config wins).
    vi.stubEnv('BOTMUX_WORKFLOW_ENABLED', 'garbage');
    expect(isWorkflowFeatureEnabled()).toBe(false);
    vi.stubEnv('BOTMUX_WORKFLOW_ENABLED', '');
    expect(isWorkflowFeatureEnabled()).toBe(true); // blank ⇒ fall through to config (enabled)
  });

  it('multi-topic orchestration defaults OFF and supports config/env opt-in', () => {
    expect(isMultiTopicOrchestrationEnabled()).toBe(false);
    expect(readGlobalConfig().multiTopic).toBeUndefined();

    mergeGlobalConfig({ multiTopic: { enabled: true } });
    expect(readGlobalConfig().multiTopic).toEqual({ enabled: true });
    expect(isMultiTopicOrchestrationEnabled()).toBe(true);

    mergeGlobalConfig({ multiTopic: { enabled: false } });
    expect(readGlobalConfig().multiTopic).toEqual({ enabled: false });
    expect(isMultiTopicOrchestrationEnabled()).toBe(false);

    vi.stubEnv('BOTMUX_MULTI_TOPIC_ENABLED', 'true');
    expect(isMultiTopicOrchestrationEnabled()).toBe(true);
    vi.stubEnv('BOTMUX_MULTI_TOPIC_ENABLED', 'false');
    expect(isMultiTopicOrchestrationEnabled()).toBe(false);
  });

  it('ignores a non-boolean multiTopic.enabled and preserves the default OFF', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ multiTopic: { enabled: 'no' } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().multiTopic).toBeUndefined();
    expect(isMultiTopicOrchestrationEnabled()).toBe(false);
  });

  it('keeps codexNotifier strictly disabled by default', () => {
    expect(readGlobalConfig().codexNotifier).toBeUndefined();
    expect(resolveCodexNotifierConfig()).toEqual({
      enabled: false,
      notifyWhen: 'locked_only',
    });
  });

  it('reads and sanitizes the machine-wide codexNotifier config', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      codexNotifier: {
        enabled: true,
        targetBotAppId: ' cli_notify ',
        notifyWhen: 'always',
        futureSetting: 'keep-compatible',
      },
    }));

    expect(readGlobalConfig().codexNotifier).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
      notifyWhen: 'always',
    });
    expect(resolveCodexNotifierConfig()).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
      notifyWhen: 'always',
    });
  });

  it('writes known codexNotifier fields without dropping future sibling keys', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_old',
        notifyWhen: 'locked_only',
        futureSetting: { version: 2 },
      },
    }));

    writeCodexNotifierConfig({
      enabled: false,
      notifyWhen: 'always',
    });
    const raw = JSON.parse(readFileSync(globalConfigPath(), 'utf8'));

    expect(raw.codexNotifier).toEqual({
      enabled: false,
      notifyWhen: 'always',
      futureSetting: { version: 2 },
    });
    expect(readGlobalConfig().codexNotifier).toEqual({
      enabled: false,
      notifyWhen: 'always',
    });
  });

  it('drops invalid codexNotifier fields and keeps the safe notify default', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      codexNotifier: {
        enabled: 'yes',
        targetBotAppId: '   ',
        notifyWhen: 'unlocked',
      },
    }));

    expect(readGlobalConfig().codexNotifier).toBeUndefined();
    expect(resolveCodexNotifierConfig()).toEqual({
      enabled: false,
      notifyWhen: 'locked_only',
    });
  });

  it('keeps hostOverloadAlert absent by default (feature off)', () => {
    expect(readGlobalConfig().hostOverloadAlert).toBeUndefined();
  });

  it('reads and sanitizes the machine-wide hostOverloadAlert config', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      hostOverloadAlert: {
        enabled: true,
        targetBotAppId: ' cli_notify ',
        enterLoadRatio: 2.0,
        enterMemUsedFrac: 0.8,
        futureSetting: 'keep-compatible',
      },
    }));

    expect(readGlobalConfig().hostOverloadAlert).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
      enterLoadRatio: 2.0,
      enterMemUsedFrac: 0.8,
    });
  });

  it('drops invalid hostOverloadAlert fields (blank target, non-finite / out-of-range thresholds)', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      hostOverloadAlert: {
        enabled: 'yes',        // not a boolean → dropped
        targetBotAppId: '   ',  // blank → dropped
        enterLoadRatio: -1,     // not positive → dropped
        enterMemUsedFrac: 1.5,  // > 1 → dropped
      },
    }));
    // Every field was invalid → the whole object collapses to undefined.
    expect(readGlobalConfig().hostOverloadAlert).toBeUndefined();
  });

  it('keeps only the valid subset of hostOverloadAlert fields', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      hostOverloadAlert: {
        enabled: true,
        enterLoadRatio: 0,       // not > 0 → dropped
        enterMemUsedFrac: 0.5,   // valid
      },
    }));
    expect(readGlobalConfig().hostOverloadAlert).toEqual({
      enabled: true,
      enterMemUsedFrac: 0.5,
    });
  });

  it('writes the full known hostOverloadAlert set (wiping omitted known keys) while keeping future siblings', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      hostOverloadAlert: {
        enabled: true,
        targetBotAppId: 'cli_old',
        enterLoadRatio: 1.5,
        futureSetting: { version: 2 },
      },
    }));

    // "Full known config" writer (mirrors writeCodexNotifierConfig): every known
    // key is replaced by exactly what `config` carries — an omitted known key
    // (here enterLoadRatio) is wiped, not preserved — while unknown siblings stay.
    writeHostOverloadAlertConfig({
      enabled: false,
      targetBotAppId: 'cli_new',
    });
    const raw = JSON.parse(readFileSync(globalConfigPath(), 'utf8'));

    expect(raw.hostOverloadAlert).toEqual({
      enabled: false,
      targetBotAppId: 'cli_new',
      futureSetting: { version: 2 },
    });
    // The forgiving read exposes only the valid known subset.
    expect(readGlobalConfig().hostOverloadAlert).toEqual({
      enabled: false,
      targetBotAppId: 'cli_new',
    });
  });

  it('reads global plugin defaults as a sanitized id list', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      plugins: ['agent-chrome', 'bad/id', 'agent-chrome', 'gitlab'],
    }));

    expect(readGlobalConfig().plugins).toEqual(['agent-chrome', 'gitlab']);
  });

  it('reads a valid MCP Gateway timeout ceiling and drops unsafe values', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ mcpGatewayMaxToolTimeoutMs: 900_000 }));
    expect(readGlobalConfig().mcpGatewayMaxToolTimeoutMs).toBe(900_000);
    invalidateGlobalConfigCache();
    writeFileSync(globalConfigPath(), JSON.stringify({ mcpGatewayMaxToolTimeoutMs: 2_147_483_648 }));
    expect(readGlobalConfig().mcpGatewayMaxToolTimeoutMs).toBeUndefined();
  });

  it('readGlobalConfig sees fresh values immediately after a merge (cache invalidation)', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { publicReadOnly: true } }));
    expect(readGlobalConfig().dashboard?.publicReadOnly).toBe(true); // primes the TTL cache
    mergeDashboardConfig({ publicReadOnly: false });
    // Same-process read-after-write must not serve the cached pre-merge value.
    expect(readGlobalConfig().dashboard?.publicReadOnly).toBe(false);
  });

  it('httpProxy survives a merge→read roundtrip (binary self-update download proxy)', () => {
    // Regression: readGlobalConfig() used to drop httpProxy, so a proxy persisted
    // by mergeGlobalConfig was never read back by the downloader.
    expect(readGlobalConfig().httpProxy).toBeUndefined();
    mergeGlobalConfig({ httpProxy: 'http://127.0.0.1:7890' });
    expect(readGlobalConfig().httpProxy).toBe('http://127.0.0.1:7890');
    // Clearing (null) removes it again.
    mergeGlobalConfig({ httpProxy: null });
    expect(readGlobalConfig().httpProxy).toBeUndefined();
  });

  it('loads explicit bot scheduling scopes without accepting malformed or ambiguous grants', () => {
    const grant = { id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target', 'cli_target'],
      chatIds: ['oc_team'], controllerUnionId: 'on_admin' };
    writeFileSync(globalConfigPath(), JSON.stringify({ scheduleDelegation: { botGrants: [
      grant, { ...grant, id: 'bad', controllerUnionId: 'ou_app_scoped' },
      { ...grant, id: 'duplicate' }, { ...grant, id: 'duplicate' },
    ] } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().scheduleDelegation?.botGrants).toEqual([{ ...grant, targetAppIds: ['cli_target'] }]);
    // The Dashboard is told how many hand-edited entries it cannot show.
    expect(ignoredScheduleBotGrantCount()).toBe(3);
  });
  it('writes the Dashboard bot-grant entry without storing defaults or touching other delegation keys', () => {
    const grant = { id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target', 'cli_target'],
      chatIds: ['oc_team'], controllerUnionId: 'on_admin' };
    const disk = () => JSON.parse(readFileSync(globalConfigPath(), 'utf8'));
    writeFileSync(globalConfigPath(), JSON.stringify({ lang: 'zh' }));
    // Turning things off on a host that never had them leaves the file as it was.
    writeScheduleBotGrantConfig({ createEnabled: false, selfManageEnabled: false,
      childOneShotEnabled: false, botGrants: [] });
    expect(disk()).toEqual({ lang: 'zh' });

    writeScheduleBotGrantConfig({ createEnabled: true, childOneShotEnabled: true, botGrants: [grant] });
    expect(disk().scheduleDelegation).toEqual({ createEnabled: true, childOneShotEnabled: true,
      botGrants: [{ ...grant, targetAppIds: ['cli_target'] }] });

    // Hand-edited keys this entry does not own survive every write.
    writeFileSync(globalConfigPath(), JSON.stringify({ scheduleDelegation: {
      ...disk().scheduleDelegation, runEnabled: false, runScopes: ['bytedcli'], futureKey: 1 } }));
    writeScheduleBotGrantConfig({ selfManageEnabled: true });
    writeScheduleBotGrantConfig({ createEnabled: false, childOneShotEnabled: false, botGrants: [] });
    expect(disk().scheduleDelegation).toEqual({ selfManageEnabled: true, runEnabled: false,
      runScopes: ['bytedcli'], futureKey: 1 });

    // Back to every default: the whole block goes.
    writeFileSync(globalConfigPath(), JSON.stringify({ lang: 'zh', scheduleDelegation: { selfManageEnabled: true } }));
    writeScheduleBotGrantConfig({ selfManageEnabled: false });
    expect(disk()).toEqual({ lang: 'zh' });
    expect(readGlobalConfig().scheduleDelegation).toBeUndefined();
  });
  it('keeps schedule delegation issuance and execution revocation independent', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      scheduleDelegation: { createEnabled: true, runEnabled: false,
        defaultOnDispatchFromBotAppIds: ['cli_orchestrator', 'bad', 'cli_orchestrator'],
        maxTasksPerTurn: 128, runScopes: ['bytedcli', 'lark-cli', 'unknown', 'bytedcli'],
        selfManageEnabled: true, childOneShotEnabled: true,
        childOneShotMaxDelayMinutes: 99_999,
        childOneShotMaxTasksPerTurn: 99, ignored: true },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().scheduleDelegation).toEqual({
      createEnabled: true,
      runEnabled: false,
      defaultOnDispatchFromBotAppIds: ['cli_orchestrator'],
      maxTasksPerTurn: 128,
      runScopes: ['bytedcli'],
      selfManageEnabled: true,
      childOneShotEnabled: true,
      childOneShotMaxDelayMinutes: 7 * 24 * 60,
      childOneShotMaxTasksPerTurn: 16,
    });
  });

  it('uses conservative defaults for enabled scheduled one-shot children', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      scheduleDelegation: { childOneShotEnabled: true },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().scheduleDelegation).toMatchObject({
      childOneShotEnabled: true,
      childOneShotMaxDelayMinutes: 24 * 60,
      childOneShotMaxTasksPerTurn: 1,
    });
  });

  it('keeps only well-formed, unambiguous bot-turn follow-up grants and bounds their limits', () => {
    const grant = { id: 'workers', appIds: ['cli_worker', 'cli_worker'], controllerUnionId: 'on_admin' };
    writeFileSync(globalConfigPath(), JSON.stringify({
      scheduleDelegation: {
        botTurnFollowUpGrants: [
          grant,
          { id: 'dup', appIds: ['cli_a'], controllerUnionId: 'on_admin' },
          { id: 'dup', appIds: ['cli_b'], controllerUnionId: 'on_admin' },
          { id: 'bad-controller', appIds: ['cli_c'], controllerUnionId: 'ou_copied_open_id' },
          { id: 'no-apps', appIds: [], controllerUnionId: 'on_admin' },
          'not-a-grant',
        ],
        botTurnFollowUpMaxDelayMinutes: 99_999,
        botTurnFollowUpMaxTasksPerTurn: 99,
      },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().scheduleDelegation).toEqual({
      botTurnFollowUpGrants: [{ id: 'workers', appIds: ['cli_worker'], controllerUnionId: 'on_admin' }],
      botTurnFollowUpMaxDelayMinutes: 7 * 24 * 60,
      botTurnFollowUpMaxTasksPerTurn: 16,
    });

    writeFileSync(globalConfigPath(), JSON.stringify({ scheduleDelegation: { botTurnFollowUpGrants: [grant] } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().scheduleDelegation).toMatchObject({
      botTurnFollowUpMaxDelayMinutes: 24 * 60,
      botTurnFollowUpMaxTasksPerTurn: 1,
    });

    // Limits alone, or only unusable grants, enable nothing.
    writeFileSync(globalConfigPath(), JSON.stringify({ scheduleDelegation: {
      botTurnFollowUpGrants: [{ id: 'x', appIds: ['bad'], controllerUnionId: 'on_admin' }],
      botTurnFollowUpMaxDelayMinutes: 60 } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().scheduleDelegation).toBeUndefined();
  });

  it('ignores a non-string / blank httpProxy', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ httpProxy: 123 }));
    expect(readGlobalConfig().httpProxy).toBeUndefined();
    writeFileSync(globalConfigPath(), JSON.stringify({ httpProxy: '   ' }));
    expect(readGlobalConfig().httpProxy).toBeUndefined();
  });

  it('merge writes atomically and leaves no tmp file behind', () => {
    mergeDashboardConfig({ openTerminalInFeishu: true });
    const dir = dirname(globalConfigPath());
    const leftovers = readdirSync(dir).filter(f => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
    expect(JSON.parse(readFileSync(globalConfigPath(), 'utf8')).dashboard.openTerminalInFeishu).toBe(true);
  });

  it('atomic write keeps the file at 0600 (no perm widening via tmp+rename)', () => {
    // The file can carry voice credentials. A pre-existing 0600 config must not
    // come out of the rename with the tmp file's umask-default (0644) mode.
    writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { publicReadOnly: true } }), { mode: 0o600 });
    chmodSync(globalConfigPath(), 0o600);
    mergeDashboardConfig({ openTerminalInFeishu: true });
    expect(statSync(globalConfigPath()).mode & 0o777).toBe(0o600);
    // Fresh file (no pre-existing config) is also created at 0600.
    rmSync(globalConfigPath());
    mergeDashboardConfig({ publicReadOnly: false });
    expect(statSync(globalConfigPath()).mode & 0o777).toBe(0o600);
  });

  it('merges dashboard settings while preserving unknown nested keys', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      lang: 'zh',
      dashboard: {
        publicReadOnly: true,
        futureSetting: 'keep-me',
      },
    }));

    const typed = mergeDashboardConfig({ publicReadOnly: false, openTerminalInFeishu: true, localCliOpenMode: 'attach' });
    const raw = JSON.parse(readFileSync(globalConfigPath(), 'utf8'));

    expect(typed).toEqual({ publicReadOnly: false, openTerminalInFeishu: true, localCliOpenMode: 'attach' });
    expect(raw.lang).toBe('zh');
    expect(raw.dashboard.futureSetting).toBe('keep-me');
    expect(raw.dashboard.publicReadOnly).toBe(false);
    expect(raw.dashboard.openTerminalInFeishu).toBe(true);
    expect(raw.dashboard.localCliOpenMode).toBe('attach');
  });
});

describe('global sessionCleanup config', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-session-cleanup-config-'));
    vi.stubEnv('HOME', home);
    mkdirSync(dirname(globalConfigPath()), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('strictly reads the opt-in Codex archive flag', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ sessionCleanup: { archiveCodex: true } }));
    expect(readGlobalConfig().sessionCleanup).toEqual({ archiveCodex: true });
    writeFileSync(globalConfigPath(), JSON.stringify({ sessionCleanup: { archiveCodex: 'true' } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().sessionCleanup).toBeUndefined();
  });

  it('reads a full sessionCleanup block', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, olderThanHours: 72, intervalMinutes: 30 },
    }));
    expect(readGlobalConfig().sessionCleanup).toEqual({
      enabled: true, olderThanHours: 72, intervalMinutes: 30,
    });
  });

  it('keeps the 14-day (336h) threshold', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, olderThanHours: 336 },
    }));
    expect(readGlobalConfig().sessionCleanup).toEqual({ enabled: true, olderThanHours: 336 });
  });

  it('keeps the 30-day (720h) threshold', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, olderThanHours: 720 },
    }));
    expect(readGlobalConfig().sessionCleanup).toEqual({ enabled: true, olderThanHours: 720 });
  });

  it('drops an unsupported olderThanHours but keeps the rest', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, olderThanHours: 12, intervalMinutes: 15 },
    }));
    expect(readGlobalConfig().sessionCleanup).toEqual({ enabled: true, intervalMinutes: 15 });

    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, olderThanHours: 100 },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().sessionCleanup).toEqual({ enabled: true });
  });

  it('drops a sub-floor intervalMinutes and floors a fractional one', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, intervalMinutes: 1 },
    }));
    expect(readGlobalConfig().sessionCleanup).toEqual({ enabled: true });

    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: true, intervalMinutes: 90.7 },
    }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().sessionCleanup).toEqual({ enabled: true, intervalMinutes: 90 });
  });

  it('ignores a non-object sessionCleanup', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({ sessionCleanup: 'nope' }));
    expect(readGlobalConfig().sessionCleanup).toBeUndefined();
  });

  it('drops a non-boolean enabled', () => {
    writeFileSync(globalConfigPath(), JSON.stringify({
      sessionCleanup: { enabled: 'yes', olderThanHours: 24 },
    }));
    expect(readGlobalConfig().sessionCleanup).toEqual({ olderThanHours: 24 });
  });
});

describe('dispatch task-tree card switch (multiTopic.taskTreeCard)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-global-config-tree-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
    vi.stubEnv('BOTS_CONFIG', join(home, 'bots.json'));
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', '');
    mkdirSync(dirname(globalConfigPath()), { recursive: true });
    invalidateGlobalConfigCache();
  });
  afterEach(() => invalidateGlobalConfigCache());

  const writeConfig = (obj: unknown) => { writeFileSync(globalConfigPath(), JSON.stringify(obj)); invalidateGlobalConfigCache(); };

  it('defaults OFF with no config and when the field is absent', () => {
    expect(isDispatchTaskTreeCardEnabled()).toBe(false);
    writeConfig({ multiTopic: { enabled: true } });
    expect(isDispatchTaskTreeCardEnabled()).toBe(false);
  });

  it('is ON only when multiTopic.taskTreeCard === true', () => {
    writeConfig({ multiTopic: { enabled: true, taskTreeCard: true } });
    expect(isDispatchTaskTreeCardEnabled()).toBe(true);
    writeConfig({ multiTopic: { enabled: true, taskTreeCard: false } });
    expect(isDispatchTaskTreeCardEnabled()).toBe(false);
  });

  it('lets the env override win over the saved config', () => {
    writeConfig({ multiTopic: { enabled: true, taskTreeCard: false } });
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', 'true');
    expect(isDispatchTaskTreeCardEnabled()).toBe(true);
    writeConfig({ multiTopic: { enabled: true, taskTreeCard: true } });
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', 'false');
    expect(isDispatchTaskTreeCardEnabled()).toBe(false);
  });

  it('env override wins even when the global config file is unreadable/absent (file-sandboxed CLI)', () => {
    // A file-sandboxed CLI cannot read ~/.botmux/config.json (readRawConfig
    // silently returns {}); the daemon projects the value via env, which the
    // reader must honour without needing the file.
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'does-not-exist.json'));
    invalidateGlobalConfigCache();
    expect(isDispatchTaskTreeCardEnabled()).toBe(false);
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', 'true');
    expect(isDispatchTaskTreeCardEnabled()).toBe(true);
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', 'false');
    expect(isDispatchTaskTreeCardEnabled()).toBe(false);
  });

  it('projects the resolved switches into pane env as strings, resolving the card from the passed env', () => {
    // No config file: defaults (multiTopic OFF, card OFF, workflow OFF).
    const off = paneSwitchEnv({});
    expect(off).toEqual({
      BOTMUX_WORKFLOW_ENABLED: 'false',
      BOTMUX_MULTI_TOPIC_ENABLED: 'false',
      BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: 'false',
    });
    // Env override (the value the worker actually passes through) flips only
    // the card — proving paneSwitchEnv projects a true config/env into 'true'.
    const on = paneSwitchEnv({ BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: 'true', BOTMUX_MULTI_TOPIC_ENABLED: 'false' });
    expect(on).toMatchObject({
      BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: 'true',
      BOTMUX_MULTI_TOPIC_ENABLED: 'false',
    });
    // Every value must be a literal 'true'/'false' string for env(1).
    for (const v of Object.values(paneSwitchEnv({ BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: '1' }))) {
      expect(v === 'true' || v === 'false').toBe(true);
    }
  });

  it('normalizes the nested field and keeps it when the parent enabled toggle flips', () => {
    mergeGlobalConfig({ multiTopic: { enabled: true, taskTreeCard: true } });
    expect(readGlobalConfig().multiTopic).toEqual({ enabled: true, taskTreeCard: true });
    mergeGlobalConfig({ multiTopic: { enabled: false, taskTreeCard: true } });
    expect(readGlobalConfig().multiTopic).toEqual({ enabled: false, taskTreeCard: true });
  });

  it('serves protected MCP env keys and live routing/effort reads from processReadSnapshot when installed', () => {
    const raw: Record<string, unknown> = {
      protectedMcpCapabilities: {
        demo: { enabled: false, secret: { source: 'env', name: 'SNAP_SECRET_TOKEN' }, isolation: { redactEnv: ['SNAP_EXTRA'] } },
      },
      taskRouting: { enabled: true },
      dashboard: { terminalEffortWriteback: true, terminalEffortWritebackEpoch: 4, terminalEffortWritebackEnabledAtMs: 1234 },
    };
    const dispose = installGlobalConfigReadSnapshot({
      read: () => normalizeGlobalConfig(raw),
      readRaw: () => raw,
    });
    try {
      expect(configuredProtectedMcpEnvKeys()).toEqual(expect.arrayContaining(['SNAP_SECRET_TOKEN', 'SNAP_EXTRA']));
      expect(readGlobalTaskRoutingConfigLive()).toMatchObject({ enabled: true });
      expect(globalTerminalEffortWritebackConfigLive()).toEqual({
        enabled: true,
        epoch: 4,
        enabledAtMs: 1234,
      });
    } finally {
      dispose();
    }
  });
});
