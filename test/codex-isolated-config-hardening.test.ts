import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as atomicWrite from '../src/utils/atomic-write.js';
import {
  CODEX_AGENTS_SEED_MARKER_FILE,
  codexConfigBackupName,
  hasReadableHostCodexAgents,
  hostCodexAgentsPath,
  isolatedCodexAgentsPath,
  resyncIsolatedCodexConfig,
  sanitizeHostCodexConfigForOncall,
  seedIsolatedCodexHome,
} from '../src/services/codex-isolated-config.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const roots: string[] = [];
function makeRoot(prefix = 'codex-cfg-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function setupFixture() {
  const root = makeRoot();
  const hostHome = join(root, 'host');
  const hostCodex = join(hostHome, '.codex');
  mkdirSync(hostCodex, { recursive: true });
  const hostConfigPath = join(hostCodex, 'config.toml');
  const hostAgentsPath = join(hostCodex, 'AGENTS.md');
  const hostAgentsOverridePath = join(hostCodex, 'AGENTS.override.md');
  const botHome = join(root, 'bot');
  const codexDir = join(botHome, 'codex');
  return {
    root,
    hostHome,
    hostCodex,
    hostConfigPath,
    hostAgentsPath,
    hostAgentsOverridePath,
    botHome,
    codexDir,
  };
}

describe('FIFO and non-regular file deadlock protection', () => {
  it.skipIf(process.platform === 'win32')(
    'does not block cold-start seeding when host config.toml is a FIFO without a writer',
    () => {
      const f = setupFixture();
      execFileSync('mkfifo', [f.hostConfigPath]);
      const childScript = join(f.root, 'seed-host-fifo.ts');
      const modulePath = join(process.cwd(), 'src/services/codex-isolated-config.ts');
      writeFileSync(childScript, `
        import { seedIsolatedCodexHome } from ${JSON.stringify(modulePath)};
        const [hostHome, botHome] = process.argv.slice(2);
        const logs: string[] = [];
        seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log: m => logs.push(m) });
        console.log('SEED_OK', JSON.stringify(logs));
      `);
      const run = spawnSyncTsScript(childScript, [f.hostHome, f.botHome], { timeout: 8000, encoding: 'utf8' });
      expect(run.error, run.stderr || 'child timed out or failed').toBeUndefined();
      expect(run.status, run.stderr || '').toBe(0);
      expect(run.stdout).toContain('SEED_OK');
      expect(run.stdout).toContain('not a regular file');
      expect(existsSync(join(f.codexDir, 'config.toml'))).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a host config.toml FIFO during resync without blocking or altering per-bot files',
    () => {
      const f = setupFixture();
      execFileSync('mkfifo', [f.hostConfigPath]);
      mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(f.codexDir, 'config.toml'), 'model = "keep"\n', { mode: 0o600 });
      const childScript = join(f.root, 'resync-host-fifo.ts');
      const modulePath = join(process.cwd(), 'src/services/codex-isolated-config.ts');
      writeFileSync(childScript, `
        import { resyncIsolatedCodexConfig } from ${JSON.stringify(modulePath)};
        const [botHome, hostConfigPath] = process.argv.slice(2);
        const res = resyncIsolatedCodexConfig({ botHome, hostConfigPath });
        console.log('RESULT', res.ok ? 'ok' : res.error);
      `);
      const run = spawnSyncTsScript(childScript, [f.botHome, f.hostConfigPath], { timeout: 8000, encoding: 'utf8' });
      expect(run.error, run.stderr || 'child timed out or failed').toBeUndefined();
      expect(run.status, run.stderr || '').toBe(0);
      expect(run.stdout).toContain('RESULT host_config_not_file');
      expect(readFileSync(join(f.codexDir, 'config.toml'), 'utf8')).toBe('model = "keep"\n');
    },
  );

  it.skipIf(process.platform === 'win32').each(['seed', 'resync'] as const)(
    'rejects a bot-planted FIFO .agents-seed.lock without deadlocking (%s)',
    operation => {
      const f = setupFixture();
      writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
      mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
      const lockPath = join(f.codexDir, '.agents-seed.lock');
      execFileSync('mkfifo', [lockPath]);

      const childScript = join(f.root, `lock-fifo-${operation}.ts`);
      const modulePath = join(process.cwd(), 'src/services/codex-isolated-config.ts');
      writeFileSync(childScript, `
        import { resyncIsolatedCodexConfig, seedIsolatedCodexHome } from ${JSON.stringify(modulePath)};
        const [op, hostHome, hostConfigPath, botHome] = process.argv.slice(2);
        try {
          if (op === 'seed') {
            seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
          } else {
            resyncIsolatedCodexConfig({ botHome, hostConfigPath });
          }
          console.log('UNEXPECTED_OK');
        } catch (err) {
          console.log('ERR', err instanceof Error ? err.message : String(err));
        }
      `);
      const run = spawnSyncTsScript(
        childScript,
        [operation, f.hostHome, f.hostConfigPath, f.botHome],
        { timeout: 8000, encoding: 'utf8' },
      );
      expect(run.error, run.stderr || 'child timed out or failed').toBeUndefined();
      expect(run.status, run.stderr || '').toBe(0);
      expect(run.stdout).toContain('ERR per-bot Codex seed lock is not a regular file');
      expect(lstatSync(lockPath).isFIFO()).toBe(true);
    },
  );

  it.each(['symlink', 'dir'] as const)(
    'rejects a planted %s at .agents-seed.lock for both seed and resync',
    kind => {
      const f = setupFixture();
      writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
      mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
      const lockPath = join(f.codexDir, '.agents-seed.lock');
      if (kind === 'dir') {
        mkdirSync(lockPath);
      } else {
        const target = join(f.root, 'outside.txt');
        writeFileSync(target, 'outside\n');
        symlinkSync(target, lockPath);
      }
      expect(() => seedIsolatedCodexHome({
        botHome: f.botHome,
        hostHome: f.hostHome,
        mode: 'isolated',
        log() {},
      })).toThrow(/per-bot Codex seed lock is not a regular file/);
      expect(() => resyncIsolatedCodexConfig({
        botHome: f.botHome,
        hostConfigPath: f.hostConfigPath,
      })).toThrow(/per-bot Codex seed lock is not a regular file/);
    },
  );

  it('still allows stale-lock reclamation when .agents-seed.lock is a regular file with an extra hardlink', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    const lockPath = join(f.codexDir, '.agents-seed.lock');
    const siblingClaim = join(f.codexDir, '.stale-claim-fixture');
    // Write a dead PID and backdate mtime so file-lock stale-break reclaims it.
    writeFileSync(lockPath, '999999\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);
    linkSync(lockPath, siblingClaim);
    expect(lstatSync(lockPath).nlink).toBe(2);

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
    });
    expect(res.ok).toBe(true);
    expect(readFileSync(join(f.codexDir, 'config.toml'), 'utf8')).toBe('model = "host"\n');
  });
});

