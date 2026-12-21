import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexConfigBackupName, resyncIsolatedCodexConfig, seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-override-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  const hostConfigPath = join(host, 'config.toml');
  const hostAgentsPath = join(host, 'AGENTS.md');
  const hostAgentsOverridePath = join(host, 'AGENTS.override.md');
  writeFileSync(hostConfigPath, 'model = "host"\n', { mode: 0o600 });
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const seed = () => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  const resync = (extra = {}) => resyncIsolatedCodexConfig({ botHome, hostConfigPath, hostAgentsPath, hostAgentsOverridePath, ...extra });
  return { root, hostHome, host, hostConfigPath, hostAgentsPath, hostAgentsOverridePath, botHome, codex, seed, resync };
}

describe('isolated Codex override instructions', () => {
  it.each([false, true])('seeds the override from the real worker provisioning path (base=%s)', withBase => {
    const t = fixture();
    if (withBase) writeFileSync(t.hostAgentsPath, 'base rules\n');
    writeFileSync(t.hostAgentsOverridePath, 'override rules\n');
    const warnings: string[] = [];
    const provision = loadWorkerFunction<(...args: any[]) => void>('provisionIsolatedBotHome', {
      seedIsolatedCodexHome: (opts: Parameters<typeof seedIsolatedCodexHome>[0]) => seedIsolatedCodexHome({ ...opts, hostHome: t.hostHome }),
    });
    provision(t.botHome, t.root, false, 'codex', undefined, 'isolated', (s: string) => warnings.push(s));
    expect(warnings.some(s => s.includes('provisioning bot home failed'))).toBe(false);
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('override rules\n');
    expect(lstatSync(join(t.codex, 'AGENTS.override.md')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(t.codex, 'AGENTS.md'))).toBe(withBase);
  });

  it('preserves bot customizations and does not silently upgrade an existing bot', () => {
    const t = fixture();
    writeFileSync(t.hostAgentsOverridePath, 'host rules');
    mkdirSync(t.codex, { recursive: true });
    writeFileSync(join(t.codex, 'AGENTS.override.md'), 'bot rules');
    t.seed();
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('bot rules');
    rmSync(join(t.codex, 'AGENTS.override.md'));
    t.seed();
    expect(existsSync(join(t.codex, 'AGENTS.override.md'))).toBe(false);
  });

  it('does not auto-seed override when a late config seed meets a pre-existing custom AGENTS.md', () => {
    const t = fixture();
    // Old bot: codex dir exists with a custom base, but config.toml was never seeded.
    mkdirSync(t.codex, { recursive: true });
    writeFileSync(join(t.codex, 'AGENTS.md'), 'bot custom base');
    writeFileSync(t.hostAgentsPath, 'host base');
    writeFileSync(t.hostAgentsOverridePath, 'host override');
    t.seed();
    expect(readFileSync(join(t.codex, 'config.toml'), 'utf8')).toBe('model = "host"\n');
    expect(readFileSync(join(t.codex, 'AGENTS.md'), 'utf8')).toBe('bot custom base');
    expect(existsSync(join(t.codex, 'AGENTS.override.md'))).toBe(false);
  });

  it('does not auto-seed AGENTS.md when a late config seed meets a pre-existing custom override', () => {
    const t = fixture();
    mkdirSync(t.codex, { recursive: true });
    writeFileSync(join(t.codex, 'AGENTS.override.md'), 'bot custom override');
    writeFileSync(t.hostAgentsPath, 'host base');
    writeFileSync(t.hostAgentsOverridePath, 'host override');
    t.seed();
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('bot custom override');
    expect(existsSync(join(t.codex, 'AGENTS.md'))).toBe(false);
  });

  it('still seeds both instruction files when a late config seed finds no existing instruction entry', () => {
    const t = fixture();
    // codex dir pre-exists (auth-created) but holds no instruction file and no config.
    mkdirSync(t.codex, { recursive: true });
    writeFileSync(t.hostAgentsPath, 'host base');
    writeFileSync(t.hostAgentsOverridePath, 'host override');
    t.seed();
    expect(readFileSync(join(t.codex, 'AGENTS.md'), 'utf8')).toBe('host base');
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('host override');
  });

  it('backs up and replaces both instruction files only during explicit resync', () => {
    const t = fixture();
    writeFileSync(t.hostAgentsPath, 'base v1');
    writeFileSync(t.hostAgentsOverridePath, 'override v1');
    t.seed();
    writeFileSync(t.hostAgentsPath, 'base v2');
    writeFileSync(t.hostAgentsOverridePath, 'override v2');
    t.seed();
    expect(readFileSync(join(t.codex, 'AGENTS.md'), 'utf8')).toBe('base v1');
    const result = t.resync({ expectedHostAgents: true, expectedHostAgentsOverride: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(readFileSync(result.agentsPath!, 'utf8')).toBe('base v2');
    expect(readFileSync(result.agentsBackupPath!, 'utf8')).toBe('base v1');
    expect(readFileSync(result.agentsOverridePath!, 'utf8')).toBe('override v2');
    expect(readFileSync(result.agentsOverrideBackupPath!, 'utf8')).toBe('override v1');
    expect(lstatSync(result.agentsOverridePath!).mode & 0o777).toBe(0o600);
    expect(lstatSync(result.agentsOverrideBackupPath!).mode & 0o777).toBe(0o600);
  });

  it('does not remove a bot override when the host has none', () => {
    const t = fixture();
    t.seed();
    writeFileSync(join(t.codex, 'AGENTS.override.md'), 'local rules');
    expect(t.resync({ expectedHostAgentsOverride: false })).toMatchObject({ ok: true, agentsOverridePath: null, agentsOverrideBackupPath: null });
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('local rules');
  });

  it('never writes through a bot override symlink at seed or resync', () => {
    const t = fixture();
    writeFileSync(t.hostAgentsOverridePath, 'host rules');
    const victim = join(t.root, 'victim');
    writeFileSync(victim, 'untouched');
    mkdirSync(t.codex, { recursive: true });
    symlinkSync(victim, join(t.codex, 'AGENTS.override.md'));
    t.seed();
    writeFileSync(join(t.codex, 'config.toml'), 'old config');
    expect(t.resync({ expectedHostAgentsOverride: true })).toMatchObject({ ok: false, error: 'target_not_regular_file' });
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(readFileSync(join(t.codex, 'config.toml'), 'utf8')).toBe('old config');
  });

  it.each(['directory', 'dangling'] as const)('refuses a %s host override before changing the bot', kind => {
    const t = fixture();
    t.seed();
    writeFileSync(join(t.codex, 'config.toml'), 'old config');
    if (kind === 'directory') mkdirSync(t.hostAgentsOverridePath);
    else symlinkSync('missing', t.hostAgentsOverridePath);
    expect(t.resync({ expectedHostAgentsOverride: true })).toMatchObject({ ok: false, error: kind === 'directory' ? 'host_agents_not_file' : 'host_agents_unreadable' });
    expect(readFileSync(join(t.codex, 'config.toml'), 'utf8')).toBe('old config');
    expect(readdirSync(t.codex)).toEqual(['config.toml']);
  });

  it.each([false, true])('rejects a changed override confirmation (previously present=%s)', previouslyPresent => {
    const t = fixture();
    t.seed();
    writeFileSync(join(t.codex, 'config.toml'), 'old config');
    if (!previouslyPresent) writeFileSync(t.hostAgentsOverridePath, 'new override');
    expect(t.resync({ expectedHostAgentsOverride: previouslyPresent })).toMatchObject({ ok: false, error: 'host_agents_changed' });
    expect(readFileSync(join(t.codex, 'config.toml'), 'utf8')).toBe('old config');
  });

  it('reports a partial write and permits a later explicit retry', () => {
    const t = fixture();
    t.seed();
    writeFileSync(join(t.codex, 'AGENTS.override.md'), 'old override');
    writeFileSync(t.hostAgentsOverridePath, 'new override');
    const now = new Date('2026-12-19T00:00:00Z');
    const backup = join(t.codex, codexConfigBackupName(now, 'AGENTS.override.md'));
    mkdirSync(backup);
    expect(t.resync({ now, expectedHostAgentsOverride: true })).toMatchObject({ ok: false, error: 'agents_resync_unconfirmed' });
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('old override');
    rmSync(backup, { recursive: true });
    expect(t.resync({ expectedHostAgentsOverride: true })).toMatchObject({ ok: true });
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('new override');
  });

  it('keeps a legacy request shape (no override confirmation) from touching the override file', () => {
    const t = fixture();
    writeFileSync(t.hostAgentsPath, 'new base');
    writeFileSync(t.hostAgentsOverridePath, 'new override');
    mkdirSync(t.codex, { recursive: true });
    writeFileSync(join(t.codex, 'AGENTS.override.md'), 'bot-only custom override');
    // Exactly the pre-PR Dashboard body: expectedHostAgents only.
    const result = t.resync({ expectedHostAgents: true });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('bot-only custom override');
    expect(result).toMatchObject({ agentsOverridePath: null, agentsOverrideBackupPath: null });
  });

  it('reports earlier AGENTS.md completion and backup when override fails', () => {
    const t = fixture();
    writeFileSync(t.hostAgentsPath, 'new base');
    writeFileSync(t.hostAgentsOverridePath, 'new override');
    mkdirSync(t.codex, { recursive: true });
    writeFileSync(join(t.codex, 'config.toml'), 'old config');
    writeFileSync(join(t.codex, 'AGENTS.md'), 'old base');
    writeFileSync(join(t.codex, 'AGENTS.override.md'), 'old override');
    const now = new Date('2026-12-20T00:00:00Z');
    // Make the override backup path a directory so override replacement fails
    // after config.toml and AGENTS.md have already succeeded.
    mkdirSync(join(t.codex, codexConfigBackupName(now, 'AGENTS.override.md')));
    const result = t.resync({ now, expectedHostAgents: true, expectedHostAgentsOverride: true });
    expect(result).toMatchObject({ ok: false, error: 'agents_resync_unconfirmed', failedFile: 'AGENTS.override.md' });
    if (result.ok) throw new Error('expected partial failure');
    expect(readFileSync(join(t.codex, 'AGENTS.md'), 'utf8')).toBe('new base');
    expect(readFileSync(result.agentsBackupPath!, 'utf8')).toBe('old base');
    expect(result.agentsPath).toBe(join(realpathSync(t.codex), 'AGENTS.md'));
    expect(result.agentsOverrideBackupPath).toBeNull();
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('old override');
  });

  it.each(process.platform === 'win32' ? [] : ['AGENTS.md', 'AGENTS.override.md'])(
    'does not block cold-start seeding on a host FIFO instruction file (%s)',
    file => {
    const t = fixture();
    writeFileSync(t.hostConfigPath, 'model = "host"\n');
    // A FIFO with no writer makes a blocking readFileSync hang forever.
    execFileSync('mkfifo', [join(t.host, file)]);
    const childScript = join(t.root, 'seed-fifo-child.ts');
    const modulePath = join(process.cwd(), 'src/services/codex-isolated-config.ts');
    writeFileSync(childScript, `
      import { seedIsolatedCodexHome } from ${JSON.stringify(modulePath)};
      const [hostHome, botHome] = process.argv.slice(2);
      seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
      console.log('SEED_OK');
    `);
    const run = spawnSyncTsScript(childScript, [t.hostHome, t.botHome], { timeout: 8000, encoding: 'utf8' });
    expect(run.error, run.stderr || 'child failed').toBeUndefined();
    expect(run.status, run.stderr || '').toBe(0);
    expect(run.stdout).toContain('SEED_OK');
    // The FIFO must not have been copied as a regular file into the bot home.
    expect(existsSync(join(t.codex, file))).toBe(false);
  },
  );

  it.each(process.platform === 'win32' ? [] : ['config.toml', 'AGENTS.md', 'AGENTS.override.md'])(
    'resync rejects a bot-side FIFO target without blocking (%s)',
    target => {
    const t = fixture();
    writeFileSync(t.hostAgentsPath, 'host base');
    writeFileSync(t.hostAgentsOverridePath, 'host override');
    mkdirSync(t.codex, { recursive: true });
    execFileSync('mkfifo', [join(t.codex, target)]);
    const childScript = join(t.root, 'resync-fifo-child.ts');
    const modulePath = join(process.cwd(), 'src/services/codex-isolated-config.ts');
    writeFileSync(childScript, `
      import { join } from 'node:path';
      import { resyncIsolatedCodexConfig } from ${JSON.stringify(modulePath)};
      const [root, target] = process.argv.slice(2);
      const host = join(root, 'host', '.codex');
      const r = resyncIsolatedCodexConfig({
        botHome: join(root, 'bot'),
        hostConfigPath: join(host, 'config.toml'),
        hostAgentsPath: join(host, 'AGENTS.md'),
        hostAgentsOverridePath: join(host, 'AGENTS.override.md'),
        expectedHostAgents: true,
        expectedHostAgentsOverride: true,
      });
      console.log('RESULT', r.ok ? 'ok' : r.error);
    `);
    const run = spawnSyncTsScript(childScript, [t.root, target], { timeout: 8000, encoding: 'utf8' });
    expect(run.error, run.stderr || 'child timed out or failed').toBeUndefined();
    expect(run.status, run.stderr || '').toBe(0);
    expect(run.stdout).toContain('RESULT target_not_regular_file');
  },
  );
});
