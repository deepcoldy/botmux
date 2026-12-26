import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCliEnv } from '../src/core/worker-pool.js';

describe('Claude gateway migration on daemon setup', () => {
  let home: string;
  let profile: string;
  let state: string;
  const keep = { command: 'other' };
  const owned = { command: 'old', env: { BOTMUX_MCP_GATEWAY: '1' } };
  const original = JSON.stringify({ theme: 'dark', mcpServers: { keep, botmux: owned } });
  const setup = () => ensureCliEnv('claude-code', undefined, { configDir: profile });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-claude-migration-'));
    vi.stubEnv('HOME', home);
    profile = join(home, 'profile');
    mkdirSync(profile);
    state = join(profile, '.claude.json');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('removes owned entries in both default and profile states and never reinstalls them', () => {
    const paths = [join(home, '.claude.json'), state];
    for (const path of paths) {
      writeFileSync(path, original);
      chmodSync(path, 0o640);
    }
    setup();
    setup();
    for (const path of paths) {
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ theme: 'dark', mcpServers: { keep } });
      if (process.platform !== 'win32') expect(lstatSync(path).mode & 0o777).toBe(0o640);
    }
  });

  it('cleans the default Claude file after switching to Relay and skips the empty Relay gateway', () => {
    const path = join(home, '.claude.json');
    writeFileSync(path, original);
    vi.stubEnv('RELAY_CONFIG_DIR', profile);
    ensureCliEnv('relay', '/bin/relay');
    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers).toEqual({ keep });
    // No MCP plugin is installed, so the lazy sync must not create Relay's
    // global gateway entry (Claude Code injects its own via session flags).
    expect(existsSync(state)).toBe(false);
  });

  it('installs the Relay global gateway once an MCP plugin is registered', () => {
    vi.stubEnv('RELAY_CONFIG_DIR', profile);
    const registryPath = join(home, '.botmux', 'plugins-registry.json');
    mkdirSync(join(home, '.botmux'), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      plugins: {
        demo: {
          id: 'demo',
          packageName: '@botmux-ai/plugin-demo',
          version: '0.1.0',
          source: { type: 'local', spec: '.' },
          manifest: { schemaVersion: 1, id: 'demo' },
          contributions: { mcp: { name: 'demo', transport: 'stdio', privateRef: 'private/mcp.json' } },
          installedAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
        },
      },
    }));
    ensureCliEnv('relay', '/bin/relay');
    expect(JSON.parse(readFileSync(state, 'utf8')).mcpServers.botmux.args).toEqual(['mcp', 'serve']);
  });

  it('preserves a user server named botmux byte-for-byte', () => {
    const user = JSON.stringify({ mcpServers: { botmux: { command: 'custom' } } });
    writeFileSync(state, user);
    setup();
    expect(readFileSync(state, 'utf8')).toBe(user);
    expect(existsSync(join(home, '.claude.json'))).toBe(false);
  });

  it('retries locked state on the next setup and caches the completed cleanup', () => {
    writeFileSync(state, original);
    mkdirSync(state + '.lock');
    setup();
    expect(readFileSync(state, 'utf8')).toBe(original);
    rmSync(state + '.lock', { recursive: true });
    setup();
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ theme: 'dark', mcpServers: { keep } });
    // 模拟其他进程再次写入，用可观察的文件内容确认成功后不会逐次扫描。
    writeFileSync(state, original);
    setup();
    expect(readFileSync(state, 'utf8')).toBe(original);
  });

  it('leaves a malformed profile and a symlink target untouched', () => {
    const target = join(home, 'target');
    writeFileSync(target, original);
    symlinkSync(target, join(home, '.claude.json'));
    writeFileSync(state, '{broken');
    setup();
    expect(readFileSync(state, 'utf8')).toBe('{broken');
    expect(lstatSync(join(home, '.claude.json')).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(original);
  });
});
