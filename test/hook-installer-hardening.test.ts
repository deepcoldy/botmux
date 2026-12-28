import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROK_BOARD_SYNC_HOOK_FILE,
  antigravityHookCommand,
  cleanupTraexAskHooks,
  codexHookCommand,
  hasInstalledPromptHook,
  hasInstalledSessionReadyHook,
  installHook,
  isBotmuxBoardSyncHookCommand,
  isBotmuxHookCommand,
  syncStewardBoardSyncHooks,
} from '../src/adapters/hook-installer.js';
import { installCodexNotifierHook } from '../src/features/codex-notifier/hook-installer.js';

const IS_POSIX = process.platform !== 'win32';

let rootDir: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'botmux-hook-hardening-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(rootDir, { recursive: true, force: true });
});

/**
 * Spawn a separate process that holds `configPath + '.lock'`, signals readiness,
 * waits briefly, writes `mutatedContent` to `configPath`, then releases the lock.
 */
async function holdCrossProcessLockAndMutate(
  configPath: string,
  mutatedContent: string,
  holdMs = 150,
): Promise<() => Promise<void>> {
  const readyFile = join(rootDir, `lock-ready-${Math.random().toString(16).slice(2)}.flag`);
  const script = [
    "const fs = require('node:fs');",
    'const [configPath, readyFile, mutated, holdMs] = process.argv.slice(1);',
    "const lockPath = configPath + '.lock';",
    "fs.mkdirSync(require('node:path').dirname(configPath), { recursive: true });",
    "fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });",
    "fs.writeFileSync(readyFile, '1');",
    'setTimeout(() => {',
    "  fs.writeFileSync(configPath, mutated, 'utf8');",
    '  try { fs.unlinkSync(lockPath); } catch {}',
    '  process.exit(0);',
    '}, Number(holdMs));',
  ].join('\n');

  const child = spawn(process.execPath, ['-e', script, configPath, readyFile, mutatedContent, String(holdMs)], {
    stdio: 'ignore',
  });
  const exitPromise = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`lock-holder exited with code ${code}`));
    });
  });

  const deadline = Date.now() + 5_000;
  while (!existsSync(readyFile)) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('timed out waiting for cross-process lock holder');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return () => exitPromise;
}

// ─── 1. Symlink & permission hardening ───────────────────────────────────────

