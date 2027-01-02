// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
import './helpers/require-fenced-data-dir.js';
import { describe, expect, it, vi } from 'vitest';
import { accessSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Tests run as root here, where a real permission check always passes.
// `require` inside the factory, not the vitest-only `importOriginal` argument:
// bun passes none, so taking it would drop this whole file from the bun leg.
vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

import type {
  DashboardGlobalConfig,
  GlobalConfig,
  MaintenanceConfig,
} from '../src/global-config.js';
import {
  GROUP_NAME_PREFIX_MAX_LENGTH,
  invalidateGlobalConfigCache,
  mergeGlobalConfig as realMergeGlobalConfig,
  readGlobalConfig as realReadGlobalConfig,
  writeGlobalTaskRoutingConfig as realWriteGlobalTaskRoutingConfig,
  patchGlobalTaskRoutingConfig as realPatchGlobalTaskRoutingConfig,
} from '../src/global-config.js';
import { config } from '../src/config.js';
import { validateGlobalTaskRoutingConfig } from '../src/core/task-routing/model.js';
import { normalizeOpenApiBaseUrl } from '../src/im/lark/open-api-base-url.js';
import { personalSubstituteRevision } from '../src/core/personal-substitute-revision.js';
import {
  applySettingsWrite,
  resolveGroupCreationSettings,
  hasResolvedCodexNotifierRecipient,
  resolveCodexNotifierRecipientView,
  type ResolvedDashboardSettingsView,
  type SettingsWriteApplierDeps,
} from '../src/dashboard/settings-write-applier.js';

function makeDeps(overrides: Partial<SettingsWriteApplierDeps> = {}): SettingsWriteApplierDeps {
  const storedDashboard: DashboardGlobalConfig = {};
  const storedMaintenance: MaintenanceConfig = {};
  const storedGlobal: GlobalConfig = {};
  const settingsView: ResolvedDashboardSettingsView = {
    groupNamePrefix: '',
    worktreeRoot: '',
    sessionTmpRoot: '',
    sessionTmpIdleMaxDays: 0,
    publicReadOnly: false,
    trustLocalPeer: false,
    openTerminalInFeishu: false,
    enableLocalCliOpen: false,
    localCliOpenMode: 'attach',
    sessionTitleMode: 'task',
    chatBotDiscovery: true,
    cardBrandLabel: true,
    codexRpcInput: false,
    autoUpgradeCodexSessions: true,
    recallSessionAction: false,
    reapOrphanTmuxServers: false,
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
    vcMeetingAgent: { enabled: true },
    workflow: { enabled: true },
    sessionCleanup: { enabled: false, olderThanHours: 168, intervalMinutes: 60 },
    executionConcurrency: null,
    promptCache: null,
    providerRecovery: null,
    compiledWiki: null,
    multiTopic: { enabled: true },
    taskRouting: { enabled: false },
    maintenance: {},
    localDevInstall: false,
  };
  const deps: SettingsWriteApplierDeps = {
    readGlobalConfig: vi.fn(() => storedGlobal),
    mergeDashboardConfig: vi.fn((patch) => {
      Object.assign(storedDashboard, patch);
      return storedDashboard;
    }),
    mergeGlobalConfig: vi.fn((patch) => {
      Object.assign(storedGlobal, patch);
    }),
    // Simulate the real locked block helper: run the updater against the latest
    // stored block and persist its whole-block result (null deletes the key).
    // The five form blocks migrated earlier need normalized composition; the
    // notifier/substitute partial-op paths deliberately use raw latest blocks
    // so unknown future keys survive while known fields are renormalized.
    updateGlobalConfigBlock: vi.fn(<K extends keyof GlobalConfig>(
      key: K,
      update: (current: unknown) => GlobalConfig[K] | null | undefined,
      options?: { readNormalized?: boolean },
    ): GlobalConfig[K] | undefined => {
      const normalizedKeys = new Set<keyof GlobalConfig>([
        'workflow', 'sessionCleanup', 'botLoopBreaker', 'multiTopic', 'vcMeetingAgent',
      ]);
      if (normalizedKeys.has(key)) expect(options?.readNormalized, `${String(key)} must use readNormalized`).toBe(true);
      else expect(options?.readNormalized, `${String(key)} must compose from the raw latest block`).not.toBe(true);
      // Read through the final deps reader so tests that override
      // readGlobalConfig (future-sibling fixtures) are honored.
      const current = deps.readGlobalConfig()[key];
      const next = update(current);
      if (next === null || next === undefined) {
        delete storedGlobal[key];
        return undefined;
      }
      storedGlobal[key] = next;
      return next;
    }),
    writeScheduleBotGrantConfig: vi.fn(),
    patchGlobalTaskRoutingConfig: vi.fn((raw: unknown) => {
      const merged = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...storedGlobal.taskRouting, ...raw as Record<string, unknown> }
        : raw;
      const validated = validateGlobalTaskRoutingConfig(merged);
      if (!validated.ok) return validated;
      storedGlobal.taskRouting = validated.value ?? undefined;
      return { ok: true as const, value: storedGlobal.taskRouting };
    }),
    writeGlobalTaskRoutingConfig: vi.fn((raw: unknown) => {
      const validated = validateGlobalTaskRoutingConfig(raw);
      if (!validated.ok) return validated;
      storedGlobal.taskRouting = validated.value ?? undefined;
      return { ok: true as const, value: storedGlobal.taskRouting };
    }),
    writeGlobalLarkOpenApiBaseUrls: vi.fn((patch) => {
      const next = { ...(storedGlobal.larkOpenApiBaseUrls ?? {}) } as Record<string, unknown>;
      for (const brand of ['feishu', 'lark'] as const) {
        if (!Object.hasOwn(patch, brand)) continue;
        const value = patch[brand];
        if (value === null || value === '') delete next[brand];
        else next[brand] = value;
      }
      storedGlobal.larkOpenApiBaseUrls = next;
      return next;
    }),
    mergeMaintenanceConfig: vi.fn((patch) => {
      Object.assign(storedMaintenance, patch);
      return storedMaintenance;
    }),
    setGlobalLocale: vi.fn(),
    parseMaintenancePatch: vi.fn((body: any) => {
      if (!body || typeof body !== 'object') return { ok: false, error: 'empty' } as const;
      return { ok: true, patch: body as MaintenanceConfig } as const;
    }),
    isLocalDevInstall: vi.fn(() => false),
    isAutoUpdateSupportedInstall: vi.fn(() => true),
    resolveDashboardSettings: vi.fn(() => settingsView),
    isLocale: ((v: unknown): v is 'zh' | 'en' => v === 'zh' || v === 'en'),
    validateCodexNotifierTargetBotAppId: vi.fn(async () => ({ ok: true as const })),
    validateHostOverloadAlertTargetBotAppId: vi.fn(async () => ({ ok: true as const })),
    validatePersonalSubstituteTarget: vi.fn(async () => ({ ok: true as const })),
    installCodexNotifierHook: vi.fn(),
    isCodexNotifierPlatformSupported: vi.fn(() => true),
  };
  return Object.assign(deps, overrides);
}

/** The block the locked `updateGlobalConfigBlock` mock composed for `key`.
 *  The mock runs the updater against the deps reader, so its return value is
 *  exactly the whole block the production helper would persist. */
function composedLockedBlock(deps: SettingsWriteApplierDeps, key: string): unknown {
  const mockFn = deps.updateGlobalConfigBlock as unknown as {
    mock: { calls: unknown[][]; results: Array<{ value: unknown }> };
  };
  for (let i = mockFn.mock.calls.length - 1; i >= 0; i -= 1) {
    if (mockFn.mock.calls[i]?.[0] === key) return mockFn.mock.results[i]?.value;
  }
  throw new Error(`updateGlobalConfigBlock was not called for ${key}`);
}

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe('hasResolvedCodexNotifierRecipient', () => {
  it('accepts the first usable administrator without requiring every configured entry to resolve', () => {
    expect(hasResolvedCodexNotifierRecipient(['ou_owner'])).toBe(true);
    expect(hasResolvedCodexNotifierRecipient(['invalid', 'ou_owner', 'ou_owner'])).toBe(true);
  });

  it('rejects an offline or unresolved administrator list', () => {
    expect(hasResolvedCodexNotifierRecipient(undefined)).toBe(false);
    expect(hasResolvedCodexNotifierRecipient([])).toBe(false);
    expect(hasResolvedCodexNotifierRecipient(['on_owner', 'owner@example.com'])).toBe(false);
  });
});

describe('resolveCodexNotifierRecipientView', () => {
  it('shows the same resolved open_id that daemon will actually receive', () => {
    expect(resolveCodexNotifierRecipientView(
      ['unresolved@example.com', 'second@example.com'],
      ['ou_actual_recipient'],
    )).toEqual({
      recipientConfigured: true,
      recipientVerified: true,
      recipientHint: 'ou_actua…ient',
    });
  });

  it('does not present an unresolved configured account as the recipient', () => {
    expect(resolveCodexNotifierRecipientView(
      ['unresolved@example.com'],
      [],
    )).toEqual({
      recipientConfigured: true,
      recipientVerified: false,
      recipientHint: null,
    });
  });
});

