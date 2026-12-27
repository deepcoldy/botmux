import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  antigravityLegacyMcpConfigPathFor,
  antigravityMcpConfigPaths,
  ensureAntigravityMcpConfigSafe,
} from '../src/services/antigravity-mcp-config.js';
import {
  prepareAntigravityAcpState,
  prepareAntigravityTerminalState,
} from '../src/services/antigravity-acp-state.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import {
  ensureGatewayEntry,
  inspectGatewayEntry,
  removeGatewayEntry,
  syncEffectiveHomeGatewayEntry,
  syncGatewayEntry,
} from '../src/core/plugins/mcp/gateway-installer.js';
import { MCP_GATEWAY_OWNER_ENV } from '../src/core/plugins/mcp/environment.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'agy-mcp-config-'));
  roots.push(home);
  return home;
}

function ensureConfigDirs(home: string): { canonical: string; legacy: string; migrated: string } {
  const paths = antigravityMcpConfigPaths(home);
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  return { ...paths, migrated: join(home, '.gemini', 'config', '.migrated') };
}

function writeConfigPair(home: string, body: string): { canonical: string; legacy: string; migrated: string } {
  const paths = ensureConfigDirs(home);
  writeFileSync(paths.legacy, body);
  writeFileSync(paths.canonical, body);
  return paths;
}

function markMigrated(migrated: string): void {
  writeFileSync(migrated, '');
}

function makeSymlinkCycle(canonical: string, legacy: string): void {
  rmSync(canonical);
  symlinkSync(legacy, canonical);
  rmSync(legacy);
  symlinkSync(canonical, legacy);
}

/** Mirror real agy 1.6.4 first-run migration: when `.migrated` is absent and a
 *  legacy leaf exists, rename legacy over canonical then link legacy -> canonical. */
function simulateAgyMigration(home: string): void {
  const paths = antigravityMcpConfigPaths(home);
  const migrated = join(home, '.gemini', 'config', '.migrated');
  if (existsSync(migrated)) return;
  let legacyExists = false;
  try {
    lstatSync(paths.legacy);
    legacyExists = true;
  } catch {
    legacyExists = false;
  }
  if (legacyExists) {
    renameSync(paths.legacy, paths.canonical);
  }
  symlinkSync(paths.canonical, paths.legacy);
  writeFileSync(migrated, '');
}