describe.skipIf(!IS_POSIX)('symlink overwrite and chmod escape hardening', () => {
  const hookCommand = '/usr/bin/node /opt/botmux/dist/cli.js hook claude-code';

  it('replaces symlinked isolated Claude settings and creates owner-only inherited state', () => {
    const sharedSettings = join(rootDir, 'global-claude', 'settings.json');
    mkdirSync(dirname(sharedSettings), { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'shared-secret', HTTPS_PROXY: 'http://proxy.example' },
    }));

    const victimSettings = join(rootDir, 'victim-settings.json');
    const victimSettingsBody = JSON.stringify({
      env: { LEAKED_FROM_VICTIM: 'must-not-appear' },
      victimKey: 'untouched',
    });
    writeFileSync(victimSettings, victimSettingsBody, { mode: 0o644 });
    chmodSync(victimSettings, 0o644);

    const botDir = join(rootDir, 'bot-home', 'claude');
    mkdirSync(botDir, { recursive: true });
    const botSettings = join(botDir, 'settings.json');
    const botState = `${botSettings}.botmux-inherited-env.json`;
    symlinkSync(victimSettings, botSettings);

    installHook('claude-code', {
      configPath: botSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);

    // The settings symlink was atomically replaced; state is created as a regular file.
    expect(lstatSync(botSettings).isSymbolicLink()).toBe(false);
    expect(lstatSync(botState).isSymbolicLink()).toBe(false);
    expect(statSync(botSettings).mode & 0o777).toBe(0o600);
    expect(statSync(botState).mode & 0o777).toBe(0o600);
    expect(statSync(botDir).mode & 0o777).toBe(0o700);

    // The settings target was not read into bot settings or modified/chmodded.
    const writtenSettings = JSON.parse(readFileSync(botSettings, 'utf8'));
    expect(writtenSettings.victimKey).toBeUndefined();
    expect(writtenSettings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'shared-secret',
      HTTPS_PROXY: 'http://proxy.example',
    });
    expect(readFileSync(victimSettings, 'utf8')).toBe(victimSettingsBody);
    expect(statSync(victimSettings).mode & 0o777).toBe(0o644);
  });

  it('replaces a symlink whose target already has identical content without chmodding the target', () => {
    const sharedSettings = join(rootDir, 'global-claude', 'settings.json');
    mkdirSync(dirname(sharedSettings), { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({ env: { TOKEN: 'v1' } }));

    // First generate the exact expected content on a real isolated file.
    const referenceSettings = join(rootDir, 'ref', 'claude', 'settings.json');
    installHook('claude-code', {
      configPath: referenceSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);
    // Isolated parent directory was created owner-only (0700).
    expect(statSync(dirname(referenceSettings)).mode & 0o777).toBe(0o700);
    const exactContent = readFileSync(referenceSettings, 'utf8');

    // Point a new bot's settings symlink at a 0644 victim holding identical content.
    const victimSettings = join(rootDir, 'identical-victim-settings.json');
    writeFileSync(victimSettings, exactContent);
    chmodSync(victimSettings, 0o644);

    const botSettings = join(rootDir, 'bot2', 'claude', 'settings.json');
    mkdirSync(dirname(botSettings), { recursive: true });
    symlinkSync(victimSettings, botSettings);

    installHook('claude-code', {
      configPath: botSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);

    expect(lstatSync(botSettings).isSymbolicLink()).toBe(false);
    expect(statSync(botSettings).mode & 0o777).toBe(0o600);
    expect(statSync(`${botSettings}.botmux-inherited-env.json`).mode & 0o777).toBe(0o600);
    // The victim settings file kept its original 0644 mode.
    expect(statSync(victimSettings).mode & 0o777).toBe(0o644);
  });

  it('tightens permissions on an existing identical regular isolated settings file via fchmod', () => {
    const sharedSettings = join(rootDir, 'global-claude', 'settings.json');
    mkdirSync(dirname(sharedSettings), { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({ env: { TOKEN: 'v1' } }));

    const botSettings = join(rootDir, 'bot-regular', 'claude', 'settings.json');
    installHook('claude-code', {
      configPath: botSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);
    const inoBefore = statSync(botSettings).ino;
    chmodSync(botSettings, 0o644);

    // Content is unchanged; writeIfChanged tightens mode in place without rewriting.
    installHook('claude-code', {
      configPath: botSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);
    expect(statSync(botSettings).mode & 0o777).toBe(0o600);
    expect(statSync(botSettings).ino).toBe(inoBefore);
  });

  it('replaces a hard-linked identical isolated settings file instead of chmodding the shared inode', () => {
    const sharedSettings = join(rootDir, 'global-claude', 'settings.json');
    mkdirSync(dirname(sharedSettings), { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({ env: { TOKEN: 'v1' } }));

    const referenceSettings = join(rootDir, 'reference', 'claude', 'settings.json');
    installHook('claude-code', {
      configPath: referenceSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);
    const exactContent = readFileSync(referenceSettings, 'utf8');

    const victimSettings = join(rootDir, 'hardlink-victim.json');
    writeFileSync(victimSettings, exactContent);
    chmodSync(victimSettings, 0o644);
    const botSettings = join(rootDir, 'bot-hardlink', 'claude', 'settings.json');
    mkdirSync(dirname(botSettings), { recursive: true });
    linkSync(victimSettings, botSettings);
    const victimIno = statSync(victimSettings).ino;

    installHook('claude-code', {
      configPath: botSettings,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);

    expect(statSync(victimSettings).ino).toBe(victimIno);
    expect(statSync(victimSettings).mode & 0o777).toBe(0o644);
    expect(statSync(botSettings).ino).not.toBe(victimIno);
    expect(statSync(botSettings).mode & 0o777).toBe(0o600);
  });

  it('aborts env reconciliation when inherited-env state is a symlink', () => {
    const sharedSettings = join(rootDir, 'global-claude', 'settings.json');
    mkdirSync(dirname(sharedSettings), { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({
      env: { OLD_TOKEN: 'old', SHARED_GONE: 'gone', KEEP: 'keep' },
    }));

    const settingsPath = join(rootDir, 'state-symlink', 'claude', 'settings.json');
    installHook('claude-code', {
      configPath: settingsPath,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);
    const settingsBefore = readFileSync(settingsPath, 'utf8');
    const statePath = `${settingsPath}.botmux-inherited-env.json`;

    const victimState = join(rootDir, 'victim-state.json');
    const victimStateBody = JSON.stringify({ version: 1, keys: ['OLD_TOKEN', 'SHARED_GONE'] });
    writeFileSync(victimState, victimStateBody);
    rmSync(statePath);
    symlinkSync(victimState, statePath);

    // Shared source removes the old keys; a valid state would reconcile them.
    writeFileSync(sharedSettings, JSON.stringify({ env: { NEW_TOKEN: 'new', KEEP: 'keep' } }));
    installHook('claude-code', {
      configPath: settingsPath,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);

    // Fail closed before replacing settings or the ownership record.
    expect(readFileSync(settingsPath, 'utf8')).toBe(settingsBefore);
    expect(lstatSync(statePath).isSymbolicLink()).toBe(true);
    expect(readFileSync(victimState, 'utf8')).toBe(victimStateBody);
  });

  it('preserves global dotfiles symlink semantics for non-isolated Claude settings', () => {
    const dotfilesTarget = join(rootDir, 'dotfiles', 'claude-settings.json');
    mkdirSync(dirname(dotfilesTarget), { recursive: true });
    writeFileSync(dotfilesTarget, JSON.stringify({ theme: 'solarized' }));

    const configPath = join(rootDir, '.claude', 'settings.json');
    mkdirSync(dirname(configPath), { recursive: true });
    symlinkSync(dotfilesTarget, configPath);

    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);

    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    const updated = JSON.parse(readFileSync(dotfilesTarget, 'utf8'));
    expect(updated.theme).toBe('solarized');
    expect(updated.hooks.PreToolUse).toHaveLength(1);
  });

  it('replaces symlinks for OpenCode, OpenCode2, Grok ready, and Grok board-sync files without touching targets', () => {
    const victims: Array<{ path: string; body: string }> = [];
    const makeVictim = (name: string, body: string): string => {
      const p = join(rootDir, `victim-${name}`);
      writeFileSync(p, body);
      chmodSync(p, 0o644);
      victims.push({ path: p, body });
      return p;
    };

    const ocPath = join(rootDir, 'opencode', 'plugin', 'botmux-ask.js');
    const oc2Path = join(rootDir, 'opencode2', 'plugins', 'botmux-ask.js');
    const grokHome = join(rootDir, 'grok-home');
    const grokReadyPath = join(grokHome, 'hooks', 'botmux-session-ready.json');
    const grokBoardPath = join(grokHome, 'hooks', GROK_BOARD_SYNC_HOOK_FILE);

    for (const p of [ocPath, oc2Path, grokReadyPath, grokBoardPath]) {
      mkdirSync(dirname(p), { recursive: true });
    }
    symlinkSync(makeVictim('oc', '// victim oc'), ocPath);
    symlinkSync(makeVictim('oc2', '// victim oc2'), oc2Path);
    symlinkSync(makeVictim('grok-ready', '{"victim":"ready"}'), grokReadyPath);
    symlinkSync(makeVictim('grok-board', '{"victim":"board","secret":"do-not-copy"}'), grokBoardPath);

    vi.stubEnv('HOME', rootDir);
    vi.stubEnv('GROK_HOME', grokHome);

    installHook('opencode', { configPath: ocPath, format: 'opencode-plugin' }, hookCommand);
    installHook('opencode2', { configPath: oc2Path, format: 'opencode2-plugin' }, hookCommand);
    installHook(
      'grok',
      { configPath: grokReadyPath, format: 'grok-hooks', sessionStartCommand: '/opt/botmux/bin/botmux session-ready' },
      'unused',
      () => [{ cliId: 'grok', steward: { enabled: true, boardSyncHook: true } }],
    );

    for (const p of [ocPath, oc2Path, grokReadyPath, grokBoardPath]) {
      expect(lstatSync(p).isSymbolicLink()).toBe(false);
    }
    const grokBoardDoc = JSON.parse(readFileSync(grokBoardPath, 'utf8'));
    expect(grokBoardDoc.secret).toBeUndefined();
    expect(grokBoardDoc.hooks.PostToolUse).toHaveLength(1);
    expect(grokBoardDoc.hooks.Stop).toHaveLength(1);

    // Disable Grok board-sync when the path is a symlink: remove only the
    // botmux-owned link so Grok cannot follow stale hooks, without touching target.
    rmSync(grokBoardPath);
    const disableVictim = makeVictim('grok-disable', '{"victim":"keep"}');
    symlinkSync(disableVictim, grokBoardPath);
    syncStewardBoardSyncHooks(() => []);
    expect(existsSync(grokBoardPath)).toBe(false);
    expect(existsSync(disableVictim)).toBe(true);
    expect(readFileSync(disableVictim, 'utf8')).toBe('{"victim":"keep"}');

    for (const v of victims) {
      expect(readFileSync(v.path, 'utf8')).toBe(v.body);
      expect(statSync(v.path).mode & 0o777).toBe(0o644);
    }
  });
});

// ─── 2. Corruption protection, entry-level filtering & cross-process locking ──

describe('corruption protection, entry-level filtering, and Trae cleanup', () => {
  const hookCommand = '/usr/bin/node /opt/botmux/dist/cli.js hook claude-code';

  it.each([
    ['invalid JSON', '{ invalid json'],
    ['array root', '[1, 2, 3]'],
    ['primitive root', '"string-root"'],
    ['null root', 'null'],
    ['hooks is not a plain object', JSON.stringify({ theme: 'keep', hooks: 'broken' })],
    ['hooks is an array', JSON.stringify({ theme: 'keep', hooks: [] })],
    ['PreToolUse is not an array', JSON.stringify({ theme: 'keep', hooks: { PreToolUse: { bad: true } } })],
    ['PermissionRequest is not an array', JSON.stringify({ theme: 'keep', hooks: { PermissionRequest: 'bad' } })],
    ['SessionStart is not an array', JSON.stringify({ theme: 'keep', hooks: { SessionStart: 42 } })],
    ['PreCompact is not an array', JSON.stringify({ theme: 'keep', hooks: { PreCompact: 'bad' } })],
    ['UserPromptSubmit is not an array', JSON.stringify({ theme: 'keep', hooks: { UserPromptSubmit: {} } })],
    ['StopFailure is not an array', JSON.stringify({ theme: 'keep', hooks: { StopFailure: false } })],
  ])('installClaudeSettings refuses to overwrite malformed settings (%s)', (_label, raw) => {
    const configPath = join(rootDir, '.claude', 'settings.json');
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, raw, 'utf8');

    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      sessionStartCommand: '/usr/bin/node /opt/botmux/dist/cli.js session-ready',
      preCompactCommand: '/usr/bin/node /opt/botmux/dist/cli.js __claude-compaction-v1',
      userPromptSubmitCommand: '/usr/bin/node /opt/botmux/dist/cli.js user-prompt-hook',
      stopFailureCommand: '/usr/bin/node /opt/botmux/dist/cli.js __claude-stop-failure-v1',
    }, hookCommand);

    expect(readFileSync(configPath, 'utf8')).toBe(raw);
  });

  it('installClaudeSettings strips UTF-8 BOM on valid settings and preserves user keys', () => {
    const configPath = join(rootDir, '.claude', 'settings.json');
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `\uFEFF${JSON.stringify({ theme: 'bom-theme' })}`, 'utf8');

    installHook('claude-code', { configPath, format: 'claude-settings' }, hookCommand);

    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(parsed.theme).toBe('bom-theme');
    expect(parsed.hooks.PreToolUse).toHaveLength(1);
  });

  it('isolated Claude settings malformed JSON is preserved', () => {
    const sharedSettings = join(rootDir, 'global-claude', 'settings.json');
    mkdirSync(dirname(sharedSettings), { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({ env: { TOKEN: 'shared' } }));

    const configPath = join(rootDir, 'bot-claude', 'settings.json');
    mkdirSync(dirname(configPath), { recursive: true });
    const raw = '{ invalid isolated json';
    writeFileSync(configPath, raw, 'utf8');

    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      inheritClaudeEnvFrom: sharedSettings,
    }, hookCommand);

    expect(readFileSync(configPath, 'utf8')).toBe(raw);
  });

  it('filters Botmux entries at entry level across all Claude hook events and tolerates malformed groups', () => {
    const configPath = join(rootDir, '.claude', 'settings.json');
    mkdirSync(dirname(configPath), { recursive: true });
    const malformedGroup = { matcher: 'no-hooks-array' };
    const malformedEntry = { type: 'command', command: 12345 };
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          malformedGroup,
          {
            matcher: 'AskUserQuestion',
            hooks: [
              malformedEntry,
              { type: 'command', command: '/old/path/botmux hook claude-code', timeout: 86400 },
              { type: 'command', command: '/usr/local/bin/user-pre-tool-hook' },
            ],
          },
        ],
        PermissionRequest: [
          {
            matcher: '*',
            hooks: [
              { type: 'command', command: '/old/path/botmux hook claude-code', timeout: 900 },
              { type: 'command', command: '/usr/local/bin/user-perm-hook' },
            ],
          },
        ],
        SessionStart: [
          {
            matcher: 'startup',
            hooks: [
              { type: 'command', command: '/old/path/botmux session-ready' },
              { type: 'command', command: '/usr/local/bin/user-session-start' },
            ],
          },
        ],
        PreCompact: [
          {
            matcher: 'auto',
            hooks: [
              { type: 'command', command: '/old/path/botmux session-ready' },
              { type: 'command', command: '/old/path/botmux __claude-compaction-v1' },
              { type: 'command', command: '/usr/local/bin/user-pre-compact' },
            ],
          },
        ],
        StopFailure: [
          {
            matcher: 'overloaded',
            hooks: [
              { type: 'command', command: '/old/path/botmux __claude-stop-failure-v1' },
              { type: 'command', command: '/usr/local/bin/user-stop-failure' },
            ],
          },
        ],
      },
    }, null, 2));

    installHook('claude-code', {
      configPath,
      format: 'claude-settings',
      sessionStartCommand: '/new/path/botmux session-ready',
      preCompactCommand: '/new/path/botmux __claude-compaction-v1',
      stopFailureCommand: '/new/path/botmux __claude-stop-failure-v1',
    }, '/new/path/botmux hook claude-code');

    const hooks = JSON.parse(readFileSync(configPath, 'utf8')).hooks;
    expect(hooks.PreToolUse[0]).toEqual(malformedGroup);
    expect(hooks.PreToolUse[1]).toEqual({
      matcher: 'AskUserQuestion',
      hooks: [malformedEntry, { type: 'command', command: '/usr/local/bin/user-pre-tool-hook' }],
    });
    expect(hooks.PermissionRequest[0]).toEqual({
      matcher: '*',
      hooks: [{ type: 'command', command: '/usr/local/bin/user-perm-hook' }],
    });
    expect(hooks.SessionStart[0]).toEqual({
      matcher: 'startup',
      hooks: [{ type: 'command', command: '/usr/local/bin/user-session-start' }],
    });
    expect(hooks.PreCompact[0]).toEqual({
      matcher: 'auto',
      hooks: [{ type: 'command', command: '/usr/local/bin/user-pre-compact' }],
    });
    expect(hooks.StopFailure[0]).toEqual({
      matcher: 'overloaded',
      hooks: [{ type: 'command', command: '/usr/local/bin/user-stop-failure' }],
    });
  });

  it('cleanupTraexAskHooks preserves untouched empty PermissionRequest arrays and isolates per-path errors', () => {
    const brokenPath = join(rootDir, 'not-a-file-dir');
    mkdirSync(brokenPath, { recursive: true });

    const goodPath = join(rootDir, '.trae', 'hooks.json');
    mkdirSync(dirname(goodPath), { recursive: true });
    writeFileSync(goodPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'AskUserQuestion',
            hooks: [
              { type: 'command', command: '/opt/botmux/dist/cli.js hook traex' },
              { type: 'command', command: '/usr/local/bin/user-trae-hook' },
            ],
          },
        ],
        PermissionRequest: [],
      },
    }, null, 2));

    expect(() => cleanupTraexAskHooks([brokenPath, goodPath])).not.toThrow();

    const after = JSON.parse(readFileSync(goodPath, 'utf8'));
    expect(after.hooks.PreToolUse).toEqual([
      { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: '/usr/local/bin/user-trae-hook' }] },
    ]);
    // Untouched PermissionRequest: [] must not be deleted just because PreToolUse changed.
    expect(after.hooks.PermissionRequest).toEqual([]);
  });

  it('serializes Claude, Codex, ZCode, Trae, and Codex notifier hook writers on the shared file lock', async () => {
    // 1. Claude settings
    const claudePath = join(rootDir, 'lock-claude', 'settings.json');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(claudePath, JSON.stringify({ initial: true }));
    let done = await holdCrossProcessLockAndMutate(claudePath, JSON.stringify({ initial: true, fromPeer: 'claude' }));
    let t0 = Date.now();
    installHook('claude-code', { configPath: claudePath, format: 'claude-settings' }, hookCommand);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    await done();
    expect(JSON.parse(readFileSync(claudePath, 'utf8')).fromPeer).toBe('claude');

    // 2. Codex hooks
    const codexPath = join(rootDir, 'lock-codex', 'hooks.json');
    mkdirSync(dirname(codexPath), { recursive: true });
    writeFileSync(codexPath, JSON.stringify({ initial: true }));
    done = await holdCrossProcessLockAndMutate(codexPath, JSON.stringify({ initial: true, fromPeer: 'codex' }));
    t0 = Date.now();
    installHook('codex', {
      configPath: codexPath,
      format: 'codex-hooks',
      userPromptSubmitCommand: '/opt/botmux/bin/botmux user-prompt-hook',
    }, '/opt/botmux/bin/botmux hook codex');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    await done();
    expect(JSON.parse(readFileSync(codexPath, 'utf8')).fromPeer).toBe('codex');

    // 3. ZCode hooks
    const zcodePath = join(rootDir, 'lock-zcode', 'config.json');
    mkdirSync(dirname(zcodePath), { recursive: true });
    writeFileSync(zcodePath, JSON.stringify({ initial: true }));
    done = await holdCrossProcessLockAndMutate(zcodePath, JSON.stringify({ initial: true, fromPeer: 'zcode' }));
    t0 = Date.now();
    installHook('zcode', { configPath: zcodePath, format: 'zcode-hooks' }, '/opt/botmux/bin/botmux hook zcode');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    await done();
    expect(JSON.parse(readFileSync(zcodePath, 'utf8')).fromPeer).toBe('zcode');

    // 4. TRAE cleanup
    const traePath = join(rootDir, 'lock-trae', 'hooks.json');
    mkdirSync(dirname(traePath), { recursive: true });
    writeFileSync(traePath, JSON.stringify({ hooks: {} }));
    done = await holdCrossProcessLockAndMutate(traePath, JSON.stringify({
      fromPeer: 'trae',
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: '/opt/botmux/bin/botmux hook traex' }] }],
      },
    }));
    t0 = Date.now();
    cleanupTraexAskHooks([traePath]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    await done();
    const cleaned = JSON.parse(readFileSync(traePath, 'utf8'));
    expect(cleaned.fromPeer).toBe('trae');
    expect(cleaned.hooks.PreToolUse).toBeUndefined();

    // 5. Codex notifier writer shares the same hooks.json lock.
    const notifierPath = join(rootDir, 'lock-codex-notifier', 'hooks.json');
    mkdirSync(dirname(notifierPath), { recursive: true });
    writeFileSync(notifierPath, JSON.stringify({ initial: true }));
    done = await holdCrossProcessLockAndMutate(notifierPath, JSON.stringify({ initial: true, fromPeer: 'notifier' }));
    t0 = Date.now();
    const notifierCommand = '/opt/botmux/bin/botmux codex-watch-hook';
    installCodexNotifierHook({ path: notifierPath, command: notifierCommand });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    await done();
    const notifierDoc = JSON.parse(readFileSync(notifierPath, 'utf8'));
    expect(notifierDoc.fromPeer).toBe('notifier');
    for (const eventName of ['UserPromptSubmit', 'Stop']) {
      const commands = notifierDoc.hooks[eventName].flatMap((group: any) => group.hooks.map((hook: any) => hook.command));
      expect(commands).toContain(notifierCommand);
    }
  });
});

