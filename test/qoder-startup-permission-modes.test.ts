import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QODER_PERMISSION_MODES,
  allowedQoderPermissionModes,
  isQoderPermissionModeAllowed,
  normalizeQoderPermissionMode,
  reconcilePersistedQoderPermissionMode,
  resolveEffectiveQoderPermissionMode,
  type QoderPermissionMode,
} from '../src/services/qoder-permission-mode.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import {
  getBot,
  loadBotConfigs,
  parseBotConfigsFromText,
  registerBot,
} from '../src/bot-registry.js';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';
import { validateCoreOnlyBotProfile } from '../src/core/core-only-bot-profile.js';
import {
  CONFIG_FIELDS,
  applyConfigField,
  coerceConfigValue,
  findConfigField,
  getConfigSnapshot,
} from '../src/services/bot-config-store.js';
import {
  botDefaultsPayload,
  mergeBotOncallFields,
  withConfiguredCliId,
} from '../src/dashboard/bot-payload.js';
import {
  botModifiedSectionIds,
  qoderPermissionModeChoices,
} from '../src/dashboard/web/bot-defaults.js';
import {
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const tempDirs: string[] = [];
const spawnedChildren: ChildProcessWithoutNullStreams[] = [];
let activeIpcHandle: IpcServerHandle | null = null;
let savedBotsConfigEnv: string | undefined;
let hasSavedBotsConfigEnv = false;

function makeTempDir(prefix = 'botmux-qoder-perm-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setTempBotsConfig(configPath: string): void {
  if (!hasSavedBotsConfigEnv) {
    savedBotsConfigEnv = process.env.BOTS_CONFIG;
    hasSavedBotsConfigEnv = true;
  }
  process.env.BOTS_CONFIG = configPath;
}

function permissionModeArg(args: readonly string[]): string | undefined {
  const idx = args.indexOf('--permission-mode');
  return idx >= 0 ? args[idx + 1] : undefined;
}

function parseOsc777Markers(stdout: string): Array<{ kind: string; payload: any }> {
  return [...stdout.matchAll(/\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g)]
    .map(match => ({
      kind: match[1]!,
      payload: JSON.parse(Buffer.from(match[2]!, 'base64').toString('utf8')),
    }));
}

async function terminateChild(child: ChildProcessWithoutNullStreams, graceMs = 4_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(resolveClosed => child.once('close', () => resolveClosed()));
  child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => {
      void killProcessTree(child);
    }, graceMs);
    timer.unref?.();
    await Promise.race([
      closed,
      new Promise<void>(resolveWait => {
        hardTimer = setTimeout(resolveWait, graceMs + 3_000);
        hardTimer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (hardTimer) clearTimeout(hardTimer);
  }
  if (child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child);
  }
}

function findRealQodercli(): string | null {
  try {
    const resolved = execFileSync('which', ['qodercli'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (resolved && existsSync(resolved)) return resolved;
  } catch {
    // Fall through to common user-local install location.
  }
  const fallback = join(homedir(), '.local', 'bin', 'qodercli');
  return existsSync(fallback) ? fallback : null;
}

afterEach(async () => {
  if (activeIpcHandle) {
    await activeIpcHandle.close();
    activeIpcHandle = null;
  }
  if (hasSavedBotsConfigEnv) {
    if (savedBotsConfigEnv === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = savedBotsConfigEnv;
    hasSavedBotsConfigEnv = false;
  }
  for (const child of spawnedChildren.splice(0)) {
    await terminateChild(child);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('qoder-permission-mode shared leaf', () => {
  it('exposes the 5 canonical camelCase ACP modes and normalizes exact + ergonomic aliases', () => {
    expect(QODER_PERMISSION_MODES).toEqual(['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']);

    for (const mode of QODER_PERMISSION_MODES) {
      expect(normalizeQoderPermissionMode(mode)).toBe(mode);
      expect(normalizeQoderPermissionMode(`  ${mode}  `)).toBe(mode);
      expect(normalizeQoderPermissionMode(mode.toUpperCase())).toBe(mode);
      expect(normalizeQoderPermissionMode(mode.toLowerCase())).toBe(mode);
    }

    expect(normalizeQoderPermissionMode('accept_edits')).toBe('acceptEdits');
    expect(normalizeQoderPermissionMode('accept-edits')).toBe('acceptEdits');
    expect(normalizeQoderPermissionMode('ACCEPT_EDITS')).toBe('acceptEdits');
    expect(normalizeQoderPermissionMode('dont_ask')).toBe('dontAsk');
    expect(normalizeQoderPermissionMode('dont-ask')).toBe('dontAsk');
    expect(normalizeQoderPermissionMode('bypass_permissions')).toBe('yolo');
    expect(normalizeQoderPermissionMode('bypass-permissions')).toBe('yolo');
    expect(normalizeQoderPermissionMode('bypassPermissions')).toBe('yolo');

    for (const invalid of [undefined, null, '', '   ', 'bogus', 'full', 'smart', 123, true, {}, []]) {
      expect(normalizeQoderPermissionMode(invalid)).toBeUndefined();
    }

    // Prototype-chain keys must not resolve to inherited Object members
    // (constructor / __proto__), which are truthy but are not permission modes.
    for (const poison of ['constructor', '__proto__', 'CONSTRUCTOR']) {
      expect(normalizeQoderPermissionMode(poison)).toBeUndefined();
    }
  });

  it('enforces disableCliBypass as a hard security ceiling over yolo while permitting the 4 non-yolo modes', () => {
    for (const mode of QODER_PERMISSION_MODES) {
      expect(isQoderPermissionModeAllowed(mode, false)).toBe(true);
      expect(isQoderPermissionModeAllowed(mode, undefined)).toBe(true);
    }

    expect(isQoderPermissionModeAllowed('default', true)).toBe(true);
    expect(isQoderPermissionModeAllowed('acceptEdits', true)).toBe(true);
    expect(isQoderPermissionModeAllowed('auto', true)).toBe(true);
    expect(isQoderPermissionModeAllowed('dontAsk', true)).toBe(true);
    expect(isQoderPermissionModeAllowed('yolo', true)).toBe(false);

    expect(allowedQoderPermissionModes(false)).toEqual(['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']);
    expect(allowedQoderPermissionModes(true)).toEqual(['default', 'acceptEdits', 'auto', 'dontAsk']);
  });

  it('resolves effective mode with legacy unset parity, disableCliBypass ceiling, and workflowNodeSession safety', () => {
    // Legacy parity when unset.
    expect(resolveEffectiveQoderPermissionMode({})).toBe('yolo');
    expect(resolveEffectiveQoderPermissionMode({ disableCliBypass: false })).toBe('yolo');
    expect(resolveEffectiveQoderPermissionMode({ disableCliBypass: true })).toBe('default');

    // All 5 modes when bypass is allowed.
    for (const mode of QODER_PERMISSION_MODES) {
      expect(resolveEffectiveQoderPermissionMode({ configuredMode: mode, disableCliBypass: false })).toBe(mode);
    }

    // Hard ceiling when disableCliBypass === true: yolo fails closed to default, non-yolo allowed.
    expect(resolveEffectiveQoderPermissionMode({ configuredMode: 'yolo', disableCliBypass: true })).toBe('default');
    for (const safeMode of ['default', 'acceptEdits', 'auto', 'dontAsk'] as const) {
      expect(resolveEffectiveQoderPermissionMode({ configuredMode: safeMode, disableCliBypass: true })).toBe(safeMode);
    }

    // Unattended workflow nodes must not stall on Ask cards unless disableCliBypass caps elevation.
    for (const mode of QODER_PERMISSION_MODES) {
      expect(resolveEffectiveQoderPermissionMode({
        configuredMode: mode,
        disableCliBypass: false,
        workflowNodeSession: true,
      })).toBe('yolo');
    }
    expect(resolveEffectiveQoderPermissionMode({
      configuredMode: 'acceptEdits',
      disableCliBypass: true,
      workflowNodeSession: true,
    })).toBe('acceptEdits');
    expect(resolveEffectiveQoderPermissionMode({
      configuredMode: 'yolo',
      disableCliBypass: true,
      workflowNodeSession: true,
    })).toBe('default');
    expect(resolveEffectiveQoderPermissionMode({
      configuredMode: undefined,
      disableCliBypass: true,
      workflowNodeSession: true,
    })).toBe('default');
  });

  it('reconciles persisted residuals: blank unset, invalid fail-closed default, blocked yolo unset', () => {
    expect(reconcilePersistedQoderPermissionMode(undefined)).toEqual({ kind: 'unset' });
    expect(reconcilePersistedQoderPermissionMode(null)).toEqual({ kind: 'unset' });
    expect(reconcilePersistedQoderPermissionMode('   ')).toEqual({ kind: 'unset' });
    for (const poison of ['acceptEdit', 'constructor', '__proto__']) {
      expect(reconcilePersistedQoderPermissionMode(poison)).toEqual({ kind: 'mode', mode: 'default' });
    }
    expect(reconcilePersistedQoderPermissionMode('dontAsk')).toEqual({ kind: 'mode', mode: 'dontAsk' });
    // yolo under the bypass ceiling is removed (legacy under bypass resolves default).
    expect(reconcilePersistedQoderPermissionMode('yolo', true)).toEqual({ kind: 'unset' });
    expect(reconcilePersistedQoderPermissionMode('yolo', false)).toEqual({ kind: 'mode', mode: 'yolo' });
  });
});

describe('qodercli adapter buildArgs permission mode plumbing', () => {
  it('emits --permission-mode for all 5 modes, enforces disableCliBypass ceiling, and protects workflowNodeSession', () => {
    const dir = makeTempDir();
    const cfgDir = join(dir, 'qoder-cfg');
    const adapter = createQodercliAdapter('/bin/true');
    const baseOpts = {
      sessionId: 'sess-perm',
      resume: false,
      workingDir: dir,
      promptInjection: 'none' as const,
      env: { QODER_CONFIG_DIR: cfgDir },
    };

    // Unset preserves legacy behavior.
    expect(permissionModeArg(adapter.buildArgs({ ...baseOpts }))).toBe('yolo');
    expect(permissionModeArg(adapter.buildArgs({ ...baseOpts, disableCliBypass: true }))).toBe('default');

    // All 5 modes when bypass is not disabled.
    for (const mode of QODER_PERMISSION_MODES) {
      expect(permissionModeArg(adapter.buildArgs({ ...baseOpts, qoderPermissionMode: mode }))).toBe(mode);
    }
    // Alias normalization at adapter boundary.
    expect(permissionModeArg(adapter.buildArgs({ ...baseOpts, qoderPermissionMode: 'accept_edits' }))).toBe('acceptEdits');
    expect(permissionModeArg(adapter.buildArgs({ ...baseOpts, qoderPermissionMode: 'dont_ask' }))).toBe('dontAsk');

    // Defense-in-depth hard ceiling: NEVER emit yolo when disableCliBypass === true.
    expect(permissionModeArg(adapter.buildArgs({
      ...baseOpts,
      disableCliBypass: true,
      qoderPermissionMode: 'yolo',
    }))).toBe('default');
    expect(permissionModeArg(adapter.buildArgs({
      ...baseOpts,
      disableCliBypass: true,
      qoderPermissionMode: 'bypass_permissions',
    }))).toBe('default');
    for (const safeMode of ['default', 'acceptEdits', 'auto', 'dontAsk'] as const) {
      expect(permissionModeArg(adapter.buildArgs({
        ...baseOpts,
        disableCliBypass: true,
        qoderPermissionMode: safeMode,
      }))).toBe(safeMode);
    }

    // Workflow node sessions force yolo unless disableCliBypass caps it.
    expect(permissionModeArg(adapter.buildArgs({
      ...baseOpts,
      qoderPermissionMode: 'default',
      workflowNodeSession: true,
    }))).toBe('yolo');
    expect(permissionModeArg(adapter.buildArgs({
      ...baseOpts,
      qoderPermissionMode: 'acceptEdits',
      disableCliBypass: true,
      workflowNodeSession: true,
    }))).toBe('acceptEdits');
    expect(permissionModeArg(adapter.buildArgs({
      ...baseOpts,
      qoderPermissionMode: 'yolo',
      disableCliBypass: true,
      workflowNodeSession: true,
    }))).toBe('default');

    // Final adapter boundary must itself fail closed for a present-but-invalid
    // raw value (a caller that bypassed the registry / a malformed worker init),
    // rather than normalizing it to undefined and falling through to legacy yolo.
    for (const invalid of ['acceptEdit', 'constructor', '__proto__']) {
      expect(permissionModeArg(adapter.buildArgs({
        ...baseOpts,
        qoderPermissionMode: invalid,
      }))).toBe('default');
      // The ceiling still holds when bypass is enabled.
      expect(permissionModeArg(adapter.buildArgs({
        ...baseOpts,
        qoderPermissionMode: invalid,
        disableCliBypass: true,
      }))).toBe('default');
    }
  });
});

describe('bot registry, validation, and core-only bot profile', () => {
  it('normalizes qoderPermissionMode on qodercli bots, drops on non-qodercli bots, and caps yolo under disableCliBypass', () => {
    const parsed = parseBotConfigsFromText(JSON.stringify([
      {
        larkAppId: 'app_qoder_camel',
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        qoderPermissionMode: 'acceptEdits',
      },
      {
        larkAppId: 'app_qoder_alias',
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        qoderPermissionMode: 'dont_ask',
      },
      {
        larkAppId: 'app_qoder_bypass_capped',
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        disableCliBypass: true,
        qoderPermissionMode: 'yolo',
      },
      {
        larkAppId: 'app_qoder_bypass_auto',
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        disableCliBypass: true,
        qoderPermissionMode: 'auto',
      },
      {
        larkAppId: 'app_non_qoder',
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        qoderPermissionMode: 'acceptEdits',
      },
    ]));

    expect(parsed.find(b => b.larkAppId === 'app_qoder_camel')?.qoderPermissionMode).toBe('acceptEdits');
    expect(parsed.find(b => b.larkAppId === 'app_qoder_alias')?.qoderPermissionMode).toBe('dontAsk');
    expect(parsed.find(b => b.larkAppId === 'app_qoder_bypass_capped')?.qoderPermissionMode).toBeUndefined();
    expect(parsed.find(b => b.larkAppId === 'app_qoder_bypass_auto')?.qoderPermissionMode).toBe('auto');
    expect(parsed.find(b => b.larkAppId === 'app_non_qoder')?.qoderPermissionMode).toBeUndefined();
  });

  it('fails closed to default for a present-but-unrecognized mode instead of escalating to legacy yolo', () => {
    const dir = makeTempDir();
    // A typo'd intended safe mode must not be conflated with "unset" and then
    // resolve to the most permissive legacy default (yolo).
    const typo = parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'app_typo', larkAppSecret: 'secret', cliId: 'qodercli', qoderPermissionMode: 'acceptEdit' },
    ]));
    expect(typo.find(b => b.larkAppId === 'app_typo')?.qoderPermissionMode).toBe('default');

    // Non-string junk is likewise present-but-invalid -> fail closed.
    const junk = parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'app_junk', larkAppSecret: 'secret', cliId: 'qodercli', qoderPermissionMode: 123 },
    ]));
    expect(junk.find(b => b.larkAppId === 'app_junk')?.qoderPermissionMode).toBe('default');

    // Prototype-chain poison keys must also fail closed to default, never yolo.
    for (const poison of ['constructor', '__proto__']) {
      const parsedPoison = parseBotConfigsFromText(JSON.stringify([
        { larkAppId: `app_proto_${poison}`, larkAppSecret: 'secret', cliId: 'qodercli', qoderPermissionMode: poison },
      ]));
      expect(parsedPoison[0]?.qoderPermissionMode).toBe('default');
      const poisonArgs = createQodercliAdapter('/bin/true').buildArgs({
        sessionId: 'sess-proto', resume: false, workingDir: dir, promptInjection: 'none' as const,
        qoderPermissionMode: parsedPoison[0]?.qoderPermissionMode,
      });
      expect(permissionModeArg(poisonArgs)).toBe('default');
    }

    // Absent / empty stay "unset" so the legacy yolo/default parity is preserved.
    for (const raw of [undefined, '', '   ']) {
      const parsed = parseBotConfigsFromText(JSON.stringify([
        { larkAppId: `app_empty_${String(raw)}`, larkAppSecret: 'secret', cliId: 'qodercli', ...(raw === undefined ? {} : { qoderPermissionMode: raw }) },
      ]));
      expect(parsed[0]?.qoderPermissionMode).toBeUndefined();
    }

    // End-to-end through the real adapter: the typo'd config emits default, never yolo.
    const parsedTypo = parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'app_typo_e2e', larkAppSecret: 'secret', cliId: 'qodercli', qoderPermissionMode: 'acceptEdit' },
    ]))[0]!;
    const adapter = createQodercliAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-typo',
      resume: false,
      workingDir: dir,
      promptInjection: 'none' as const,
      // Mirror worker-pool: forward only when the parsed field is defined.
      ...(parsedTypo.qoderPermissionMode !== undefined
        ? { qoderPermissionMode: parsedTypo.qoderPermissionMode }
        : {}),
    });
    expect(permissionModeArg(args)).toBe('default');
  });

  it('validates qoderPermissionMode enum and disableCliBypass ceiling in bots-config-validation', () => {
    for (const mode of QODER_PERMISSION_MODES) {
      expect(validateBotConfigEntries([{
        larkAppId: 'app_valid',
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        qoderPermissionMode: mode,
      }])).toEqual({ ok: true, count: 1 });
    }

    const invalid = validateBotConfigEntries([{
      larkAppId: 'app_bad',
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      qoderPermissionMode: 'bogus',
    }]);
    expect(invalid.ok).toBe(false);

    const blocked = validateBotConfigEntries([{
      larkAppId: 'app_blocked',
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      disableCliBypass: true,
      qoderPermissionMode: 'yolo',
    }]);
    expect(blocked.ok).toBe(false);

    const blockedAlias = validateBotConfigEntries([{
      larkAppId: 'app_blocked_alias',
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      disableCliBypass: true,
      qoderPermissionMode: 'bypass_permissions',
    }]);
    expect(blockedAlias.ok).toBe(false);

    for (const safeMode of ['default', 'acceptEdits', 'auto', 'dontAsk'] as const) {
      expect(validateBotConfigEntries([{
        larkAppId: 'app_safe',
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        disableCliBypass: true,
        qoderPermissionMode: safeMode,
      }])).toEqual({ ok: true, count: 1 });
    }

    // Qoder constraints must not apply to non-Qoder CLIs: the loader drops the
    // stray field there, so a legacy/hand-edited value (even yolo + bypass)
    // must not fail validation and block restart.
    for (const cliId of ['claude-code', 'codex', 'dsh']) {
      expect(validateBotConfigEntries([{
        larkAppId: `app_non_qoder_${cliId}`,
        larkAppSecret: 'secret',
        cliId,
        disableCliBypass: true,
        qoderPermissionMode: 'yolo',
      }])).toEqual({ ok: true, count: 1 });
    }

    // null/blank are treated as unset by the loader and must be accepted by the
    // restart validator too (otherwise a loader-accepted config blocks restart).
    for (const blank of [null, '', '   ']) {
      expect(validateBotConfigEntries([{
        larkAppId: `app_blank_${String(blank).length}`,
        larkAppSecret: 'secret',
        cliId: 'qodercli',
        qoderPermissionMode: blank,
      }])).toEqual({ ok: true, count: 1 });
    }
  });

  it('validates qoderPermissionMode and disableCliBypass ceiling in core-only-bot-profile', () => {
    for (const mode of QODER_PERMISSION_MODES) {
      expect(validateCoreOnlyBotProfile({ qoderPermissionMode: mode })).toEqual({ qoderPermissionMode: mode });
    }
    expect(validateCoreOnlyBotProfile({ disableCliBypass: true, qoderPermissionMode: 'acceptEdits' }))
      .toEqual({ disableCliBypass: true, qoderPermissionMode: 'acceptEdits' });

    expect(() => validateCoreOnlyBotProfile({ qoderPermissionMode: 'bogus' }))
      .toThrow('invalid_core_bot_profile');
    expect(() => validateCoreOnlyBotProfile({ disableCliBypass: true, qoderPermissionMode: 'yolo' }))
      .toThrow('invalid_core_bot_profile');
  });
});