describe('oncall profile extension sanitization', () => {
  const hostProfileConfig = [
    'model = "gpt-5"',
    '',
    '[profiles.work]',
    'model = "o3"',
    'model_provider = "llmgw"',
    '',
    '[profiles.work.mcp_servers.personal]',
    'command = "/Users/host/personal-mcp"',
    '',
    '[profiles.work.plugins."host-plugin@local"]',
    'enabled = true',
    '',
    '[profiles.work.marketplaces.private]',
    'path = "/Users/host/marketplace"',
    '',
    '[profiles.work.hooks.stop]',
    'command = "/Users/host/hook.sh"',
    '',
    '[profiles.work.projects."/Users/host/secret-repo"]',
    'trust_level = "trusted"',
    '',
    '[[profiles.work.skills.config]]',
    'path = "/Users/host/private-skill"',
    '',
    '[profiles.safe]',
    'model = "gpt-5-mini"',
    'model_reasoning_effort = "high"',
    '',
  ].join('\n');

  it('strips nested extension sections under [profiles.<name>] while preserving safe profile keys', () => {
    const res = sanitizeHostCodexConfigForOncall(Buffer.from(hostProfileConfig, 'utf8'));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.strippedKeys).toEqual([
      'profiles.work.mcp_servers',
      'profiles.work.plugins',
      'profiles.work.marketplaces',
      'profiles.work.hooks',
      'profiles.work.projects',
      'profiles.work.skills',
    ]);
    const text = res.body.toString('utf8');
    expect(text).toContain('model = "gpt-5"');
    expect(text).toContain('model = "o3"');
    expect(text).toContain('model_provider = "llmgw"');
    expect(text).toContain('model = "gpt-5-mini"');
    expect(text).toContain('model_reasoning_effort = "high"');
    expect(text).not.toContain('mcp_servers');
    expect(text).not.toContain('personal-mcp');
    expect(text).not.toContain('plugins');
    expect(text).not.toContain('marketplaces');
    expect(text).not.toContain('hooks');
    expect(text).not.toContain('secret-repo');
    expect(text).not.toContain('private-skill');
  });

  it('safely strips extensions inside prototype-named profiles without prototype pollution', () => {
    const raw = Buffer.from([
      '[profiles."__proto__"]',
      'model = "o3"',
      '[profiles."__proto__".mcp_servers.evil]',
      'command = "/bin/sh"',
      '[profiles.constructor]',
      'model = "gpt-5"',
      '[profiles.constructor.hooks.stop]',
      'enabled = true',
      '',
    ].join('\n'), 'utf8');
    const res = sanitizeHostCodexConfigForOncall(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.strippedKeys).toContain('profiles.__proto__.mcp_servers');
    expect(res.strippedKeys).toContain('profiles.constructor.hooks');
    const text = res.body.toString('utf8');
    expect(text).toContain('model = "o3"');
    expect(text).toContain('model = "gpt-5"');
    expect(text).not.toContain('mcp_servers');
    expect(text).not.toContain('hooks');
  });

  it('preserves bytes verbatim when neither root nor profiles contain stripped keys', () => {
    const clean = Buffer.from('# comment\n[profiles.clean]\nmodel = "o3"\n', 'utf8');
    const res = sanitizeHostCodexConfigForOncall(clean);
    expect(res).toEqual({ ok: true, body: clean, strippedKeys: [] });
  });

  it('strips profile extensions end-to-end in both seedIsolatedCodexHome and resyncIsolatedCodexConfig', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, hostProfileConfig, { mode: 0o600 });

    const codexHome = seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log() {},
      stripHostExtensions: true,
    });
    const seeded = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    expect(seeded).toContain('model = "o3"');
    expect(seeded).not.toContain('personal-mcp');
    expect(seeded).not.toContain('secret-repo');
    expect(seeded).not.toContain('private-skill');

    const resynced = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
      stripHostExtensions: true,
    });
    expect(resynced.ok).toBe(true);
    const body = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    expect(body).toContain('model = "o3"');
    expect(body).not.toContain('personal-mcp');
    expect(body).not.toContain('hooks');
    expect(body).not.toContain('plugins');
  });
});