describe('applySettingsWrite happy paths', () => {
  it('runs the complete settings write inside one injected config transaction', async () => {
    const runConfigMutation = vi.fn(async <T>(mutation: () => Promise<T>) => mutation());
    const deps = makeDeps({ runConfigMutation });
    const result = await applySettingsWrite({ publicReadOnly: true, repoPickerMode: 'repos' }, deps);
    expect(result.ok).toBe(true);
    expect(runConfigMutation).toHaveBeenCalledOnce();
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ publicReadOnly: true });
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ repoPickerMode: 'repos' });
  });

  it('preserves separator whitespace in groupNamePrefix', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ groupNamePrefix: '[AI] ' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ groupNamePrefix: '[AI] ' });
  });

  it('clears groupNamePrefix when the dashboard saves an empty value', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ groupNamePrefix: '' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ groupNamePrefix: null });
  });

  it('writes a trimmed worktreeRoot that names an existing directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-worktree-root-'));
    try {
      const deps = makeDeps();
      const r = await applySettingsWrite({ worktreeRoot: ` ${dir} ` }, deps);
      expect(r.ok).toBe(true);
      expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ worktreeRoot: dir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears worktreeRoot when the dashboard saves an empty value', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ worktreeRoot: '  ' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ worktreeRoot: null });
  });

  it('writes a trimmed sessionTmpRoot and normalizes the historical default to unset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-session-tmp-root-'));
    try {
      const deps = makeDeps();
      const r = await applySettingsWrite({ sessionTmpRoot: ` ${dir} ` }, deps);
      expect(r.ok).toBe(true);
      expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ sessionTmpRoot: dir });

      const historical = join(homedir(), '.cache', 'botmux', 'session-tmp');
      const resetDeps = makeDeps();
      const reset = await applySettingsWrite({ sessionTmpRoot: historical }, resetDeps);
      expect(reset.ok).toBe(true);
      expect(resetDeps.mergeGlobalConfig).toHaveBeenCalledWith({ sessionTmpRoot: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes a positive idle threshold and omits the default zero from persistence', async () => {
    const deps = makeDeps();
    expect((await applySettingsWrite({ sessionTmpIdleMaxDays: 7 }, deps)).ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ sessionTmpIdleMaxDays: 7 });
    expect((await applySettingsWrite({ sessionTmpIdleMaxDays: 0 }, deps)).ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ sessionTmpIdleMaxDays: null });
  });

  it('writes publicReadOnly toggle and echoes the resolved snapshot', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ publicReadOnly: true }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ publicReadOnly: true });
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
    expect(deps.resolveDashboardSettings).toHaveBeenCalledOnce();
  });

  it('writes trustLocalPeer toggle and rejects non-boolean values', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ trustLocalPeer: true }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ trustLocalPeer: true });

    const badString = await applySettingsWrite({ trustLocalPeer: 'true' }, makeDeps());
    expect(badString.ok).toBe(false);
    if (!badString.ok) expect(badString.error).toBe('invalid_trustLocalPeer');

    const badNumber = await applySettingsWrite({ trustLocalPeer: 1 }, makeDeps());
    expect(badNumber.ok).toBe(false);
  });

  it('writes openTerminalInFeishu toggle', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ openTerminalInFeishu: true }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ openTerminalInFeishu: true });
  });

  it('writes enableLocalCliOpen toggle', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ enableLocalCliOpen: true }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ enableLocalCliOpen: true });
  });

  it('updates only the dashboard title mode and rejects unknown modes before writing', async () => {
    const deps = makeDeps();
    for (const sessionTitleMode of ['original', 'summary', 'task']) {
      expect((await applySettingsWrite({ sessionTitleMode }, deps)).ok).toBe(true);
      expect(deps.mergeDashboardConfig).toHaveBeenLastCalledWith({ sessionTitleMode });
    }
    expect(await applySettingsWrite({ sessionTitleMode: 'generate', publicReadOnly: true }, deps))
      .toEqual({ ok: false, error: 'invalid_sessionTitleMode' });
    expect(await applySettingsWrite({ sessionTitleMode: 'summary', repoPickerMode: 'invalid' }, deps))
      .toEqual({ ok: false, error: 'invalid_repoPickerMode' });
    expect(deps.mergeDashboardConfig).toHaveBeenCalledTimes(3);
  });

  it('writes localCliOpenMode enum', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ localCliOpenMode: 'resume' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ localCliOpenMode: 'resume' });
  });

  it('writes chatBotDiscovery toggle (off) through the dashboard segment', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ chatBotDiscovery: false }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ chatBotDiscovery: false });
  });

  it.each([false, true])('writes cardBrandLabel=%s through the dashboard segment', async (enabled) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ cardBrandLabel: enabled }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ cardBrandLabel: enabled });
  });

  it.each([false, true])('persists modelQueueNotify=%s without replacing unrelated settings', async enabled => {
    const deps = makeDeps();
    const result = await applySettingsWrite({ modelQueueNotify: enabled }, deps);
    expect(result.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ modelQueueNotify: enabled });
  });

  it.each(['true', 1, null, {}])('rejects malformed model queue notification without writing: %s', async modelQueueNotify => {
    const deps = makeDeps();
    const result = await applySettingsWrite({ modelQueueNotify }, deps);
    expect(result).toMatchObject({ ok: false, error: 'invalid_modelQueueNotify' });
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('writes noVisibleOutputHint toggle (on) through the dashboard segment', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ noVisibleOutputHint: true }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ noVisibleOutputHint: true });
  });

  it.each([false, true])('writes terminalEffortWriteback=%s without touching other settings', async enabled => {
    const deps = makeDeps();
    const result = await applySettingsWrite({ terminalEffortWriteback: enabled }, deps);
    expect(result.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ terminalEffortWriteback: enabled });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it.each(['true', 1, null])('refuses invalid terminal effort writeback value %s', async value => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ terminalEffortWriteback: value }, deps)).toEqual({ ok: false, error: 'invalid_terminalEffortWriteback' });
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it.each([false, true])('writes autoUpgradeCodexSessions=%s through the dashboard segment', async (enabled) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ autoUpgradeCodexSessions: enabled }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ autoUpgradeCodexSessions: enabled });
  });

  it.each([false, true])('writes recallSessionAction=%s through the dashboard segment', async (enabled) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ recallSessionAction: enabled }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ recallSessionAction: enabled });
  });

  it.each([false, true])('writes reapOrphanTmuxServers=%s through the dashboard segment', async (enabled) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ reapOrphanTmuxServers: enabled }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ reapOrphanTmuxServers: enabled });
  });

  it('writes bypassCodexHookTrust=false (the disable path — the whole point of a default-ON toggle)', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ bypassCodexHookTrust: false }, deps);
    expect(r.ok).toBe(true);
    // Must persist the explicit false so the default-ON getter (`!== false`) sees it.
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ bypassCodexHookTrust: false });
  });

  it('writes bypassCodexHookTrust=true (re-enable) through the dashboard segment', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ bypassCodexHookTrust: true }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ bypassCodexHookTrust: true });
  });

  it.each([true, false])('persists hideCodexRateLimitModelNudge=%s', async (enabled) => {
    const deps = makeDeps();
    const result = await applySettingsWrite({ hideCodexRateLimitModelNudge: enabled }, deps);
    expect(result.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({ hideCodexRateLimitModelNudge: enabled });
  });

  it('terminalises daemon queues only after persisting XPI=false', async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      mergeDashboardConfig: vi.fn((patch) => {
        calls.push(`persist:${String(patch.crossPrincipalInterruption)}`);
        return patch;
      }),
      disableCrossPrincipalInterruptionOnAllDaemons: vi.fn(async () => {
        calls.push('disable-runtime');
      }),
    });
    const r = await applySettingsWrite({ crossPrincipalInterruption: false }, deps);
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['persist:false', 'disable-runtime']);
  });

  it('does not run disable cleanup when XPI is enabled or unrelated settings change', async () => {
    const disable = vi.fn(async () => undefined);
    const deps = makeDeps({ disableCrossPrincipalInterruptionOnAllDaemons: disable });
    expect((await applySettingsWrite({ crossPrincipalInterruption: true }, deps)).ok).toBe(true);
    expect((await applySettingsWrite({ publicReadOnly: true }, deps)).ok).toBe(true);
    expect(disable).not.toHaveBeenCalled();
  });

  it('does not claim success when runtime XPI cleanup fails after persistence', async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      mergeDashboardConfig: vi.fn((patch) => {
        calls.push(`persist:${String(patch.crossPrincipalInterruption)}`);
        return patch;
      }),
      disableCrossPrincipalInterruptionOnAllDaemons: vi.fn(async () => {
        calls.push('disable-runtime');
        throw new Error('daemon cleanup incomplete');
      }),
    });
    await expect(applySettingsWrite({ crossPrincipalInterruption: false }, deps))
      .rejects.toThrow('daemon cleanup incomplete');
    expect(calls).toEqual(['persist:false', 'disable-runtime']);
  });

  it('rejects malformed model-nudge settings without writing', async () => {
    const deps = makeDeps();
    const result = await applySettingsWrite({ hideCodexRateLimitModelNudge: 'false' }, deps);
    expect(result).toMatchObject({ ok: false, error: 'invalid_hideCodexRateLimitModelNudge' });
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('ignores the retired herdrTraexPlugin payload key while applying sibling fields', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      chatBotDiscovery: false,
      herdrTraexPlugin: { enabled: true, source: ' owner/repo ', ref: 'sha' },
    }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({
      chatBotDiscovery: false,
    });
    expect(JSON.stringify(deps.mergeDashboardConfig.mock.calls[0]?.[0])).not.toContain('herdrTraexPlugin');
  });

  it('writes both dashboard fields in a single patch', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ publicReadOnly: true, openTerminalInFeishu: false }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledWith({
      publicReadOnly: true,
      openTerminalInFeishu: false,
    });
  });

  it('writes maintenance autoUpdate with time when not on local-dev', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      maintenance: { autoUpdate: { enabled: true, time: '04:00' } },
    }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeMaintenanceConfig).toHaveBeenCalledWith({
      autoUpdate: { enabled: true, time: '04:00' },
    });
  });

  // Regression guard: the inline PUT /api/settings handler on master supported a
  // `whiteboard.enabled` toggle. When that handler was extracted into
  // applySettingsWrite, the field MUST be preserved or the master feature
  // silently regresses on merge (no test previously covered it).
  it('writes whiteboard.enabled toggle via mergeGlobalConfig', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ whiteboard: { enabled: true } }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ whiteboard: { enabled: true } });
  });

  // 远程访问开关：关闭必须原样落 false（默认判据下显式 false 是唯一关闭手段），
  // 重新打开落 true；非布尔值拒绝且不写盘。
  it('persists remoteAccess false/true exactly as the toggle sends them', async () => {
    const off = makeDeps();
    const rOff = await applySettingsWrite({ remoteAccess: false }, off);
    expect(rOff.ok).toBe(true);
    expect(off.mergeGlobalConfig).toHaveBeenCalledWith({ remoteAccess: false });

    const on = makeDeps();
    const rOn = await applySettingsWrite({ remoteAccess: true }, on);
    expect(rOn.ok).toBe(true);
    expect(on.mergeGlobalConfig).toHaveBeenCalledWith({ remoteAccess: true });
  });

  it('rejects a non-boolean remoteAccess without writing', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ remoteAccess: 'on' }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_remoteAccess' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('writes workflow.enabled toggle via the locked block helper, preserving sibling keys', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ workflow: { enabled: true, futureFlag: 1 } as any })),
    });
    const r = await applySettingsWrite({ workflow: { enabled: false } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'workflow')).toEqual({ enabled: false, futureFlag: 1 });
  });

  it('rejects a non-object workflow patch', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ workflow: 'off' }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_workflow' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects a non-boolean workflow.enabled', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ workflow: { enabled: 'yes' } }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_workflow_enabled' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('writes multiTopic.enabled toggle while preserving sibling keys', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ multiTopic: { enabled: true, futureFlag: 1 } as any })),
    });
    const r = await applySettingsWrite({ multiTopic: { enabled: false } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'multiTopic')).toEqual({ enabled: false, futureFlag: 1 });
  });

  it('writes the nested taskTreeCard switch while preserving enabled and other siblings', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ multiTopic: { enabled: true, futureFlag: 1 } as any })),
    });
    const r = await applySettingsWrite({ multiTopic: { enabled: true, taskTreeCard: true } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'multiTopic')).toEqual({
      enabled: true, futureFlag: 1, taskTreeCard: true,
    });
  });

  it('rejects a non-boolean nested taskTreeCard', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ multiTopic: { enabled: true } })),
    });
    expect(await applySettingsWrite({ multiTopic: { enabled: true, taskTreeCard: 'yes' } }, deps))
      .toEqual({ ok: false, error: 'invalid_multiTopic_taskTreeCard' });
  });

  it('rejects invalid multiTopic patches', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ multiTopic: 'off' }, deps))
      .toEqual({ ok: false, error: 'invalid_multiTopic' });
    expect(await applySettingsWrite({ multiTopic: { enabled: 'no' } }, deps))
      .toEqual({ ok: false, error: 'invalid_multiTopic_enabled' });
  });

  it('sends taskRouting.enabled as an atomic patch rather than a stale whole-block snapshot', async () => {
    const current = {
      enabled: true,
      policy: '优先低成本且空闲的 Bot',
      matcher: { mode: 'bot' as const, botAppId: 'cli_judge', timeoutMs: 5_000 },
    };
    const deps = makeDeps({ readGlobalConfig: vi.fn(() => ({ taskRouting: current })) });
    const r = await applySettingsWrite({ taskRouting: { enabled: false } }, deps);
    expect(r.ok).toBe(true);
    expect(deps.patchGlobalTaskRoutingConfig).toHaveBeenCalledWith({ enabled: false });
    expect(deps.writeGlobalTaskRoutingConfig).not.toHaveBeenCalled();
  });

  it('clears taskRouting only on an explicit null and rejects invalid matcher patches', async () => {
    const deps = makeDeps();
    expect((await applySettingsWrite({ taskRouting: null }, deps)).ok).toBe(true);
    expect(deps.writeGlobalTaskRoutingConfig).toHaveBeenCalledWith(null);

    const invalid = await applySettingsWrite({ taskRouting: { matcher: { mode: 'http' } } }, deps);
    expect(invalid).toMatchObject({ ok: false, error: expect.stringContaining('invalid_taskRouting') });
  });

  it('rejects an empty taskRouting object instead of clearing saved configuration', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ taskRouting: {} }, deps)).toEqual({ ok: false, error: 'invalid_taskRouting' });
    expect(deps.writeGlobalTaskRoutingConfig).not.toHaveBeenCalled();
    expect(deps.patchGlobalTaskRoutingConfig).not.toHaveBeenCalled();
  });

  it('writes vcMeetingAgent.enabled toggle via the locked block helper', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ vcMeetingAgent: { enabled: false } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'vcMeetingAgent')).toEqual({ enabled: false });
  });

  // 全局「会议事件接收 Bot」pin 已退役：daemon 侧每个 VC-active 的 bot 各自处理收到
  // 的会议事件，没人再读 listenerBotAppId。写路径必须把历史残留擦掉，别在配置里留一
  // 个谁都不读、看着却像还生效的字段。
  it('erases a stale vcMeetingAgent.listenerBotAppId on the next write', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ vcMeetingAgent: { enabled: true, listenerBotAppId: 'cli_old' } })),
    });
    const r = await applySettingsWrite({ vcMeetingAgent: { enabled: true } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'vcMeetingAgent')).toEqual({ enabled: true });
  });

  it('never resurrects the retired listener pin from a client-supplied patch', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ vcMeetingAgent: { enabled: true } })),
    });
    // 老前端（或手搓 POST）还在提交这个字段时，也不能把 pin 写回去。
    const r = await applySettingsWrite(
      { vcMeetingAgent: { enabled: true, listenerBotAppId: 'cli_listener' } as any },
      deps,
    );
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'vcMeetingAgent')).toEqual({ enabled: true });
  });

  it('merges a partial codexNotifier patch without revalidating an unchanged target', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        codexNotifier: {
          enabled: false,
          targetBotAppId: 'cli_notify',
          notifyWhen: 'locked_only',
        },
      })),
    });

    const r = await applySettingsWrite({ codexNotifier: { notifyWhen: 'always' } }, deps);

    expect(r.ok).toBe(true);
    expect(deps.validateCodexNotifierTargetBotAppId).not.toHaveBeenCalled();
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(composedLockedBlock(deps, 'codexNotifier')).toEqual({
      enabled: false,
      targetBotAppId: 'cli_notify',
      notifyWhen: 'always',
    });
  });

  it('can disable codexNotifier while the persisted target daemon is offline', async () => {
    const validate = vi.fn(async () => ({
      ok: false as const,
      error: 'codexNotifier_target_daemon_offline',
    }));
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        codexNotifier: {
          enabled: true,
          targetBotAppId: 'cli_notify',
          notifyWhen: 'locked_only',
        },
      })),
      validateCodexNotifierTargetBotAppId: validate,
    });

    const r = await applySettingsWrite({ codexNotifier: { enabled: false } }, deps);

    expect(r.ok).toBe(true);
    expect(validate).not.toHaveBeenCalled();
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(composedLockedBlock(deps, 'codexNotifier')).toEqual({
      enabled: false,
      targetBotAppId: 'cli_notify',
      notifyWhen: 'locked_only',
    });
  });

  it('saves an offline target while notifications remain disabled', async () => {
    const validate = vi.fn(async (
      _appId: string,
      options?: { requireReady?: boolean },
    ) => options?.requireReady
      ? { ok: false as const, error: 'codexNotifier_target_daemon_offline' }
      : { ok: true as const });
    const deps = makeDeps({
      validateCodexNotifierTargetBotAppId: validate,
    });

    const r = await applySettingsWrite({
      codexNotifier: {
        targetBotAppId: 'cli_notify',
      },
    }, deps);

    expect(r.ok).toBe(true);
    expect(validate).toHaveBeenCalledWith('cli_notify', { requireReady: false });
    expect(composedLockedBlock(deps, 'codexNotifier')).toEqual({
      targetBotAppId: 'cli_notify',
    });
  });

  it('validates the target and installs the Hook before enabling codexNotifier', async () => {
    const deps = makeDeps();

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: ' cli_notify ',
        notifyWhen: 'locked_only',
      },
    }, deps);

    expect(r.ok).toBe(true);
    expect(deps.validateCodexNotifierTargetBotAppId).toHaveBeenCalledWith(
      'cli_notify',
      { requireReady: true },
    );
    expect(deps.installCodexNotifierHook).toHaveBeenCalledOnce();
    expect(vi.mocked(deps.validateCodexNotifierTargetBotAppId!).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.installCodexNotifierHook!).mock.invocationCallOrder[0]);
    expect(deps.updateGlobalConfigBlock).toHaveBeenCalledOnce();
    expect(composedLockedBlock(deps, 'codexNotifier')).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
      notifyWhen: 'locked_only',
    });
  });
});