describe('bot-config-store (/botconfig) qoderPermissionMode invariants', () => {
  it('registers qoderPermissionMode in CONFIG_FIELDS and coerces camelCase + snake_case aliases', () => {
    const spec = findConfigField('qoderPermissionMode');
    expect(spec).toBeDefined();
    expect(CONFIG_FIELDS.some(f => f.key === 'qoderPermissionMode')).toBe(true);
    expect(spec!.kind).toBe('enum');
    expect(spec!.effect).toBe('next-session');
    expect(spec!.clearable).toBe(true);

    expect(coerceConfigValue(spec!, 'acceptEdits')).toEqual({ ok: true, value: 'acceptEdits' });
    expect(coerceConfigValue(spec!, 'accept_edits')).toEqual({ ok: true, value: 'acceptEdits' });
    expect(coerceConfigValue(spec!, 'dont_ask')).toEqual({ ok: true, value: 'dontAsk' });
    expect(coerceConfigValue(spec!, 'bypass_permissions')).toEqual({ ok: true, value: 'yolo' });
    expect(coerceConfigValue(spec!, 'invalid_mode')).toEqual({ ok: false, reason: 'invalid_enum' });
  });

  it('enforces CLI scoping, disableCliBypass ceiling, auto-clear on bypass enable, and unset', async () => {
    const dir = makeTempDir('botmux-qoder-store-');
    const configPath = join(dir, 'bots.json');
    const qoderAppId = 'test_qoder_perm_store_qoder';
    const claudeAppId = 'test_qoder_perm_store_claude';
    setTempBotsConfig(configPath);

    writeFileSync(configPath, JSON.stringify([
      { larkAppId: qoderAppId, larkAppSecret: 'secret', cliId: 'qodercli' },
      { larkAppId: claudeAppId, larkAppSecret: 'secret', cliId: 'claude-code' },
    ], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);

    const modeSpec = findConfigField('qoderPermissionMode')!;
    const bypassSpec = findConfigField('disableCliBypass')!;
    const cliSpec = findConfigField('cli')!;

    // Reject on non-qodercli bot.
    const wrongCli = await applyConfigField(claudeAppId, modeSpec, 'acceptEdits');
    expect(wrongCli).toEqual({ ok: false, reason: 'qoder_permission_mode_not_supported' });

    // Set yolo while bypass is off → persists.
    const setYolo = await applyConfigField(qoderAppId, modeSpec, 'yolo');
    expect(setYolo.ok).toBe(true);
    expect(getBot(qoderAppId).config.qoderPermissionMode).toBe('yolo');

    // Enabling disableCliBypass while qoderPermissionMode === 'yolo' auto-clears yolo (fails closed).
    const enableBypass = await applyConfigField(qoderAppId, bypassSpec, true);
    expect(enableBypass.ok).toBe(true);
    expect(getBot(qoderAppId).config.disableCliBypass).toBe(true);
    expect(getBot(qoderAppId).config.qoderPermissionMode).toBeUndefined();
    const rawAfterBypass = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(rawAfterBypass[0].disableCliBypass).toBe(true);
    expect(rawAfterBypass[0].qoderPermissionMode).toBeUndefined();

    // Setting yolo while disableCliBypass === true is rejected.
    const blockedYolo = await applyConfigField(qoderAppId, modeSpec, 'yolo');
    expect(blockedYolo).toEqual({ ok: false, reason: 'qoder_permission_mode_blocked_by_disable_cli_bypass' });

    // Non-yolo modes are allowed even when disableCliBypass === true.
    for (const safeMode of ['default', 'acceptEdits', 'auto', 'dontAsk'] as const) {
      const res = await applyConfigField(qoderAppId, modeSpec, safeMode);
      expect(res.ok).toBe(true);
      expect(getBot(qoderAppId).config.qoderPermissionMode).toBe(safeMode);
    }

    // Re-confirm enabling disableCliBypass keeps non-yolo mode intact.
    await applyConfigField(qoderAppId, bypassSpec, false);
    await applyConfigField(qoderAppId, modeSpec, 'acceptEdits');
    await applyConfigField(qoderAppId, bypassSpec, true);
    expect(getBot(qoderAppId).config.qoderPermissionMode).toBe('acceptEdits');

    // Unset clears qoderPermissionMode.
    const unset = await applyConfigField(qoderAppId, modeSpec, null);
    expect(unset.ok).toBe(true);
    expect(getBot(qoderAppId).config.qoderPermissionMode).toBeUndefined();

    // Switching CLI away from qodercli clears qoderPermissionMode.
    await applyConfigField(qoderAppId, modeSpec, 'auto');
    expect(getBot(qoderAppId).config.qoderPermissionMode).toBe('auto');
    const switchCli = await applyConfigField(qoderAppId, cliSpec, 'claude-code');
    expect(switchCli.ok).toBe(true);
    expect(getBot(qoderAppId).config.qoderPermissionMode).toBeUndefined();
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBeUndefined();
  });

  it('restores a retained qoder mode into memory when switching a non-qoder bot back to qoder', async () => {
    const dir = makeTempDir('botmux-qoder-restore-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_restore_store';
    setTempBotsConfig(configPath);
    // Non-qoder entry carrying a residual valid qoder mode on disk (legacy/hand edit).
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code', qoderPermissionMode: 'dontAsk' },
    ], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    // Loader drops the field from live memory for a non-qoder CLI.
    expect(getBot(appId).config.qoderPermissionMode).toBeUndefined();

    const cliSpec = findConfigField('cli')!;
    const switched = await applyConfigField(appId, cliSpec, 'qodercli');
    expect(switched.ok).toBe(true);

    // Disk keeps the canonical retained mode ...
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))[0];
    expect(raw.cliId).toBe('qodercli');
    expect(raw.qoderPermissionMode).toBe('dontAsk');
    // ... and live memory is restored so pre-restart sessions match post-reload.
    expect(getBot(appId).config.qoderPermissionMode).toBe('dontAsk');
  });

  it('fails closed to default when switching to qoder with an illegal residual mode', async () => {
    for (const illegal of ['acceptEdit', 'constructor', '__proto__']) {
      const dir = makeTempDir(`botmux-qoder-illegal-store-${illegal}`);
      const configPath = join(dir, 'bots.json');
      const appId = `test_qoder_illegal_store_${String(illegal).replace(/[^a-z]/gi, '')}`;
      setTempBotsConfig(configPath);
      writeFileSync(configPath, JSON.stringify([
        { larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code', qoderPermissionMode: illegal },
      ], null, 2));
      for (const cfg of loadBotConfigs()) registerBot(cfg);

      const cliSpec = findConfigField('cli')!;
      const switched = await applyConfigField(appId, cliSpec, 'qodercli');
      expect(switched.ok).toBe(true);
      // Present-but-invalid must become `default` (never deleted to unset -> legacy yolo).
      const raw = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(raw.qoderPermissionMode).toBe('default');
      expect(getBot(appId).config.qoderPermissionMode).toBe('default');
    }
  });

  it('reconciles qoder residual on an unrelated write: illegal -> default, non-qoder -> dropped', async () => {
    // Case 1: qoder bot with an out-of-process illegal residual. Any unrelated
    // write must canonicalize disk to default and publish default to memory.
    const illegalDir = makeTempDir('botmux-qoder-unrelated-illegal-');
    const illegalPath = join(illegalDir, 'bots.json');
    const illegalApp = 'test_qoder_unrelated_illegal';
    setTempBotsConfig(illegalPath);
    writeFileSync(illegalPath, JSON.stringify([{
      larkAppId: illegalApp, larkAppSecret: 'secret', cliId: 'qodercli', qoderPermissionMode: 'acceptEdit',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    const modelSpec = findConfigField('model')!;
    const unrelated1 = await applyConfigField(illegalApp, modelSpec, 'sonnet');
    expect(unrelated1.ok).toBe(true);
    expect(JSON.parse(readFileSync(illegalPath, 'utf8'))[0].qoderPermissionMode).toBe('default');
    expect(getBot(illegalApp).config.qoderPermissionMode).toBe('default');

    // Case 2: non-qoder bot carrying a residual valid qoder mode. An unrelated
    // write must drop it from disk and never re-inject it into live memory.
    const nonQoderDir = makeTempDir('botmux-qoder-unrelated-nonqoder-');
    const nonQoderPath = join(nonQoderDir, 'bots.json');
    const nonQoderApp = 'test_qoder_unrelated_nonqoder';
    setTempBotsConfig(nonQoderPath);
    writeFileSync(nonQoderPath, JSON.stringify([{
      larkAppId: nonQoderApp, larkAppSecret: 'secret', cliId: 'claude-code', qoderPermissionMode: 'dontAsk',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    expect(getBot(nonQoderApp).config.qoderPermissionMode).toBeUndefined();
    const unrelated2 = await applyConfigField(nonQoderApp, modelSpec, 'sonnet');
    expect(unrelated2.ok).toBe(true);
    expect(JSON.parse(readFileSync(nonQoderPath, 'utf8'))[0].qoderPermissionMode).toBeUndefined();
    expect(getBot(nonQoderApp).config.qoderPermissionMode).toBeUndefined();
  });

  it('keeps in-memory qoder mode aligned with disk under concurrent writes (commit order)', async () => {
    const dir = makeTempDir('botmux-qoder-concurrent-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_concurrent';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'secret', cliId: 'qodercli' },
    ], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    const modeSpec = findConfigField('qoderPermissionMode')!;

    // Many interleaved commits; the file lock orders disk commits. Memory must
    // follow that same commit order (published in onCommitted), never an older
    // post-lock continuation winning after a newer commit.
    const modes = Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? 'auto' : 'acceptEdits'));
    const results = await Promise.all(modes.map(mode => applyConfigField(appId, modeSpec, mode)));
    expect(results.every(r => r.ok)).toBe(true);

    const disk = JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode;
    const memory = getBot(appId).config.qoderPermissionMode;
    // Commit order is scheduler-dependent; the invariant is that memory follows
    // the actual last committed disk value (never an older inverted mirror).
    expect(['auto', 'acceptEdits']).toContain(disk);
    expect(memory).toBe(disk);
  });

  it('omits qoderPermissionMode from /botconfig snapshot for non-qoder bots but shows it for qoder', () => {
    const dir = makeTempDir('botmux-qoder-snapshot-');
    const configPath = join(dir, 'bots.json');
    const claudeApp = 'test_qoder_snapshot_claude';
    const qoderApp = 'test_qoder_snapshot_qoder';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: claudeApp, larkAppSecret: 'secret', cliId: 'claude-code' },
      { larkAppId: qoderApp, larkAppSecret: 'secret', cliId: 'qodercli', qoderPermissionMode: 'auto' },
    ], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);

    const claudeSnap = getConfigSnapshot(claudeApp);
    expect(claudeSnap.ok).toBe(true);
    if (claudeSnap.ok) {
      expect(claudeSnap.rows.some(r => r.key === 'qoderPermissionMode')).toBe(false);
    }
    const qoderSnap = getConfigSnapshot(qoderApp);
    expect(qoderSnap.ok).toBe(true);
    if (qoderSnap.ok) {
      expect(qoderSnap.rows.find(r => r.key === 'qoderPermissionMode')?.value).toBe('auto');
    }
  });
});

describe('dashboard PUT /api/bot-agent tri-state and bot-defaults UI projection', () => {
  it('supports absent/null/value tri-state, enforces disableCliBypass ceiling, and drops on CLI switch', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_perm_ipc_app';
    setTempBotsConfig(configPath);

    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;
    const oncallUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-default-oncall`;

    // Reject invalid mode.
    const bad = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '', qoderPermissionMode: 'bogus' }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'invalid_qoder_permission_mode' });

    // Set value (including alias normalization).
    const setAccept = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '', qoderPermissionMode: 'accept_edits' }),
    });
    expect(setAccept.status).toBe(200);
    expect(await setAccept.json()).toMatchObject({
      ok: true,
      cliId: 'qodercli',
      qoderPermissionMode: 'acceptEdits',
      disableCliBypass: false,
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBe('acceptEdits');

    // Absent field preserves existing stored value (tri-state: absent).
    const preserve = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '' }),
    });
    expect(preserve.status).toBe(200);
    expect(await preserve.json()).toMatchObject({ ok: true, qoderPermissionMode: 'acceptEdits' });

    // GET /api/bot-default-oncall reflects stored qoderPermissionMode and disableCliBypass.
    const snapshot = await fetch(oncallUrl);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({
      cliId: 'qodercli',
      qoderPermissionMode: 'acceptEdits',
      disableCliBypass: false,
    });

    // Null clears stored value (tri-state: null).
    const cleared = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '', qoderPermissionMode: null }),
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ ok: true, qoderPermissionMode: null });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBeUndefined();

    // Enable disableCliBypass on disk + memory, then verify yolo is blocked while auto is allowed.
    const bypassSpec = findConfigField('disableCliBypass')!;
    expect((await applyConfigField(appId, bypassSpec, true)).ok).toBe(true);

    const blockedYolo = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '', qoderPermissionMode: 'yolo' }),
    });
    expect(blockedYolo.status).toBe(400);
    expect(await blockedYolo.json()).toMatchObject({
      ok: false,
      error: 'qoder_permission_mode_blocked_by_disable_cli_bypass',
    });

    const allowedAuto = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '', qoderPermissionMode: 'auto' }),
    });
    expect(allowedAuto.status).toBe(200);
    expect(await allowedAuto.json()).toMatchObject({
      ok: true,
      qoderPermissionMode: 'auto',
      disableCliBypass: true,
    });

    // Switching away from qodercli drops qoderPermissionMode.
    const switched = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'claude-code', model: '' }),
    });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ cliId: 'claude-code', qoderPermissionMode: null });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBeUndefined();
    expect(getBot(appId).config.qoderPermissionMode).toBeUndefined();
  });

  it('restores a retained qoder mode to memory when a Dashboard PUT switches a non-qoder bot to qoder', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-restore-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_restore_ipc';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      qoderPermissionMode: 'dontAsk',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;

    // PUT switches CLI to qoder and omits qoderPermissionMode (same shape the
    // Dashboard sends when the field is untouched).
    const res = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, cliId: 'qodercli', qoderPermissionMode: 'dontAsk' });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBe('dontAsk');
    expect(getBot(appId).config.qoderPermissionMode).toBe('dontAsk');
  });

  it('fails closed to default on a Dashboard switch to qoder with an illegal residual mode', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-illegal-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_restore_ipc_illegal';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      qoderPermissionMode: 'acceptEdit',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;

    const res = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, qoderPermissionMode: 'default' });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBe('default');
    expect(getBot(appId).config.qoderPermissionMode).toBe('default');
  });

  it('mirrors a reconciled empty/default value on a model-only PUT after an out-of-process disk change', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-stale-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_restore_ipc_stale';
    setTempBotsConfig(configPath);
    // Live registry starts on yolo (memory), then disk is changed out-of-process
    // to an illegal value without reloading the registry.
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      qoderPermissionMode: 'yolo',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    expect(getBot(appId).config.qoderPermissionMode).toBe('yolo');
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      qoderPermissionMode: 'acceptEdit',
    }], null, 2));

    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;
    // Model-only save (cliId unchanged, qoderPermissionMode absent from body).
    const res = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, qoderPermissionMode: 'default' });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBe('default');
    // Stale in-memory yolo must be overwritten, not retained for the next fork.
    expect(getBot(appId).config.qoderPermissionMode).toBe('default');
  });

  it('clears a stale in-memory yolo when disk was cleared out-of-process and the field is absent', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-blank-stale-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_restore_ipc_blank';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      qoderPermissionMode: 'yolo',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    expect(getBot(appId).config.qoderPermissionMode).toBe('yolo');
    // Out-of-process clear (null) without reloading the registry.
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      qoderPermissionMode: null,
    }], null, 2));

    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;
    const res = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, qoderPermissionMode: null });
    expect(getBot(appId).config.qoderPermissionMode).toBeUndefined();
  });

  it('picks up an out-of-process disableCliBypass change in the response and memory on a model-only PUT', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-bypass-stale-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_restore_ipc_bypass';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      disableCliBypass: false,
      qoderPermissionMode: 'yolo',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    expect(getBot(appId).config.disableCliBypass).toBe(false);
    // Cross-process enable of the ceiling, without reloading registry memory.
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
      disableCliBypass: true,
      qoderPermissionMode: 'yolo',
    }], null, 2));

    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;
    const res = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'qodercli', model: '' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, disableCliBypass: true });
    expect(getBot(appId).config.disableCliBypass).toBe(true);
    // The locked entry's yolo under bypass is reconciled/removed on disk.
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBeUndefined();
  });

  it('ignores an invalid qoder value when the PUT targets a non-qoder CLI', async () => {
    const dir = makeTempDir('botmux-qoder-ipc-nonqoder-invalid-');
    const configPath = join(dir, 'bots.json');
    const appId = 'test_qoder_ipc_nonqoder_invalid';
    setTempBotsConfig(configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'qodercli',
    }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    setLarkAppId(appId);
    activeIpcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const agentUrl = `http://127.0.0.1:${activeIpcHandle.port}/api/bot-agent`;
    // Switch to claude-code while carrying an invalid qoder value: must not 400.
    const res = await fetch(agentUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'claude-code', model: '', qoderPermissionMode: 'acceptEdit' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, cliId: 'claude-code' });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].qoderPermissionMode).toBeUndefined();
  });

  it('projects qoderPermissionMode and disableCliBypass into bot-payload and bot-defaults UI helpers', () => {
    expect(qoderPermissionModeChoices(false)).toEqual(['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']);
    expect(qoderPermissionModeChoices(true)).toEqual(['default', 'acceptEdits', 'auto', 'dontAsk']);

    const withFallback = withConfiguredCliId(
      { larkAppId: 'app_1' },
      new Map([['app_1', { cliId: 'qodercli', qoderPermissionMode: 'acceptEdits', disableCliBypass: true }]]),
    );
    expect(withFallback.qoderPermissionMode).toBe('acceptEdits');
    expect(withFallback.disableCliBypass).toBe(true);

    const payload = botDefaultsPayload(
      {
        larkAppId: 'app_1',
        botName: 'QoderBot',
        cliId: 'qodercli',
        qoderPermissionMode: 'acceptEdits',
        disableCliBypass: true,
      },
      { cliId: 'qodercli', qoderPermissionMode: 'auto', disableCliBypass: true },
    );
    expect(payload.qoderPermissionMode).toBe('auto');
    expect(payload.disableCliBypass).toBe(true);

    // Explicit null from daemon clears stale fallback.
    const clearedPayload = botDefaultsPayload(
      {
        larkAppId: 'app_1',
        botName: 'QoderBot',
        cliId: 'qodercli',
        qoderPermissionMode: 'acceptEdits',
      },
      { cliId: 'qodercli', qoderPermissionMode: null },
    );
    expect(clearedPayload.qoderPermissionMode).toBeUndefined();

    const merged = mergeBotOncallFields(
      { larkAppId: 'app_1', cliId: 'qodercli', qoderPermissionMode: 'acceptEdits', disableCliBypass: false },
      { qoderPermissionMode: null, disableCliBypass: true },
    );
    expect(merged.qoderPermissionMode).toBeNull();
    expect(merged.disableCliBypass).toBe(true);

    expect(botModifiedSectionIds({
      larkAppId: 'app_1',
      cliId: 'qodercli',
      qoderPermissionMode: 'acceptEdits',
    }).has('agent')).toBe(true);
    expect(botModifiedSectionIds({
      larkAppId: 'app_1',
      cliId: 'qodercli',
      qoderPermissionMode: null,
    }).has('agent')).toBe(false);
  });
});