describe('hardlink exfiltration and resync TOCTOU protection', () => {
  it.each(['config.toml', 'AGENTS.md', 'AGENTS.override.md'] as const)(
    'refuses a bot-planted hardlink at %s during resync without leaking it into a backup',
    targetName => {
      const f = setupFixture();
      writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
      writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });
      writeFileSync(f.hostAgentsOverridePath, 'host override\n', { mode: 0o600 });
      mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });

      const secret = join(f.root, 'host-secret.txt');
      writeFileSync(secret, 'TOP_SECRET_CREDENTIAL\n', { mode: 0o600 });
      linkSync(secret, join(f.codexDir, targetName));

      const res = resyncIsolatedCodexConfig({
        botHome: f.botHome,
        hostConfigPath: f.hostConfigPath,
        hostAgentsPath: f.hostAgentsPath,
        hostAgentsOverridePath: f.hostAgentsOverridePath,
        expectedHostAgents: true,
        expectedHostAgentsOverride: true,
      });
      expect(res).toEqual({ ok: false, error: 'target_not_regular_file' });
      expect(readdirSync(f.codexDir).filter(name => name.includes('.bak-'))).toEqual([]);
      expect(readFileSync(secret, 'utf8')).toBe('TOP_SECRET_CREDENTIAL\n');
    },
  );

  it('fails closed on a hardlinked pending seed marker without unlinking it', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsOverridePath, 'host override\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.codexDir, 'config.toml'), 'model = "host"\n', { mode: 0o600 });

    const external = join(f.root, 'external-marker.json');
    writeFileSync(external, JSON.stringify({
      version: 1,
      attemptId: 'hardlinked-attempt',
      base: { state: 'none' },
      override: { state: 'none' },
    }));
    const markerPath = join(f.codexDir, CODEX_AGENTS_SEED_MARKER_FILE);
    linkSync(external, markerPath);

    const logs: string[] = [];
    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log: m => logs.push(m),
    });
    expect(existsSync(join(f.codexDir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(f.codexDir, 'AGENTS.override.md'))).toBe(false);
    expect(logs.some(m => m.includes('WARN') && m.includes('not a regular file'))).toBe(true);
    expect(existsSync(markerPath)).toBe(true);
    expect(lstatSync(external).nlink).toBe(2);
  });

  it('aborts config.toml resync when target is swapped to a symlink before rename', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host-new"\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    const target = join(f.codexDir, 'config.toml');
    writeFileSync(target, 'model = "old"\n', { mode: 0o600 });
    const victim = join(f.root, 'victim.toml');
    writeFileSync(victim, 'victim-untouched\n', { mode: 0o600 });

    const realWrite = atomicWrite.atomicWriteFileSync;
    let swapped = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (!swapped && basename(path) === 'config.toml') {
        swapped = true;
        rmSync(target);
        symlinkSync(victim, target);
      }
      return realWrite(path, data, options);
    });

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
    });
    expect(swapped).toBe(true);
    expect(res).toEqual({ ok: false, error: 'target_not_regular_file' });
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('victim-untouched\n');
  });

  it('aborts instruction resync with agents_resync_unconfirmed when AGENTS.md is swapped to a hardlink before rename', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host-new"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host agents new\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.codexDir, 'config.toml'), 'model = "old"\n', { mode: 0o600 });
    const agentsTarget = join(f.codexDir, 'AGENTS.md');
    writeFileSync(agentsTarget, 'old agents\n', { mode: 0o600 });
    const external = join(f.root, 'external-hardlink.md');
    writeFileSync(external, 'external-original\n', { mode: 0o600 });

    const realWrite = atomicWrite.atomicWriteFileSync;
    let swapped = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (!swapped && basename(path) === 'AGENTS.md') {
        swapped = true;
        rmSync(agentsTarget);
        linkSync(external, agentsTarget);
      }
      return realWrite(path, data, options);
    });

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
      hostAgentsPath: f.hostAgentsPath,
      expectedHostAgents: true,
    });
    expect(swapped).toBe(true);
    expect(res).toMatchObject({
      ok: false,
      error: 'agents_resync_unconfirmed',
      failedFile: 'AGENTS.md',
      agentsPath: null,
    });
    expect(lstatSync(agentsTarget).nlink).toBe(2);
    expect(readFileSync(external, 'utf8')).toBe('external-original\n');
  });

  it('refuses overwriting a pre-planted symlink at the predictable backup path during resync', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host-new"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host agents new\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.codexDir, 'config.toml'), 'model = "old"\n', { mode: 0o600 });
    writeFileSync(join(f.codexDir, 'AGENTS.md'), 'old agents\n', { mode: 0o600 });

    const now = new Date('2026-12-27T01:02:03.456Z');
    const backupName = codexConfigBackupName(now, 'AGENTS.md');
    const backupPath = join(f.codexDir, backupName);
    const victim = join(f.root, 'backup-victim.md');
    writeFileSync(victim, 'victim-secret\n', { mode: 0o600 });
    symlinkSync(victim, backupPath);

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
      hostAgentsPath: f.hostAgentsPath,
      expectedHostAgents: true,
      now,
    });
    expect(res).toMatchObject({
      ok: false,
      error: 'agents_resync_unconfirmed',
      failedFile: 'AGENTS.md',
      agentsPath: null,
    });
    expect(lstatSync(backupPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('victim-secret\n');
    expect(readFileSync(join(f.codexDir, 'AGENTS.md'), 'utf8')).toBe('old agents\n');
  });
});