describe('applySettingsWrite — validation errors', () => {
  it('rejects invalid groupNamePrefix payloads without writing', async () => {
    for (const groupNamePrefix of [
      42,
      '   ',
      'AI\n讨论·',
      'AI\u0080讨论·',
      'AI\u0085讨论·',
      'AI\u009f讨论·',
      'x'.repeat(GROUP_NAME_PREFIX_MAX_LENGTH + 1),
    ]) {
      const deps = makeDeps();
      const r = await applySettingsWrite({ groupNamePrefix }, deps);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('expected failure');
      expect(r.error).toBe('invalid_groupNamePrefix');
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    }
  });

  it('rejects a worktreeRoot that is not an existing absolute directory without writing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-worktree-root-'));
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, '');
    try {
      for (const worktreeRoot of [42, null, 'relative/dir', '~other/wts', join(dir, 'missing'), file]) {
        const deps = makeDeps();
        const r = await applySettingsWrite({ worktreeRoot }, deps);
        expect(r.ok).toBe(false);
        if (r.ok) throw new Error('expected failure');
        expect(r.error).toBe('invalid_worktreeRoot');
        expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a worktreeRoot directory that is not writable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-worktree-root-'));
    vi.mocked(accessSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    try {
      const deps = makeDeps();
      const r = await applySettingsWrite({ worktreeRoot: dir }, deps);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('expected failure');
      expect(r.error).toBe('invalid_worktreeRoot');
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid sessionTmpRoot values, BOTMUX_HOME boundaries and symlink aliases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-session-tmp-root-invalid-'));
    const botmuxHome = join(homedir(), '.botmux');
    const linked = join(dir, 'linked-botmux-home');
    const file = join(dir, 'not-a-dir');
    const nonempty = join(dir, 'ordinary-nonempty');
    const shared = join(dir, 'shared-root');
    mkdirSync(botmuxHome, { recursive: true });
    mkdirSync(nonempty, { recursive: true, mode: 0o700 });
    writeFileSync(join(nonempty, 'unrelated'), 'keep');
    mkdirSync(shared, { recursive: true, mode: 0o755 });
    symlinkSync(botmuxHome, linked, 'junction');
    writeFileSync(file, '');
    const configuredData = process.env.SESSION_DATA_DIR;
    const configuredHome = configuredData ? resolve(configuredData, '..') : botmuxHome;
    try {
      for (const sessionTmpRoot of [
        42, null, 'relative/dir', '~other/tmp', resolve('/'), join(dir, 'missing'), file,
        nonempty, shared,
        botmuxHome, join(botmuxHome, 'scratch'), linked, join(linked, 'scratch'),
        configuredHome, join(configuredHome, 'scratch'),
      ]) {
        const deps = makeDeps();
        const r = await applySettingsWrite({ sessionTmpRoot }, deps);
        expect(r.ok, String(sessionTmpRoot)).toBe(false);
        if (!r.ok) expect(r.error).toBe('invalid_sessionTmpRoot');
        expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an unwritable sessionTmpRoot and invalid idle thresholds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-session-tmp-root-unwritable-'));
    vi.mocked(accessSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    try {
      const deps = makeDeps();
      const r = await applySettingsWrite({ sessionTmpRoot: dir }, deps);
      expect(r).toEqual({ ok: false, error: 'invalid_sessionTmpRoot' });
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
      for (const sessionTmpIdleMaxDays of [-1, 1.5, Number.POSITIVE_INFINITY, '7', null]) {
        const invalid = await applySettingsWrite({ sessionTmpIdleMaxDays }, makeDeps());
        expect(invalid).toEqual({ ok: false, error: 'invalid_sessionTmpIdleMaxDays' });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not persist a valid sessionTmpRoot when a later field is invalid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-session-tmp-root-atomic-'));
    try {
      const deps = makeDeps();
      const r = await applySettingsWrite({ sessionTmpRoot: dir, repoPickerMode: 'invalid' }, deps);
      expect(r).toEqual({ ok: false, error: 'invalid_repoPickerMode' });
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not persist a valid prefix when another dashboard field is invalid', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ groupNamePrefix: 'AI讨论·', publicReadOnly: 'yes' }, deps);
    expect(r.ok).toBe(false);
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('does not persist a valid prefix when a later global field is invalid', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ groupNamePrefix: '[AI] ', repoPickerMode: 'invalid' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toBe('invalid_repoPickerMode');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects non-boolean publicReadOnly → invalid_publicReadOnly', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ publicReadOnly: 'yes' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_publicReadOnly');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('rejects non-boolean chatBotDiscovery → invalid_chatBotDiscovery', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ chatBotDiscovery: 'no' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toBe('invalid_chatBotDiscovery');
  });

  it('rejects non-boolean cardBrandLabel → invalid_cardBrandLabel (no merge)', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ cardBrandLabel: 'off' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toBe('invalid_cardBrandLabel');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('rejects non-boolean noVisibleOutputHint → invalid_noVisibleOutputHint', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ noVisibleOutputHint: 'yes' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toBe('invalid_noVisibleOutputHint');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it.each(['true', 1, null])('rejects invalid autoUpgradeCodexSessions=%s without writing settings', async (value) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ autoUpgradeCodexSessions: value }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_autoUpgradeCodexSessions' });
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it.each(['true', 1, null])('rejects invalid reapOrphanTmuxServers=%s without writing settings', async (value) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ reapOrphanTmuxServers: value }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_reapOrphanTmuxServers' });
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it.each(['true', 1, null])('rejects invalid recallSessionAction=%s without writing settings', async (value) => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ recallSessionAction: value }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_recallSessionAction' });
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('rejects non-boolean bypassCodexHookTrust → invalid_bypassCodexHookTrust', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ bypassCodexHookTrust: 'no' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toBe('invalid_bypassCodexHookTrust');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('treats the retired herdrTraexPlugin key as an unknown patch field', async () => {
    const deps = makeDeps();
    // The field was removed entirely: even a malformed legacy payload no
    // longer validates as herdrTraexPlugin; with no recognized field the
    // write is an empty patch and nothing is persisted.
    const r = await applySettingsWrite({ herdrTraexPlugin: 'on' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toBe('empty_patch');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('rejects non-boolean openTerminalInFeishu → invalid_openTerminalInFeishu', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ openTerminalInFeishu: 1 }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_openTerminalInFeishu');
  });

  it('rejects non-boolean enableLocalCliOpen → invalid_enableLocalCliOpen', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ enableLocalCliOpen: 'yes' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_enableLocalCliOpen');
  });

  it('rejects invalid localCliOpenMode enum → invalid_localCliOpenMode', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ localCliOpenMode: 'tmux' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_localCliOpenMode');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('rejects non-object whiteboard → invalid_whiteboard', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ whiteboard: 'on' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_whiteboard');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects non-object vcMeetingAgent → invalid_vcMeetingAgent', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ vcMeetingAgent: 'off' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_vcMeetingAgent');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects non-boolean vcMeetingAgent.enabled → invalid_vcMeetingAgent_enabled', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ vcMeetingAgent: { enabled: 'no' } }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_vcMeetingAgent_enabled');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  // listenerBotAppId 退役后不再是可写字段：只带它的 patch 等于什么都没改，必须被
  // 当作空 patch 拒绝，而不是靠它触发一次全局写。
  it('rejects a vcMeetingAgent patch that carries only the retired listener pin', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ vcMeetingAgent: { listenerBotAppId: 'cli_listener' } as any }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_vcMeetingAgent_enabled');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('requires an explicit target before enabling codexNotifier', async () => {
    const deps = makeDeps();

    const r = await applySettingsWrite({ codexNotifier: { enabled: true } }, deps);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('codexNotifier_target_required');
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects an unknown codexNotifier target before installing the Hook', async () => {
    const deps = makeDeps({
      validateCodexNotifierTargetBotAppId: vi.fn(async () => ({
        ok: false as const,
        error: 'codexNotifier_target_unknown',
      })),
    });

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_missing',
        notifyWhen: 'always',
      },
    }, deps);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('codexNotifier_target_unknown');
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects a target without an administrator before installing the Hook', async () => {
    const deps = makeDeps({
      validateCodexNotifierTargetBotAppId: vi.fn(async () => ({
        ok: false as const,
        error: 'codexNotifier_target_owner_missing',
      })),
    });

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_without_owner',
        notifyWhen: 'always',
      },
    }, deps);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('codexNotifier_target_owner_missing');
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects locked_only on a platform without reliable lock detection', async () => {
    const deps = makeDeps({
      isCodexNotifierPlatformSupported: vi.fn(() => false),
    });

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_notify',
        notifyWhen: 'locked_only',
      },
    }, deps);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('codexNotifier_platform_unsupported');
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('allows always notifications on a platform without lock detection', async () => {
    const deps = makeDeps({
      isCodexNotifierPlatformSupported: vi.fn(() => false),
    });

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_notify',
        notifyWhen: 'always',
      },
    }, deps);

    expect(r.ok).toBe(true);
    expect(deps.installCodexNotifierHook).toHaveBeenCalledOnce();
    expect(composedLockedBlock(deps, 'codexNotifier')).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
      notifyWhen: 'always',
    });
  });

  it('does not persist codexNotifier when Hook installation fails', async () => {
    const deps = makeDeps({
      installCodexNotifierHook: vi.fn(() => {
        throw new Error('write failed');
      }),
    });

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_notify',
        notifyWhen: 'always',
      },
    }, deps);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('codexNotifier_hook_install_failed');
    expect(deps.updateGlobalConfigBlock).toHaveBeenCalledOnce();
    expect(deps.readGlobalConfig().codexNotifier).toBeUndefined();
  });

  it('rejects mixed notifier writes before any partial persistence', async () => {
    const deps = makeDeps();

    const r = await applySettingsWrite({
      codexNotifier: {
        enabled: true,
        targetBotAppId: 'cli_notify',
        notifyWhen: 'always',
      },
      repoPickerMode: 'invalid',
    }, deps);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('codexNotifier_mixed_patch_unsupported');
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });

  it('rejects mixed async-gated settings blocks before any persistence', async () => {
    const cases: Array<{ body: unknown; error: string }> = [
      {
        body: { hostOverloadAlert: { enabled: false }, repoPickerMode: 'repos' },
        error: 'hostOverloadAlert_mixed_patch_unsupported',
      },
      {
        body: { personalSubstitute: { enabled: false }, sessionTitleMode: 'task' },
        error: 'personalSubstitute_mixed_patch_unsupported',
      },
      {
        body: { hostOverloadAlert: { enabled: false }, personalSubstitute: { enabled: false } },
        error: 'hostOverloadAlert_mixed_patch_unsupported',
      },
    ];
    for (const { body, error } of cases) {
      const deps = makeDeps();
      expect(await applySettingsWrite(body, deps)).toEqual({ ok: false, error });
      expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
      expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
    }
  });

  it('rejects non-boolean whiteboard.enabled → invalid_whiteboard_enabled', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ whiteboard: { enabled: 'yes' } }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_whiteboard_enabled');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('refuses enabling autoUpdate on a local-dev install → local_dev_no_autoupdate', async () => {
    const deps = makeDeps({ isLocalDevInstall: vi.fn(() => true) });
    const r = await applySettingsWrite({
      maintenance: { autoUpdate: { enabled: true } },
    }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('local_dev_no_autoupdate');
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
  });

  it('refuses enabling autoUpdate for an unsupported global install', async () => {
    const deps = makeDeps({ isAutoUpdateSupportedInstall: vi.fn(() => false) });
    const r = await applySettingsWrite({
      maintenance: { autoUpdate: { enabled: true } },
    }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('unsupported_install_no_autoupdate');
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
  });

  it('refuses enabling autoRestart when autoUpdate is not on → autoupdate_required', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ maintenance: { autoUpdate: { enabled: false } } })),
    });
    const r = await applySettingsWrite({
      maintenance: { autoRestart: { enabled: true } },
    }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('autoupdate_required');
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
  });

  it('accepts autoRestart=true when autoUpdate is being enabled in the same patch', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      maintenance: { autoUpdate: { enabled: true }, autoRestart: { enabled: true } },
    }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeMaintenanceConfig).toHaveBeenCalledWith({
      autoUpdate: { enabled: true },
      autoRestart: { enabled: true },
    });
  });

  it('accepts autoRestart=true when autoUpdate is already on in stored config', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ maintenance: { autoUpdate: { enabled: true } } })),
    });
    const r = await applySettingsWrite({
      maintenance: { autoRestart: { enabled: true } },
    }, deps);
    expect(r.ok).toBe(true);
  });

  it('returns parseMaintenancePatch error verbatim (e.g. invalid_time)', async () => {
    const deps = makeDeps({
      parseMaintenancePatch: vi.fn(() => ({ ok: false, error: 'invalid_time' })),
    });
    const r = await applySettingsWrite({ maintenance: { autoUpdate: { time: 'noon' } } }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_time');
  });

  it('returns empty_patch when neither dashboard nor maintenance fields appear', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('empty_patch');
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
  });

  it('treats non-object input as empty (returns empty_patch)', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite(null, deps)).toEqual({ ok: false, error: 'empty_patch' });
    expect(await applySettingsWrite(undefined, deps)).toEqual({ ok: false, error: 'empty_patch' });
    expect(await applySettingsWrite('string', deps)).toEqual({ ok: false, error: 'empty_patch' });
    expect(await applySettingsWrite([1, 2], deps)).toEqual({ ok: false, error: 'empty_patch' });
  });
});

