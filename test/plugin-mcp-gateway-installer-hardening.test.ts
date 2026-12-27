import './helpers/require-fenced-data-dir.js';
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { MCP_GATEWAY_OWNER_ENV, MCP_GATEWAY_REQUIRED_ENV } from '../src/core/plugins/mcp/environment.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

interface HardeningFsControl {
  openTarget?: string;
  onOpen?: (path: string, flags: unknown) => void;
  lstatTarget?: string;
  onAfterLstat?: (path: string) => void;
  mkdirTarget?: string;
  onAfterMkdir?: (path: string) => void;
  lockEvents: Array<{ op: 'mkdir' | 'rmdir' | 'open'; path: string }>;
  watchLockPath?: string;
}

const fsControl: HardeningFsControl = { lockEvents: [] };
(globalThis as Record<string, unknown>).__botmuxGatewayHardeningFsControl = fsControl;

vi.mock('node:fs', async () => {
  const { createRequire } = await import('node:module');
  const actual = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const getControl = () =>
    (globalThis as Record<string, HardeningFsControl | undefined>).__botmuxGatewayHardeningFsControl;

  const openSyncProxy = ((path: unknown, flags?: unknown, mode?: unknown) => {
    const control = getControl();
    const candidate = String(path);
    if (control?.watchLockPath && candidate === control.watchLockPath) {
      control.lockEvents.push({ op: 'open', path: candidate });
    }
    if (control?.openTarget && candidate === control.openTarget) {
      control.onOpen?.(candidate, flags);
    }
    return actual.openSync(
      path as Parameters<typeof actual.openSync>[0],
      flags as Parameters<typeof actual.openSync>[1],
      mode as Parameters<typeof actual.openSync>[2],
    );
  }) as typeof actual.openSync;

  const lstatSyncProxy = ((path: unknown, options?: unknown) => {
    const result = actual.lstatSync(
      path as Parameters<typeof actual.lstatSync>[0],
      options as Parameters<typeof actual.lstatSync>[1],
    );
    const control = getControl();
    const candidate = String(path);
    if (control?.lstatTarget && candidate === control.lstatTarget) {
      control.onAfterLstat?.(candidate);
    }
    return result;
  }) as typeof actual.lstatSync;

  const mkdirSyncProxy = ((path: unknown, options?: unknown) => {
    const control = getControl();
    const candidate = String(path);
    if (control?.watchLockPath && candidate === control.watchLockPath) {
      control.lockEvents.push({ op: 'mkdir', path: candidate });
    }
    const result = actual.mkdirSync(
      path as Parameters<typeof actual.mkdirSync>[0],
      options as Parameters<typeof actual.mkdirSync>[1],
    );
    if (control?.mkdirTarget && candidate === control.mkdirTarget) {
      control.onAfterMkdir?.(candidate);
    }
    return result;
  }) as typeof actual.mkdirSync;

  const rmdirSyncProxy = ((path: unknown, options?: unknown) => {
    const control = getControl();
    const candidate = String(path);
    if (control?.watchLockPath && candidate === control.watchLockPath) {
      control.lockEvents.push({ op: 'rmdir', path: candidate });
    }
    return actual.rmdirSync(
      path as Parameters<typeof actual.rmdirSync>[0],
      options as Parameters<typeof actual.rmdirSync>[1],
    );
  }) as typeof actual.rmdirSync;

  return {
    ...actual,
    openSync: openSyncProxy,
    lstatSync: lstatSyncProxy,
    mkdirSync: mkdirSyncProxy,
    rmdirSync: rmdirSyncProxy,
  };
});

import {
  ensureAntigravityGatewayForAcpTurn,
  ensureEffectiveHomeGatewayEntry,
  ensureGatewayEntry,
  inspectGatewayEntry,
  removeGatewayEntry,
  syncEffectiveHomeGatewayEntry,
  syncGatewayEntry,
} from '../src/core/plugins/mcp/gateway-installer.js';

const sleepArray = new Int32Array(new SharedArrayBuffer(4));
function waitForFile(path: string, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) Atomics.wait(sleepArray, 0, 0, 10);
  return existsSync(path);
}