describe('sparse and oversized file size-cap protection', () => {
  it('treats an oversized sparse or padded pending seed marker (>16 KiB) as corrupt without OOM or recovery', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.codexDir, 'config.toml'), 'model = "host"\n', { mode: 0o600 });

    const markerPath = join(f.codexDir, CODEX_AGENTS_SEED_MARKER_FILE);
    // 1) Valid JSON marker padded beyond 16 KiB must be rejected by the byte cap rather than parsed and recovered.
    const validMarker = JSON.stringify({
      version: 1,
      attemptId: 'oversized-valid-json',
      base: { state: 'none' },
      override: { state: 'none' },
    });
    writeFileSync(markerPath, `${validMarker}${' '.repeat(20 * 1024)}\n`, { mode: 0o600 });
    const paddedLogs: string[] = [];
    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log: m => paddedLogs.push(m),
    });
    expect(existsSync(join(f.codexDir, 'AGENTS.md'))).toBe(false);
    expect(paddedLogs.some(m => m.includes('WARN') && m.includes('corrupt'))).toBe(true);

    // 2) Sparse 64 KiB marker must also be rejected before reading.
    writeFileSync(markerPath, '', { mode: 0o600 });
    truncateSync(markerPath, 64 * 1024);
    const sparseLogs: string[] = [];
    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log: m => sparseLogs.push(m),
    });
    expect(existsSync(join(f.codexDir, 'AGENTS.md'))).toBe(false);
    expect(sparseLogs.some(m => m.includes('WARN') && m.includes('corrupt'))).toBe(true);
  });

  it('rejects an oversized sparse host config.toml (5 MiB) in both seed and resync', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, '');
    truncateSync(f.hostConfigPath, 5 * 1024 * 1024);

    const logs: string[] = [];
    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log: m => logs.push(m),
    });
    expect(existsSync(join(f.codexDir, 'config.toml'))).toBe(false);
    expect(logs.some(m => m.includes('WARN') && m.includes('not a regular file'))).toBe(true);

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
    });
    expect(res).toEqual({ ok: false, error: 'host_config_not_file' });
  });

  it('rejects an oversized sparse host AGENTS.md (5 MiB) across probe, seed, and resync', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, '');
    truncateSync(f.hostAgentsPath, 5 * 1024 * 1024);

    expect(hasReadableHostCodexAgents(f.hostAgentsPath)).toBe(false);

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
      hostAgentsPath: f.hostAgentsPath,
    });
    expect(res).toEqual({ ok: false, error: 'host_agents_unreadable' });

    const logs: string[] = [];
    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log: m => logs.push(m),
    });
    expect(existsSync(join(f.codexDir, 'AGENTS.md'))).toBe(false);
    expect(logs.some(m => m.includes('WARN') && m.includes('unreadable'))).toBe(true);
  });

  it('rejects an oversized sparse bot config.toml (5 MiB) during resync without creating a backup', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    mkdirSync(f.codexDir, { recursive: true, mode: 0o700 });
    const botCfg = join(f.codexDir, 'config.toml');
    writeFileSync(botCfg, '');
    truncateSync(botCfg, 5 * 1024 * 1024);

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
    });
    expect(res).toEqual({ ok: false, error: 'target_not_regular_file' });
    expect(readdirSync(f.codexDir).filter(name => name.includes('.bak-'))).toEqual([]);
  });
});