describe('applySettingsWrite — scheduleTimeZone', () => {
  it('persists a valid IANA zone via mergeGlobalConfig', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleTimeZone: 'Asia/Shanghai' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ scheduleTimeZone: 'Asia/Shanghai' });
  });

  it('trims surrounding whitespace before persisting', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleTimeZone: '  America/New_York  ' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ scheduleTimeZone: 'America/New_York' });
  });

  it('rejects an invalid zone → invalid_scheduleTimeZone (no write)', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleTimeZone: 'Mars/Phobos' }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_scheduleTimeZone');
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects a non-string zone → invalid_scheduleTimeZone', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleTimeZone: 42 }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.error).toBe('invalid_scheduleTimeZone');
  });

  it("clears the override on '' → mergeGlobalConfig({ scheduleTimeZone: null })", async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleTimeZone: '' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ scheduleTimeZone: null });
  });

  it('clears the override on null → mergeGlobalConfig({ scheduleTimeZone: null })', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleTimeZone: null }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ scheduleTimeZone: null });
  });
});

// oauthRedirectBase 是 OAuth 零粘贴授权的输入：授权链接回跳 `<base>/oauth/callback`，
// 而 dashboard 的接收器是 pathname 精确匹配。所以只收 http(s) 的 origin，路径 / query /
// fragment / 凭证一律拒——用户填错要在保存这一刻就知道，而不是等飞书跳回来才发现。
describe('applySettingsWrite — oauthRedirectBase', () => {
  it('persists a valid https origin', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: 'https://botmux.example.com' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: 'https://botmux.example.com' });
  });

  it('accepts plain http with an explicit port (LAN / 自建反代场景)', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: 'http://10.1.2.3:7891' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: 'http://10.1.2.3:7891' });
  });

  it('strips trailing slashes and surrounding whitespace', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: '  https://botmux.example.com///  ' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: 'https://botmux.example.com' });
  });

  it('normalizes scheme case and the default port away', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: 'HTTPS://Botmux.Example.COM:443' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: 'https://botmux.example.com' });
  });

  it("clears the setting on '' → mergeGlobalConfig({ oauthRedirectBase: null })", async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: '' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: null });
  });

  it('clears the setting on a whitespace-only string', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: '   ' }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: null });
  });

  it('clears the setting on null', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ oauthRedirectBase: null }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ oauthRedirectBase: null });
  });

  for (const [label, value] of [
    ['a bare host without a scheme', 'botmux.example.com'],
    ['a non-http(s) scheme', 'ftp://botmux.example.com'],
    ['a path prefix (dashboard matches /oauth/callback exactly)', 'https://botmux.example.com/botmux'],
    ['a query string', 'https://botmux.example.com?token=x'],
    ['a fragment', 'https://botmux.example.com#x'],
    ['embedded credentials', 'https://user:pw@botmux.example.com'],
    ['a scheme with no host', 'http://'],
    ['a non-string value', 42],
  ] as Array<[string, unknown]>) {
    it(`rejects ${label} → invalid_oauthRedirectBase (no write)`, async () => {
      const deps = makeDeps();
      const r = await applySettingsWrite({ oauthRedirectBase: value }, deps);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('unreachable');
      expect(r.error).toBe('invalid_oauthRedirectBase');
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    });
  }
});

describe('applySettingsWrite — larkOpenApiBaseUrls', () => {
  it('writes and clears brand-scoped origins through the locked writer', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ larkOpenApiBaseUrls: { feishu: 'https://open-api.example.com/' } }, deps)).toMatchObject({ ok: true });
    expect(deps.writeGlobalLarkOpenApiBaseUrls).toHaveBeenCalledWith({ feishu: 'https://open-api.example.com/' });
    expect(await applySettingsWrite({ larkOpenApiBaseUrls: { lark: '' } }, deps)).toMatchObject({ ok: true });
    expect(deps.writeGlobalLarkOpenApiBaseUrls).toHaveBeenLastCalledWith({ lark: '' });
  });

  it.each(['feishu', 'lark'] as const)('rejects an invalid %s origin without writing', async brand => {
    const write = vi.fn((patch: { feishu?: unknown; lark?: unknown }) => {
      try { normalizeOpenApiBaseUrl(patch[brand]); }
      catch { throw new Error(`invalid_larkOpenApiBaseUrls_${brand}`); }
      return {};
    });
    const deps = makeDeps({ writeGlobalLarkOpenApiBaseUrls: write });
    const result = await applySettingsWrite({ larkOpenApiBaseUrls: { [brand]: 'https://open-api.example.com/path' } }, deps);
    expect(result).toEqual({ ok: false, error: `invalid_larkOpenApiBaseUrls_${brand}` });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects a non-object settings block', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ larkOpenApiBaseUrls: 'https://open-api.example.com' }, deps))
      .toEqual({ ok: false, error: 'invalid_larkOpenApiBaseUrls' });
    expect(deps.writeGlobalLarkOpenApiBaseUrls).not.toHaveBeenCalled();
  });
});

// httpProxy 是二进制自更新从 GitHub Releases 下载时的出站代理（release-download 用它建
// CONNECT 隧道，且总是以明文 HTTP 连代理）。只收 http://[user:pass@]host[:port]，凭证允许，
// https:// / 路径 / query 拒。
describe('applySettingsWrite — httpProxy', () => {
  for (const [label, value, stored] of [
    ['a plain http proxy', 'http://127.0.0.1:7890', 'http://127.0.0.1:7890'],
    ['a bracketed IPv6 proxy', 'http://[2001:db8::1]:3128', 'http://[2001:db8::1]:3128'],
    ['a bracketed IPv6 proxy with credentials', 'http://user:p%40ss@[::1]:3128/', 'http://user:p%40ss@[::1]:3128'],
    ['embedded credentials', 'http://user:p%40ss@proxy.example.com:8080', 'http://user:p%40ss@proxy.example.com:8080'],
    ['surrounding whitespace and trailing slashes', '  http://127.0.0.1:7890//  ', 'http://127.0.0.1:7890'],
  ] as Array<[string, string, string]>) {
    it(`persists ${label}`, async () => {
      const deps = makeDeps();
      const r = await applySettingsWrite({ httpProxy: value }, deps);
      expect(r.ok).toBe(true);
      expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ httpProxy: stored });
    });
  }

  for (const value of ['', '   ', null]) {
    it(`clears the setting on ${JSON.stringify(value)}`, async () => {
      const deps = makeDeps();
      const r = await applySettingsWrite({ httpProxy: value }, deps);
      expect(r.ok).toBe(true);
      expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ httpProxy: null });
    });
  }

  for (const [label, value] of [
    ['a bare host without a scheme', '127.0.0.1:7890'],
    ['a socks scheme (release-download only tunnels over HTTP CONNECT)', 'socks5://127.0.0.1:1080'],
    ['an https:// proxy (the CONNECT tunnel dials the proxy over plain HTTP)', 'https://proxy.example.com:8443'],
    ['a path', 'http://127.0.0.1:7890/proxy'],
    ['a query string', 'http://127.0.0.1:7890?x=1'],
    ['a scheme with no host', 'http://'],
    ['a non-string value', 7890],
  ] as Array<[string, unknown]>) {
    it(`rejects ${label} → invalid_httpProxy (no write)`, async () => {
      const deps = makeDeps();
      const r = await applySettingsWrite({ httpProxy: value }, deps);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('unreachable');
      expect(r.error).toBe('invalid_httpProxy');
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    });
  }
});

describe('applySettingsWrite — IO surface', () => {
  it('does not touch maintenance merge when only dashboard fields are present', async () => {
    const deps = makeDeps();
    await applySettingsWrite({ publicReadOnly: true }, deps);
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
  });

  it('calls both merges when both segments are present', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      publicReadOnly: true,
      maintenance: { autoUpdate: { enabled: true, time: '05:00' } },
    }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeDashboardConfig).toHaveBeenCalledOnce();
    expect(deps.mergeMaintenanceConfig).toHaveBeenCalledOnce();
  });

  it('never writes to disk when validation fails (every error path early-returns)', async () => {
    const deps = makeDeps();
    await applySettingsWrite({ publicReadOnly: 'no' }, deps);
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
    expect(deps.mergeMaintenanceConfig).not.toHaveBeenCalled();
    expect(deps.resolveDashboardSettings).not.toHaveBeenCalled();
  });

  it('isolates from real ~/.botmux — deps are mock and never reach the file system', async () => {
    // This test exists to encode the invariant that the helper is pure w.r.t.
    // its deps. No I/O assertions can fully prove it, but the lack of any
    // `fs`/`path` imports in the SUT plus mock deps achieves the contract.
    const deps = makeDeps();
    await applySettingsWrite({ publicReadOnly: true }, deps);
    expect(deps.readGlobalConfig).not.toHaveBeenCalled(); // only called for autoUpdate cross-check
  });
});

