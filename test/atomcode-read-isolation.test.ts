import { spawnSync } from 'node:child_process';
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
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { ISOLATION_PANE_MARKER_VERSION } from '../src/adapters/cli/read-isolation.js';
import { ASSISTANT_NO_REFRESH_TOKEN } from '../src/core/assistant-mode.js';
import {
  seedIsolatedAtomcodeHome,
  secureAtomcodeHome,
  stripAtomcodeRefreshToken,
} from '../src/services/atomcode-isolated-home.js';
import { atomcodeDataDir } from '../src/services/atomcode-models.js';
import { readAtomcodeUsageWithMtime } from '../src/services/atomcode-usage.js';
import {
  ATOMCODE_HOME_TRANSPORT_ENV_KEYS,
  BOTMUX_INJECTED_ENV_KEYS,
  isBotmuxManagedTmuxEnvKey,
  isBotmuxManagedTmuxServerGlobalEnvKey,
  isManagedBotHomeAtomcodePath,
  scrubSessionCliHomeEnv,
  scrubSessionTurnMarkerEnv,
} from '../src/utils/child-env.js';

const temps: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-iso-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('stripAtomcodeRefreshToken', () => {
  it('replaces top-level and table-nested refresh_token values while keeping access_token intact', () => {
    const raw = [
      'access_token = "at-secret-123"',
      'refresh_token = "rt-secret-456"',
      'token_type = "Bearer"',
      '',
      '[user]',
      'id = "u_1"',
      'email = "dev@example.com"',
    ].join('\n');

    const stripped = stripAtomcodeRefreshToken(raw);
    expect(stripped).toContain('access_token = "at-secret-123"');
    expect(stripped).toContain(`refresh_token = "${ASSISTANT_NO_REFRESH_TOKEN}"`);
    expect(stripped).not.toContain('rt-secret-456');
    expect(stripped).toContain('[user]');
    expect(stripped).toContain('email = "dev@example.com"');
  });

  it('handles UTF-8 BOM, quoted keys, dotted keys, inline tables, TOML timestamps, and preserves unrelated multiline strings', () => {
    const raw = [
      '\uFEFF"refresh_token" = "rt-quoted"',
      'expires_at = 2026-12-01T10:00:00Z',
      'oauth.refresh_token = "rt-dotted"',
      'nested = { access_token = "at-keep", refresh_token = "rt-inline" }',
      'note = """',
      'refresh_token = "literal-inside-note"',
      '"""',
    ].join('\n');

    const stripped = stripAtomcodeRefreshToken(raw);
    expect(stripped).not.toContain('rt-quoted');
    expect(stripped).not.toContain('rt-dotted');
    expect(stripped).not.toContain('rt-inline');
    expect(stripped).toContain('at-keep');
    expect(stripped).toContain('literal-inside-note');
    expect(stripped).toContain('expires_at = 2026-12-01T10:00:00');
    expect(stripped).not.toContain('[expires_at]');
    expect(stripped).toContain(ASSISTANT_NO_REFRESH_TOKEN);
  });

  it('fails closed when unparseable TOML contains refresh_token without leaking the source excerpt', () => {
    const secretRt = 'rt-secret-unclosed-xyz';
    const secretAt = 'at-secret-neighbor-xyz';
    const broken = `access_token = "${secretAt}"\nrefresh_token = "${secretRt}\n`;
    let thrown: unknown;
    try {
      stripAtomcodeRefreshToken(broken);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toMatch(/unparseable AtomCode auth\.toml/);
    // smol-toml embeds the offending source lines (with secret values) in its
    // own message; the wrapped error reaching logs/IPC must not (R4 finding 1).
    expect(message).not.toContain(secretRt);
    expect(message).not.toContain(secretAt);
    expect(message).not.toContain('refresh_token =');
  });

  it('returns content unchanged when no refresh_token key is present', () => {
    const raw = 'access_token = "at-only"\nexpires_in = 3600\n';
    expect(stripAtomcodeRefreshToken(raw)).toBe(raw);
  });
});

describe('secureAtomcodeHome', () => {
  it('creates <botHome>/atomcode with 0700 permissions', () => {
    const root = tmp();
    const botHome = join(root, 'bots', 'cli_atom');
    const dir = secureAtomcodeHome(botHome);
    expect(dir.endsWith('/atomcode')).toBe(true);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it('rejects a symlinked atomcode directory inside BOT_HOME', () => {
    const root = tmp();
    const botHome = join(root, 'bots', 'cli_atom');
    const victim = join(root, 'host-atomcode');
    mkdirSync(botHome, { recursive: true });
    mkdirSync(victim, { recursive: true });
    symlinkSync(victim, join(botHome, 'atomcode'));

    expect(() => secureAtomcodeHome(botHome)).toThrow(/not a regular directory/);
  });

  it('rejects a symlinked BOT_HOME root, including trailing-slash and /. paths', () => {
    const root = tmp();
    const target = join(root, 'real');
    const link = join(root, 'bot-link');
    mkdirSync(target, { recursive: true });
    symlinkSync(target, link);

    expect(() => secureAtomcodeHome(link)).toThrow(/not a regular directory/);
    expect(() => secureAtomcodeHome(`${link}/`)).toThrow(/not a regular directory/);
    expect(() => secureAtomcodeHome(`${link}/.`)).toThrow(/not a regular directory/);
  });
});

describe('seedIsolatedAtomcodeHome', () => {
  function populateHost(hostDir: string): void {
    mkdirSync(join(hostDir, 'sessions', 'bucket-a'), { recursive: true });
    mkdirSync(join(hostDir, 'logs'), { recursive: true });
    mkdirSync(join(hostDir, 'telemetry'), { recursive: true });
    mkdirSync(join(hostDir, 'integrations'), { recursive: true });
    mkdirSync(join(hostDir, 'plugins'), { recursive: true });
    mkdirSync(join(hostDir, 'skills'), { recursive: true });
    writeFileSync(
      join(hostDir, 'auth.toml'),
      'access_token = "host-at-v1"\nrefresh_token = "host-rt-v1"\n',
      { mode: 0o600 },
    );
    writeFileSync(join(hostDir, 'config.toml'), 'model = "host-default"\n', { mode: 0o600 });
    writeFileSync(join(hostDir, 'device_id'), 'dev-12345\n', { mode: 0o644 });
    writeFileSync(join(hostDir, 'codingplan_sync.json'), '{"tier":"pro"}\n', { mode: 0o644 });
    // Private/shared state that must NEVER be copied into per-bot homes:
    writeFileSync(join(hostDir, 'sessions', 'bucket-a', 'secret.index'), '{"id":"secret"}\n');
    writeFileSync(join(hostDir, 'logs', 'atomcode.log'), 'host log\n');
    writeFileSync(join(hostDir, 'telemetry', 'events.jsonl'), '{}\n');
    writeFileSync(join(hostDir, 'mcp.json'), '{"mcpServers":{"host":{}}}\n');
    writeFileSync(join(hostDir, 'integrations', 'token.json'), '{"secret":true}\n');
    writeFileSync(join(hostDir, 'plugins', 'p.json'), '{}\n');
    writeFileSync(join(hostDir, 'skills', 's.md'), '# host skill\n');
  }

  it('syncs auth.toml on every cold spawn, seeds config/device_id/codingplan_sync once, and never copies private dirs', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_a');
    populateHost(hostDir);

    const logs: string[] = [];
    const isoDir = seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: m => logs.push(m) });

    // Seeded files exist with 0600 permissions
    expect(readFileSync(join(isoDir, 'auth.toml'), 'utf8')).toContain('host-at-v1');
    expect(readFileSync(join(isoDir, 'config.toml'), 'utf8')).toBe('model = "host-default"\n');
    expect(readFileSync(join(isoDir, 'device_id'), 'utf8')).toBe('dev-12345\n');
    expect(readFileSync(join(isoDir, 'codingplan_sync.json'), 'utf8')).toBe('{"tier":"pro"}\n');
    if (process.platform !== 'win32') {
      expect(statSync(join(isoDir, 'auth.toml')).mode & 0o777).toBe(0o600);
      expect(statSync(join(isoDir, 'config.toml')).mode & 0o777).toBe(0o600);
      expect(statSync(join(isoDir, 'device_id')).mode & 0o777).toBe(0o600);
      expect(statSync(join(isoDir, 'codingplan_sync.json')).mode & 0o777).toBe(0o600);
    }

    // Private/shared state is NEVER copied
    for (const forbidden of ['sessions', 'logs', 'telemetry', 'mcp.json', 'integrations', 'plugins', 'skills']) {
      expect(existsSync(join(isoDir, forbidden))).toBe(false);
    }
    // Logs never leak token contents
    expect(logs.join('\n')).not.toContain('host-at-v1');
    expect(logs.join('\n')).not.toContain('host-rt-v1');

    // Bot customizes its own config.toml; host updates auth.toml and config.toml
    writeFileSync(join(isoDir, 'config.toml'), 'model = "bot-custom"\n', { mode: 0o600 });
    writeFileSync(join(hostDir, 'auth.toml'), 'access_token = "host-at-v2"\nrefresh_token = "host-rt-v2"\n', { mode: 0o600 });
    writeFileSync(join(hostDir, 'config.toml'), 'model = "host-updated"\n', { mode: 0o600 });

    seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
    // auth.toml refreshed on re-login; config.toml customization preserved
    expect(readFileSync(join(isoDir, 'auth.toml'), 'utf8')).toContain('host-at-v2');
    expect(readFileSync(join(isoDir, 'config.toml'), 'utf8')).toBe('model = "bot-custom"\n');
  });

  it('does not overwrite a newer synced credential after an older host read', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_race');
    mkdirSync(hostDir, { recursive: true });
    const hostAuth = join(hostDir, 'auth.toml');
    writeFileSync(hostAuth, 'access_token = "v1"\n', { mode: 0o600 });
    let nested = false;

    // A has already read v1 when this log runs. B then publishes v2 before A's
    // rename; A must re-read/recompare rather than finish with its stale v1.
    const isolated = seedIsolatedAtomcodeHome({
      botHome,
      sourceDir: hostDir,
      log: message => {
        if (!nested && message.startsWith('[atomcode-auth] source=')) {
          nested = true;
          writeFileSync(hostAuth, 'access_token = "v2"\n', { mode: 0o600 });
          seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
        }
      },
    });

    expect(nested).toBe(true);
    expect(readFileSync(join(isolated, 'auth.toml'), 'utf8')).toContain('access_token = "v2"');
    expect(readFileSync(join(isolated, 'auth.toml'), 'utf8')).not.toContain('access_token = "v1"');
  });

  it.each(['updated', 'removed'] as const)('revalidates an equal destination when the host is %s after the first read', scenario => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', `cli_equal_${scenario}`);
    mkdirSync(hostDir, { recursive: true });
    const hostAuth = join(hostDir, 'auth.toml');
    writeFileSync(hostAuth, 'access_token = "v1"\n', { mode: 0o600 });
    seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
    let intervened = false;

    const sync = () => seedIsolatedAtomcodeHome({
      botHome,
      sourceDir: hostDir,
      log: message => {
        if (!intervened && message.startsWith('[atomcode-auth] source=')) {
          intervened = true;
          if (scenario === 'updated') writeFileSync(hostAuth, 'access_token = "v2"\n', { mode: 0o600 });
          else rmSync(hostAuth, { force: true });
        }
      },
    });

    if (scenario === 'updated') {
      const isolated = sync();
      expect(readFileSync(join(isolated, 'auth.toml'), 'utf8')).toContain('access_token = "v2"');
    } else {
      expect(sync).toThrow(/changed or became unavailable during provisioning/);
    }
    expect(intervened).toBe(true);
  });

  it('fails closed without committing stale auth if the host changes on every retry', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_churn');
    mkdirSync(hostDir, { recursive: true });
    const hostAuth = join(hostDir, 'auth.toml');
    let version = 0;
    writeFileSync(hostAuth, `access_token = "v${version}"\n`, { mode: 0o600 });

    expect(() => seedIsolatedAtomcodeHome({
      botHome,
      sourceDir: hostDir,
      log: message => {
        if (message.startsWith('[atomcode-auth] source=')) {
          version += 1;
          writeFileSync(hostAuth, `access_token = "v${version}"\n`, { mode: 0o600 });
        }
      },
    })).toThrow(/changed repeatedly during provisioning/);
    expect(existsSync(join(botHome, 'atomcode', 'auth.toml'))).toBe(false);
  });

  it('strips refresh_token in assistant mode while keeping access_token', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_a', 'users', 'ou_0123456789abcdef0123456789abcdef');
    populateHost(hostDir);

    const isoDir = seedIsolatedAtomcodeHome({
      botHome,
      sourceDir: hostDir,
      stripRefreshTokenInCopy: true,
      log: () => {},
    });

    const copied = readFileSync(join(isoDir, 'auth.toml'), 'utf8');
    expect(copied).toContain('access_token = "host-at-v1"');
    expect(copied).toContain(`refresh_token = "${ASSISTANT_NO_REFRESH_TOKEN}"`);
    expect(copied).not.toContain('host-rt-v1');
  });

  it('refuses a planted symlink at <BOT_HOME>/atomcode/auth.toml without touching the target', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_a');
    const victim = join(root, 'victim.toml');
    populateHost(hostDir);
    writeFileSync(victim, 'DO-NOT-TOUCH\n');
    mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(botHome, 'atomcode', 'auth.toml'));

    expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} }))
      .toThrow(/unsafe per-bot AtomCode auth file/);
    expect(readFileSync(victim, 'utf8')).toBe('DO-NOT-TOUCH\n');
  });

  it('replaces a hard-linked auth.toml atomically without mutating the shared victim inode', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_a');
    const victim = join(root, 'victim-shared.txt');
    populateHost(hostDir);
    writeFileSync(victim, 'ORIGINAL-VICTIM\n', { mode: 0o644 });
    if (process.platform !== 'win32') chmodSync(victim, 0o644);
    mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
    const authDst = join(botHome, 'atomcode', 'auth.toml');
    linkSync(victim, authDst);
    expect(lstatSync(authDst).nlink).toBe(2);

    seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });

    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL-VICTIM\n');
    if (process.platform !== 'win32') {
      expect(statSync(victim).mode & 0o777).toBe(0o644);
      expect(statSync(authDst).mode & 0o777).toBe(0o600);
    }
    expect(lstatSync(authDst).nlink).toBe(1);
    expect(readFileSync(authDst, 'utf8')).toContain('host-at-v1');
  });

  it.each(['missing', 'oversized'] as const)(
    'fails closed on a hard-linked destination when host auth is %s',
    sourceState => {
      const root = tmp();
      const hostDir = join(root, 'host-atomcode');
      const botHome = join(root, 'bots', `cli_${sourceState}`);
      const victim = join(root, 'victim-shared.txt');
      mkdirSync(hostDir, { recursive: true });
      if (sourceState === 'oversized') {
        writeFileSync(join(hostDir, 'auth.toml'), `access_token = "${'a'.repeat(70 * 1024)}"\n`);
      }
      writeFileSync(victim, 'ORIGINAL-VICTIM\n', { mode: 0o600 });
      mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
      const authDst = join(botHome, 'atomcode', 'auth.toml');
      linkSync(victim, authDst);

      expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} }))
        .toThrow(/per-bot AtomCode auth must not be a hard link/);
      expect(lstatSync(authDst).nlink).toBe(2);
      expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL-VICTIM\n');
    },
  );

  it('follows trusted host regular-file symlinks and atomically detaches an existing auth hardlink', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const dotfilesDir = join(root, 'dotfiles');
    const botHome = join(root, 'bots', 'cli_dotfiles');
    const atomHome = join(botHome, 'atomcode');
    const victim = join(root, 'victim-shared.txt');
    const realAuth = join(dotfilesDir, 'auth.toml');
    mkdirSync(hostDir, { recursive: true });
    mkdirSync(dotfilesDir, { recursive: true });
    mkdirSync(atomHome, { recursive: true });
    writeFileSync(realAuth, 'access_token = "dotfiles-v1"\n', { mode: 0o600 });
    writeFileSync(join(dotfilesDir, 'config.toml'), 'model = "dotfiles-default"\n');
    writeFileSync(join(dotfilesDir, 'device_id'), 'dotfiles-device\n');
    symlinkSync(realAuth, join(hostDir, 'auth.toml'));
    symlinkSync(join(dotfilesDir, 'config.toml'), join(hostDir, 'config.toml'));
    symlinkSync(join(dotfilesDir, 'device_id'), join(hostDir, 'device_id'));
    writeFileSync(victim, 'ORIGINAL-VICTIM\n', { mode: 0o600 });
    const authDst = join(atomHome, 'auth.toml');
    linkSync(victim, authDst);

    const isolated = seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
    expect(readFileSync(authDst, 'utf8')).toContain('dotfiles-v1');
    expect(lstatSync(authDst).nlink).toBe(1);
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL-VICTIM\n');
    expect(readFileSync(join(isolated, 'config.toml'), 'utf8')).toBe('model = "dotfiles-default"\n');
    expect(readFileSync(join(isolated, 'device_id'), 'utf8')).toBe('dotfiles-device\n');

    writeFileSync(realAuth, 'access_token = "dotfiles-v2"\n', { mode: 0o600 });
    seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
    expect(readFileSync(authDst, 'utf8')).toContain('dotfiles-v2');
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL-VICTIM\n');
  });

  it('fails closed on a planted symlink, non-regular file, or hardlink during seed-once', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_a');
    const victim = join(root, 'victim-config.toml');
    populateHost(hostDir);
    mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
    const cfgDst = join(botHome, 'atomcode', 'config.toml');
    symlinkSync(victim, cfgDst);

    expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} }))
      .toThrow(/unsafe per-bot AtomCode config\.toml: not a regular file/);
    expect(existsSync(victim)).toBe(false);
    expect(lstatSync(cfgDst).isSymbolicLink()).toBe(true);

    // Non-regular directory at config.toml also fails closed.
    rmSync(cfgDst, { force: true });
    mkdirSync(cfgDst, { mode: 0o700 });
    expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} }))
      .toThrow(/unsafe per-bot AtomCode config\.toml: not a regular file/);
    rmSync(cfgDst, { recursive: true, force: true });

    // Hardlink (nlink !== 1) at config.toml also fails closed.
    writeFileSync(victim, 'SHARED-VICTIM\n', { mode: 0o600 });
    linkSync(victim, cfgDst);
    expect(lstatSync(cfgDst).nlink).toBe(2);
    expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} }))
      .toThrow(/unsafe per-bot AtomCode config\.toml: must not be a hard link/);
    expect(readFileSync(victim, 'utf8')).toBe('SHARED-VICTIM\n');
  });

  it('fails closed on symlinked destination auth.toml even when host auth.toml is absent', () => {
    const root = tmp();
    const emptyHostDir = join(root, 'empty-host');
    const botHome = join(root, 'bots', 'cli_missing_host');
    const victim = join(root, 'victim-auth.toml');
    mkdirSync(emptyHostDir, { recursive: true });
    writeFileSync(victim, 'DO-NOT-TOUCH\n');
    mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(botHome, 'atomcode', 'auth.toml'));

    expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: emptyHostDir, log: () => {} }))
      .toThrow(/unsafe per-bot AtomCode auth file/);
    expect(readFileSync(victim, 'utf8')).toBe('DO-NOT-TOUCH\n');
  });

  it('recovers from chmod 000 regular auth.toml via atomic replacement without following symlinks', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_chmod000');
    populateHost(hostDir);
    mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
    const authDst = join(botHome, 'atomcode', 'auth.toml');
    writeFileSync(authDst, 'stale = true\n', { mode: 0o600 });
    chmodSync(authDst, 0o000);

    try {
      seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
      expect(statSync(authDst).mode & 0o777).toBe(0o600);
      expect(readFileSync(authDst, 'utf8')).toContain('host-at-v1');
    } finally {
      try { chmodSync(authDst, 0o600); } catch { /* replaced */ }
    }

    // A symlink pointing to an unreadable 0000 file must still fail closed.
    const victim = join(root, 'unreadable-victim.toml');
    writeFileSync(victim, 'SECRET\n', { mode: 0o600 });
    chmodSync(victim, 0o000);
    rmSync(authDst, { force: true });
    symlinkSync(victim, authDst);
    try {
      expect(() => seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} }))
        .toThrow(/unsafe per-bot AtomCode auth file/);
    } finally {
      chmodSync(victim, 0o600);
      expect(readFileSync(victim, 'utf8')).toBe('SECRET\n');
    }
  });

  it('rejects symlinked, FIFO, and oversized host source files without blocking or OOM', () => {
    const root = tmp();
    const hostDir = join(root, 'host-untrusted');
    const botHome = join(root, 'bots', 'cli_host_bounds');
    mkdirSync(hostDir, { recursive: true });

    // 1. Oversized host auth.toml (> 64 KiB) and oversized config.toml (> 1 MiB) are skipped.
    writeFileSync(join(hostDir, 'auth.toml'), `access_token = "${'a'.repeat(70 * 1024)}"\n`, { mode: 0o600 });
    writeFileSync(join(hostDir, 'config.toml'), `# ${'x'.repeat(1024 * 1024 + 64)}\n`, { mode: 0o600 });
    // 2. A host symlink to a non-regular directory is still refused after resolving
    //    the trusted source; only regular-file targets are compatible.
    const outsideDirectory = join(root, 'outside-directory');
    mkdirSync(outsideDirectory);
    symlinkSync(outsideDirectory, join(hostDir, 'device_id'));
    // 3. FIFO at host codingplan_sync.json is skipped without blocking via O_NONBLOCK.
    const fifoPath = join(hostDir, 'codingplan_sync.json');
    const mkfifoRes = process.platform !== 'win32' ? spawnSync('mkfifo', [fifoPath]) : { status: 1 };

    const logs: string[] = [];
    const isoDir = seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: m => logs.push(m) });

    expect(existsSync(join(isoDir, 'auth.toml'))).toBe(false);
    expect(existsSync(join(isoDir, 'config.toml'))).toBe(false);
    expect(existsSync(join(isoDir, 'device_id'))).toBe(false);
    if (mkfifoRes.status === 0) {
      expect(existsSync(join(isoDir, 'codingplan_sync.json'))).toBe(false);
    }
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).toContain('exceeds 65536 bytes');
    expect(joinedLogs).toContain('exceeds 1048576 bytes');
    expect(logs.some(message => message.includes('device_id') && message.includes('is not a regular file'))).toBe(true);
    if (mkfifoRes.status === 0) {
      expect(joinedLogs).toContain('is not a regular file');
    }
  });

  it('replaces an oversized (>64 KiB) regular auth.toml cleanly instead of self-DoSing', () => {
    const root = tmp();
    const hostDir = join(root, 'host-atomcode');
    const botHome = join(root, 'bots', 'cli_big');
    populateHost(hostDir);
    mkdirSync(join(botHome, 'atomcode'), { recursive: true, mode: 0o700 });
    const authDst = join(botHome, 'atomcode', 'auth.toml');
    writeFileSync(authDst, 'x'.repeat(80 * 1024), { mode: 0o600 });

    seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: () => {} });
    expect(readFileSync(authDst, 'utf8')).toContain('host-at-v1');
  });

  it('warns when neither auth.toml nor config.toml exists', () => {
    const root = tmp();
    const hostDir = join(root, 'empty-host');
    const botHome = join(root, 'bots', 'cli_empty');
    mkdirSync(hostDir, { recursive: true });
    const logs: string[] = [];

    seedIsolatedAtomcodeHome({ botHome, sourceDir: hostDir, log: m => logs.push(m) });
    expect(logs.some(m => m.includes('WARN no auth.toml or config.toml found'))).toBe(true);
  });
});