const realQoderBin = findRealQodercli();
const sourceQoderAuthDir = process.env.BOTMUX_REAL_QODER_AUTH_DIR?.trim()
  || join(homedir(), '.qoder', '.auth');

/**
 * The E2E must never let Qoder write tokens back to the real auth directory.
 * `cpSync(..., { recursive: true })` keeps symlinks as links (dereference
 * defaults to false), so a symlinked `.auth` root or token entry would make the
 * temp QODER_CONFIG_DIR point at real credentials. Walk with lstat and require
 * every entry to be a regular directory/file; any symlink makes the tree unsafe
 * to isolate and the E2E is skipped rather than copying through it.
 */
function authTreeIsRegularFilesystem(root: string): boolean {
  let st;
  try { st = lstatSync(root); } catch { return false; }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (!authTreeIsRegularFilesystem(full)) return false;
    } else if (!entry.isFile()) {
      return false;
    }
  }
  return true;
}

/** Materialize regular auth files by content (never symlinks) into dest. */
function materializeAuthRegularFiles(src: string, dest: string): boolean {
  const st = lstatSync(src);
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name);
    const d = join(dest, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (!materializeAuthRegularFiles(s, d)) return false;
    } else if (entry.isFile()) {
      copyFileSync(s, d);
    } else {
      return false;
    }
  }
  return true;
}