describe('applySettingsWrite — scheduleBotGrants', () => {
  const grant = { id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_a', 'cli_b'],
    chatIds: ['oc_team'], controllerUnionId: 'on_admin' };

  it('writes the switches and the whole grant list through the bot-grant writer', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleBotGrants: {
      createEnabled: true, selfManageEnabled: false, childOneShotEnabled: true,
      grants: [grant], baseGrants: [] } }, deps);
    expect(r.ok).toBe(true);
    expect(deps.writeScheduleBotGrantConfig).toHaveBeenCalledWith({
      createEnabled: true, selfManageEnabled: false, childOneShotEnabled: true,
      botGrants: [grant] });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('clears the list with an empty array', async () => {
    const deps = makeDeps();
    expect((await applySettingsWrite({ scheduleBotGrants: { grants: [], baseGrants: [] } }, deps)).ok).toBe(true);
    expect(deps.writeScheduleBotGrantConfig).toHaveBeenCalledWith({ botGrants: [] });
  });

  it.each([
    [{ createEnabled: 'yes' }, 'invalid_scheduleBotGrants_createEnabled'],
    [{ selfManageEnabled: 1 }, 'invalid_scheduleBotGrants_selfManageEnabled'],
    [{ childOneShotEnabled: 'yes' }, 'invalid_scheduleBotGrants_childOneShotEnabled'],
    [{}, 'invalid_scheduleBotGrants'],
    [{ grants: 'team' }, 'invalid_scheduleBotGrants_grant'],
    // An app-scoped open_id is never a cross-app controller identity.
    [{ grants: [{ ...grant, controllerUnionId: 'ou_admin' }] }, 'invalid_scheduleBotGrants_grant'],
    [{ grants: [grant, { ...grant, sourceAppId: 'cli_other' }] }, 'scheduleBotGrants_duplicate_id'],
    // Shares source, chat and target cli_b with `team`: matching would be ambiguous.
    [{ grants: [grant, { ...grant, id: 'other', targetAppIds: ['cli_b', 'cli_c'] }] }, 'scheduleBotGrants_overlap'],
  ])('refuses %j without writing anything', async (scheduleBotGrants, error) => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ scheduleBotGrants }, deps)).toEqual({ ok: false, error });
    expect(deps.writeScheduleBotGrantConfig).not.toHaveBeenCalled();
  });

  it('accepts grants that share a source but differ in chat or target', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleBotGrants: { baseGrants: [], grants: [grant,
      { ...grant, id: 'other-chat', chatIds: ['oc_other'] },
      { ...grant, id: 'other-target', targetAppIds: ['cli_c'] }] } }, deps);
    expect(r.ok).toBe(true);
  });

  // A page that loaded before another tab (or a hand edit) revoked a grant
  // must not write that grant back with its stale copy of the list.
  it('refuses a list edited from a copy that is no longer what is on disk', async () => {
    const other = { ...grant, id: 'other', chatIds: ['oc_other'] };
    const deps = makeDeps({ readGlobalConfig: vi.fn(() => ({ scheduleDelegation: { botGrants: [grant] } })) });
    for (const baseGrants of [[grant, other], [], undefined, ['team']]) {
      expect(await applySettingsWrite({ scheduleBotGrants: { grants: [grant, other], baseGrants } }, deps))
        .toEqual({ ok: false, error: 'scheduleBotGrants_stale' });
    }
    expect(deps.writeScheduleBotGrantConfig).not.toHaveBeenCalled();
    // The same edit made on the current list goes through; the switches need no base.
    expect((await applySettingsWrite({ scheduleBotGrants: { grants: [grant, other], baseGrants: [grant] } }, deps)).ok).toBe(true);
    expect((await applySettingsWrite({ scheduleBotGrants: { createEnabled: false } }, deps)).ok).toBe(true);
  });

  it('does not write the grants when another field of the same request is invalid', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ scheduleBotGrants: { grants: [grant], baseGrants: [] }, repoPickerMode: 'bad' }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_repoPickerMode' });
    expect(deps.writeScheduleBotGrantConfig).not.toHaveBeenCalled();
  });
});

describe('applySettingsWrite — hostOverloadAlert', () => {
  it('validates the target (requireReady) and persists on enable', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      hostOverloadAlert: { enabled: true, targetBotAppId: ' cli_notify ' },
    }, deps);

    expect(r.ok).toBe(true);
    // Trimmed + validated with requireReady=true (must be online to deliver).
    expect(deps.validateHostOverloadAlertTargetBotAppId).toHaveBeenCalledWith('cli_notify', { requireReady: true });
    expect(composedLockedBlock(deps, 'hostOverloadAlert')).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
    });
  });

  it('validates a target-only change with requireReady=false (not enabling yet)', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      hostOverloadAlert: { targetBotAppId: 'cli_notify' },
    }, deps);

    expect(r.ok).toBe(true);
    expect(deps.validateHostOverloadAlertTargetBotAppId).toHaveBeenCalledWith('cli_notify', { requireReady: false });
    expect(composedLockedBlock(deps, 'hostOverloadAlert')).toEqual({ targetBotAppId: 'cli_notify' });
  });

  it('rejects enabling with no target selected', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ hostOverloadAlert: { enabled: true } }, deps);
    expect(r).toEqual({ ok: false, error: 'hostOverloadAlert_target_required' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
  });

  it('surfaces the validator error for an illegal target (apiOnly / unknown / offline)', async () => {
    const validate = vi.fn(async () => ({ ok: false as const, error: 'hostOverloadAlert_target_apiOnly' }));
    const deps = makeDeps({ validateHostOverloadAlertTargetBotAppId: validate });
    const r = await applySettingsWrite({
      hostOverloadAlert: { enabled: true, targetBotAppId: 'cli_api_only' },
    }, deps);
    expect(r).toEqual({ ok: false, error: 'hostOverloadAlert_target_apiOnly' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
  });

  it('rejects a non-boolean enabled', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ hostOverloadAlert: { enabled: 'yes' } } as any, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_hostOverloadAlert_enabled' });
  });

  it('rejects a non-positive enterLoadRatio and out-of-range enterMemUsedFrac', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ hostOverloadAlert: { enterLoadRatio: 0 } }, deps))
      .toEqual({ ok: false, error: 'invalid_hostOverloadAlert_enterLoadRatio' });
    expect(await applySettingsWrite({ hostOverloadAlert: { enterMemUsedFrac: 1.5 } }, deps))
      .toEqual({ ok: false, error: 'invalid_hostOverloadAlert_enterMemUsedFrac' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
  });

  it('accepts the released positive-finite threshold range shared with the daemon resolver', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        hostOverloadAlert: { enabled: true, targetBotAppId: 'cli_notify' },
      })) as any,
    });
    for (const body of [
      { enterLoadRatio: 1e-7 },
      { enterLoadRatio: 10_000_000 },
      { enterMemUsedFrac: 1e-7 },
    ]) {
      const r = await applySettingsWrite({ hostOverloadAlert: body }, deps);
      expect(r.ok).toBe(true);
    }
  });

  it('rejects a non-object / empty patch', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ hostOverloadAlert: null } as any, deps))
      .toEqual({ ok: false, error: 'invalid_hostOverloadAlert' });
    expect(await applySettingsWrite({ hostOverloadAlert: {} }, deps))
      .toEqual({ ok: false, error: 'invalid_hostOverloadAlert' });
  });

  it('merges a threshold-only change onto the persisted config without revalidating an unchanged target', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        hostOverloadAlert: { enabled: true, targetBotAppId: 'cli_notify', enterLoadRatio: 1.5 },
      })) as any,
    });
    const r = await applySettingsWrite({ hostOverloadAlert: { enterLoadRatio: 2.0 } }, deps);
    expect(r.ok).toBe(true);
    // Neither enabling nor changing target → no target revalidation.
    expect(deps.validateHostOverloadAlertTargetBotAppId).not.toHaveBeenCalled();
    // The persisted enabled/target survive; only the threshold changes.
    expect(composedLockedBlock(deps, 'hostOverloadAlert')).toEqual({
      enabled: true,
      targetBotAppId: 'cli_notify',
      enterLoadRatio: 2.0,
    });
  });

  it('can clear the target (null) and disable without requiring a target', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        hostOverloadAlert: { enabled: false, targetBotAppId: 'cli_notify' },
      })) as any,
    });
    const r = await applySettingsWrite({
      hostOverloadAlert: { enabled: false, targetBotAppId: null },
    }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'hostOverloadAlert')).toEqual({ enabled: false });
  });
});

