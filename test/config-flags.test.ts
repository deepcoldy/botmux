import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  config,
  resolveChatBotDiscoveryConfig,
  resolveForwardFollowupWaitMs,
  resolveRecoveryForkConfig,
  resolveStuckDetectorTimeoutMs,
  resolveWorktreeCreateTimeoutMs,
  resolveWorktreeSlugAiTimeoutMs,
} from '../src/config.js';
import {
  globalConfigPath,
  invalidateGlobalConfigCache,
  mergeDashboardConfig,
  readGlobalConfig,
} from '../src/global-config.js';
import { applySettingsWrite, type SettingsWriteApplierDeps } from '../src/dashboard/settings-write-applier.js';

describe('resolveForwardFollowupWaitMs', () => {
  it('defaults to 1500ms when unset', () => {
    expect(resolveForwardFollowupWaitMs({})).toBe(1_500);
  });

  it('allows zero to disable coalescing', () => {
    expect(resolveForwardFollowupWaitMs({ BOTMUX_FORWARD_FOLLOWUP_WAIT_MS: '0' })).toBe(0);
  });

  it('truncates positive decimals and clamps the maximum', () => {
    expect(resolveForwardFollowupWaitMs({ BOTMUX_FORWARD_FOLLOWUP_WAIT_MS: '123.9' })).toBe(123);
    expect(resolveForwardFollowupWaitMs({ BOTMUX_FORWARD_FOLLOWUP_WAIT_MS: '20000' })).toBe(10_000);
  });

  it('falls back to the default for invalid or negative values', () => {
    expect(resolveForwardFollowupWaitMs({ BOTMUX_FORWARD_FOLLOWUP_WAIT_MS: 'nope' })).toBe(1_500);
    expect(resolveForwardFollowupWaitMs({ BOTMUX_FORWARD_FOLLOWUP_WAIT_MS: '-1' })).toBe(1_500);
  });
});

describe('runtime timeout config', () => {
  it('uses the documented defaults when overrides are absent', () => {
    expect(resolveStuckDetectorTimeoutMs({})).toBe(45_000);
    expect(resolveWorktreeSlugAiTimeoutMs({})).toBe(5_000);
  });

  it('accepts positive delays within the runtime timer range', () => {
    expect(resolveStuckDetectorTimeoutMs({ STUCK_DETECTOR_TIMEOUT_MS: '1' })).toBe(1);
    expect(resolveStuckDetectorTimeoutMs({ STUCK_DETECTOR_TIMEOUT_MS: '60000' })).toBe(60_000);
    expect(resolveWorktreeSlugAiTimeoutMs({ BOTMUX_WORKTREE_SLUG_AI_TIMEOUT_MS: '2500' })).toBe(2_500);
    expect(resolveWorktreeSlugAiTimeoutMs({ BOTMUX_WORKTREE_SLUG_AI_TIMEOUT_MS: '2147483647' })).toBe(2_147_483_647);
  });

  it('accepts worktree creation budgets including surrounding whitespace', () => {
    expect(resolveWorktreeCreateTimeoutMs({ BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: ' 120000 ' })).toBe(120_000);
    expect(resolveWorktreeCreateTimeoutMs({ BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: '1' })).toBe(1);
    expect(resolveWorktreeCreateTimeoutMs({ BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: '2147483647' })).toBe(2_147_483_647);
  });

  it.each(['', ' ', '0', '0.5', '1.9', '-1', 'Infinity', 'not-a-number', '2147483648'])(
    'falls back for invalid timer override %j',
    value => {
      expect(resolveStuckDetectorTimeoutMs({ STUCK_DETECTOR_TIMEOUT_MS: value })).toBe(45_000);
      expect(resolveWorktreeSlugAiTimeoutMs({ BOTMUX_WORKTREE_SLUG_AI_TIMEOUT_MS: value })).toBe(5_000);
      expect(resolveWorktreeCreateTimeoutMs({ BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: value }))
        .toBe(resolveWorktreeCreateTimeoutMs({}));
    },
  );
});

