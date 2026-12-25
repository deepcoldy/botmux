import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_HOOK_NAME,
  GROK_BOARD_SYNC_HOOK_FILE,
  boardSyncHookCommand,
  installHook,
  isBotmuxBoardSyncHookCommand,
  syncStewardBoardSyncHooks,
} from '../src/adapters/hook-installer.js';
import { installCodexNotifierHook } from '../src/features/codex-notifier/hook-installer.js';
import { installCursorUsageHook } from '../src/services/cursor-usage-hook.js';
import {
  BOARD_SYNC_HOOK_CLI_IDS,
  boardSyncHookProtocolFor,
  supportsBoardSyncHookCli,
} from '../src/core/decision-board/board-sync-clis.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

let homeDir: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'botmux-multi-board-sync-'));
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('GROK_HOME', '');
  vi.stubEnv('RELAY_CONFIG_DIR', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(homeDir, { recursive: true, force: true });
});

describe('board-sync supported CLI registry & command matcher', () => {
  it('classifies all supported and unsupported CLIs accurately', () => {
    expect([...BOARD_SYNC_HOOK_CLI_IDS]).toEqual([
      'antigravity',
      'claude-code',
      'seed',
      'relay',
      'codex',
      'codex-app',
      'cursor',
      'grok',
    ]);
    for (const cliId of BOARD_SYNC_HOOK_CLI_IDS) {
      expect(supportsBoardSyncHookCli(cliId)).toBe(true);
      expect(boardSyncHookProtocolFor(cliId)).toBeDefined();
    }
    expect(boardSyncHookProtocolFor('antigravity')).toBe('antigravity');
    expect(boardSyncHookProtocolFor('claude-code')).toBe('claude');
    expect(boardSyncHookProtocolFor('seed')).toBe('claude');
    expect(boardSyncHookProtocolFor('relay')).toBe('claude');
    expect(boardSyncHookProtocolFor('codex')).toBe('codex');
    expect(boardSyncHookProtocolFor('codex-app')).toBe('codex');
    expect(boardSyncHookProtocolFor('cursor')).toBe('cursor');
    expect(boardSyncHookProtocolFor('grok')).toBe('grok');

    for (const unsupported of ['opencode', 'opencode2', 'zcode', 'traex', 'coco', 'qodercli', 'codebuddy', 'pi', 'oh-my-pi', 'copilot', 'kiro-cli', undefined, '']) {
      expect(supportsBoardSyncHookCli(unsupported)).toBe(false);
      expect(boardSyncHookProtocolFor(unsupported)).toBeUndefined();
    }
  });

  it('recognizes botmux board-sync hook commands across guarded/plain and node/binary forms while rejecting foreign hooks', () => {
    for (const cliId of BOARD_SYNC_HOOK_CLI_IDS) {
      expect(isBotmuxBoardSyncHookCommand(boardSyncHookCommand(cliId, 'linux'))).toBe(true);
      expect(isBotmuxBoardSyncHookCommand(boardSyncHookCommand(cliId, 'win32'))).toBe(true);
    }
    expect(isBotmuxBoardSyncHookCommand(`'/root/.botmux/bin/botmux' hook codex board-sync`)).toBe(true);
    expect(isBotmuxBoardSyncHookCommand(`'/usr/bin/node' '/opt/botmux/dist/standalone-entry.js' hook board-sync`)).toBe(true);
    expect(isBotmuxBoardSyncHookCommand(`'/usr/bin/node' '/opt/botmux/dist/cli.js' hook claude-code board-sync`)).toBe(true);
    expect(isBotmuxBoardSyncHookCommand(`if [ -n "\${BOTMUX_LARK_APP_ID:-}" ] && [ -x '/opt/botmux-linux-x64' ]; then exec '/opt/botmux-linux-x64' hook cursor board-sync; fi; cat >/dev/null 2>&1 || :; printf '{}\\n'`)).toBe(true);

    // Must never match unrelated or sibling botmux hooks.
    expect(isBotmuxBoardSyncHookCommand(`'/root/.botmux/bin/botmux' codex-watch-hook`)).toBe(false);
    expect(isBotmuxBoardSyncHookCommand(`[ -z "$BOTMUX_SESSION_ID" ] || '/root/.botmux/bin/botmux' __cursor-usage-v1`)).toBe(false);
    expect(isBotmuxBoardSyncHookCommand(`'/root/.botmux/bin/botmux' hook claude-code`)).toBe(false);
    expect(isBotmuxBoardSyncHookCommand(`'/usr/local/bin/botmux-helper' hook claude-code board-sync`)).toBe(false);
    expect(isBotmuxBoardSyncHookCommand(`echo "hook codex board-sync"`)).toBe(false);
  });

  it('generated POSIX command fails open to {} immediately when BOTMUX_LARK_APP_ID is absent', () => {
    for (const cliId of ['claude-code', 'codex', 'cursor', 'grok']) {
      const cmd = boardSyncHookCommand(cliId, 'linux');
      expect(cmd).toContain(`hook ${cliId} board-sync`);
      const res = spawnSync('sh', ['-c', cmd], {
        input: '{"hook_event_name":"Stop"}',
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', BOTMUX_LARK_APP_ID: '' },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({});
    }
  });
});

describe('multi-agent syncStewardBoardSyncHooks installation & cleanup', () => {
  it('installs and removes Claude Code board-sync hooks (global + custom cliConfigDir) while preserving unrelated hooks', () => {
    const defaultSettings = join(homeDir, '.claude', 'settings.json');
    const customDir = join(homeDir, 'claude-profile-a');
    const customSettings = join(customDir, 'settings.json');
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    const userHook = { matcher: 'Write', hooks: [{ type: 'command', command: '/usr/local/bin/my-linter.sh' }] };
    writeFileSync(defaultSettings, JSON.stringify({ env: { FOO: 'bar' }, hooks: { PostToolUse: [userHook] } }, null, 2));

    const bots = [
      { cliId: 'claude-code', steward: { enabled: true, boardSyncHook: true } },
      { cliId: 'claude-code', cliConfigDir: customDir, steward: { enabled: true, boardSyncHook: true } },
    ];
    syncStewardBoardSyncHooks(() => bots);

    const parsedDefault = JSON.parse(readFileSync(defaultSettings, 'utf8'));
    expect(parsedDefault.env).toEqual({ FOO: 'bar' });
    expect(parsedDefault.hooks.PostToolUse).toHaveLength(2);
    expect(parsedDefault.hooks.PostToolUse[0]).toEqual(userHook);
    expect(parsedDefault.hooks.PostToolUse[1].matcher).toBe('Bash');
    expect(parsedDefault.hooks.PostToolUse[1].hooks[0].command).toContain('hook claude-code board-sync');
    expect(parsedDefault.hooks.Stop).toHaveLength(1);
    expect(parsedDefault.hooks.Stop[0].hooks[0].command).toContain('hook claude-code board-sync');

    // Idempotent second run does not duplicate entries.
    const snapshot = readFileSync(defaultSettings, 'utf8');
    syncStewardBoardSyncHooks(() => bots);
    expect(readFileSync(defaultSettings, 'utf8')).toBe(snapshot);

    // Custom profile dir received its own hooks.
    const parsedCustom = JSON.parse(readFileSync(customSettings, 'utf8'));
    expect(parsedCustom.hooks.PostToolUse).toHaveLength(1);
    expect(parsedCustom.hooks.Stop).toHaveLength(1);

    // Disabling removes only botmux board-sync hooks and preserves user hooks & env.
    bots[0]!.steward.boardSyncHook = false;
    bots[1]!.steward.enabled = false;
    syncStewardBoardSyncHooks(() => bots);
    const cleaned = JSON.parse(readFileSync(defaultSettings, 'utf8'));
    expect(cleaned.env).toEqual({ FOO: 'bar' });
    expect(cleaned.hooks.PostToolUse).toEqual([userHook]);
    expect(cleaned.hooks.Stop).toBeUndefined();
    const cleanedCustom = JSON.parse(readFileSync(customSettings, 'utf8'));
    expect(cleanedCustom.hooks).toBeUndefined();
  });

  it('reconciles Claude settings during installHook startup (including read-isolation per-bot settings)', () => {
    const adapter = createCliAdapterSync('claude-code');
    const isolatedSettings = join(homeDir, 'bot-home', 'claude', 'settings.json');
    const bots = [{ cliId: 'codex', steward: { enabled: true, boardSyncHook: true } }];
    installHook('claude-code', { ...adapter.hookInstall!, configPath: isolatedSettings }, '"/usr/bin/node" "/cli.js" hook claude-code', () => bots);
    const doc = JSON.parse(readFileSync(isolatedSettings, 'utf8'));
    expect(doc.hooks.PreToolUse).toBeDefined();
    expect(doc.hooks.PostToolUse.some((g: any) => g.matcher === 'Bash' && g.hooks[0].command.includes('hook claude-code board-sync'))).toBe(true);
    expect(doc.hooks.Stop.some((g: any) => g.hooks[0].command.includes('hook claude-code board-sync'))).toBe(true);

    // Turning off removes board-sync on next startup while keeping PreToolUse / SessionStart.
    bots[0]!.steward.boardSyncHook = false;
    installHook('claude-code', { ...adapter.hookInstall!, configPath: isolatedSettings }, '"/usr/bin/node" "/cli.js" hook claude-code', () => bots);
    const after = JSON.parse(readFileSync(isolatedSettings, 'utf8'));
    expect(after.hooks.PreToolUse).toBeDefined();
    expect(after.hooks.PostToolUse).toBeUndefined();
    expect(after.hooks.Stop).toBeUndefined();
  });

  it('installs and removes Codex / Codex App board-sync hooks while coexisting cleanly with codex-notifier', () => {
    const codexHooks = join(homeDir, '.codex', 'hooks.json');
    // Install codex-notifier first.
    installCodexNotifierHook({ path: codexHooks, command: `'/root/.botmux/bin/botmux' codex-watch-hook` });

    const bots = [{ cliId: 'codex-app', steward: { enabled: true, boardSyncHook: true } }];
    syncStewardBoardSyncHooks(() => bots);

    const doc = JSON.parse(readFileSync(codexHooks, 'utf8'));
    expect(doc.hooks.UserPromptSubmit).toHaveLength(1);
    expect(doc.hooks.PostToolUse).toHaveLength(1);
    expect(doc.hooks.PostToolUse[0].matcher).toBe('Bash');
    expect(doc.hooks.PostToolUse[0].hooks[0].command).toContain('hook codex board-sync');
    // Stop must keep BOTH codex-watch-hook AND board-sync!
    expect(doc.hooks.Stop).toHaveLength(2);
    expect(doc.hooks.Stop.some((g: any) => g.hooks.some((h: any) => h.command.includes('codex-watch-hook')))).toBe(true);
    expect(doc.hooks.Stop.some((g: any) => g.hooks.some((h: any) => h.command.includes('hook codex board-sync')))).toBe(true);

    // Re-running codex-notifier installer must NOT drop board-sync hooks!
    installCodexNotifierHook({ path: codexHooks, command: `'/root/.botmux/bin/botmux' codex-watch-hook` });
    const afterNotifier = JSON.parse(readFileSync(codexHooks, 'utf8'));
    expect(afterNotifier.hooks.PostToolUse).toHaveLength(1);
    expect(afterNotifier.hooks.Stop).toHaveLength(2);

    // Disabling board-sync removes ONLY board-sync hooks and leaves codex-watch-hook intact.
    bots[0]!.steward.boardSyncHook = false;
    syncStewardBoardSyncHooks(() => bots);
    const cleaned = JSON.parse(readFileSync(codexHooks, 'utf8'));
    expect(cleaned.hooks.PostToolUse).toBeUndefined();
    expect(cleaned.hooks.Stop).toHaveLength(1);
    expect(cleaned.hooks.Stop[0].hooks[0].command).toContain('codex-watch-hook');
  });

  it('installs and removes Cursor native flat board-sync hooks while coexisting with __cursor-usage-v1', () => {
    const cursorHooks = join(homeDir, '.cursor', 'hooks.json');
    const usageCmd = `[ -z "$BOTMUX_SESSION_ID" ] || [ -z "$SESSION_DATA_DIR" ] || '/root/.botmux/bin/botmux' __cursor-usage-v1`;
    installCursorUsageHook(cursorHooks, usageCmd);

    const bots = [{ cliId: 'cursor', steward: { enabled: true, boardSyncHook: true } }];
    syncStewardBoardSyncHooks(() => bots);

    const doc = JSON.parse(readFileSync(cursorHooks, 'utf8'));
    expect(doc.version).toBe(1);
    expect(doc.hooks.postToolUse).toHaveLength(1);
    expect(doc.hooks.postToolUse[0]).toMatchObject({ matcher: 'Shell', timeout: 9 });
    expect(doc.hooks.postToolUse[0].command).toContain('hook cursor board-sync');
    // Must be flat Cursor entries (no nested `hooks` array that Cursor rejects).
    expect(doc.hooks.postToolUse[0].hooks).toBeUndefined();
    expect(doc.hooks.stop).toHaveLength(2);
    expect(doc.hooks.stop.some((e: any) => e.command === usageCmd)).toBe(true);
    expect(doc.hooks.stop.some((e: any) => e.command.includes('hook cursor board-sync') && e.loop_limit === 1)).toBe(true);

    // Re-running installCursorUsageHook must preserve board-sync entries!
    installCursorUsageHook(cursorHooks, usageCmd);
    const afterUsage = JSON.parse(readFileSync(cursorHooks, 'utf8'));
    expect(afterUsage.hooks.postToolUse).toHaveLength(1);
    expect(afterUsage.hooks.stop).toHaveLength(2);

    // Disabling board-sync removes ONLY board-sync entries and preserves __cursor-usage-v1.
    bots[0]!.steward.boardSyncHook = false;
    syncStewardBoardSyncHooks(() => bots);
    const cleaned = JSON.parse(readFileSync(cursorHooks, 'utf8'));
    expect(cleaned.hooks.postToolUse).toBeUndefined();
    expect(cleaned.hooks.stop).toHaveLength(1);
    expect(cleaned.hooks.stop[0].command).toBe(usageCmd);
  });

  it('installs and removes dedicated Grok board-sync hook file without touching session-ready', () => {
    const readyFile = join(homeDir, '.grok', 'hooks', 'botmux-session-ready.json');
    const boardFile = join(homeDir, '.grok', 'hooks', GROK_BOARD_SYNC_HOOK_FILE);
    const grokAdapter = createCliAdapterSync('grok');
    const bots = [{ cliId: 'grok', steward: { enabled: true, boardSyncHook: true } }];

    installHook('grok', grokAdapter.hookInstall!, 'unused', () => bots);
    expect(existsSync(readyFile)).toBe(true);
    expect(existsSync(boardFile)).toBe(true);
    const doc = JSON.parse(readFileSync(boardFile, 'utf8'));
    expect(doc.hooks.PostToolUse[0].matcher).toBe('Bash');
    expect(doc.hooks.PostToolUse[0].hooks[0].command).toContain('hook grok board-sync');
    expect(doc.hooks.Stop[0].hooks[0].command).toContain('hook grok board-sync');

    bots[0]!.steward.boardSyncHook = false;
    syncStewardBoardSyncHooks(() => bots);
    expect(existsSync(boardFile)).toBe(false);
    expect(existsSync(readyFile)).toBe(true);
  });

  it('keeps foreign entries and malformed files at the Grok board-sync path during enable and disable', () => {
    const dir = join(homeDir, '.grok', 'hooks');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, GROK_BOARD_SYNC_HOOK_FILE);
    const other = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-tool' }] }] }, custom: 1 };
    const bots = [{ cliId: 'grok', steward: { enabled: true, boardSyncHook: true } }];
    writeFileSync(file, JSON.stringify(other));
    syncStewardBoardSyncHooks(() => []);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(other);
    syncStewardBoardSyncHooks(() => bots);
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.Stop).toHaveLength(2);
    syncStewardBoardSyncHooks(() => []);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(other);
    for (const malformed of ['{', '{"hooks":{"Stop":"custom"}}']) {
      writeFileSync(file, malformed);
      syncStewardBoardSyncHooks(() => bots);
      syncStewardBoardSyncHooks(() => []);
      expect(readFileSync(file, 'utf8')).toBe(malformed);
    }
  });

  it('retains previously installed Antigravity board events on a transient startup config error', () => {
    const target = join(homeDir, '.gemini', 'config', 'hooks.json');
    const install = { configPath: target, format: 'antigravity-hooks' as const };
    installHook('antigravity', install, 'unused', () => [{ cliId: 'antigravity', steward: { enabled: true, boardSyncHook: true } }]);
    const before = JSON.parse(readFileSync(target, 'utf8'))[ANTIGRAVITY_HOOK_NAME];
    expect(before.Stop).toHaveLength(1);
    installHook('antigravity', install, 'unused', () => { throw new Error('config unavailable'); });
    expect(JSON.parse(readFileSync(target, 'utf8'))[ANTIGRAVITY_HOOK_NAME]).toEqual(before);
  });

  it('installs Relay hooks in ~/.relay/settings.json and gracefully skips unsupported CLIs without polluting unused hook files', () => {
    const bots = [
      { cliId: 'relay', steward: { enabled: true, boardSyncHook: true } },
      { cliId: 'opencode', steward: { enabled: true, boardSyncHook: true } },
    ];
    syncStewardBoardSyncHooks(() => bots);

    const relaySettings = join(homeDir, '.relay', 'settings.json');
    expect(existsSync(relaySettings)).toBe(true);
    const doc = JSON.parse(readFileSync(relaySettings, 'utf8'));
    expect(doc.hooks.PostToolUse[0].hooks[0].command).toContain('hook relay board-sync');
    expect(doc.hooks.Stop[0].hooks[0].command).toContain('hook relay board-sync');

    // Unused CLIs were NOT polluted with new hook files.
    expect(existsSync(join(homeDir, '.claude', 'settings.json'))).toBe(false);
    expect(existsSync(join(homeDir, '.codex', 'hooks.json'))).toBe(false);
    expect(existsSync(join(homeDir, '.cursor', 'hooks.json'))).toBe(false);
    expect(existsSync(join(homeDir, '.grok', 'hooks', GROK_BOARD_SYNC_HOOK_FILE))).toBe(false);
    expect(existsSync(join(homeDir, '.gemini', 'config', 'hooks.json'))).toBe(false);

    // Antigravity opt-in still works identically alongside multi-agent sync.
    bots.push({ cliId: 'antigravity', steward: { enabled: true, boardSyncHook: true } });
    syncStewardBoardSyncHooks(() => bots);
    const agyDoc = JSON.parse(readFileSync(join(homeDir, '.gemini', 'config', 'hooks.json'), 'utf8'));
    expect(agyDoc[ANTIGRAVITY_HOOK_NAME].Stop[0].command).toContain('hook antigravity board-sync');
  });

  it('exposes clear, multi-agent zh/en Dashboard copy listing the exact supported CLIs', () => {
    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    expect(zh('botDefaults.stewardBoardSyncHook')).toBe('回合同步看板');
    expect(en('botDefaults.stewardBoardSyncHook')).toBe('Sync the board during agent turns');
    for (const tr of [zh, en]) {
      const help = tr('botDefaults.stewardBoardSyncHookHelp');
      const unsupported = tr('botDefaults.stewardBoardSyncHookUnsupported', { cli: 'OpenCode' });
      for (const name of ['Antigravity', 'Claude', 'Seed', 'Relay', 'Codex', 'Cursor', 'Grok']) {
        expect(help).toContain(name);
        expect(unsupported).toContain(name);
      }
      expect(unsupported).toContain('OpenCode');
    }
  });
});