describe('applySettingsWrite — personalSubstitute', () => {
  it('validates a format-only edit without resetting the owner or routes', async () => {
    const original = { enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const,
      inboundTransport: 'plugin' as const, targets: [{ openId: 'ou_owner', unionId: 'on_owner' }] };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    const write = (replyFormat: unknown) => applySettingsWrite({ personalSubstitute: { replyFormat } }, deps);
    for (const invalid of [true, null, '', 'streaming']) {
      expect(await write(invalid)).toMatchObject({ ok: false, error: 'invalid_personalSubstitute_replyFormat' });
    }
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    for (const replyFormat of ['card', 'post', 'legacy']) {
      expect((await write(replyFormat)).ok).toBe(true);
      expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual({ ...original, replyFormat });
    }
  });

  it('silently ignores and strips retired personal-substitute fields during an unrelated edit', async () => {
    const original = {
      enabled: true, enableDm: false, targetBotAppId: 'cli_target', transport: 'platform' as const,
      inboundTransport: 'plugin' as const,
      dutyMode: 'retired', ownerPresencePauseMinutes: 'forever', explicitPrefixBypassesPresencePause: null,
      pauseCommand: 42, resumeCommand: {}, keywords: 'legacy', progressReminderSec: 'soon',
      chatScope: 'all', chats: ['oc_group'], excludedChats: 'retired', alwaysOnChats: 7,
      dmScope: { retired: true }, ownerCommandEnabled: 'false', ownerCommandChats: null,
      ownerCommandPrefixes: ['invalid'], topicGroups: 'retired', topicActiveSessionTrigger: null,
      targets: [{ unionId: 'on_owner', openId: 'ou_owner' }],
    };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    expect((await applySettingsWrite({ personalSubstitute: { customPrompt: 'Updated' } }, deps)).ok).toBe(true);
    const saved = composedLockedBlock(deps, 'personalSubstitute') as Record<string, unknown>;
    expect(saved).toMatchObject({ customPrompt: 'Updated', enableDm: false, targetBotAppId: 'cli_target' });
    for (const key of [
      'dutyMode', 'ownerPresencePauseMinutes', 'explicitPrefixBypassesPresencePause',
      'pauseCommand', 'resumeCommand', 'keywords', 'progressReminderSec',
      'chatScope', 'chats', 'excludedChats', 'alwaysOnChats',
      'dmScope', 'ownerCommandEnabled', 'ownerCommandChats', 'ownerCommandPrefixes',
      'topicGroups', 'topicActiveSessionTrigger',
    ]) expect(saved).not.toHaveProperty(key);
  });

  it('clears DM reply mode when the dashboard selects the legacy default', async () => {
    const original = { enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const,
      inboundTransport: 'plugin' as const, enableDm: true,
      dmReplyMode: 'thread' as const,
      targets: [{ unionId: 'on_owner', openId: 'ou_owner' }] };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    expect((await applySettingsWrite({ personalSubstitute: { dmReplyMode: null } }, deps)).ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual({ ...original, dmReplyMode: undefined });
  });

  it('validates, persists and clears independent inbound selection without losing outbound or DM settings', async () => {
    const original = {
      enabled: true, transport: 'platform' as const, targetBotAppId: 'cli_target', enableDm: true,
      targets: [{ unionId: 'on_owner' }],
    };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    const write = (inboundTransport: unknown) => applySettingsWrite({ personalSubstitute: { inboundTransport } }, deps);
    expect(await write('invalid')).toMatchObject({ ok: false, error: 'invalid_personalSubstitute_inboundTransport' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    for (const inboundTransport of ['plugin', 'auto', 'platform']) {
      expect((await write(inboundTransport)).ok).toBe(true);
      expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual({
        ...original,
        inboundTransport,
        // Explicit plugin ingress disables native group polling and advances
        // its independent generation so an old cursor cannot resume later.
        ...(inboundTransport === 'plugin' ? { nativeGroupEpoch: 1 } : {}),
      });
    }
    const reset = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: { ...original, inboundTransport: 'plugin' } }) });
    expect((await applySettingsWrite({ personalSubstitute: { inboundTransport: null } }, reset)).ok).toBe(true);
    expect(composedLockedBlock(reset, 'personalSubstitute')).toEqual({ ...original, nativeGroupEpoch: 1 });
  });

  it.each(['readonly', 'off'] as const)('ignores a forged runtime-only %s policy during expansion checks', async effectiveGuestToolPolicy => {
    const original = {
      enabled: true, targetBotAppId: 'cli_target', enableDm: false, readOnlyTools: true,
    };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    expect(await applySettingsWrite({ personalSubstitute: {
      readOnlyTools: false, effectiveGuestToolPolicy,
    } }, deps)).toMatchObject({ ok: false, error: 'personalSubstitute_confirm_access_expansion' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();

    expect((await applySettingsWrite({ personalSubstitute: {
      readOnlyTools: false, effectiveGuestToolPolicy, confirmAccessExpansion: true,
    } }, deps)).ok).toBe(true);
    const saved = composedLockedBlock(deps, 'personalSubstitute') as Record<string, unknown>;
    expect(saved).toMatchObject({ readOnlyTools: false });
    expect(saved).not.toHaveProperty('effectiveGuestToolPolicy');
  });

  it('ignores a competing runtime-only off policy in the locked before state', async () => {
    const initial = {
      enabled: true, targetBotAppId: 'cli_target', enableDm: false, readOnlyTools: false,
    };
    let latest: Record<string, unknown> = initial;
    const update = vi.fn((_key: keyof GlobalConfig, apply: (current: unknown) => any) => {
      latest = { ...initial, readOnlyTools: true, effectiveGuestToolPolicy: 'off' };
      return apply(latest);
    });
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ personalSubstitute: initial }) as GlobalConfig),
      updateGlobalConfigBlock: update as SettingsWriteApplierDeps['updateGlobalConfigBlock'],
    });

    expect(await applySettingsWrite({ personalSubstitute: { readOnlyTools: false } }, deps))
      .toEqual({ ok: false, error: 'personalSubstitute_confirm_access_expansion' });
    expect(update).toHaveBeenCalledOnce();
    expect(latest).toMatchObject({ readOnlyTools: true, effectiveGuestToolPolicy: 'off' });
  });

  it('requires fresh consent on enabling unrestricted access and changing its target', async () => {
    for (const current of [{ enabled: true }, { enabled: true, targetBotAppId: 'cli_other', readOnlyTools: false }]) {
      const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: current }) });
      const patch = { enabled: true, targetBotAppId: 'cli_target', readOnlyTools: false };
      expect(await applySettingsWrite({ personalSubstitute: patch }, deps)).toMatchObject({
        ok: false, error: 'personalSubstitute_confirm_access_expansion',
      });
      expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
      expect((await applySettingsWrite({ personalSubstitute: { ...patch, confirmAccessExpansion: true } }, deps)).ok).toBe(true);
      expect(composedLockedBlock(deps, 'personalSubstitute')).not.toHaveProperty('confirmAccessExpansion');
    }
  });

  it('requires fresh consent when enabling DMs widens the audience', async () => {
    const original = { enabled: true, targetBotAppId: 'cli_target', enableDm: false, readOnlyTools: false };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    const patch = { enabled: true, targetBotAppId: 'cli_target', enableDm: true };
    expect(await applySettingsWrite({ personalSubstitute: patch }, deps)).toMatchObject({
      ok: false, error: 'personalSubstitute_confirm_access_expansion',
    });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    expect((await applySettingsWrite({ personalSubstitute: { ...patch, confirmAccessExpansion: true } }, deps)).ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toMatchObject(patch);

    const disabled = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: { ...original, enableDm: false } }) });
    expect((await applySettingsWrite({ personalSubstitute: { ...patch, enableDm: false } }, disabled)).ok).toBe(true);
  });

  it('uses the target Bot effective policy when enabling AI Twin would remove the old read-only floor', async () => {
    const original = {
      enabled: false, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
      readOnlyTools: true, enableDm: false,
    };
    const deps = makeDeps({
      readGlobalConfig: () => ({ personalSubstitute: original }),
      resolveGuestToolPolicy: () => 'off',
    });
    expect(await applySettingsWrite({ personalSubstitute: { enabled: true } }, deps)).toMatchObject({
      ok: false, error: 'personalSubstitute_confirm_access_expansion',
    });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    expect((await applySettingsWrite({ personalSubstitute: { enabled: true, confirmAccessExpansion: true } }, deps)).ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual({ ...original, enabled: true });

    const readonly = makeDeps({
      readGlobalConfig: () => ({ personalSubstitute: original }),
      resolveGuestToolPolicy: () => 'readonly',
    });
    expect((await applySettingsWrite({ personalSubstitute: { enabled: true } }, readonly)).ok).toBe(true);
  });

  it('requires consent for unrestricted target switches', async () => {
    const unrestricted = {
      enabled: true, targetBotAppId: 'cli_a', targets: [{ openId: 'ou_owner' }], readOnlyTools: false,
    };
    const retarget = makeDeps({
      readGlobalConfig: () => ({ personalSubstitute: unrestricted }),
      resolveGuestToolPolicy: () => 'off',
    });
    expect(await applySettingsWrite({ personalSubstitute: { targetBotAppId: 'cli_b' } }, retarget))
      .toMatchObject({ ok: false, error: 'personalSubstitute_confirm_access_expansion' });
    expect(retarget.updateGlobalConfigBlock).not.toHaveBeenCalled();
    expect((await applySettingsWrite({ personalSubstitute: { targetBotAppId: 'cli_b', confirmAccessExpansion: true } }, retarget)).ok).toBe(true);
  });

  it('normalizes the retired restricted switch to readonly and strips it on an unrelated edit', async () => {
    const original = {
      enabled: true, targetBotAppId: 'cli_target', enableDm: false,
      readOnlyTools: false, tieredAccessEnabled: true,
    };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    expect((await applySettingsWrite({ personalSubstitute: { customPrompt: 'Read only' } }, deps)).ok).toBe(true);
    const saved = composedLockedBlock(deps, 'personalSubstitute') as Record<string, unknown>;
    expect(saved).toMatchObject({ readOnlyTools: true, legacyUniqueOwnerRequired: true, customPrompt: 'Read only' });
    expect(saved).not.toHaveProperty('tieredAccessEnabled');
    expect(saved).not.toHaveProperty('confirmAccessExpansion');
  });

  it.each([null, false])('keeps legacy unique-owner authority server-managed when a raw request sends %s', async value => {
    const original = {
      enabled: true, targetBotAppId: 'cli_target', enableDm: false, readOnlyTools: true,
      targets: [{ openId: 'ou_a' }, { openId: 'ou_b' }], legacyUniqueOwnerRequired: true,
    };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    expect((await applySettingsWrite({
      personalSubstitute: { legacyUniqueOwnerRequired: value },
    }, deps)).ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toMatchObject({
      readOnlyTools: true, legacyUniqueOwnerRequired: true,
    });
  });

  it('requires consent when a competing raw tiered block arrives before locked composition', async () => {
    const initial = {
      enabled: true, targetBotAppId: 'cli_target', enableDm: false, readOnlyTools: false,
    };
    let latest: Record<string, unknown> = initial;
    const update = vi.fn((_key: keyof GlobalConfig, apply: (current: unknown) => any) => {
      // The first form read saw unrestricted config. A competing writer installs
      // the retired restricted mode before this request enters the write lock.
      latest = { ...initial, tieredAccessEnabled: true };
      return apply(latest);
    });
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ personalSubstitute: initial }) as GlobalConfig),
      updateGlobalConfigBlock: update as SettingsWriteApplierDeps['updateGlobalConfigBlock'],
    });

    expect(await applySettingsWrite({
      personalSubstitute: { tieredAccessEnabled: false, readOnlyTools: false },
    }, deps)).toEqual({ ok: false, error: 'personalSubstitute_confirm_access_expansion' });
    expect(update).toHaveBeenCalledOnce();
    expect(latest).toMatchObject({ readOnlyTools: false, tieredAccessEnabled: true });
  });

  it('requires an explicit switch to remove the daily restriction and keeps it on unrelated edits', async () => {
    const activeHours = { enabled: true, start: '21:00', end: '10:00' };
    const original = { enabled: false, activeHours };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    for (const bad of [null, { start: '20:00' }]) {
      expect((await applySettingsWrite({ personalSubstitute: { activeHours: bad } }, deps)).ok).toBe(false);
    }
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    expect((await applySettingsWrite({ personalSubstitute: { enableDm: false } }, deps)).ok).toBe(true);
    expect(deps.updateGlobalConfigBlock).toHaveReturnedWith({ ...original, enableDm: false });
    const disabled = { ...activeHours, enabled: false };
    expect((await applySettingsWrite({ personalSubstitute: { activeHours: disabled } }, deps)).ok).toBe(true);
    expect(deps.updateGlobalConfigBlock).toHaveReturnedWith({ ...original, activeHours: disabled });
  });

  it('validates and persists the full machine-wide policy', async () => {
    const deps = makeDeps();
    const personalSubstitute = {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      enableGroup: true,
      enableDm: true,
      allowExternal: false,
      trustedSenderOpenIds: ['ou_trusted'],
      ignoredSenderOpenIds: ['ou_ignored'],
      ignoreMentionsBetweenTargets: true,
      requireMention: true,
      triggerPrefixes: ['/ai', '!ai'],
      groupTriggerPrefixes: ['/group-ai'],
      dmTriggerPrefixes: ['/dm-ai'],
      nativeP2pEnabled: true,
      nativeP2pReactionReceipts: false,
      nativeP2pReactionEmoji: 'Get',
      groupRequirePrefix: true,
      customPrompt: 'Answer briefly',
      readOnlyTools: true,
    };
    const result = await applySettingsWrite({ personalSubstitute: {
      ...personalSubstitute, confirmAccessExpansion: true,
    } }, deps);
    expect(result.ok).toBe(true);
    expect(deps.validatePersonalSubstituteTarget).toHaveBeenCalledWith('cli_target', {
      ...personalSubstitute, nativeP2pEpoch: expect.any(Number),
    });
    expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual({
      ...personalSubstitute, nativeP2pEpoch: expect.any(Number),
    });
  });

  it('advances native P2P epochs on activation edges and Bot/owner changes while ignoring stale client values', async () => {
    const current = {
      enabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
      nativeP2pEnabled: true as boolean, nativeP2pEpoch: 100,
    };
    for (const testCase of [
      { patch: { nativeP2pEnabled: true, nativeP2pEpoch: 1 }, expectedEpoch: 100 },
      { current: { ...current, nativeP2pEnabled: false }, patch: { nativeP2pEnabled: true, nativeP2pEpoch: 1 }, advance: true },
      { current: { ...current, enabled: false }, patch: { enabled: true }, advance: true },
      { current: { ...current, enableDm: false }, patch: { enableDm: true }, advance: true },
      { current: { ...current, enabled: false }, patch: { enabled: false }, expectedEpoch: 100 },
      { current: { ...current, enableDm: false }, patch: { enableDm: false }, expectedEpoch: 100 },
      { patch: { enableDm: false }, advance: true },
      { patch: { enabled: false }, advance: true },
      { patch: { nativeP2pEnabled: false }, advance: true },
      {
        current: { ...current, transport: 'plugin' as const, nativeP2pEnabled: false },
        patch: { transport: 'platform' as const }, advance: true,
      },
      {
        current: { ...current, transport: 'platform' as const, nativeP2pEnabled: false },
        patch: { enableDm: false }, advance: true,
      },
      { patch: { nativeP2pEnabled: true, targetBotAppId: 'cli_other' }, advance: true },
      { patch: { nativeP2pEnabled: true, targets: [{ openId: 'ou_other' }] }, advance: true },
    ]) {
      const existing = testCase.current ?? current;
      const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: existing }) });
      expect((await applySettingsWrite({ personalSubstitute: {
        ...testCase.patch, confirmAccessExpansion: true,
      } }, deps)).ok).toBe(true);
      const saved = composedLockedBlock(deps, 'personalSubstitute');
      if (testCase.advance) expect(saved?.nativeP2pEpoch).toBeGreaterThan(100);
      else expect(saved?.nativeP2pEpoch).toBe(testCase.expectedEpoch);
    }
  });

  it('advances an independent native group epoch on group-only edges', async () => {
    const current = {
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const,
      targets: [{ openId: 'ou_owner' }], enableDm: false, enableGroup: true,
      nativeP2pEpoch: 77, nativeGroupEpoch: 100,
    };
    for (const testCase of [
      { patch: { nativeGroupEpoch: 1, customPrompt: 'unchanged activation' }, advance: false },
      { current: { ...current, enableGroup: false }, patch: { enableGroup: true }, advance: true },
      { patch: { enableGroup: false }, advance: true },
      { patch: { targets: [{ openId: 'ou_other' }] }, advance: true },
      { patch: { targetBotAppId: 'cli_other' }, advance: true },
    ]) {
      const existing = testCase.current ?? current;
      const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: existing }) });
      expect((await applySettingsWrite({ personalSubstitute: testCase.patch }, deps)).ok).toBe(true);
      const saved = composedLockedBlock(deps, 'personalSubstitute');
      if (testCase.advance) expect(saved?.nativeGroupEpoch).toBeGreaterThan(100);
      else expect(saved?.nativeGroupEpoch).toBe(100);
      expect(saved?.nativeP2pEpoch).toBe(77);
    }
  });

  it('ignores null deletion for server-managed native activation epochs', async () => {
    const current = {
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const,
      targets: [{ openId: 'ou_owner' }], enableDm: false, enableGroup: true,
      nativeP2pEpoch: 77, nativeGroupEpoch: 100,
    };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: current }) });
    expect((await applySettingsWrite({ personalSubstitute: {
      nativeP2pEpoch: null, nativeGroupEpoch: null, customPrompt: 'unrelated edit',
    } }, deps)).ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toMatchObject({
      nativeP2pEpoch: 77, nativeGroupEpoch: 100, customPrompt: 'unrelated edit',
    });
  });

  it('keeps the native P2P epoch stable across async validation and locked recomposition', async () => {
    const current = {
      enabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
      nativeP2pEnabled: false, nativeP2pEpoch: 100,
    };
    const deps = makeDeps({
      readGlobalConfig: () => ({ personalSubstitute: current }),
      validatePersonalSubstitutePlatform: vi.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        return { ok: true };
      }),
    });
    const result = await applySettingsWrite({ personalSubstitute: { nativeP2pEnabled: true } }, deps);
    expect(result.ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toMatchObject({ nativeP2pEpoch: 101 });
  });

  it('checks the editor revision again under the write lock and never persists it', async () => {
    const original = { enabled: false, ownerSendSignature: 'old' };
    const revision = personalSubstituteRevision(original);
    const patch = { personalSubstitute: { revision, ownerSendSignature: 'new' } };
    const deps = makeDeps({ readGlobalConfig: () => ({ personalSubstitute: original }) });
    expect((await applySettingsWrite(patch, deps)).ok).toBe(true);
    expect(deps.updateGlobalConfigBlock).toHaveReturnedWith({ ...original, ownerSendSignature: 'new' });
    let reads = 0;
    const racing = makeDeps({ readGlobalConfig: () => ({
      personalSubstitute: ++reads === 1 ? original : { ...original, ownerSendSignature: 'new' },
    }) });
    expect(await applySettingsWrite(patch, racing)).toEqual({ ok: false, error: 'personalSubstitute_config_changed' });
    expect(racing.updateGlobalConfigBlock).not.toHaveReturned();
  });

  it('rejects prefix/command conflicts and invalid prompt controls without writing', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({
      personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', triggerPrefixes: ['/stop'], confirmAccessExpansion: true },
    }, deps)).toEqual({ ok: false, error: 'personalSubstitute_trigger_conflict' });
    expect(await applySettingsWrite({
      personalSubstitute: { enabled: false, customPrompt: 'bad\u0000prompt' },
    }, deps)).toEqual({ ok: false, error: 'invalid_personalSubstitute_customPrompt' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
  });

  it('persists an explicit empty trigger prefix list while keeping prefix switch preferences', async () => {
    const existing = {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      triggerPrefixes: ['/ai', '!ai'],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
    };
    const deps = makeDeps({ readGlobalConfig: vi.fn(() => ({ personalSubstitute: existing })) });
    const result = await applySettingsWrite({
      personalSubstitute: { triggerPrefixes: [] },
    }, deps);
    expect(result.ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toMatchObject({
      ...existing,
      triggerPrefixes: [],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
    });
  });

  it('does not backfill triggerPrefixes when a legacy block omits the field', async () => {
    const existing = {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      groupRequirePrefix: true,
    };
    const deps = makeDeps({ readGlobalConfig: vi.fn(() => ({ personalSubstitute: existing })) });
    const result = await applySettingsWrite({
      personalSubstitute: { customPrompt: 'Updated' },
    }, deps);
    expect(result.ok).toBe(true);
    const block = composedLockedBlock(deps, 'personalSubstitute');
    expect(block).toMatchObject({ ...existing, customPrompt: 'Updated' });
    expect(block).not.toHaveProperty('triggerPrefixes');
  });

  it('ignores a retired duty edit while preserving the persisted target and rules', async () => {
    const existing = {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      triggerPrefixes: ['/ai'],
      customPrompt: 'Existing',
    };
    const deps = makeDeps({ readGlobalConfig: vi.fn(() => ({ personalSubstitute: existing })) });
    const result = await applySettingsWrite({
      personalSubstitute: { dutyMode: { enabled: true, until: 123, allowMentionWithoutPrefix: true } },
    }, deps);
    expect(result.ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual(existing);
  });

  it('persists an explicitly cleared signature instead of deleting it and reviving the default', async () => {
    const deps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        personalSubstitute: { enabled: false, ownerSendSignature: '旧签名' },
      })),
    });
    const result = await applySettingsWrite({ personalSubstitute: { ownerSendSignature: '' } }, deps);
    expect(result.ok).toBe(true);
    expect(composedLockedBlock(deps, 'personalSubstitute')).toEqual({ enabled: false, ownerSendSignature: '' });
  });

  it('persists blank done emoji as explicit disable, trims valid codes, resets on null, and rejects invalid values', async () => {
    const disableDeps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        personalSubstitute: { enabled: false, nativeP2pReactionEmoji: 'OnIt', nativeP2pDoneReactionEmoji: 'THUMBSUP' },
      })),
    });
    expect((await applySettingsWrite({
      personalSubstitute: { nativeP2pDoneReactionEmoji: '' },
    }, disableDeps)).ok).toBe(true);
    expect(composedLockedBlock(disableDeps, 'personalSubstitute')).toEqual({
      enabled: false,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: '',
    });

    const resetDeps = makeDeps({
      readGlobalConfig: vi.fn(() => ({
        personalSubstitute: { enabled: false, nativeP2pReactionEmoji: 'OnIt', nativeP2pDoneReactionEmoji: '' },
      })),
    });
    expect((await applySettingsWrite({
      personalSubstitute: { nativeP2pReactionEmoji: null, nativeP2pDoneReactionEmoji: null },
    }, resetDeps)).ok).toBe(true);
    const resetBlock = composedLockedBlock(resetDeps, 'personalSubstitute');
    expect(resetBlock).toEqual({ enabled: false });
    expect(resetBlock).not.toHaveProperty('nativeP2pReactionEmoji');
    expect(resetBlock).not.toHaveProperty('nativeP2pDoneReactionEmoji');

    const trimDeps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ personalSubstitute: { enabled: false } })),
    });
    expect((await applySettingsWrite({
      personalSubstitute: { nativeP2pDoneReactionEmoji: ' CheckMark ' },
    }, trimDeps)).ok).toBe(true);
    expect(composedLockedBlock(trimDeps, 'personalSubstitute')).toEqual({
      enabled: false,
      nativeP2pDoneReactionEmoji: 'CheckMark',
    });

    const invalidDeps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ personalSubstitute: { enabled: false } })),
    });
    expect(await applySettingsWrite({
      personalSubstitute: { nativeP2pDoneReactionEmoji: 'bad emoji' },
    }, invalidDeps)).toEqual({
      ok: false,
      error: 'invalid_personalSubstitute_nativeP2pDoneReactionEmoji',
    });
    expect(invalidDeps.updateGlobalConfigBlock).not.toHaveBeenCalled();
  });

  it('surfaces target validation errors and supports a disabled target clear', async () => {
    const validatePersonalSubstituteTarget = vi.fn(async () => ({ ok: false as const, error: 'personalSubstitute_target_unknown' }));
    const deps = makeDeps({ validatePersonalSubstituteTarget });
    expect(await applySettingsWrite({
      personalSubstitute: { enabled: true, targetBotAppId: 'cli_missing', confirmAccessExpansion: true },
    }, deps)).toEqual({ ok: false, error: 'personalSubstitute_target_unknown' });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();

    const clearDeps = makeDeps({
      readGlobalConfig: vi.fn(() => ({ personalSubstitute: { enabled: false, targetBotAppId: 'cli_target' } })),
      validatePersonalSubstituteTarget: vi.fn(async () => ({ ok: true as const })),
    });
    expect((await applySettingsWrite({
      personalSubstitute: { enabled: false, targetBotAppId: null, customPrompt: '' },
    }, clearDeps)).ok).toBe(true);
    expect(composedLockedBlock(clearDeps, 'personalSubstitute')).toEqual({ enabled: false });
  });
  it('runs the live platform validator after normalization and before persistence', async () => {
    const validatePersonalSubstitutePlatform = vi.fn(async () => ({
      ok: false as const, error: 'personalSubstitute_owner_authorization_required',
    }));
    const deps = makeDeps({ validatePersonalSubstitutePlatform });
    const result = await applySettingsWrite({
      personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', transport: 'platform', confirmAccessExpansion: true },
    }, deps);
    expect(result).toEqual({ ok: false, error: 'personalSubstitute_owner_authorization_required' });
    expect(validatePersonalSubstitutePlatform).toHaveBeenCalledWith({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform',
      nativeP2pEpoch: expect.any(Number), nativeGroupEpoch: expect.any(Number),
    });
    expect(deps.updateGlobalConfigBlock).not.toHaveBeenCalled();
    expect(deps.mergeDashboardConfig).not.toHaveBeenCalled();
  });
});

