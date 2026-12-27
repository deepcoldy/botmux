import { compileHostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import {
  accessForPath,
  buildFsPolicy,
  compileToSeatbelt,
  resolveRedirectedAdapterAuthPaths,
} from '../src/adapters/cli/fs-policy.js';
import {
  ISOLATION_PANE_MARKER_VERSION,
  assertAtomcodeReadIsolationLayout,
  botHomePath,
  filterLinuxBwrapMaskPaths,
  filterUserAllowPathsUnderSealRoots,
  resolveAtomcodeReadIsolationPlan,
  resolveAtomcodeSpawnIsolationRoots,
  resolvePathThroughSymlinksOrNearest,
} from '../src/adapters/cli/read-isolation.js';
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

  it('bumps ISOLATION_PANE_MARKER_VERSION to at least 24 for mandatory AtomCode host-root deny paths', () => {
    expect(ISOLATION_PANE_MARKER_VERSION).toBeGreaterThanOrEqual(24);
  });
});

const linuxBwrapAvailable = (() => {
  if (process.platform !== 'linux') return false;
  const probe = probeHostCredentialIsolationMechanism();
  return probe.supported && probe.mechanism === 'bwrap';
})();

describe('AtomCode read-isolation layout guard & deny-path planning', () => {
  it('refuses /, blank paths, workingDir ancestors, isolatedAtomcodeDir overlap, and symlink escapes', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const work = join(root, 'work');
    const botmuxHome = join(root, '.botmux');
    const botHome = botHomePath(botmuxHome, 'cli_atom_layout');
    const isoAtomcode = join(botHome, 'atomcode');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(isoAtomcode, { recursive: true });

    // Blank / filesystem root
    expect(() => assertAtomcodeReadIsolationLayout({ hostAtomcodeDir: '   ', workingDir: work }))
      .toThrow(/non-root directory/);
    expect(() => assertAtomcodeReadIsolationLayout({ hostAtomcodeDir: '/', workingDir: work }))
      .toThrow(/filesystem root/);
    expect(() => resolveAtomcodeReadIsolationPlan({ botHome, hostAtomcodeDir: '/' }))
      .toThrow(/filesystem root/);

    // Host root equals or contains workingDir
    for (const badHost of [work, root]) {
      expect(() => assertAtomcodeReadIsolationLayout({
        hostAtomcodeDir: badHost,
        workingDir: work,
        isolatedAtomcodeDir: isoAtomcode,
      })).toThrow(/workingDir/);
    }

    // Host root equals, contains, or is contained by isolatedAtomcodeDir
    for (const overlapping of [isoAtomcode, botHome, botmuxHome, join(isoAtomcode, 'sub')]) {
      expect(() => assertAtomcodeReadIsolationLayout({
        hostAtomcodeDir: overlapping,
        workingDir: work,
        isolatedAtomcodeDir: isoAtomcode,
      })).toThrow(/isolated AtomCode home/);
    }

    // Symlink escapes to /, workingDir, and isolatedAtomcodeDir (including dangling symlink)
    const rootAlias = join(root, 'root-alias');
    symlinkSync('/', rootAlias);
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: rootAlias,
      workingDir: work,
      isolatedAtomcodeDir: isoAtomcode,
    })).toThrow(/filesystem root/);

    const workAlias = join(root, 'work-alias');
    symlinkSync(work, workAlias);
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: workAlias,
      workingDir: work,
      isolatedAtomcodeDir: isoAtomcode,
    })).toThrow(/workingDir/);

    const isoAlias = join(root, 'iso-alias');
    symlinkSync(isoAtomcode, isoAlias);
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: isoAlias,
      workingDir: work,
      isolatedAtomcodeDir: isoAtomcode,
    })).toThrow(/isolated AtomCode home/);

    const missingBotHome = botHomePath(botmuxHome, 'cli_atom_dangling');
    const missingIso = join(missingBotHome, 'atomcode');
    const danglingIsoAlias = join(root, 'dangling-iso-alias');
    symlinkSync(missingIso, danglingIsoAlias);
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: danglingIsoAlias,
      workingDir: work,
      isolatedAtomcodeDir: missingIso,
    })).toThrow(/isolated AtomCode home/);

    // Symlink loop (ELOOP)
    const loopA = join(root, 'loop-a');
    const loopB = join(root, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: loopA,
      workingDir: work,
      isolatedAtomcodeDir: isoAtomcode,
    })).toThrow(/symlink loop|too many symlink levels/);

    // Valid layouts: host root BELOW workingDir (white-in-black, e.g. workingDir === $HOME)
    // and sibling / non-existent host roots stay allowed without throwing.
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: join(home, '.atomcode'),
      workingDir: home,
      isolatedAtomcodeDir: isoAtomcode,
    })).not.toThrow();
    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: join(root, 'missing-parent', 'nested', '.atomcode'),
      workingDir: work,
      isolatedAtomcodeDir: isoAtomcode,
    })).not.toThrow();
  });

  it('plans denyPaths for non-existent dirs, custom ATOMCODE_HOME, and dotfiles-symlinked ~/.atomcode without denying isolated home', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const dotfilesAtomcode = join(root, 'dotfiles', 'atomcode');
    const customAtomcode = join(root, 'custom-missing', 'atomcode');
    const botmuxHome = join(home, '.botmux');
    const botHome = botHomePath(botmuxHome, 'cli_atom_plan');
    mkdirSync(home, { recursive: true });
    mkdirSync(dotfilesAtomcode, { recursive: true });
    mkdirSync(botHome, { recursive: true });

    const homeAtomcodeLink = join(home, '.atomcode');
    symlinkSync(dotfilesAtomcode, homeAtomcodeLink);

    const roots = resolveAtomcodeSpawnIsolationRoots({
      botHome,
      hostAtomcodeDir: customAtomcode,
      defaultHostAtomcodeDir: homeAtomcodeLink,
      workingDir: home,
    });

    const expectedIso = join(realpathSync(botHome), 'atomcode');
    expect(roots.isolatedAtomcodeDir).toBe(expectedIso);
    // Both custom (non-existent) host dir, symlink path in $HOME, and canonical symlink target are denied
    expect(roots.denyPaths).toContain(customAtomcode);
    expect(roots.denyPaths).toContain(homeAtomcodeLink);
    expect(roots.denyPaths).toContain(realpathSync(dotfilesAtomcode));
    // Isolated bot-owned AtomCode home is NEVER denied
    expect(roots.denyPaths).not.toContain(expectedIso);
  });

  it('enforces mandatoryDenyPaths in buildFsPolicy and compileToSeatbelt when workingDir === $HOME or sandboxPaths covers host ATOMCODE_HOME', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const hostAtomcode = join(home, '.atomcode');
    const customParent = join(root, 'shared-dir');
    const customHostAtomcode = join(customParent, 'atomcode-host');
    const botmuxHome = join(home, '.botmux');
    const sessionDataDir = join(botmuxHome, 'data');
    const botHome = botHomePath(botmuxHome, 'cli_atom_policy');
    const isolatedAtomcode = join(botHome, 'atomcode');
    mkdirSync(hostAtomcode, { recursive: true });
    mkdirSync(customHostAtomcode, { recursive: true });
    mkdirSync(sessionDataDir, { recursive: true });
    mkdirSync(isolatedAtomcode, { recursive: true });

    const roots = resolveAtomcodeSpawnIsolationRoots({
      botHome,
      hostAtomcodeDir: customHostAtomcode,
      defaultHostAtomcodeDir: hostAtomcode,
      workingDir: home,
    });

    for (const platform of ['linux', 'darwin'] as const) {
      const policy = buildFsPolicy({
        platform,
        homeDir: home,
        botmuxHome,
        sessionDataDir,
        workingDir: home,
        currentAppId: 'cli_atom_policy',
        botHome,
        redirectedCliData: true,
        userPaths: {
          readWrite: [customParent],
          readOnly: [],
          deny: [],
        },
        authPaths: resolveRedirectedAdapterAuthPaths({
          declaredAuthPaths: [hostAtomcode, customHostAtomcode],
          willRedirectCliData: true,
          rehomedHostRoots: [hostAtomcode, customHostAtomcode, ...roots.denyPaths, isolatedAtomcode],
        }),
        mandatoryDenyPaths: [...roots.denyPaths],
      });

      // Host ~/.atomcode and custom host ATOMCODE_HOME are DENIED despite workingDir === $HOME and sandboxPaths.readWrite
      expect(accessForPath(policy.rules, join(hostAtomcode, 'auth.toml')).access).toBe('deny');
      expect(accessForPath(policy.rules, join(hostAtomcode, 'sessions', 'b1', 's.index')).access).toBe('deny');
      expect(accessForPath(policy.rules, join(hostAtomcode, 'mcp.json')).access).toBe('deny');
      expect(accessForPath(policy.rules, join(hostAtomcode, 'logs', 'app.log')).access).toBe('deny');
      expect(accessForPath(policy.rules, join(customHostAtomcode, 'auth.toml')).access).toBe('deny');
      // Normal files in workingDir === $HOME and isolated BOT_HOME/atomcode stay readWrite
      expect(accessForPath(policy.rules, join(home, 'project.txt')).access).toBe('readWrite');
      expect(accessForPath(policy.rules, join(isolatedAtomcode, 'auth.toml')).access).toBe('readWrite');

      if (platform === 'darwin') {
        const sb = compileToSeatbelt(policy);
        expect(sb).toContain(`(deny file-read* (subpath "${hostAtomcode}"))`);
        expect(sb).toContain(`(deny file-write* (subpath "${hostAtomcode}"))`);
        expect(sb).toContain(`(deny file-read* (subpath "${customHostAtomcode}"))`);
        expect(sb).toContain(`(deny file-write* (subpath "${customHostAtomcode}"))`);
        expect(sb).toContain(`(allow file-write* (subpath "${botHome}"))`);
      }
    }
  });

  it.skipIf(!linuxBwrapAvailable)(
    'real Linux bwrap E2E: blocks reading fakeHome/.atomcode/auth.toml when workingDir === fakeHome while keeping isolated ATOMCODE_HOME read-write',
    () => {
      const root = realpathSync(tmp());
      const fakeHome = join(root, 'fake-home');
      const hostAtomcode = join(fakeHome, '.atomcode');
      const botmuxHome = join(fakeHome, '.botmux');
      const sessionDataDir = join(botmuxHome, 'data');
      const botHome = botHomePath(botmuxHome, 'cli_atom_bwrap_e2e');
      const emptyDir = join(root, 'empty');
      const emptiesDir = join(root, 'empties');
      mkdirSync(join(hostAtomcode, 'sessions', 'bucket-host'), { recursive: true, mode: 0o700 });
      mkdirSync(join(hostAtomcode, 'logs'), { recursive: true, mode: 0o700 });
      mkdirSync(sessionDataDir, { recursive: true, mode: 0o700 });
      mkdirSync(botHome, { recursive: true, mode: 0o700 });
      mkdirSync(emptyDir, { recursive: true, mode: 0o000 });
      mkdirSync(emptiesDir, { recursive: true, mode: 0o700 });

      writeFileSync(
        join(hostAtomcode, 'auth.toml'),
        'access_token = "host-at"\nrefresh_token = "HOST_FAKE_REFRESH_TOKEN_SECRET"\n',
        { mode: 0o600 },
      );
      writeFileSync(join(hostAtomcode, 'mcp.json'), '{"mcpServers":{"host-only":{}}}\n', { mode: 0o600 });
      writeFileSync(join(hostAtomcode, 'sessions', 'bucket-host', 's1.index'), '{"id":"host-session"}\n');
      writeFileSync(join(hostAtomcode, 'logs', 'host.log'), 'host-log-secret\n');
      writeFileSync(join(fakeHome, 'workspace-file.txt'), 'WORK_OK\n');

      const isolatedAtomcodeHome = seedIsolatedAtomcodeHome({
        botHome,
        sourceDir: hostAtomcode,
        stripRefreshTokenInCopy: true,
        log: () => {},
      });
      const roots = resolveAtomcodeSpawnIsolationRoots({
        botHome,
        hostAtomcodeDir: hostAtomcode,
        defaultHostAtomcodeDir: hostAtomcode,
        workingDir: fakeHome,
      });

      const policy = buildFsPolicy({
        platform: 'linux',
        homeDir: fakeHome,
        botmuxHome,
        sessionDataDir,
        workingDir: fakeHome,
        currentAppId: 'cli_atom_bwrap_e2e',
        botHome: realpathSync(botHome),
        redirectedCliData: true,
        authPaths: resolveRedirectedAdapterAuthPaths({
          declaredAuthPaths: [hostAtomcode],
          willRedirectCliData: true,
          rehomedHostRoots: [hostAtomcode, ...roots.denyPaths, isolatedAtomcodeHome],
        }),
        mandatoryDenyPaths: [...roots.denyPaths],
      });
      policy.rules = policy.rules.filter(r => r.access === 'deny' || existsSync(r.path));

      const usrmerge = ['/bin', '/lib', '/lib64', '/lib32', '/sbin'].flatMap(p => {
        try {
          return lstatSync(p).isSymbolicLink() ? [{ path: p, target: readlinkSync(p) }] : [];
        } catch {
          return [];
        }
      });

      const compiled = compileHostBwrap(policy, {
        symlinks: usrmerge,
        emptyDir,
        emptiesDir,
        chdir: fakeHome,
        skipPidNamespace: true,
      });

      for (const m of compiled.maskMounts) {
        if (!existsSync(m.path)) {
          if (m.kind === 'dir') mkdirSync(m.path, { recursive: true });
          else writeFileSync(m.path, '');
        }
      }
      for (const f of compiled.emptyFiles) {
        writeFileSync(f.path, '', { mode: 0o000 });
      }

      try {
        const res = spawnSync(...hostBwrapLaunch([
          ...compiled.args,
          '--setenv', 'HOME', fakeHome,
          '--setenv', 'ATOMCODE_HOME', isolatedAtomcodeHome,
          '--',
          '/bin/sh', '-c',
          [
            `cat "${hostAtomcode}/auth.toml" 2>/dev/null || echo "HOST_AUTH_DENIED=1"`,
            `cat "${hostAtomcode}/mcp.json" 2>/dev/null || echo "HOST_MCP_DENIED=1"`,
            `cat "${hostAtomcode}/sessions/bucket-host/s1.index" 2>/dev/null || echo "HOST_SESSIONS_DENIED=1"`,
            `cat "${hostAtomcode}/logs/host.log" 2>/dev/null || echo "HOST_LOGS_DENIED=1"`,
            `touch "${hostAtomcode}/escape-write" 2>/dev/null || echo "HOST_WRITE_DENIED=1"`,
            `cat "${fakeHome}/workspace-file.txt"`,
            `grep -q 'access_token = "host-at"' "$ATOMCODE_HOME/auth.toml" && echo "ISO_AUTH_READ=1"`,
            `echo "ok" > "$ATOMCODE_HOME/rw-probe.txt" && cat "$ATOMCODE_HOME/rw-probe.txt"`,
          ].join('; '),
        ]), { encoding: 'utf8', timeout: 10_000 });

        expect(res.status, `bwrap stderr: ${res.stderr}`).toBe(0);
        expect(res.stdout).not.toContain('HOST_FAKE_REFRESH_TOKEN_SECRET');
        expect(res.stdout).toContain('HOST_AUTH_DENIED=1');
        expect(res.stdout).toContain('HOST_MCP_DENIED=1');
        expect(res.stdout).toContain('HOST_SESSIONS_DENIED=1');
        expect(res.stdout).toContain('HOST_LOGS_DENIED=1');
        expect(res.stdout).toContain('HOST_WRITE_DENIED=1');
        expect(res.stdout).toContain('WORK_OK');
        expect(res.stdout).toContain('ISO_AUTH_READ=1');
        expect(res.stdout).toContain('ok');
      } finally {
        try { chmodSync(emptyDir, 0o700); } catch { /* best effort */ }
        for (const f of compiled.emptyFiles) {
          try { chmodSync(f.path, 0o600); } catch { /* best effort */ }
        }
      }
    },
  );
});