function resetFsControl(): void {
  fsControl.openTarget = undefined;
  fsControl.onOpen = undefined;
  fsControl.lstatTarget = undefined;
  fsControl.onAfterLstat = undefined;
  fsControl.mkdirTarget = undefined;
  fsControl.onAfterMkdir = undefined;
  fsControl.watchLockPath = undefined;
  fsControl.lockEvents.length = 0;
}

describe('plugin MCP Gateway installer security hardening', () => {
  let home: string;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-gateway-hardening-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));
    resetFsControl();
  });

  afterEach(async () => {
    resetFsControl();
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) await killProcessTree(child);
    }
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  describe('Codex TOML safe I/O, symlink containment, conflict retry, DEL escaping, and ownership', () => {
    it('refuses live symlinks, dangling symlinks, FIFOs, and oversized files across inspect, ensure, and remove', () => {
      const path = join(home, '.codex', 'config.toml');
      mkdirSync(dirname(path), { recursive: true });
      const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

      // 1. Live symlink to victim file must not be read or modified.
      const victim = join(home, 'victim.toml');
      const victimContent = 'secret = "DO_NOT_MODIFY"\n';
      writeFileSync(victim, victimContent);
      symlinkSync(victim, path);
      expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(removeGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(readFileSync(victim, 'utf8')).toBe(victimContent);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      rmSync(path, { force: true });

      // 2. Dangling symlink must fail closed rather than reporting absent or creating target.
      const danglingTarget = join(home, 'never-created.toml');
      symlinkSync(danglingTarget, path);
      expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(removeGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(existsSync(danglingTarget)).toBe(false);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      rmSync(path, { force: true });

      // 3. FIFO must fail closed immediately without blocking the event loop.
      if (process.platform !== 'win32') {
        execFileSync('mkfifo', [path]);
        expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
        expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
        expect(removeGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
        rmSync(path, { force: true });
      }

      // 4. Oversized regular file (> 1 MiB) fails closed.
      writeFileSync(path, `pad = "${'a'.repeat(1024 * 1024 + 64)}"\n`);
      expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
      expect(removeGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_unsafe_file' });
    });

    it('never follows a target symlink swapped in after pre-write lstat in ensureCodexEntry and removeCodexEntry', () => {
      const path = join(home, '.codex', 'config.toml');
      const victim = join(home, 'victim.toml');
      mkdirSync(dirname(path), { recursive: true });
      const victimOriginal = 'victim = "PROTECTED"\n';
      writeFileSync(victim, victimOriginal);
      const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

      // Case A: ensureCodexEntry swaps leaf into symlink immediately after assertSafeRegularWriteTarget.
      writeFileSync(path, '[mcp_servers.keep]\ncommand = "keep"\n');
      let swappedEnsure = false;
      fsControl.lstatTarget = path;
      fsControl.onAfterLstat = () => {
        if (swappedEnsure) return;
        swappedEnsure = true;
        rmSync(path, { force: true });
        symlinkSync(victim, path);
      };
      expect(ensureGatewayEntry(adapter).state).toBe('installed');
      expect(swappedEnsure).toBe(true);
      expect(readFileSync(victim, 'utf8')).toBe(victimOriginal);
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
      expect(readFileSync(path, 'utf8')).toContain('[mcp_servers.botmux]');

      // Case B: removeCodexEntry swaps leaf into symlink immediately after assertSafeRegularWriteTarget.
      resetFsControl();
      let swappedRemove = false;
      fsControl.lstatTarget = path;
      fsControl.onAfterLstat = () => {
        if (swappedRemove) return;
        swappedRemove = true;
        rmSync(path, { force: true });
        symlinkSync(victim, path);
      };
      expect(removeGatewayEntry(adapter).state).toBe('removed');
      expect(swappedRemove).toBe(true);
      expect(readFileSync(victim, 'utf8')).toBe(victimOriginal);
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
      expect(readFileSync(path, 'utf8')).not.toContain('[mcp_servers.botmux]');
    });

    it('re-merges concurrent external TOML edits in ensureCodexEntry and fails closed after bounded conflicts', () => {
      const path = join(home, '.codex', 'config.toml');
      mkdirSync(dirname(path), { recursive: true });
      const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
      writeFileSync(path, '[mcp_servers.keep]\ncommand = "keep"\n');

      // Single concurrent write between initial read (1) and pre-write snapshot (2).
      let opens = 0;
      fsControl.openTarget = path;
      fsControl.onOpen = () => {
        opens += 1;
        if (opens === 2) {
          writeFileSync(path, '[mcp_servers.keep]\ncommand = "keep"\n\n[mcp_servers.other]\ncommand = "other"\n');
        }
      };
      expect(ensureGatewayEntry(adapter).state).toBe('installed');
      resetFsControl();
      const merged = readFileSync(path, 'utf8');
      expect(merged).toContain('[mcp_servers.keep]');
      expect(merged).toContain('[mcp_servers.other]');
      expect(merged).toContain('[mcp_servers.botmux]');
      expect(opens).toBeGreaterThan(2);

      // Sustained external writes exhaust the 3-attempt budget and preserve the external writer's latest content.
      writeFileSync(path, '[mcp_servers.keep]\ncommand = "keep"\n');
      let conflictOpens = 0;
      fsControl.openTarget = path;
      fsControl.onOpen = () => {
        conflictOpens += 1;
        if (conflictOpens >= 2) {
          writeFileSync(path, `[mcp_servers.keep]\ncommand = "external-${conflictOpens}"\n`);
        }
      };
      const report = ensureGatewayEntry(adapter);
      resetFsControl();
      expect(report).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_toml_config_changed' });
      const latest = readFileSync(path, 'utf8');
      expect(latest).toContain(`command = "external-${conflictOpens}"`);
      expect(latest).not.toContain('[mcp_servers.botmux]');
    });

    it('escapes U+007F (DEL) in Codex TOML strings so rendered config parses cleanly and round-trips', () => {
      const path = join(home, '.codex', 'config.toml');
      const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
      const commandWithDel = join(home, 'dir\x7fname', 'botmux');

      expect(ensureGatewayEntry(adapter, {
        command: commandWithDel,
        args: ['mcp', 'serve'],
        maxToolTimeoutMs: 600_000,
      }).state).toBe('installed');

      const raw = readFileSync(path, 'utf8');
      expect(raw).not.toContain('\x7f');
      expect(raw).toContain('\\u007f');

      const parsed = parseToml(raw) as { mcp_servers: { botmux: { command: string; args: string[] } } };
      expect(parsed.mcp_servers.botmux.command).toBe(commandWithDel);
      expect(parsed.mcp_servers.botmux.args).toEqual(['mcp', 'serve']);
      expect(inspectGatewayEntry(adapter).state).toBe('configured');
      expect(ensureGatewayEntry(adapter, {
        command: commandWithDel,
        args: ['mcp', 'serve'],
        maxToolTimeoutMs: 600_000,
      }).state).toBe('unchanged');
      expect(removeGatewayEntry(adapter).state).toBe('removed');
    });

    it('inspectGatewayEntry uses Botmux ownership semantics and does not report user-defined [mcp_servers.botmux] as configured', () => {
      const path = join(home, '.codex', 'config.toml');
      mkdirSync(dirname(path), { recursive: true });
      const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

      for (const userToml of [
        '[mcp_servers.botmux]\ncommand = "/usr/local/bin/my-custom-server"\nargs = ["--serve"]\n',
        '[mcp_servers.botmux]\ncommand = "/usr/local/bin/notbotmux"\nargs = ["mcp", "serve"]\n',
        '[mcp_servers.botmux]\ncommand = "/usr/local/bin/botmux-lite"\nargs = ["mcp", "serve"]\n',
      ]) {
        writeFileSync(path, userToml);
        expect(inspectGatewayEntry(adapter).state).toBe('absent');
      }

      // Owned via socket env_vars or explicit owner marker reports configured.
      writeFileSync(path, [
        '[mcp_servers.botmux]',
        'command = "/usr/local/bin/custom-wrapper"',
        'args = ["mcp", "serve"]',
        'env_vars = ["BOTMUX_MCP_GATEWAY_SOCKET"]',
        '',
      ].join('\n'));
      expect(inspectGatewayEntry(adapter).state).toBe('configured');

      writeFileSync(path, [
        '[mcp_servers.botmux]',
        'command = "/usr/local/bin/custom-wrapper"',
        '[mcp_servers.botmux.env]',
        `${MCP_GATEWAY_OWNER_ENV} = "1"`,
        '',
      ].join('\n'));
      expect(inspectGatewayEntry(adapter).state).toBe('configured');
    });
  });

  describe('ensureClaudeEntry shared .lock protocol and structural validation', () => {
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };

    it('returns unchanged without acquiring .lock when the entry already matches (even with reordered keys or held lock)', () => {
      const path = join(home, '.claude.json');
      const lock = `${path}.lock`;
      const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };

      expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
      const installed = JSON.parse(readFileSync(path, 'utf8')) as {
        mcpServers: { botmux: Record<string, unknown> };
      };
      // Rewrite with reversed key ordering inside mcpServers.botmux.
      const reversedBotmux = Object.fromEntries(Object.entries(installed.mcpServers.botmux).reverse());
      const reorderedText = `${JSON.stringify({ mcpServers: { botmux: reversedBotmux }, theme: 'dark' }, null, 2)}\n`;
      writeFileSync(path, reorderedText);

      // Hold the shared mkdir lock externally; exact pre-check must succeed lock-free.
      mkdirSync(lock, { mode: 0o700 });
      fsControl.watchLockPath = lock;
      const report = ensureGatewayEntry(adapter, entry);
      expect(report.state).toBe('unchanged');
      expect(fsControl.lockEvents).toEqual([]);
      expect(existsSync(lock)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(reorderedText);
    });

    it('fails closed with cli_mcp_json_config_changed when .lock is held and preserves both lock and file', () => {
      const path = join(home, '.claude.json');
      const lock = `${path}.lock`;
      const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };
      const initial = JSON.stringify({ theme: 'dark', mcpServers: { keep: { command: 'keep' } } });
      writeFileSync(path, initial);
      mkdirSync(lock, { mode: 0o700 });

      const report = ensureGatewayEntry(adapter, entry);
      expect(report).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_config_changed' });
      expect(existsSync(lock)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(initial);
    });

    it('acquires and releases .lock around writes and re-reads concurrent state changes under lock', () => {
      const path = join(home, '.claude.json');
      const lock = `${path}.lock`;
      const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };
      writeFileSync(path, JSON.stringify({ theme: 'dark' }));

      // Simulate a concurrent writer committing trust state just before we finish taking the lock.
      fsControl.watchLockPath = lock;
      fsControl.mkdirTarget = lock;
      fsControl.onAfterMkdir = () => {
        writeFileSync(path, JSON.stringify({
          theme: 'dark',
          projects: { '/work': { hasTrustDialogAccepted: true } },
        }));
      };

      expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
      expect(fsControl.lockEvents).toEqual([
        { op: 'mkdir', path: lock },
        { op: 'rmdir', path: lock },
      ]);
      expect(existsSync(lock)).toBe(false);
      const written = JSON.parse(readFileSync(path, 'utf8'));
      expect(written.projects['/work'].hasTrustDialogAccepted).toBe(true);
      expect(written.mcpServers.botmux.command).toBe('/bin/botmux');

      // If another writer already installed the exact entry before lock acquisition, under-lock re-check skips write.
      resetFsControl();
      writeFileSync(path, JSON.stringify({ theme: 'light' }));
      const exactDoc = JSON.stringify({
        theme: 'light',
        mcpServers: { botmux: written.mcpServers.botmux },
      });
      fsControl.mkdirTarget = lock;
      fsControl.onAfterMkdir = () => {
        writeFileSync(path, exactDoc);
      };
      expect(ensureGatewayEntry(adapter, entry).state).toBe('unchanged');
      expect(existsSync(lock)).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(exactDoc);
    });

    it('rejects non-object mcpServers on both pre-check and under-lock re-read and releases .lock', () => {
      const path = join(home, '.claude.json');
      const lock = `${path}.lock`;
      const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };

      for (const badServers of [[], 'bad', null, 42]) {
        const raw = JSON.stringify({ mcpServers: badServers, theme: 'dark' });
        writeFileSync(path, raw);
        fsControl.watchLockPath = lock;
        const report = ensureGatewayEntry(adapter, entry);
        expect(report).toMatchObject({ state: 'adapter-required', warning: 'invalid_cli_mcp_json_config' });
        expect(fsControl.lockEvents).toEqual([]);
        expect(readFileSync(path, 'utf8')).toBe(raw);
        resetFsControl();
      }

      // Valid on pre-check, mutated to invalid mcpServers right after lock acquisition.
      writeFileSync(path, JSON.stringify({ theme: 'dark' }));
      fsControl.watchLockPath = lock;
      fsControl.mkdirTarget = lock;
      fsControl.onAfterMkdir = () => {
        writeFileSync(path, JSON.stringify({ mcpServers: ['corrupt'] }));
      };
      const report = ensureGatewayEntry(adapter, entry);
      expect(report).toMatchObject({ state: 'adapter-required', warning: 'invalid_cli_mcp_json_config' });
      expect(fsControl.lockEvents).toEqual([
        { op: 'mkdir', path: lock },
        { op: 'rmdir', path: lock },
      ]);
      expect(existsSync(lock)).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(JSON.stringify({ mcpServers: ['corrupt'] }));
    });
  });

  describe('path boundaries, shared Antigravity lock, pre-lock lstat, and AtomCode non-Linux mkdir guard', () => {
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };

    it('withEffectiveHomeGatewayEntry rejects ~other/... and ~/../../ escapes without creating files or directories', () => {
      const effectiveHome = join(home, 'bots', 'bot-a');
      mkdirSync(effectiveHome, { recursive: true });
      const outsidePath = join(home, 'escaped.json');

      for (const badConfigPath of [
        '~other/.gemini/config/mcp_config.json',
        '~/../../escaped.json',
        '~/..',
        '~/sub/../../../escaped.json',
        '~//etc/mcp_config.json',
      ]) {
        const adapter = {
          id: 'antigravity',
          mcpGateway: { format: 'antigravity-json' as const, configPath: badConfigPath },
        };
        expect(ensureEffectiveHomeGatewayEntry(adapter, effectiveHome, entry), badConfigPath).toBeUndefined();
        expect(syncEffectiveHomeGatewayEntry(adapter, effectiveHome, { entry, required: true }), badConfigPath).toBeUndefined();
      }

      expect(existsSync(outsidePath)).toBe(false);
      expect(existsSync(join(effectiveHome, 'other'))).toBe(false);
    });

    it('withEffectiveHomeGatewayEntry pre-checks safety and exact matches before mkdirSync or creating a lock', () => {
      const terminal = createAntigravityAdapter('/bin/agy');
      const perBotHome = join(home, 'bots', 'bot-safe');
      const relocatedPath = join(perBotHome, '.gemini', 'config', 'mcp_config.json');
      mkdirSync(dirname(relocatedPath), { recursive: true });

      // 1. Live symlink rejected before creating a .lock file.
      const victim = join(home, 'victim.json');
      writeFileSync(victim, JSON.stringify({ secret: true }));
      symlinkSync(victim, relocatedPath);
      const canonicalLock = `${join(realpathSync(dirname(relocatedPath)), basename(relocatedPath))}.lock`;
      fsControl.watchLockPath = canonicalLock;
      expect(ensureEffectiveHomeGatewayEntry(terminal, perBotHome, entry)).toMatchObject({
        state: 'adapter-required',
        warning: 'cli_mcp_json_unsafe_file',
      });
      expect(fsControl.lockEvents).toEqual([]);
      expect(existsSync(canonicalLock)).toBe(false);
      rmSync(relocatedPath, { force: true });

      // 2. FIFO rejected before creating a .lock file.
      if (process.platform !== 'win32') {
        resetFsControl();
        execFileSync('mkfifo', [relocatedPath]);
        fsControl.watchLockPath = canonicalLock;
        expect(ensureEffectiveHomeGatewayEntry(terminal, perBotHome, entry)).toMatchObject({
          state: 'adapter-required',
          warning: 'cli_mcp_json_unsafe_file',
        });
        expect(fsControl.lockEvents).toEqual([]);
        expect(existsSync(canonicalLock)).toBe(false);
        rmSync(relocatedPath, { force: true });
      }

      // 3. Exact match skips lock and succeeds on read-only directory.
      resetFsControl();
      expect(ensureEffectiveHomeGatewayEntry(terminal, perBotHome, entry)?.state).toBe('installed');
      fsControl.watchLockPath = canonicalLock;
      if (process.getuid?.() !== 0) {
        chmodSync(dirname(relocatedPath), 0o555);
      }
      try {
        expect(ensureEffectiveHomeGatewayEntry(terminal, perBotHome, entry)?.state).toBe('unchanged');
        expect(fsControl.lockEvents).toEqual([]);
      } finally {
        if (process.getuid?.() !== 0) {
          chmodSync(dirname(relocatedPath), 0o755);
        }
      }
    });

    it('ensureAntigravityGatewayForAcpTurn shared-HOME fallback pre-checks lock-free and shares the canonical file lock with syncGatewayEntry', async () => {
      const terminal = createAntigravityAdapter('/bin/agy');
      const realHome = join(home, 'real-home');
      const symlinkHome = join(home, 'link-home');
      mkdirSync(realHome, { recursive: true });
      symlinkSync(realHome, symlinkHome);
      vi.stubEnv('HOME', symlinkHome);

      const canonicalDir = join(realpathSync(realHome), '.gemini', 'config');
      const canonicalConfig = join(canonicalDir, 'mcp_config.json');
      const enabledEnv = { [MCP_GATEWAY_REQUIRED_ENV]: '1' };

      // 1. Unsafe symlink rejected before acquiring lock.
      mkdirSync(canonicalDir, { recursive: true });
      const victim = join(home, 'acp-victim.json');
      writeFileSync(victim, JSON.stringify({ secret: true }));
      symlinkSync(victim, canonicalConfig);
      fsControl.watchLockPath = `${canonicalConfig}.lock`;
      expect(ensureAntigravityGatewayForAcpTurn(terminal, symlinkHome, enabledEnv, entry)).toMatchObject({
        state: 'adapter-required',
        warning: 'cli_mcp_json_unsafe_file',
      });
      expect(fsControl.lockEvents).toEqual([]);
      rmSync(canonicalConfig, { force: true });
      resetFsControl();

      // 2. When write is needed, ACP turn waits on the exact same canonical lock used by syncGatewayEntry(..., { lockConfig: true }).
      const lockedMarker = join(home, 'holder-locked');
      const releasedMarker = join(home, 'holder-released');
      const holdMs = 350;
      const child = spawnTsEvalWithRepoImports(`
        import { writeFileSync } from 'node:fs';
        import { withFileLockSync } from ${JSON.stringify(resolve('src/utils/file-lock.ts'))};
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        withFileLockSync(${JSON.stringify(canonicalConfig)}, () => {
          writeFileSync(${JSON.stringify(lockedMarker)}, 'locked');
          Atomics.wait(sleepBuf, 0, 0, ${holdMs});
          writeFileSync(${JSON.stringify(releasedMarker)}, String(Date.now()));
        });
      `, { cwd: resolve('.'), env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      let childLogs = '';
      child.stdout?.on('data', c => { childLogs += c.toString(); });
      child.stderr?.on('data', c => { childLogs += c.toString(); });
      expect(waitForFile(lockedMarker, 10_000), childLogs).toBe(true);

      // Call through the symlinked HOME; it must block until the canonical lock holder releases.
      const report = ensureAntigravityGatewayForAcpTurn(terminal, symlinkHome, enabledEnv, entry);
      expect(report?.state).toBe('installed');
      expect(existsSync(releasedMarker)).toBe(true);
      expect(JSON.parse(readFileSync(canonicalConfig, 'utf8')).mcpServers.botmux.command).toBe('/bin/botmux');

      // 3. Exact match skips the lock even while a live lock holder holds canonicalConfig.lock.
      const lockedMarker2 = join(home, 'holder2-locked');
      const releaseGate = join(home, 'holder2-release');
      const holder2 = spawnTsEvalWithRepoImports(`
        import { existsSync, writeFileSync } from 'node:fs';
        import { withFileLockSync } from ${JSON.stringify(resolve('src/utils/file-lock.ts'))};
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        withFileLockSync(${JSON.stringify(canonicalConfig)}, () => {
          writeFileSync(${JSON.stringify(lockedMarker2)}, 'locked');
          const deadline = Date.now() + 10_000;
          while (!existsSync(${JSON.stringify(releaseGate)}) && Date.now() < deadline) {
            Atomics.wait(sleepBuf, 0, 0, 15);
          }
        });
      `, { cwd: resolve('.'), env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(holder2);
      expect(waitForFile(lockedMarker2, 10_000)).toBe(true);
      try {
        fsControl.watchLockPath = `${canonicalConfig}.lock`;
        const fastReport = ensureAntigravityGatewayForAcpTurn(terminal, symlinkHome, enabledEnv, entry);
        expect(fastReport?.state).toBe('unchanged');
        expect(fsControl.lockEvents).toEqual([]);
      } finally {
        writeFileSync(releaseGate, 'go');
      }
    }, 20_000);

    it('syncGatewayEntry(..., { lockConfig: true }) rejects dangling symlinks and non-files before creating .lock', () => {
      const cases = [
        {
          id: 'codex',
          format: 'codex-toml' as const,
          path: join(home, '.codex', 'config.toml'),
          unsafeWarning: 'cli_mcp_toml_unsafe_file',
        },
        {
          id: 'antigravity',
          format: 'antigravity-json' as const,
          path: join(home, '.gemini', 'config', 'mcp_config.json'),
          unsafeWarning: 'cli_mcp_json_unsafe_file',
        },
      ];

      for (const c of cases) {
        mkdirSync(dirname(c.path), { recursive: true });
        const adapter = { id: c.id, mcpGateway: { format: c.format, configPath: c.path } };
        const lockPath = `${join(realpathSync(dirname(c.path)), basename(c.path))}.lock`;

        // 1. Dangling symlink must NEVER be reported as absent and must NOT create .lock.
        symlinkSync(join(home, `missing-${c.id}`), c.path);
        for (const required of [false, true]) {
          resetFsControl();
          fsControl.watchLockPath = lockPath;
          const report = syncGatewayEntry(adapter, { entry, required, lockConfig: true });
          expect(report, `${c.id} dangling required=${required}`).toMatchObject({
            state: 'adapter-required',
            warning: c.unsafeWarning,
          });
          expect(fsControl.lockEvents).toEqual([]);
          expect(existsSync(lockPath)).toBe(false);
        }
        rmSync(c.path, { force: true });

        // 2. FIFO must fail closed before creating .lock.
        if (process.platform !== 'win32') {
          execFileSync('mkfifo', [c.path]);
          for (const required of [false, true]) {
            resetFsControl();
            fsControl.watchLockPath = lockPath;
            const report = syncGatewayEntry(adapter, { entry, required, lockConfig: true });
            expect(report, `${c.id} fifo required=${required}`).toMatchObject({
              state: 'adapter-required',
              warning: c.unsafeWarning,
            });
            expect(fsControl.lockEvents).toEqual([]);
            expect(existsSync(lockPath)).toBe(false);
          }
          rmSync(c.path, { force: true });
        }
      }
    });

    it('ensureAtomcodeEntry fails closed before mkdirSync on non-Linux when config directory does not exist', () => {
      const missingDir = join(home, 'never-created-atomcode');
      const configPath = join(missingDir, 'mcp.json');
      const adapter = {
        id: 'atomcode',
        mcpGateway: { format: 'atomcode-json' as const, configPath },
      };
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      try {
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        const report = ensureGatewayEntry(adapter, entry);
        expect(report).toMatchObject({
          state: 'adapter-required',
          warning: 'cli_mcp_json_unsafe_file',
        });
        expect(existsSync(missingDir)).toBe(false);
        expect(existsSync(configPath)).toBe(false);
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });
  });
});