describe('safe Codex filename validation against path traversal', () => {
  const unsafeNames = [
    '',
    '.',
    '..',
    '../secret',
    '..\\secret',
    'sub/AGENTS.md',
    'sub\\AGENTS.md',
    'AGENTS.md\0',
    '/etc/passwd',
  ];

  it.each(unsafeNames)('rejects unsafe file name %j in path and backup helpers', badName => {
    const now = new Date('2026-12-27T00:00:00Z');
    expect(() => hostCodexAgentsPath('/tmp/host', badName)).toThrow(/unsafe codex file name/);
    expect(() => isolatedCodexAgentsPath('/srv/botmux/data', 'cli_safe', badName)).toThrow(/unsafe codex file name/);
    expect(() => codexConfigBackupName(now, badName)).toThrow(/unsafe codex file name/);
  });

  it('accepts safe single-segment filenames', () => {
    const now = new Date('2026-12-27T00:00:00Z');
    expect(hostCodexAgentsPath('/tmp/host', 'AGENTS.override.md')).toBe(join('/tmp/host', '.codex', 'AGENTS.override.md'));
    expect(isolatedCodexAgentsPath('/srv/botmux/data', 'cli_safe', 'AGENTS.override.md'))
      .toBe(join('/srv/botmux/bots/cli_safe/codex', 'AGENTS.override.md'));
    expect(codexConfigBackupName(now, 'AGENTS.override.md')).toBe('AGENTS.override.md.bak-2026-12-27T00-00-00-000Z');
  });
});