const canRunRealQoderE2E = Boolean(
  realQoderBin
  && existsSync(sourceQoderAuthDir)
  && authTreeIsRegularFilesystem(sourceQoderAuthDir),
);

describe.skipIf(!canRunRealQoderE2E)('real qodercli --acp E2E startup permission modes', () => {
  async function launchAndObserveMode(mode: QoderPermissionMode): Promise<string | undefined> {
    const root = makeTempDir(`botmux-qoder-real-e2e-${mode}-`);
    const cfgDir = join(root, 'qoder-cfg');
    const workDir = join(root, 'workspace');
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    // Materialize .auth as regular files into an isolated temp QODER_CONFIG_DIR;
    // never follow/copy symlinks so a token refresh cannot write real credentials.
    const authDest = join(cfgDir, '.auth');
    expect(materializeAuthRegularFiles(sourceQoderAuthDir, authDest)).toBe(true);

    const adapter = createQodercliAdapter(realQoderBin!);
    const args = adapter.buildArgs({
      sessionId: `real-e2e-${mode}`,
      resume: false,
      workingDir: workDir,
      promptInjection: 'none',
      qoderPermissionMode: mode,
      env: { QODER_CONFIG_DIR: cfgDir },
    });
    expect(permissionModeArg(args)).toBe(mode);

    const child = spawnTsScript(resolve('src/qoder-runner.ts'), args.slice(1), {
      env: {
        ...process.env,
        QODER_CONFIG_DIR: cfgDir,
      },
    });
    spawnedChildren.push(child);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr += String(chunk);
    });

    // qoder-runner lazily opens the ACP session (session/new + session/set_mode)
    // on the first framed turn; send a minimal turn to trigger ACP initialization.
    const frame = Buffer.from(JSON.stringify({
      type: 'message',
      content: 'Reply with OK.',
      turnId: `e2e-${mode}`,
    })).toString('base64');
    child.stdin.write(`::botmux-qodercli:${frame}\n`);

    const deadline = Date.now() + 30_000;
    let observed: string | undefined;
    while (Date.now() < deadline) {
      const runtimeMarkers = parseOsc777Markers(stdout).filter(m => m.kind === 'runtime');
      const matched = runtimeMarkers.find(m => m.payload?.mode === mode);
      if (matched) {
        observed = matched.payload.mode;
        break;
      }
      if (child.exitCode !== null) {
        throw new Error(`qoder-runner exited early (${child.exitCode}) before reporting mode ${mode}: ${stderr}`);
      }
      await new Promise(r => setTimeout(r, 150));
    }

    await terminateChild(child);
    if (!observed) {
      const seenModes = parseOsc777Markers(stdout)
        .filter(m => m.kind === 'runtime')
        .map(m => m.payload?.mode);
      throw new Error(`Timed out waiting for runtime.mode=${mode}; seen=${JSON.stringify(seenModes)} stderr=${stderr}`);
    }
    return observed;
  }

  it('launches real qodercli --acp with --permission-mode acceptEdits and observes runtime.mode === acceptEdits', async () => {
    expect(await launchAndObserveMode('acceptEdits')).toBe('acceptEdits');
  }, 60_000);

  it('launches real qodercli --acp with --permission-mode auto and observes runtime.mode === auto', async () => {
    expect(await launchAndObserveMode('auto')).toBe('auto');
  }, 60_000);
});