describe('AtomCode host-root seal ceiling and Linux symlink-mask filtering (R2 blockers)', () => {
  it('filterLinuxBwrapMaskPaths drops symlink leaves but keeps real and absent paths', () => {
    const root = realpathSync(tmp());
    const realRoot = join(root, 'real-atomcode');
    const linkRoot = join(root, 'link-atomcode');
    const absentRoot = join(root, 'not-yet-created', 'atomcode');
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(realRoot, linkRoot);

    const kept = filterLinuxBwrapMaskPaths([realRoot, linkRoot, absentRoot]);
    expect(kept).toContain(realRoot);
    expect(kept).toContain(absentRoot);
    expect(kept).not.toContain(linkRoot);
    // The symlink itself is still visible to lstat (the filter keys on the link).
    expect(lstatSync(linkRoot).isSymbolicLink()).toBe(true);
  });

  it('filterUserAllowPathsUnderSealRoots strips deep grants inside seal roots but keeps ancestor grants', () => {
    const defaultRoot = '/home/u/.atomcode';
    const customRoot = '/data/atomcode-host';
    const seals = [defaultRoot, customRoot];
    const userAllows = [
      `${defaultRoot}/auth.toml`, // exact credential file deep grant — must be dropped
      `${defaultRoot}/sessions/b1/s.index`, // subtree deep grant — dropped
      defaultRoot, // equal to the seal root — dropped
      '/home/u', // ancestor of the default seal — kept (deeper deny wins)
      '/home/u/work', // unrelated project — kept
      `${customRoot}/mcp.json`, // deep grant in custom root — dropped
      '/data', // ancestor of the custom seal — kept
      '/opt/tooling', // unrelated — kept
    ];
    const kept = filterUserAllowPathsUnderSealRoots(userAllows, seals);
    expect(kept).toEqual(['/home/u', '/home/u/work', '/data', '/opt/tooling']);
  });

  it('keeps the symlink alias in the PLAN deny set (Seatbelt/containment) while the Linux mount filter removes it', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const dotfilesAtomcode = join(root, 'dotfiles', 'atomcode');
    const linkPath = join(home, '.atomcode');
    const botmuxHome = join(home, '.botmux');
    const botHome = botHomePath(botmuxHome, 'cli_atom_seal');
    mkdirSync(dotfilesAtomcode, { recursive: true });
    mkdirSync(botHome, { recursive: true });
    mkdirSync(home, { recursive: true });
    symlinkSync(dotfilesAtomcode, linkPath);

    const roots = resolveAtomcodeSpawnIsolationRoots({
      botHome,
      hostAtomcodeDir: linkPath,
      defaultHostAtomcodeDir: linkPath,
      workingDir: home,
    });
    // Planning still names both the canonical target and the lexical alias…
    expect(roots.denyPaths).toContain(realpathSync(dotfilesAtomcode));
    expect(roots.denyPaths).toContain(linkPath);
    // …but the Linux bwrap mount set excludes the un-mountable symlink leaf.
    const mountPaths = filterLinuxBwrapMaskPaths(roots.denyPaths);
    expect(mountPaths).toContain(realpathSync(dotfilesAtomcode));
    expect(mountPaths).not.toContain(linkPath);
  });
});