describe('AtomCode read-isolation contract wiring', () => {
  it('declares supportsReadIsolation on the AtomCode adapter', () => {
    expect(createAtomcodeAdapter().supportsReadIsolation).toBe(true);
  });

  it('transports ATOMCODE_HOME via per-pane assignments without scrubbing user-owned tmux server globals', () => {
    expect(BOTMUX_INJECTED_ENV_KEYS).not.toContain('ATOMCODE_HOME');
    expect(ATOMCODE_HOME_TRANSPORT_ENV_KEYS).toContain('ATOMCODE_HOME');
    expect(isBotmuxManagedTmuxEnvKey('ATOMCODE_HOME')).toBe(true);
    expect(isBotmuxManagedTmuxServerGlobalEnvKey('ATOMCODE_HOME')).toBe(false);
    expect(buildBotmuxEnvAssignments({ ATOMCODE_HOME: '/bot/a/atomcode' }))
      .toContain('ATOMCODE_HOME=/bot/a/atomcode');
  });

  it('scrubs root-derived managed BOT_HOME ATOMCODE_HOME but preserves operator ambient values', () => {
    // Production shape: SESSION_DATA_DIR=<botmuxHome>/data, so the authoritative
    // bots root is <botmuxHome>/bots (R4 finding 3: derive the root, do not
    // match any directory named `bots`).
    const fleetDataDir = '/home/u/.botmux/data';
    const leakedBot: NodeJS.ProcessEnv = {
      SESSION_DATA_DIR: fleetDataDir,
      ATOMCODE_HOME: '/home/u/.botmux/bots/cli_a/atomcode',
    };
    scrubSessionCliHomeEnv(leakedBot);
    expect('ATOMCODE_HOME' in leakedBot).toBe(false);

    const leakedAsst: NodeJS.ProcessEnv = {
      SESSION_DATA_DIR: fleetDataDir,
      ATOMCODE_HOME: '/home/u/.botmux/bots/cli_a/users/ou_0123456789abcdef0123456789abcdef/atomcode',
    };
    scrubSessionCliHomeEnv(leakedAsst);
    expect('ATOMCODE_HOME' in leakedAsst).toBe(false);

    // `..` normalization in the managed candidate still matches the derived root.
    const leakedDotdot: NodeJS.ProcessEnv = {
      SESSION_DATA_DIR: '/srv/bm/data',
      ATOMCODE_HOME: '/srv/bm/data/../bots/cli_x/atomcode',
    };
    scrubSessionCliHomeEnv(leakedDotdot);
    expect('ATOMCODE_HOME' in leakedDotdot).toBe(false);

    // Legitimate operator roots that merely contain a `bots/<segment>/atomcode`
    // segment outside the authoritative bots root must survive (R4 finding 3).
    const legitBotsSegment: NodeJS.ProcessEnv = {
      SESSION_DATA_DIR: '/opt/botmux/data',
      ATOMCODE_HOME: '/opt/bots/personal/atomcode',
    };
    scrubSessionCliHomeEnv(legitBotsSegment);
    expect(legitBotsSegment.ATOMCODE_HOME).toBe('/opt/bots/personal/atomcode');

    // Without an authoritative SESSION_DATA_DIR the predicate never guesses.
    const noRoot: NodeJS.ProcessEnv = { ATOMCODE_HOME: '/opt/bots/personal/atomcode' };
    scrubSessionCliHomeEnv(noRoot);
    expect(noRoot.ATOMCODE_HOME).toBe('/opt/bots/personal/atomcode');

    // Production worker shape (worker-pool forks every worker with BOTMUX=1 and
    // BOTMUX_SESSION_ID; worker.ts runs this scrub at module load): a trusted
    // daemon-inherited operator ATOMCODE_HOME must survive (review #6146069210).
    const productionWorker: NodeJS.ProcessEnv = {
      BOTMUX: '1',
      BOTMUX_SESSION_ID: 'sess-1',
      SESSION_DATA_DIR: fleetDataDir,
      ATOMCODE_HOME: '/opt/operator-atomcode',
    };
    scrubSessionCliHomeEnv(productionWorker);
    expect(productionWorker.ATOMCODE_HOME).toBe('/opt/operator-atomcode');

    // A pane-origin arbitrary value carrying session markers is cleaned at the
    // scrubSessionTurnMarkerEnv layer (fleet entrypoints call it first).
    const fromPane: NodeJS.ProcessEnv = { BOTMUX: '1', ATOMCODE_HOME: '/custom/in-pane' };
    scrubSessionTurnMarkerEnv(fromPane);
    expect('ATOMCODE_HOME' in fromPane).toBe(false);

    // Boot-order test: daemon/supervisor entrypoints call scrubSessionTurnMarkerEnv
    // BEFORE scrubSessionCliHomeEnv — custom in-pane ATOMCODE_HOME must still be stripped!
    const bootOrderFromPane: NodeJS.ProcessEnv = {
      BOTMUX: '1',
      BOTMUX_SESSION_ID: 'sess-1',
      ATOMCODE_HOME: '/home/u/.botmux/bots/cli_a/work',
    };
    scrubSessionTurnMarkerEnv(bootOrderFromPane);
    scrubSessionCliHomeEnv(bootOrderFromPane);
    expect('ATOMCODE_HOME' in bootOrderFromPane).toBe(false);

    const ambientOperator: NodeJS.ProcessEnv = { ATOMCODE_HOME: '/opt/my-atomcode' };
    scrubSessionTurnMarkerEnv(ambientOperator);
    scrubSessionCliHomeEnv(ambientOperator);
    expect(ambientOperator.ATOMCODE_HOME).toBe('/opt/my-atomcode');
  });

  it('cleans inherited pane markers before loading trusted .env ATOMCODE_HOME (boot order, R4 #4)', async () => {
    const { config: dotenvConfig } = await import('dotenv');
    const dir = tmp();
    const envFile = join(dir, '.env');
    writeFileSync(envFile, 'ATOMCODE_HOME=/opt/operator-from-dotenv\n');
    // A `botmux restart` from inside a pane reaches the new daemon with the
    // pane marker and a leaked ATOMCODE_HOME in the inherited process env.
    const env: NodeJS.ProcessEnv = { BOTMUX: '1', ATOMCODE_HOME: '/pane-leaked-atomcode' };

    // New index-daemon/index-core-only boot order: marker scrub FIRST ...
    scrubSessionTurnMarkerEnv(env);
    // ... then the trusted .env is loaded. The inherited ATOMCODE_HOME was
    // removed, so dotenv applies the operator value instead of being blocked.
    dotenvConfig({ path: envFile, processEnv: env });
    // The post-dotenv boot scrubs are idempotent and must not kill the trusted
    // value now that the inherited BOTMUX marker is gone.
    scrubSessionTurnMarkerEnv(env);
    scrubSessionCliHomeEnv(env);

    expect(env.BOTMUX).toBeUndefined();
    expect(env.ATOMCODE_HOME).toBe('/opt/operator-from-dotenv');

    // Control: without the pre-dotenv marker scrub, the inherited BOTMUX=1
    // survives and the post-dotenv marker scrub deletes the .env value.
    const env2: NodeJS.ProcessEnv = { BOTMUX: '1' };
    dotenvConfig({ path: envFile, processEnv: env2 });
    scrubSessionTurnMarkerEnv(env2);
    expect(env2.ATOMCODE_HOME).toBeUndefined();
  });

  it('normalizes leading ~ and matches only the exact atomcode root shapes (R5 review #1)', () => {
    // Leading ~ in the candidate is expanded like atomcodeDataDir, so the
    // managed root is recognized even when configured with a tilde.
    const tildeCandidate: NodeJS.ProcessEnv = {
      HOME: '/home/u',
      SESSION_DATA_DIR: '/home/u/.botmux/data',
      ATOMCODE_HOME: '~/.botmux/bots/cli_a/atomcode',
    };
    scrubSessionCliHomeEnv(tildeCandidate);
    expect('ATOMCODE_HOME' in tildeCandidate).toBe(false);

    // atomcodeDataDir trims before expanding; the scrub must recognize the
    // same managed value rather than preserving a padded spelling.
    const paddedCandidate: NodeJS.ProcessEnv = {
      HOME: '/home/u',
      SESSION_DATA_DIR: '/home/u/.botmux/data',
      ATOMCODE_HOME: '  ~/.botmux/bots/cli_a/atomcode  ',
    };
    scrubSessionCliHomeEnv(paddedCandidate);
    expect('ATOMCODE_HOME' in paddedCandidate).toBe(false);

    // Leading ~ in SESSION_DATA_DIR is expanded too.
    const tildeDataDir: NodeJS.ProcessEnv = {
      HOME: '/home/u',
      SESSION_DATA_DIR: '~/.botmux/data',
      ATOMCODE_HOME: '/home/u/.botmux/bots/cli_a/users/ou_0123456789abcdef0123456789abcdef/atomcode',
    };
    scrubSessionCliHomeEnv(tildeDataDir);
    expect('ATOMCODE_HOME' in tildeDataDir).toBe(false);

    // A descendant of the root (e.g. a custom subdir) is NOT one of the two
    // exact root shapes and must survive.
    const descendant: NodeJS.ProcessEnv = {
      SESSION_DATA_DIR: '/home/u/.botmux/data',
      ATOMCODE_HOME: '/home/u/.botmux/bots/cli_a/atomcode/custom',
    };
    scrubSessionCliHomeEnv(descendant);
    expect(descendant.ATOMCODE_HOME).toBe('/home/u/.botmux/bots/cli_a/atomcode/custom');

    // A trailing separator on the exact root is still accepted.
    const trailingSlash: NodeJS.ProcessEnv = {
      SESSION_DATA_DIR: '/home/u/.botmux/data',
      ATOMCODE_HOME: '/home/u/.botmux/bots/cli_a/atomcode/',
    };
    scrubSessionCliHomeEnv(trailingSlash);
    expect('ATOMCODE_HOME' in trailingSlash).toBe(false);

    // atomcodeDataDir expands only '~/', not a backslash variant. A literal
    // backslash is also an ordinary POSIX filename character, not a separator.
    const literalBackslash: NodeJS.ProcessEnv = {
      HOME: '/home/u',
      SESSION_DATA_DIR: '/home/u/.botmux/data',
      ATOMCODE_HOME: process.platform === 'win32'
        ? '~\\.botmux/bots/cli_a/atomcode'
        : '/home/u/.botmux/bots/cli_a\\atomcode',
    };
    scrubSessionCliHomeEnv(literalBackslash);
    expect(literalBackslash.ATOMCODE_HOME).not.toBeUndefined();

    // The predicate itself is exported and root-aware.
    expect(isManagedBotHomeAtomcodePath('~/.botmux/bots/cli_a/atomcode', '/home/u/.botmux/data', '/home/u')).toBe(true);
    expect(isManagedBotHomeAtomcodePath('/home/u/.botmux/bots/cli_a/atomcode/custom', '/home/u/.botmux/data', '/home/u')).toBe(false);
    expect(isManagedBotHomeAtomcodePath('/opt/bots/personal/atomcode', '/opt/botmux/data', '/root')).toBe(false);
  });

  it('expands bare ATOMCODE_HOME="~" to HOME', () => {
    expect(atomcodeDataDir({ HOME: '/home/dev', ATOMCODE_HOME: '~' })).toBe('/home/dev');
    expect(atomcodeDataDir({ HOME: '/home/dev', ATOMCODE_HOME: '~/custom' })).toBe('/home/dev/custom');
  });

  it('re-validates every ancestor under writableTreeRoot in readAtomcodeUsageWithMtime', () => {
    const root = tmp();
    const botsRoot = join(root, 'bots');
    const siblingAtomcode = join(botsRoot, 'cli_sibling', 'atomcode');
    const siblingBucket = join(siblingAtomcode, 'sessions', 'b1');
    mkdirSync(siblingBucket, { recursive: true });
    writeFileSync(
      join(siblingBucket, 'sess-1.index'),
      JSON.stringify({
        v: 1,
        id: 'sess-1',
        working_dir: '/tmp',
        turn_stats: [{ turn_id: 1, used_tokens: 100, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 10, output: 5, cached_input: 0 } }] }],
      }),
    );

    const attackerBotHome = join(botsRoot, 'cli_attacker');
    mkdirSync(attackerBotHome, { recursive: true });
    symlinkSync(siblingAtomcode, join(attackerBotHome, 'atomcode'));

    // Without writableTreeRoot, sessions/ and b1/ inside the symlink target look like real dirs;
    // WITH writableTreeRoot = botsRoot, the symlinked `atomcode` component is rejected!
    const symlinkedPath = join(attackerBotHome, 'atomcode', 'sessions', 'b1', 'sess-1.index');
    expect(readAtomcodeUsageWithMtime(symlinkedPath, 'acp-sess-1', true, botsRoot))
      .toEqual({ snapshot: null, mtimeMs: null });

    // Real path under botsRoot succeeds and returns fd-verified mtimeMs
    const realPath = join(siblingBucket, 'sess-1.index');
    const res = readAtomcodeUsageWithMtime(realPath, 'acp-sess-1', true, botsRoot);
    expect(res.snapshot?.tokens?.in).toBe(10);
    expect(typeof res.mtimeMs).toBe('number');
    expect(res.mtimeMs!).toBeGreaterThan(0);
  });

  it('bumps ISOLATION_PANE_MARKER_VERSION above 21 so legacy sandboxed AtomCode panes cold-spawn once', () => {
    expect(ISOLATION_PANE_MARKER_VERSION).toBeGreaterThan(21);
  });
});
