import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexConfigBackupName, resyncIsolatedCodexConfig, seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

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

  it('backs up and replaces both instruction files only during explicit resync', () => {
    const t = fixture();
    writeFileSync(t.hostAgentsPath, 'base v1');
    writeFileSync(t.hostAgentsOverridePath, 'override v1');
    t.seed();
    writeFileSync(t.hostAgentsPath, 'base v2');
    writeFileSync(t.hostAgentsOverridePath, 'override v2');
    t.seed();
    expect(readFileSync(join(t.codex, 'AGENTS.md'), 'utf8')).toBe('base v1');
    const result = t.resync();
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
    expect(t.resync()).toMatchObject({ ok: true, agentsOverridePath: null, agentsOverrideBackupPath: null });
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
    expect(t.resync()).toMatchObject({ ok: false, error: 'target_not_regular_file' });
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(readFileSync(join(t.codex, 'config.toml'), 'utf8')).toBe('old config');
  });

  it.each(['directory', 'dangling'] as const)('refuses a %s host override before changing the bot', kind => {
    const t = fixture();
    t.seed();
    writeFileSync(join(t.codex, 'config.toml'), 'old config');
    if (kind === 'directory') mkdirSync(t.hostAgentsOverridePath);
    else symlinkSync('missing', t.hostAgentsOverridePath);
    expect(t.resync()).toMatchObject({ ok: false, error: kind === 'directory' ? 'host_agents_not_file' : 'host_agents_unreadable' });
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
    expect(t.resync({ now })).toMatchObject({ ok: false, error: 'agents_resync_unconfirmed' });
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('old override');
    rmSync(backup, { recursive: true });
    expect(t.resync()).toMatchObject({ ok: true });
    expect(readFileSync(join(t.codex, 'AGENTS.override.md'), 'utf8')).toBe('new override');
  });
});