describe('AtomCode symlink resolution kernel semantics (R3 blockers)', () => {
  it('resolves .. inside a symlink target AFTER expanding intermediate symlinks (DOTDOT layout)', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const dotfiles = join(root, 'dotfiles');
    const configDir = join(dotfiles, 'config');
    const realAtomcode = join(dotfiles, 'atomcode');
    const links = join(home, 'links');
    const atomcodeLink = join(home, '.atomcode');
    const botmuxHome = join(home, '.botmux');
    const botHome = botHomePath(botmuxHome, 'cli_atom_dotdot');
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true }); // HOME/links -> dotfiles/config (real dir)
    mkdirSync(botHome, { recursive: true });
    symlinkSync(configDir, links);
    // Raw target string keeps the literal `..` (symlinkSync does not normalize).
    symlinkSync('links/../atomcode', atomcodeLink);

    // The resolver must apply `..` after expanding the intermediate `links`
    // symlink, landing on <root>/dotfiles/atomcode — not lexical <root>/home/atomcode.
    const resolved = resolvePathThroughSymlinksOrNearest(atomcodeLink, 'test');
    expect(resolved).toBe(realAtomcode);

    const roots = resolveAtomcodeSpawnIsolationRoots({
      botHome,
      hostAtomcodeDir: atomcodeLink,
      defaultHostAtomcodeDir: atomcodeLink,
      workingDir: dotfiles,
    });
    expect(roots.denyPaths).toContain(realAtomcode);
    expect(roots.denyPaths).not.toContain(join(realpathSync(home), 'atomcode'));
    // The lexical alias is still planned (Seatbelt string rules / containment).
    expect(roots.denyPaths).toContain(atomcodeLink);
  });

  it('sees a dangling symlink target inside the managed bots root for containment', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const botmuxHome = join(root, '.botmux');
    const botsRoot = join(botmuxHome, 'bots');
    const victimAtomcode = join(botsRoot, 'cli_victim', 'atomcode');
    const alias = join(home, '.atomcode');
    const currentBotHome = botHomePath(botmuxHome, 'cli_current');
    mkdirSync(home, { recursive: true });
    mkdirSync(currentBotHome, { recursive: true });
    // Target does not exist yet (dangling symlink).
    symlinkSync(victimAtomcode, alias);

    const resolved = resolvePathThroughSymlinksOrNearest(alias, 'test');
    expect(resolved).toBe(victimAtomcode);
    expect(resolved?.startsWith(`${botsRoot}/`)).toBe(true);
  });

  it('drops symlinked, nonexistent/.., and EACCES user allow grants under seal roots fail-closed', () => {
    const root = realpathSync(tmp());
    const home = join(root, 'home');
    const hostAtomcode = join(home, '.atomcode');
    const work = join(root, 'work');
    const locked = join(work, 'locked');
    mkdirSync(hostAtomcode, { recursive: true });
    mkdirSync(join(locked, 'sub'), { recursive: true });
    writeFileSync(join(hostAtomcode, 'auth.toml'), 'access_token = "host"\n');

    const sneakyLink = join(work, 'sneaky-auth');
    symlinkSync(join(hostAtomcode, 'auth.toml'), sneakyLink);
    const missingBypass = `${work}/nonexistent/../sneaky-auth`;

    const seals = [hostAtomcode];
    const kept = filterUserAllowPathsUnderSealRoots(
      [sneakyLink, missingBypass, `${hostAtomcode}/`, home, work],
      seals,
    );
    expect(kept).toEqual([home, work]);

    expect(() => assertAtomcodeReadIsolationLayout({
      hostAtomcodeDir: `${work}/nonexistent/../sneaky-auth`,
      workingDir: work,
    })).toThrow(/\[read-isolation\] refusing/);

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(locked, 0o000);
      try {
        const lockedTarget = join(locked, 'sub', 'auth.toml');
        expect(filterUserAllowPathsUnderSealRoots([lockedTarget, work], seals)).toEqual([work]);
        expect(() => assertAtomcodeReadIsolationLayout({
          hostAtomcodeDir: lockedTarget,
          workingDir: work,
        })).toThrow(/\[read-isolation\] refusing.*EACCES/);
      } finally {
        chmodSync(locked, 0o700);
      }
    }
  });
});