describe('applySettingsWrite — concurrent partial blocks across async validation', () => {
  it('keeps a concurrent codexNotifier.notifyWhen save while enable is being validated', async () => {
    const deps = makeDeps();
    (deps.readGlobalConfig() as any).codexNotifier = {
      enabled: false,
      targetBotAppId: 'cli_target',
      notifyWhen: 'locked_only',
      futureNotifierKey: { keep: true },
    };
    const started = deferredSignal();
    const release = deferredSignal();
    let validationCount = 0;
    const validate = vi.fn(async () => {
      validationCount += 1;
      if (validationCount === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true as const };
    });
    deps.validateCodexNotifierTargetBotAppId = validate;

    const enabling = applySettingsWrite({ codexNotifier: { enabled: true } }, deps);
    await started.promise;
    const sibling = await applySettingsWrite({ codexNotifier: { notifyWhen: 'always' } }, deps);
    expect(sibling.ok).toBe(true);
    expect(deps.readGlobalConfig().codexNotifier?.notifyWhen).toBe('always');
    release.resolve();
    const enabled = await enabling;

    expect(enabled.ok).toBe(true);
    expect(deps.readGlobalConfig().codexNotifier).toEqual({
      enabled: true,
      targetBotAppId: 'cli_target',
      notifyWhen: 'always',
      futureNotifierKey: { keep: true },
    });
    // The combined enabled+always candidate is validated again before commit.
    expect(validate).toHaveBeenCalledTimes(2);
    expect(deps.installCodexNotifierHook).toHaveBeenCalledOnce();
  });

  it('keeps a concurrent hostOverloadAlert threshold save while enable is being validated', async () => {
    const deps = makeDeps();
    (deps.readGlobalConfig() as any).hostOverloadAlert = {
      enabled: false,
      targetBotAppId: 'cli_target',
      enterLoadRatio: 1.5,
      enterMemUsedFrac: 0.9,
      futureOverloadKey: { keep: true },
    };
    const started = deferredSignal();
    const release = deferredSignal();
    let validationCount = 0;
    deps.validateHostOverloadAlertTargetBotAppId = vi.fn(async () => {
      validationCount += 1;
      if (validationCount === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true as const };
    });

    const enabling = applySettingsWrite({ hostOverloadAlert: { enabled: true } }, deps);
    await started.promise;
    const sibling = await applySettingsWrite({ hostOverloadAlert: { enterLoadRatio: 2.25 } }, deps);
    expect(sibling.ok).toBe(true);
    expect(deps.readGlobalConfig().hostOverloadAlert?.enterLoadRatio).toBe(2.25);
    release.resolve();
    const enabled = await enabling;

    expect(enabled.ok).toBe(true);
    expect(deps.readGlobalConfig().hostOverloadAlert).toEqual({
      enabled: true,
      targetBotAppId: 'cli_target',
      enterLoadRatio: 2.25,
      enterMemUsedFrac: 0.9,
      futureOverloadKey: { keep: true },
    });
    expect(deps.validateHostOverloadAlertTargetBotAppId).toHaveBeenCalledTimes(2);
  });

  it('keeps a concurrent personalSubstitute.replyMode save while a prompt edit is being validated', async () => {
    const deps = makeDeps();
    (deps.readGlobalConfig() as any).personalSubstitute = {
      enabled: true,
      targetBotAppId: 'cli_target',
      customPrompt: 'Existing prompt',
      replyMode: 'thread',
      futureSubstituteKey: { keep: true },
    };
    const started = deferredSignal();
    const release = deferredSignal();
    let validationCount = 0;
    deps.validatePersonalSubstituteTarget = vi.fn(async () => {
      validationCount += 1;
      // Both requests carry the persisted target and enter this validator;
      // gate only the first call so B and A's later revalidation can finish.
      if (validationCount === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true as const };
    });

    const prompt = applySettingsWrite({ personalSubstitute: { customPrompt: 'New prompt' } }, deps);
    await started.promise;
    const sibling = await applySettingsWrite({ personalSubstitute: { replyMode: 'quote' } }, deps);
    expect(sibling.ok).toBe(true);
    expect(deps.readGlobalConfig().personalSubstitute?.replyMode).toBe('quote');
    release.resolve();
    const edited = await prompt;

    expect(edited.ok).toBe(true);
    expect(deps.readGlobalConfig().personalSubstitute).toEqual({
      enabled: true,
      targetBotAppId: 'cli_target',
      customPrompt: 'New prompt',
      replyMode: 'quote',
      futureSubstituteKey: { keep: true },
    });
    expect(deps.validatePersonalSubstituteTarget).toHaveBeenCalledTimes(3);
  });

  it('returns target_required when a concurrent personal edit clears the target during enablement', async () => {
    const deps = makeDeps();
    deps.readGlobalConfig().personalSubstitute = {
      enabled: false,
      targetBotAppId: 'cli_first',
    };
    const started = deferredSignal();
    const release = deferredSignal();
    let validationCount = 0;
    deps.validatePersonalSubstituteTarget = vi.fn(async () => {
      validationCount += 1;
      if (validationCount === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true as const };
    });

    const enabling = applySettingsWrite({ personalSubstitute: { enabled: true, confirmAccessExpansion: true } }, deps);
    await started.promise;
    const cleared = await applySettingsWrite({
      personalSubstitute: { enabled: false, targetBotAppId: null },
    }, deps);
    expect(cleared.ok).toBe(true);
    release.resolve();
    const result = await enabling;

    expect(result).toEqual({ ok: false, error: 'personalSubstitute_target_required' });
    expect(deps.readGlobalConfig().personalSubstitute).toEqual({ enabled: false });
  });

  it('returns a strict validation error when two individually valid personal edits conflict in the lock', async () => {
    const deps = makeDeps();
    deps.readGlobalConfig().personalSubstitute = {
      enabled: false,
      targetBotAppId: 'cli_target',
      transport: 'platform',
      inboundTransport: 'plugin',
      enableDm: true,
      allowExternal: false,
      triggerPrefixes: ['/ai'],
    };
    const started = deferredSignal();
    const release = deferredSignal();
    let validationCount = 0;
    deps.validatePersonalSubstituteTarget = vi.fn(async () => {
      validationCount += 1;
      if (validationCount === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true as const };
    });

    const prefixes = applySettingsWrite({ personalSubstitute: { triggerPrefixes: [] } }, deps);
    await started.promise;
    const external = await applySettingsWrite({ personalSubstitute: { allowExternal: true } }, deps);
    expect(external.ok).toBe(true);
    release.resolve();
    // The combined candidate is invalid even though each request was valid on
    // its own. This must be a normal settings error, never a rejected promise.
    const result = await prefixes;

    expect(result).toEqual({ ok: false, error: 'personalSubstitute_unprefixed_internal_required' });
    expect(deps.readGlobalConfig().personalSubstitute).toEqual({
      enabled: false,
      targetBotAppId: 'cli_target',
      transport: 'platform',
      inboundTransport: 'plugin',
      enableDm: true,
      allowExternal: true,
      triggerPrefixes: ['/ai'],
    });
  });

  it('fails closed under continuous contention without writing an unvalidated candidate', async () => {
    const deps = makeDeps();
    deps.readGlobalConfig().codexNotifier = {
      enabled: false,
      targetBotAppId: 'cli_target',
      notifyWhen: 'locked_only',
    };
    // Every write attempt observes another completed notifyWhen flip. The
    // applier must keep revalidating the combined candidate and eventually
    // surface contention instead of committing an unchecked value or looping.
    deps.updateGlobalConfigBlock = vi.fn((key: keyof GlobalConfig, update: (current: unknown) => any) => {
      const current = deps.readGlobalConfig()[key] as any;
      current.notifyWhen = current.notifyWhen === 'always' ? 'locked_only' : 'always';
      const next = update(current);
      deps.readGlobalConfig()[key] = next;
      return next;
    }) as any;
    const validate = vi.fn(async () => ({ ok: true as const }));
    deps.validateCodexNotifierTargetBotAppId = validate;

    const result = await applySettingsWrite({ codexNotifier: { enabled: true } }, deps);

    expect(result).toEqual({ ok: false, error: 'codexNotifier_config_changed' });
    expect(validate.mock.calls.length).toBeGreaterThan(1);
    expect(deps.installCodexNotifierHook).not.toHaveBeenCalled();
    expect(deps.readGlobalConfig().codexNotifier?.enabled).toBe(false);
  });

  it('revalidates a target that changed during the async validation window', async () => {
    const deps = makeDeps();
    deps.readGlobalConfig().codexNotifier = {
      enabled: false,
      targetBotAppId: 'cli_first',
      notifyWhen: 'locked_only',
    };
    const started = deferredSignal();
    const release = deferredSignal();
    let validationCount = 0;
    const validate = vi.fn(async (_appId: string, _options?: { requireReady?: boolean }) => {
      validationCount += 1;
      if (validationCount === 1) {
        started.resolve();
        await release.promise;
      }
      return { ok: true as const };
    });
    deps.validateCodexNotifierTargetBotAppId = validate;

    const enabling = applySettingsWrite({ codexNotifier: { enabled: true } }, deps);
    await started.promise;
    const targetSave = await applySettingsWrite({ codexNotifier: { targetBotAppId: 'cli_second' } }, deps);
    expect(targetSave.ok).toBe(true);
    release.resolve();
    const enabled = await enabling;

    expect(enabled.ok).toBe(true);
    expect(deps.readGlobalConfig().codexNotifier).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_second',
      notifyWhen: 'locked_only',
    });
    expect(validate).toHaveBeenNthCalledWith(1, 'cli_first', { requireReady: true });
    expect(validate).toHaveBeenNthCalledWith(2, 'cli_second', { requireReady: false });
    expect(validate).toHaveBeenNthCalledWith(3, 'cli_second', { requireReady: true });
  });
});