describe('seed-marker monotonicity and 409 hostAgentsOverrideExists accuracy', () => {
  it('marks initial instruction seeding as settled when host lacks config.toml so later config arrival never re-seeds deleted instructions', () => {
    const f = setupFixture();
    // Host initially has instructions, no config.toml.
    writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsOverridePath, 'host override\n', { mode: 0o600 });

    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log() {},
    });
    expect(readFileSync(join(f.codexDir, 'AGENTS.md'), 'utf8')).toBe('host base\n');
    expect(readFileSync(join(f.codexDir, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
    const markerPath = join(f.codexDir, CODEX_AGENTS_SEED_MARKER_FILE);
    expect(existsSync(markerPath)).toBe(true);
    expect(JSON.parse(readFileSync(markerPath, 'utf8')).settled).toBe(true);

    // Operator deliberately removes both instruction files from the bot home.
    rmSync(join(f.codexDir, 'AGENTS.md'));
    rmSync(join(f.codexDir, 'AGENTS.override.md'));

    // Later host creates config.toml: next cold start seeds config.toml only
    // and clears the settled marker without re-injecting deleted instructions.
    writeFileSync(f.hostConfigPath, 'model = "host-arrived"\n', { mode: 0o600 });
    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log() {},
    });
    expect(readFileSync(join(f.codexDir, 'config.toml'), 'utf8')).toBe('model = "host-arrived"\n');
    expect(existsSync(join(f.codexDir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(f.codexDir, 'AGENTS.override.md'))).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
  });

  it('also keeps instructions settled when initial host config.toml was invalid TOML under oncall sanitization', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, '[invalid-toml', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });

    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log() {},
      stripHostExtensions: true,
    });
    expect(existsSync(join(f.codexDir, 'config.toml'))).toBe(false);
    expect(readFileSync(join(f.codexDir, 'AGENTS.md'), 'utf8')).toBe('host base\n');

    rmSync(join(f.codexDir, 'AGENTS.md'));
    writeFileSync(f.hostConfigPath, 'model = "fixed"\n', { mode: 0o600 });

    seedIsolatedCodexHome({
      botHome: f.botHome,
      hostHome: f.hostHome,
      mode: 'isolated',
      log() {},
      stripHostExtensions: true,
    });
    expect(readFileSync(join(f.codexDir, 'config.toml'), 'utf8')).toBe('model = "fixed"\n');
    expect(existsSync(join(f.codexDir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(f.codexDir, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
  });

  it('reports accurate hostAgentsOverrideExists=true on host_agents_changed when expectedHostAgents mismatches and override is confirmed', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsOverridePath, 'host override\n', { mode: 0o600 });

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
      hostAgentsPath: f.hostAgentsPath,
      hostAgentsOverridePath: f.hostAgentsOverridePath,
      expectedHostAgents: false,
      expectedHostAgentsOverride: true,
    });
    expect(res).toEqual({
      ok: false,
      error: 'host_agents_changed',
      hostAgentsExists: true,
      hostAgentsOverrideExists: true,
    });
  });

  it('preserves legacy contract by not reading override and reporting hostAgentsOverrideExists=false when expectedHostAgentsOverride is omitted', () => {
    const f = setupFixture();
    writeFileSync(f.hostConfigPath, 'model = "host"\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsPath, 'host base\n', { mode: 0o600 });
    writeFileSync(f.hostAgentsOverridePath, 'host override\n', { mode: 0o600 });

    const res = resyncIsolatedCodexConfig({
      botHome: f.botHome,
      hostConfigPath: f.hostConfigPath,
      hostAgentsPath: f.hostAgentsPath,
      hostAgentsOverridePath: f.hostAgentsOverridePath,
      expectedHostAgents: false,
    });
    expect(res).toEqual({
      ok: false,
      error: 'host_agents_changed',
      hostAgentsExists: true,
      hostAgentsOverrideExists: false,
    });
  });
});