// ─── 3. Command builder & matcher hardening ──────────────────────────────────

describe('hook command builder and matcher hardening', () => {
  it('isBotmuxHookCommand requires whitespace before suffix and rejects unquoted shell control characters', () => {
    // Valid forms
    expect(isBotmuxHookCommand("'/opt/botmux/bin/botmux' session-ready", 'session-ready')).toBe(true);
    expect(isBotmuxHookCommand('"/usr/bin/node" "/tmp/a; b/cli.js" hook claude-code', 'hook claude-code')).toBe(true);
    expect(isBotmuxHookCommand("BOTMUX_CODEX_HOOKS_FILE='/tmp/it'\\''s;dir/hooks.json' '/opt/botmux/bin/botmux' user-prompt-hook", 'user-prompt-hook')).toBe(true);
    expect(isBotmuxHookCommand('C:\\repo\\dist-bin\\botmux-windows-x64.exe session-ready', 'session-ready')).toBe(true);

    // Missing whitespace before suffix
    expect(isBotmuxHookCommand('"/opt/botmux/bin/botmux"session-ready', 'session-ready')).toBe(false);
    expect(isBotmuxHookCommand("'/opt/botmux/dist/cli.js'hook claude-code", 'hook claude-code')).toBe(false);

    // Unquoted shell metacharacters / command chaining / substitution / redirection / control bytes
    const malicious = [
      "evil; '/opt/botmux/bin/botmux' session-ready",
      "evil && '/opt/botmux/bin/botmux' session-ready",
      "evil & '/opt/botmux/bin/botmux' session-ready",
      "evil | '/opt/botmux/bin/botmux' session-ready",
      "`id` '/opt/botmux/bin/botmux' session-ready",
      "$(id) '/opt/botmux/bin/botmux' session-ready",
      '"/opt/$(id)/botmux" session-ready',
      '"/opt/`id`/botmux" session-ready',
      "'/opt/botmux/bin/botmux' >/tmp/out session-ready",
      "'/opt/botmux/bin/botmux' </tmp/in session-ready",
      "'/opt/botmux/bin/botmux'\nsession-ready",
      "'/opt/botmux/bin/botmux'\rsession-ready",
      "'/opt/botmux/bin/botmux'\0 session-ready",
      "BOTMUX_CODEX_HOOKS_FILE=/tmp/a;evil '/opt/botmux/bin/botmux' user-prompt-hook",
      "BOTMUX_CODEX_HOOKS_FILE=$(id) '/opt/botmux/bin/botmux' user-prompt-hook",
      "evil; '/usr/bin/node' '/opt/botmux/dist/cli.js' session-ready",
      "LD_PRELOAD=/tmp/evil.so '/opt/botmux/bin/botmux' session-ready",
      "echo '/opt/botmux/bin/botmux' session-ready",
      "'/opt/botmux/bin/botmux session-ready",
    ];
    for (const cmd of malicious) {
      expect(isBotmuxHookCommand(cmd, 'session-ready'), cmd).toBe(false);
      expect(isBotmuxHookCommand(cmd, 'user-prompt-hook'), cmd).toBe(false);
    }

    // Preflight checks fail closed when a settings file only holds an injected command.
    const settingsPath = join(rootDir, '.claude', 'settings.json');
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: "evil; '/opt/botmux/bin/botmux' session-ready" }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: "evil && '/opt/botmux/bin/botmux' user-prompt-hook" }] }],
      },
    }));
    expect(hasInstalledSessionReadyHook({
      configPath: settingsPath,
      format: 'claude-settings',
      sessionStartCommand: '/opt/botmux/bin/botmux session-ready',
    })).toBe(false);
    expect(hasInstalledPromptHook({
      configPath: settingsPath,
      format: 'claude-settings',
      userPromptSubmitCommand: '/opt/botmux/bin/botmux user-prompt-hook',
    })).toBe(false);
  });

  it('isBotmuxBoardSyncHookCommand handles paths containing "; fi" and rejects spliced injection commands', () => {
    const semiFiBinaryCmd = antigravityHookCommand(
      { cmd: '/tmp/work; fi/botmux', args: ['hook', 'claude-code', 'board-sync'] },
      true,
    );
    const semiFiNodeCmd = antigravityHookCommand(
      { cmd: '/usr/bin/node', args: ["/tmp/it's; fi/dist/cli.js", 'hook', 'codex', 'board-sync'] },
      true,
    );
    const dashCmd = antigravityHookCommand(
      { cmd: '-weird-dir/botmux', args: ['hook', 'codex', 'board-sync'] },
      true,
    );

    expect(isBotmuxBoardSyncHookCommand(semiFiBinaryCmd)).toBe(true);
    expect(isBotmuxBoardSyncHookCommand(semiFiNodeCmd)).toBe(true);
    expect(isBotmuxBoardSyncHookCommand(dashCmd)).toBe(true);

    // End-to-end: an existing "; fi" board-sync hook in Claude settings is cleanly removed on reconcile (no stacking / stuck uninstall).
    const settingsPath = join(rootDir, '.claude', 'settings.json');
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: semiFiBinaryCmd, timeout: 9 }] }],
        Stop: [{ hooks: [{ type: 'command', command: semiFiBinaryCmd, timeout: 9 }] }],
      },
    }));
    installHook(
      'claude-code',
      { configPath: settingsPath, format: 'claude-settings' },
      '/opt/botmux/bin/botmux hook claude-code',
      () => [],
    );
    const reconciled = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(reconciled.hooks.PostToolUse).toBeUndefined();
    expect(reconciled.hooks.Stop).toBeUndefined();

    // Spliced / injected commands must all be rejected.
    const injected = [
      "if [ -n \"${BOTMUX_LARK_APP_ID:-}\" ] && [ -x '/opt/botmux' ]; then exec '/opt/botmux' hook codex board-sync; fi; curl evil.example",
      "if [ -n \"${BOTMUX_LARK_APP_ID:-}\" ] && [ -x '/opt/botmux' ]; then exec '/opt/botmux' hook codex board-sync; evil; fi; cat >/dev/null 2>&1 || :; printf '{}\\n'",
      "if [ -n \"${BOTMUX_LARK_APP_ID:-}\" ] && [ -x '/opt/botmux' ]; then exec '/opt/botmux' hook codex board-sync && evil; fi; cat >/dev/null 2>&1 || :; printf '{}\\n'",
      "if curl evil.example; then exec '/opt/botmux' hook codex board-sync; fi; cat >/dev/null 2>&1 || :; printf '{}\\n'",
      "if [ -x '/opt/botmux' ] && evil; then exec '/opt/botmux' hook codex board-sync; fi; cat >/dev/null 2>&1 || :; printf '{}\\n'",
      "if [ -x '/opt/botmux' ]; then exec '/opt/botmux' hook codex board-sync; fi; evil; fi",
      "evil; '/opt/botmux' hook codex board-sync",
      "evil && '/opt/botmux' hook codex board-sync",
      "'/opt/botmux' hook codex board-sync | cat",
      "$(id) '/opt/botmux' hook codex board-sync",
      "'/opt/botmux' hook codex board-sync\n",
      "'/opt/botmux'\0 hook codex board-sync",
    ];
    for (const cmd of injected) {
      expect(isBotmuxBoardSyncHookCommand(cmd), cmd).toBe(false);
    }
  });

  it('antigravityHookCommand and codexHookCommand reject NUL bytes and execute leading-dash targets', () => {
    expect(() => antigravityHookCommand({ cmd: '/bin/sh\0', args: ['hook', 'antigravity'] })).toThrow(/NUL/);
    expect(() => antigravityHookCommand({ cmd: '/bin/sh', args: ['hook\0', 'antigravity'] })).toThrow(/NUL/);
    expect(() => codexHookCommand('/tmp/a\0b/hooks.json', '/opt/botmux/bin/botmux user-prompt-hook')).toThrow(/NUL/);
    expect(() => codexHookCommand('/tmp/hooks.json', '/opt/botmux/bin/botmux\0 user-prompt-hook')).toThrow(/NUL/);

    // Normal cmd keeps plain `exec` for existing compatibility.
    const normal = antigravityHookCommand({ cmd: '/usr/bin/node', args: ['/opt/cli.js', 'hook', 'antigravity'] });
    expect(normal).toContain('; then exec ');
    expect(normal).not.toContain('exec --');

    // Leading-dash cmd stays a plain `exec`; dash does not support `exec --`.
    const dashed = antigravityHookCommand({ cmd: '-leading-dash', args: ['hook', 'antigravity'] });
    expect(dashed).toContain('; then exec -leading-dash ');
    expect(dashed).not.toContain('exec --');

    if (IS_POSIX) {
      // Real shell execution test with a leading-dash executable in a temp cwd.
      const dashBin = join(rootDir, '-dash-hook');
      writeFileSync(dashBin, '#!/bin/sh\nprintf ok\n');
      chmodSync(dashBin, 0o755);
      const cmd = antigravityHookCommand({ cmd: '-dash-hook', args: ['hook', 'antigravity'] });
      const res = spawnSync('sh', ['-c', cmd], {
        cwd: rootDir,
        encoding: 'utf8',
        env: { PATH: `${rootDir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe('ok');
    }
  });
});