describe('applySettingsWrite providerRecovery', () => {
  it('writes a normalized block and clears it with null', async () => {
    const deps = makeDeps();
    expect((await applySettingsWrite({ providerRecovery: { enabled: true, maxWaitMinutes: 30 } }, deps)).ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ providerRecovery: { enabled: true, maxWaitMinutes: 30 } });
    expect((await applySettingsWrite({ providerRecovery: null }, deps)).ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenLastCalledWith({ providerRecovery: null });
  });

  it('rejects out-of-range values instead of silently falling back to defaults', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ providerRecovery: { enabled: true, maxWaitMinutes: 999 } }, deps))
      .toEqual({ ok: false, error: 'invalid_providerRecovery' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('applySettingsWrite executionConcurrency', () => {
  it('validates and replaces the global layer, and clears it with null', async () => {
    const deps = makeDeps();
    const value = { enabled: true, defaultPerInitiator: 2, totalPerBot: 4,
      perInitiator: { ou_example: 1 }, maxQueuedSessions: 20, maxWaitMs: 30_000 };
    expect((await applySettingsWrite({ executionConcurrency: value }, deps)).ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({ executionConcurrency: value });
    expect((await applySettingsWrite({ executionConcurrency: null }, deps)).ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenLastCalledWith({ executionConcurrency: null });
  });

  it('rejects invalid limits instead of writing an unlimited fallback', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ executionConcurrency: { enabled: true, totalPerBot: -1 } }, deps))
      .toEqual({ ok: false, error: 'invalid_executionConcurrency' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('applySettingsWrite promptCache', () => {
  it('writes a normalized block and clears it with null', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      promptCache: { ttl: '1h', keepalive: { enabled: true, activeHours: '10:00-23:00' } },
    }, deps);
    expect(r.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenCalledWith({
      promptCache: { ttl: '1h', keepalive: { enabled: true, activeHours: '10:00-23:00' } },
    });
    const cleared = await applySettingsWrite({ promptCache: null }, deps);
    expect(cleared.ok).toBe(true);
    expect(deps.mergeGlobalConfig).toHaveBeenLastCalledWith({ promptCache: null });
  });

  it('rejects typos instead of silently falling back to defaults', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ promptCache: { keepalive: { idleMinutes: 90 } } }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_promptCache' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('applySettingsWrite sessionCleanup', () => {
  it('writes a full sessionCleanup block', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({
      sessionCleanup: { enabled: true, olderThanHours: 72, intervalMinutes: 30 },
    }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'sessionCleanup')).toEqual({
      enabled: true, olderThanHours: 72, intervalMinutes: 30,
    });
  });

  it('merges a partial patch over the stored block (toggle only keeps threshold)', async () => {
    const deps = makeDeps();
    // Seed stored config with an existing block.
    deps.mergeGlobalConfig({ sessionCleanup: { enabled: false, olderThanHours: 24, intervalMinutes: 15 } });
    (deps.mergeGlobalConfig as ReturnType<typeof vi.fn>).mockClear();
    const r = await applySettingsWrite({ sessionCleanup: { enabled: true } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'sessionCleanup')).toEqual({
      enabled: true, olderThanHours: 24, intervalMinutes: 15,
    });
  });

  it.each([336, 720])('accepts the long thresholds (%s)', async hours => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: { enabled: true, olderThanHours: hours } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'sessionCleanup')).toMatchObject({
      enabled: true, olderThanHours: hours,
    });
  });

  it.each([12, 100])('rejects an unsupported olderThanHours (%s)', async hours => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: { olderThanHours: hours } }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_sessionCleanup_olderThanHours' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('rejects a sub-floor intervalMinutes', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: { intervalMinutes: 1 } }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_sessionCleanup_intervalMinutes' });
  });

  it('rejects a non-boolean enabled', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: { enabled: 'yes' } as never }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_sessionCleanup_enabled' });
  });

  it('rejects a non-object sessionCleanup', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: 'nope' as never }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_sessionCleanup' });
  });

  it('rejects an empty sessionCleanup patch', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: {} }, deps);
    expect(r).toEqual({ ok: false, error: 'invalid_sessionCleanup' });
  });

  it('floors a fractional intervalMinutes', async () => {
    const deps = makeDeps();
    const r = await applySettingsWrite({ sessionCleanup: { intervalMinutes: 90.7 } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'sessionCleanup')).toEqual({ intervalMinutes: 90 });
  });
});


describe('Codex idle cleanup setting', () => {
  it('accepts a standalone opt-in patch and preserves scheduled cleanup fields', async () => {
    const deps = makeDeps({ readGlobalConfig: () => ({ sessionCleanup: { enabled: true, olderThanHours: 72 } }) });
    const r = await applySettingsWrite({ sessionCleanup: { archiveCodex: true } }, deps);
    expect(r.ok).toBe(true);
    expect(composedLockedBlock(deps, 'sessionCleanup')).toEqual({ enabled: true, olderThanHours: 72, archiveCodex: true });
  });
  it('rejects nonboolean values', async () => {
    const deps = makeDeps();
    expect(await applySettingsWrite({ sessionCleanup: { archiveCodex: 'true' } }, deps)).toEqual({ ok: false, error: 'invalid_sessionCleanup_archiveCodex' });
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('applySettingsWrite — atomic taskRouting patch', () => {
  it('preserves a concurrent advanced edit instead of writing back an older Dashboard snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-task-routing-settings-'));
    const configFile = join(dir, 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configFile);
    invalidateGlobalConfigCache();
    try {
      expect(realWriteGlobalTaskRoutingConfig({
        enabled: true,
        policy: 'OLD_POLICY',
        matcher: { mode: 'bot', botAppId: 'cli_old', timeoutMs: 5_000 },
      }).ok).toBe(true);
      invalidateGlobalConfigCache();

      let interleaved = false;
      const deps = makeDeps({
        readGlobalConfig: realReadGlobalConfig,
        writeGlobalTaskRoutingConfig: realWriteGlobalTaskRoutingConfig,
        patchGlobalTaskRoutingConfig: (raw: unknown) => {
          if (!interleaved) {
            interleaved = true;
            // A different entry point commits before the switch's atomic PATCH.
            expect(realWriteGlobalTaskRoutingConfig({
              enabled: true,
              policy: 'NEW_POLICY',
              matcher: { mode: 'bot', botAppId: 'cli_new', timeoutMs: 9_000 },
            }).ok).toBe(true);
          }
          return realPatchGlobalTaskRoutingConfig(raw);
        },
      });
      expect((await applySettingsWrite({ taskRouting: { enabled: false } }, deps)).ok).toBe(true);
      invalidateGlobalConfigCache();
      expect(realReadGlobalConfig().taskRouting).toEqual({
        enabled: false,
        policy: 'NEW_POLICY',
        matcher: { mode: 'bot', botAppId: 'cli_new', timeoutMs: 9_000 },
      });
      expect(JSON.parse(readFileSync(configFile, 'utf-8')).taskRouting.policy).toBe('NEW_POLICY');
    } finally {
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('applySettingsWrite — groupOwnerNotice', () => {
  it('a Dashboard flip lands in config.json and is what the next group creation reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-owner-notice-'));
    const configFile = join(dir, 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configFile);
    invalidateGlobalConfigCache();
    try {
      writeFileSync(configFile, JSON.stringify({ groupNamePrefix: 'AI·' }));
      const deps = makeDeps({ mergeGlobalConfig: realMergeGlobalConfig, readGlobalConfig: realReadGlobalConfig });
      expect(config.groupOwnerNotice).toBe(true);

      // The page reloads its snapshot from the same file it just wrote.
      const snapshot = () => resolveGroupCreationSettings(realReadGlobalConfig());
      expect(snapshot()).toEqual({ groupNamePrefix: 'AI·', groupOwnerNotice: true });

      expect((await applySettingsWrite({ groupOwnerNotice: false }, deps)).ok).toBe(true);
      expect(JSON.parse(readFileSync(configFile, 'utf-8'))).toEqual({ groupNamePrefix: 'AI·', groupOwnerNotice: false });
      expect(config.groupOwnerNotice).toBe(false);
      expect(snapshot().groupOwnerNotice).toBe(false);

      // Back on removes the key rather than pinning the default.
      expect((await applySettingsWrite({ groupOwnerNotice: true }, deps)).ok).toBe(true);
      expect(JSON.parse(readFileSync(configFile, 'utf-8'))).toEqual({ groupNamePrefix: 'AI·' });
      expect(config.groupOwnerNotice).toBe(true);
      expect(snapshot().groupOwnerNotice).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a non-boolean without writing', async () => {
    for (const groupOwnerNotice of ['false', 0, null, {}]) {
      const deps = makeDeps();
      expect(await applySettingsWrite({ groupOwnerNotice }, deps)).toEqual({ ok: false, error: 'invalid_groupOwnerNotice' });
      expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
    }
  });

  it('does not persist the switch when another field in the same save is invalid', async () => {
    const deps = makeDeps();
    expect((await applySettingsWrite({ groupOwnerNotice: false, publicReadOnly: 'yes' }, deps)).ok).toBe(false);
    expect((await applySettingsWrite({ groupOwnerNotice: false, repoPickerMode: 'invalid' }, deps)).ok).toBe(false);
    expect(deps.mergeGlobalConfig).not.toHaveBeenCalled();
  });
});


describe('new version notification settings writes', () => {
  it('allows reminders on source installs with automatic updates disabled', async () => {
    const deps = makeDeps({ isLocalDevInstall: () => true, isAutoUpdateSupportedInstall: () => false });
    const result = await applySettingsWrite({ maintenance: { notifyOnNewVersion: true } }, deps);
    expect(result.ok).toBe(true);
    expect(deps.mergeMaintenanceConfig).toHaveBeenCalledWith({ notifyOnNewVersion: true });
  });
});