describe('resolveRecoveryForkConfig', () => {
  it('uses the documented defaults when overrides are absent', () => {
    expect(resolveRecoveryForkConfig({})).toEqual({ batchSize: 5, delayMs: 250 });
  });

  it('accepts positive integer batches and non-negative integer delays', () => {
    expect(resolveRecoveryForkConfig({
      BOTMUX_RECOVERY_FORK_BATCH: '12',
      BOTMUX_RECOVERY_FORK_DELAY_MS: '0',
    })).toEqual({ batchSize: 12, delayMs: 0 });
    expect(resolveRecoveryForkConfig({
      BOTMUX_RECOVERY_FORK_DELAY_MS: '2147483647',
    })).toEqual({ batchSize: 5, delayMs: 2147483647 });
  });

  it.each([
    ['non-numeric values', 'nope', 'later'],
    ['blank values', ' ', ' '],
    ['negative values', '-1', '-1'],
    ['fractional values', '2.5', '10.5'],
    ['infinite values', 'Infinity', 'Infinity'],
  ])('falls back for %s', (_label, batch, delay) => {
    expect(resolveRecoveryForkConfig({
      BOTMUX_RECOVERY_FORK_BATCH: batch,
      BOTMUX_RECOVERY_FORK_DELAY_MS: delay,
    })).toEqual({ batchSize: 5, delayMs: 250 });
  });

  it('rejects delays that overflow the runtime timer range', () => {
    expect(resolveRecoveryForkConfig({
      BOTMUX_RECOVERY_FORK_BATCH: '1',
      BOTMUX_RECOVERY_FORK_DELAY_MS: '2147483648',
    })).toEqual({ batchSize: 1, delayMs: 250 });
  });

  it('rejects a zero batch size', () => {
    expect(resolveRecoveryForkConfig({ BOTMUX_RECOVERY_FORK_BATCH: '0' }))
      .toEqual({ batchSize: 5, delayMs: 250 });
  });
});