function readServers(path: string): Record<string, unknown> {
  return (JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers;
}

describe('Antigravity MCP config symlink-loop guard', () => {
  describe('pre-migration (.migrated absent)', () => {
    it('normalizes a canonical symlink trap and removes legacy so first migration cannot loop or roll back', () => {
      const home = tempHome();
      const body = JSON.stringify({ mcpServers: { hq: { command: '/usr/bin/python3', args: ['/bridge.py'] } } });
      const { canonical, legacy } = writeConfigPair(home, body);
      rmSync(canonical);
      symlinkSync(legacy, canonical);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('prepared-pre-migration');
      expect(result.changed).toBe(true);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(existsSync(legacy)).toBe(false);
      expect(existsSync(join(home, '.gemini', 'config', '.migrated'))).toBe(false);

      simulateAgyMigration(home);
      expect(existsSync(join(home, '.gemini', 'config', '.migrated'))).toBe(true);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(statSync(legacy).isFile()).toBe(true);
      expect(readFileSync(legacy, 'utf8')).toBe(body);
    });

    it('materializes a missing canonical from the legacy file and removes legacy before first migration', () => {
      const home = tempHome();
      const body = JSON.stringify({ mcpServers: { hq: { command: '/bin/hq' } } });
      const { canonical, legacy } = ensureConfigDirs(home);
      writeFileSync(legacy, body);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('prepared-pre-migration');
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(existsSync(legacy)).toBe(false);

      simulateAgyMigration(home);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(statSync(legacy).isFile()).toBe(true);
      expect(() => statSync(canonical)).not.toThrow();
    });

    it('never leaves a legacy symlink before first migration (canonical regular + legacy -> canonical)', () => {
      const home = tempHome();
      const body = JSON.stringify({ mcpServers: { hq: { command: '/bin/hq' }, botmux: { command: '/bin/botmux' } } });
      const { canonical, legacy } = writeConfigPair(home, body);
      rmSync(legacy);
      symlinkSync(canonical, legacy);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('prepared-pre-migration');
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(existsSync(legacy)).toBe(false);

      simulateAgyMigration(home);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(statSync(legacy).isFile()).toBe(true);
    });

    it('breaks a bidirectional loop before first migration without recreating it on launch', () => {
      const home = tempHome();
      const { canonical, legacy } = writeConfigPair(home, '{}');
      makeSymlinkCycle(canonical, legacy);
      expect(() => statSync(canonical)).toThrow(/ELOOP|too many (levels of )?symbolic links/i);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('prepared-pre-migration');
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(JSON.parse(readFileSync(canonical, 'utf8'))).toEqual({ mcpServers: {} });
      expect(existsSync(legacy)).toBe(false);

      simulateAgyMigration(home);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(() => statSync(legacy)).not.toThrow();
      expect(readFileSync(legacy, 'utf8')).toBe(readFileSync(canonical, 'utf8'));
    });

    it('removes a legacy-only self-loop before first migration while preserving healthy canonical', () => {
      const home = tempHome();
      const body = '{"mcpServers":{"hq":{"command":"/bin/hq"}}}\n';
      const { canonical, legacy } = writeConfigPair(home, body);
      rmSync(legacy);
      symlinkSync(legacy, legacy);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('prepared-pre-migration');
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(existsSync(legacy)).toBe(false);

      simulateAgyMigration(home);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(statSync(legacy).isFile()).toBe(true);
    });

    it('removes a legacy-only loop when canonical is absent without fabricating canonical config', () => {
      const home = tempHome();
      const { canonical, legacy } = ensureConfigDirs(home);
      symlinkSync(legacy, legacy);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('prepared-pre-migration');
      expect(existsSync(canonical)).toBe(false);
      expect(existsSync(legacy)).toBe(false);

      simulateAgyMigration(home);
      expect(existsSync(canonical)).toBe(false);
      expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
      expect(() => statSync(legacy)).toThrow(/ENOENT/);
    });

    it('does not roll back gateway install or removal when first migration runs afterwards', () => {
      const home = tempHome();
      vi.stubEnv('HOME', home);
      const initial = JSON.stringify({
        mcpServers: {
          keep: { command: '/bin/keep', args: ['--ok'], disabled: false },
          botmux: {
            args: ['mcp', 'serve'], command: join(home, '.botmux', 'bin', 'botmux'),
            disabled: false, env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
          },
        },
      });
      const legacyBody = JSON.stringify({
        mcpServers: { keep: { command: '/bin/keep', args: ['--ok'], disabled: false } },
      });
      const { canonical, legacy } = writeConfigPair(home, initial);
      writeFileSync(legacy, legacyBody);

      const report = ensureGatewayEntry(createAntigravityAdapter('/bin/agy'), {
        command: join(home, '.botmux', 'bin', 'botmux'),
        args: ['mcp', 'serve'],
      });
      expect(report.state).toBe('installed');
      expect(existsSync(legacy)).toBe(false);
      expect(Object.keys(readServers(canonical)).sort()).toEqual(['botmux', 'keep']);

      simulateAgyMigration(home);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(Object.keys(readServers(canonical)).sort()).toEqual(['botmux', 'keep']);
      expect(() => statSync(legacy)).not.toThrow();
    });

    it('does not resurrect a removed gateway entry when first migration runs afterwards', () => {
      const home = tempHome();
      vi.stubEnv('HOME', home);
      const body = JSON.stringify({
        mcpServers: {
          keep: { command: '/bin/keep', args: ['--ok'], disabled: false },
          botmux: {
            args: ['mcp', 'serve'], command: join(home, '.botmux', 'bin', 'botmux'),
            disabled: false, env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
          },
        },
      });
      const { canonical, legacy } = writeConfigPair(home, body);

      const removal = removeGatewayEntry(createAntigravityAdapter('/bin/agy'));
      expect(removal.state).toBe('removed');
      expect(existsSync(legacy)).toBe(false);
      expect(Object.keys(readServers(canonical))).toEqual(['keep']);

      simulateAgyMigration(home);
      expect(Object.keys(readServers(canonical))).toEqual(['keep']);
      expect(() => statSync(legacy)).not.toThrow();
    });
  });

  describe('post-migration (.migrated present)', () => {
    it('leaves a normal layout (regular canonical + legacy symlink) untouched', () => {
      const home = tempHome();
      const body = '{"mcpServers":{"hq":{"command":"/bin/hq"}}}\n';
      const { canonical, legacy, migrated } = writeConfigPair(home, body);
      rmSync(legacy);
      symlinkSync(canonical, legacy);
      markMigrated(migrated);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('ok');
      expect(result.changed).toBe(false);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
    });

    it('breaks a canonical two-link cycle into a readable regular canonical config', () => {
      const home = tempHome();
      const { canonical, legacy, migrated } = writeConfigPair(home, '{}');
      makeSymlinkCycle(canonical, legacy);
      markMigrated(migrated);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('repaired-symlink-loop');
      expect(result.changed).toBe(true);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(JSON.parse(readFileSync(canonical, 'utf8'))).toEqual({ mcpServers: {} });
      expect(statSync(legacy).isFile()).toBe(true);
      expect(readFileSync(legacy, 'utf8')).toBe(readFileSync(canonical, 'utf8'));
      expect(ensureAntigravityMcpConfigSafe(home, { log: false }).action).toBe('ok');
    });

    it('replaces a canonical self-loop but preserves a healthy regular legacy file', () => {
      const home = tempHome();
      const body = '{"mcpServers":{"hq":{"command":"/bin/hq"}}}\n';
      const { canonical, legacy, migrated } = writeConfigPair(home, body);
      rmSync(canonical);
      symlinkSync(canonical, canonical);
      markMigrated(migrated);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('repaired-symlink-loop');
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(JSON.parse(readFileSync(canonical, 'utf8'))).toEqual({ mcpServers: {} });
      expect(lstatSync(legacy).isFile()).toBe(true);
      expect(readFileSync(legacy, 'utf8')).toBe(body);
      expect(ensureAntigravityMcpConfigSafe(home, { log: false }).action).toBe('ok');
    });

    it('repairs a legacy-only self-loop without overwriting a healthy canonical config', () => {
      const home = tempHome();
      const body = '{"mcpServers":{"hq":{"command":"/bin/hq"},"keep":{"command":"/bin/keep"}}}\n';
      const { canonical, legacy, migrated } = writeConfigPair(home, body);
      rmSync(legacy);
      symlinkSync(legacy, legacy);
      markMigrated(migrated);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('repaired-legacy-symlink-loop');
      expect(result.changed).toBe(true);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
      expect(isAbsolute(readlinkSync(legacy))).toBe(false);
      expect(statSync(legacy).isFile()).toBe(true);
      expect(readFileSync(legacy, 'utf8')).toBe(body);
      expect(ensureAntigravityMcpConfigSafe(home, { log: false }).action).toBe('ok');
    });

    it('repairs a legacy-only loop when canonical is absent without fabricating canonical config', () => {
      const home = tempHome();
      const { canonical, legacy, migrated } = writeConfigPair(home, '{}');
      rmSync(canonical);
      rmSync(legacy);
      symlinkSync(legacy, legacy);
      markMigrated(migrated);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('repaired-legacy-symlink-loop');
      expect(existsSync(canonical)).toBe(false);
      expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
      expect(() => statSync(legacy)).toThrow(/ENOENT/);
      expect(ensureAntigravityMcpConfigSafe(home, { log: false }).action).toBe('ok');
    });

    it('materializes a post-migration canonical symlink trap without touching legacy', () => {
      const home = tempHome();
      const body = '{"mcpServers":{"hq":{"command":"/bin/hq"}}}\n';
      const { canonical, legacy, migrated } = writeConfigPair(home, body);
      rmSync(canonical);
      symlinkSync(legacy, canonical);
      markMigrated(migrated);

      const result = ensureAntigravityMcpConfigSafe(home, { log: false });
      expect(result.action).toBe('materialized-canonical');
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(readFileSync(canonical, 'utf8')).toBe(body);
      expect(lstatSync(legacy).isFile()).toBe(true);
      expect(readFileSync(legacy, 'utf8')).toBe(body);
    });
  });

  it('validates the Antigravity layout strictly and never touches a non-standard custom path', () => {
    const root = tempHome();
    expect(antigravityLegacyMcpConfigPathFor(join(root, '.gemini', 'config', 'mcp_config.json')))
      .toBe(join(root, '.gemini', 'antigravity-cli', 'mcp_config.json'));
    expect(antigravityLegacyMcpConfigPathFor(join(root, '.gemini', 'config', 'other.json'))).toBeUndefined();
    expect(antigravityLegacyMcpConfigPathFor(join(root, 'other', 'config', 'mcp_config.json'))).toBeUndefined();
    expect(antigravityLegacyMcpConfigPathFor(join(root, '.config', 'config', 'mcp_config.json'))).toBeUndefined();
    expect(antigravityLegacyMcpConfigPathFor(join(root, '.gemini', 'config', 'sub', 'mcp_config.json'))).toBeUndefined();

    const customDir = join(root, 'custom', 'dir');
    mkdirSync(customDir, { recursive: true });
    const custom = join(customDir, 'my_custom.json');
    symlinkSync(custom, custom); // deliberate ELOOP outside the Antigravity layout

    const result = ensureAntigravityMcpConfigSafe(root, { canonicalPath: custom, log: false });
    expect(result.action).toBe('ok');
    expect(result.changed).toBe(false);
    expect(lstatSync(custom).isSymbolicLink()).toBe(true);
    expect(() => statSync(custom)).toThrow(/ELOOP|too many (levels of )?symbolic links/i);
    expect(existsSync(join(root, 'custom', 'antigravity-cli'))).toBe(false);
  });

  it('normalizes the pre-migration layout before preparing an isolated terminal or ACP topic store', () => {
    for (const prepare of [prepareAntigravityTerminalState, prepareAntigravityAcpState]) {
      const home = tempHome();
      const { canonical, legacy } = writeConfigPair(home, '{}');
      makeSymlinkCycle(canonical, legacy);
      prepare({ sessionId: 'topic-a', home });
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(existsSync(legacy)).toBe(false);
      simulateAgyMigration(home);
      expect(lstatSync(canonical).isFile()).toBe(true);
      expect(() => statSync(legacy)).not.toThrow();
    }
  });

  it('lets the gateway installer recover trapped and looped configs and preserve unrelated servers', () => {
    const home = tempHome();
    vi.stubEnv('HOME', home);
    const terminal = createAntigravityAdapter('/bin/agy');
    const { canonical, legacy, migrated } = writeConfigPair(home, JSON.stringify({
      mcpServers: { keep: { command: '/bin/keep', args: ['--ok'], disabled: false } },
    }));
    rmSync(canonical);
    symlinkSync(legacy, canonical);

    const report = ensureGatewayEntry(terminal, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
    });
    expect(report.state).toBe('installed');
    expect(report.warning).toBe('antigravity_mcp_config_prepared-pre-migration');
    expect(inspectGatewayEntry(terminal).state).toBe('configured');
    expect(existsSync(legacy)).toBe(false);
    const installed = JSON.parse(readFileSync(canonical, 'utf8'));
    expect(installed.mcpServers.keep).toEqual({ command: '/bin/keep', args: ['--ok'], disabled: false });
    expect(installed.mcpServers.botmux.command).toBe(join(home, '.botmux', 'bin', 'botmux'));

    // Post-migration canonical cycle: repair writes an empty valid config, then the installer merges its entry.
    const loopHome = tempHome();
    vi.stubEnv('HOME', loopHome);
    const loopPaths = writeConfigPair(loopHome, '{}');
    makeSymlinkCycle(loopPaths.canonical, loopPaths.legacy);
    markMigrated(loopPaths.migrated);
    const loopReport = ensureGatewayEntry(createAntigravityAdapter('/bin/agy'), {
      command: join(loopHome, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
    });
    expect(loopReport.state).toBe('installed');
    expect(loopReport.warning).toBe('antigravity_mcp_config_repaired-symlink-loop');
    const repaired = JSON.parse(readFileSync(loopPaths.canonical, 'utf8'));
    expect(repaired.mcpServers.botmux.command).toBe(join(loopHome, '.botmux', 'bin', 'botmux'));

    // Post-migration legacy-only cycle with a healthy canonical config: removal path must not wipe canonical.
    const legacyHome = tempHome();
    vi.stubEnv('HOME', legacyHome);
    const legacyPaths = writeConfigPair(legacyHome, JSON.stringify({
      mcpServers: { hq: { command: '/usr/bin/python3', args: ['/bridge.py'] } },
    }));
    rmSync(legacyPaths.legacy);
    symlinkSync(legacyPaths.legacy, legacyPaths.legacy);
    markMigrated(legacyPaths.migrated);
    const removal = removeGatewayEntry(createAntigravityAdapter('/bin/agy'));
    expect(removal.state).toBe('absent');
    const preserved = JSON.parse(readFileSync(legacyPaths.canonical, 'utf8'));
    expect(preserved.mcpServers.hq).toEqual({ command: '/usr/bin/python3', args: ['/bridge.py'] });
    expect(statSync(legacyPaths.legacy).isFile()).toBe(true);
  });

  it('repairs symlink loops during locked no-plugin sync for relocated and direct configs', () => {
    const home = tempHome();
    vi.stubEnv('HOME', home);
    const relocated = join(home, 'relocated-home');
    const relocatedPaths = antigravityMcpConfigPaths(relocated);
    mkdirSync(join(relocated, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(join(relocated, '.gemini', 'config'), { recursive: true });
    writeFileSync(relocatedPaths.canonical, '{}');
    writeFileSync(relocatedPaths.legacy, '{}');
    makeSymlinkCycle(relocatedPaths.canonical, relocatedPaths.legacy);

    const relocatedReport = syncEffectiveHomeGatewayEntry(
      createAntigravityAdapter('/bin/agy'),
      relocated,
      { required: false },
    );
    expect(relocatedReport?.state).toBe('absent');
    expect(lstatSync(relocatedPaths.canonical).isFile()).toBe(true);
    expect(existsSync(relocatedPaths.legacy)).toBe(false);

    // Post-migration canonical absent + legacy self-loop exercises the sibling-loop branch.
    const loopHome = tempHome();
    vi.stubEnv('HOME', loopHome);
    const loopPaths = ensureConfigDirs(loopHome);
    symlinkSync(loopPaths.legacy, loopPaths.legacy);
    markMigrated(loopPaths.migrated);

    const directReport = syncGatewayEntry(createAntigravityAdapter('/bin/agy'), {
      required: false,
      lockConfig: true,
    });
    expect(directReport.state).toBe('absent');
    expect(existsSync(loopPaths.canonical)).toBe(false);
    expect(lstatSync(loopPaths.legacy).isSymbolicLink()).toBe(true);
    expect(() => statSync(loopPaths.legacy)).toThrow(/ENOENT/);
  });
});