describe('persisted global dashboard config toggles', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-config-flags-'));
    vi.stubEnv('HOME', home);
    mkdirSync(dirname(globalConfigPath()), { recursive: true });
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  describe('autoUpgradeCodexSessions (default OFF)', () => {
    it('leaves upgrades disabled when no configuration has been saved', () => {
      expect(config.autoUpgradeCodexSessions).toBe(false);
    });

    it('reads saved disable and re-enable changes without reloading the runtime configuration', () => {
      mergeDashboardConfig({ autoUpgradeCodexSessions: true, codexRpcInput: true });
      expect(config.autoUpgradeCodexSessions).toBe(true);
      expect(readGlobalConfig().dashboard?.autoUpgradeCodexSessions).toBe(true);

      mergeDashboardConfig({ autoUpgradeCodexSessions: false });
      expect(config.autoUpgradeCodexSessions).toBe(false);
      expect(readGlobalConfig().dashboard?.codexRpcInput).toBe(true);
    });

    it.each([{}, { autoUpgradeCodexSessions: 'true' }])('defaults OFF for an absent or invalid saved value: %j', (dashboard) => {
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard }));
      expect(config.autoUpgradeCodexSessions).toBe(false);
      expect(readGlobalConfig().dashboard?.autoUpgradeCodexSessions).toBeUndefined();
    });
  });

  describe('bypassCodexHookTrust (default ON)', () => {
    it('defaults ON when no config file exists, dashboard block is absent, or key is absent', () => {
      expect(config.bypassCodexHookTrust).toBe(true);
      writeFileSync(globalConfigPath(), JSON.stringify({}));
      invalidateGlobalConfigCache();
      expect(config.bypassCodexHookTrust).toBe(true);
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { codexRpcInput: true } }));
      invalidateGlobalConfigCache();
      expect(config.bypassCodexHookTrust).toBe(true);
    });

    it('is OFF only when explicitly persisted as false, and ignores non-boolean values', () => {
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { bypassCodexHookTrust: false } }));
      invalidateGlobalConfigCache();
      expect(config.bypassCodexHookTrust).toBe(false);
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { bypassCodexHookTrust: true } }));
      invalidateGlobalConfigCache();
      expect(config.bypassCodexHookTrust).toBe(true);
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { bypassCodexHookTrust: 'no' } }));
      invalidateGlobalConfigCache();
      expect(config.bypassCodexHookTrust).toBe(true);
    });
  });

  describe('resolveChatBotDiscoveryConfig', () => {
    it('defaults ON, respects persisted false, and gives explicit env precedence', () => {
      expect(resolveChatBotDiscoveryConfig({}).listBotsApiEnabled).toBe(true);
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { chatBotDiscovery: false } }));
      invalidateGlobalConfigCache();
      expect(resolveChatBotDiscoveryConfig({}).listBotsApiEnabled).toBe(false);
      expect(resolveChatBotDiscoveryConfig({ BOTMUX_LARK_LIST_BOTS_API_ENABLED: 'true' }).listBotsApiEnabled).toBe(true);
      expect(resolveChatBotDiscoveryConfig({ BOTMUX_LARK_LIST_BOTS_API_ENABLED: 'false' }).listBotsApiEnabled).toBe(false);
    });

    it('ignores empty env values and validates timeout overrides', () => {
      expect(resolveChatBotDiscoveryConfig({ BOTMUX_LARK_LIST_BOTS_API_ENABLED: '' }).listBotsApiEnabled).toBe(true);
      expect(resolveChatBotDiscoveryConfig({}).listBotsApiTimeoutMs).toBe(3000);
      expect(resolveChatBotDiscoveryConfig({ BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS: '5000' }).listBotsApiTimeoutMs).toBe(5000);
      for (const value of ['0', '-1', 'Infinity', 'not-a-number']) {
        expect(resolveChatBotDiscoveryConfig({ BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS: value }).listBotsApiTimeoutMs).toBe(3000);
      }
    });
  });

  describe('recallSessionAction (default OFF)', () => {
    it('is disabled by default and tracks live enable/disable changes', () => {
      expect(config.recallSessionAction).toBe(false);
      mergeDashboardConfig({ recallSessionAction: true });
      expect(config.recallSessionAction).toBe(true);
      expect(readGlobalConfig().dashboard?.recallSessionAction).toBe(true);
      mergeDashboardConfig({ recallSessionAction: false });
      expect(config.recallSessionAction).toBe(false);
    });

    it.each([{}, { recallSessionAction: 'true' }])('defaults OFF for an absent or invalid saved value: %j', (dashboard) => {
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard }));
      expect(config.recallSessionAction).toBe(false);
      expect(readGlobalConfig().dashboard?.recallSessionAction).toBeUndefined();
    });
  });

  describe('reapOrphanTmuxServers (default OFF)', () => {
    it('is disabled by default and tracks live enable/disable changes', () => {
      expect(config.reapOrphanTmuxServers).toBe(false);
      mergeDashboardConfig({ reapOrphanTmuxServers: true });
      expect(config.reapOrphanTmuxServers).toBe(true);
      expect(readGlobalConfig().dashboard?.reapOrphanTmuxServers).toBe(true);
      mergeDashboardConfig({ reapOrphanTmuxServers: false });
      expect(config.reapOrphanTmuxServers).toBe(false);
    });

    it.each([{}, { reapOrphanTmuxServers: 'true' }])('defaults OFF for an absent or invalid saved value: %j', (dashboard) => {
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard }));
      expect(config.reapOrphanTmuxServers).toBe(false);
      expect(readGlobalConfig().dashboard?.reapOrphanTmuxServers).toBeUndefined();
    });
  });

  describe('orphan tmux session sweep switches (report default ON, kill default OFF)', () => {
    it('reports on a fresh install, supports round-tripping both flags, and ignores non-booleans', () => {
      expect(config.tmuxOrphanSessionSweep).toBe(true);
      expect(config.tmuxOrphanSessionBareWrapperKill).toBe(false);

      mergeDashboardConfig({ tmuxOrphanSessionSweep: false });
      expect(config.tmuxOrphanSessionSweep).toBe(false);
      expect(readGlobalConfig().dashboard?.tmuxOrphanSessionSweep).toBe(false);
      mergeDashboardConfig({ tmuxOrphanSessionSweep: true });
      expect(config.tmuxOrphanSessionSweep).toBe(true);

      mergeDashboardConfig({ tmuxOrphanSessionBareWrapperKill: true });
      expect(config.tmuxOrphanSessionBareWrapperKill).toBe(true);
      mergeDashboardConfig({ tmuxOrphanSessionBareWrapperKill: false });
      expect(config.tmuxOrphanSessionBareWrapperKill).toBe(false);

      for (const dashboard of [{}, { tmuxOrphanSessionSweep: 'false', tmuxOrphanSessionBareWrapperKill: 'true' }]) {
        writeFileSync(globalConfigPath(), JSON.stringify({ dashboard }));
        invalidateGlobalConfigCache();
        expect(config.tmuxOrphanSessionSweep).toBe(true);
        expect(config.tmuxOrphanSessionBareWrapperKill).toBe(false);
        expect(readGlobalConfig().dashboard?.tmuxOrphanSessionSweep).toBeUndefined();
        expect(readGlobalConfig().dashboard?.tmuxOrphanSessionBareWrapperKill).toBeUndefined();
      }
    });
  });

  describe('stuckCardInitiatorKeys (default ON)', () => {
    const onDisk = () => JSON.parse(readFileSync(globalConfigPath(), 'utf8')) as { dashboard?: Record<string, unknown> };

    function realDeps(): SettingsWriteApplierDeps {
      return {
        readGlobalConfig,
        mergeDashboardConfig,
        mergeGlobalConfig: vi.fn(),
        writeCodexNotifierConfig: vi.fn(),
        writeHostOverloadAlertConfig: vi.fn(),
        writeScheduleBotGrantConfig: vi.fn(),
        mergeMaintenanceConfig: vi.fn(() => ({})),
        setGlobalLocale: vi.fn(),
        parseMaintenancePatch: vi.fn(() => ({ ok: false, error: 'unused' }) as const),
        isLocalDevInstall: () => false,
        isAutoUpdateSupportedInstall: () => true,
        resolveDashboardSettings: () => ({}) as any,
        isLocale: (v: unknown): v is 'zh' | 'en' => v === 'zh' || v === 'en',
      };
    }

    it.each([undefined, {}, { stuckCardInitiatorKeys: 'no' }, { stuckCardInitiatorKeys: true }])(
      'is ON for an absent, invalid or true stored value: %j',
      (dashboard) => {
        if (dashboard !== undefined) writeFileSync(globalConfigPath(), JSON.stringify({ dashboard }));
        expect(config.stuckCardInitiatorKeys).toBe(true);
      },
    );

    it('is OFF only for a stored false, and removes the key when restored to default', async () => {
      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { stuckCardInitiatorKeys: false } }));
      invalidateGlobalConfigCache();
      expect(config.stuckCardInitiatorKeys).toBe(false);

      writeFileSync(globalConfigPath(), JSON.stringify({ dashboard: { cardBrandLabel: false } }));
      invalidateGlobalConfigCache();
      expect(await applySettingsWrite({ stuckCardInitiatorKeys: false }, realDeps())).toMatchObject({ ok: true });
      expect(onDisk().dashboard).toEqual({ cardBrandLabel: false, stuckCardInitiatorKeys: false });
      expect(config.stuckCardInitiatorKeys).toBe(false);

      expect(await applySettingsWrite({ stuckCardInitiatorKeys: true }, realDeps())).toMatchObject({ ok: true });
      expect(onDisk().dashboard).toEqual({ cardBrandLabel: false });
      expect(config.stuckCardInitiatorKeys).toBe(true);
    });

    it('saving the default writes no key and non-boolean values are rejected without writing', async () => {
      expect(await applySettingsWrite({ stuckCardInitiatorKeys: true }, realDeps())).toMatchObject({ ok: true });
      expect(onDisk().dashboard ?? {}).not.toHaveProperty('stuckCardInitiatorKeys');

      const deps = realDeps();
      const merge = vi.fn(mergeDashboardConfig);
      deps.mergeDashboardConfig = merge;
      expect(await applySettingsWrite({ stuckCardInitiatorKeys: 'off' }, deps))
        .toEqual({ ok: false, error: 'invalid_stuckCardInitiatorKeys' });
      expect(merge).not.toHaveBeenCalled();
    });
  });
});
