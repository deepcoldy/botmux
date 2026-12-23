import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import * as atomicWrite from '../src/utils/atomic-write.js';
const boundary = { beforeWrite: undefined as undefined | ((path: string) => void) };
import { CODEX_AGENTS_SEED_MARKER_FILE, resyncIsolatedCodexConfig, seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';
import * as codexAuthSync from '../src/services/codex-auth-sync.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => {
  boundary.beforeWrite = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each(['AGENTS.md', 'AGENTS.override.md'])('does not overwrite a confirmed re-sync during first provisioning of %s', file => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-race-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  const hostConfigPath = join(host, 'config.toml');
  const hostAgentsPath = join(host, 'AGENTS.md');
  const hostAgentsOverridePath = join(host, 'AGENTS.override.md');
  writeFileSync(hostConfigPath, 'model = "host"');
  writeFileSync(join(host, file), 'first snapshot');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  let interleaved = false;
  // Only the I/O boundary is controlled; both operations use the real writer.
  const realWrite = atomicWrite.atomicWriteFileSync;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    boundary.beforeWrite?.(args[0]);
    return realWrite(...args);
  });
  boundary.beforeWrite = path => {
    if (!basename(path).includes(file)) return;
    interleaved = true;
    boundary.beforeWrite = undefined;
    writeFileSync(join(host, file), 'confirmed new rules');
    expect(resyncIsolatedCodexConfig({
      botHome, hostConfigPath, hostAgentsPath, hostAgentsOverridePath,
      // The interleaved re-sync is the confirmed Dashboard action: always send
      // explicit presence expectations (the new UI sends both booleans).
      expectedHostAgents: file === 'AGENTS.md',
      expectedHostAgentsOverride: file === 'AGENTS.override.md',
    })).toMatchObject({ ok: true });
  };
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(interleaved).toBe(true);
  expect(readFileSync(join(codex, file), 'utf8')).toBe('confirmed new rules');
  expect(readdirSync(codex).some(name => name.endsWith('.seed'))).toBe(false);
});

// R3: the group barrier must be enforced at the override publish decision, not
// only once before the loop. A custom AGENTS.md that appears while a staged
// instruction file is being written must not be shadowed by a later override.
it('does not publish override when a manual AGENTS.md wins the base link race', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-barrier-race-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"');
  writeFileSync(join(host, 'AGENTS.md'), 'host base');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const realWrite = atomicWrite.atomicWriteFileSync;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    boundary.beforeWrite?.(args[0]);
    return realWrite(...args);
  });
  boundary.beforeWrite = path => {
    if (!basename(path).startsWith('.AGENTS.md.')) return;
    boundary.beforeWrite = undefined;
    // Operator creates a custom base during the base staged write.
    writeFileSync(join(codex, 'AGENTS.md'), 'manual base');
  };
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('manual base');
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
});

it('does not publish override when a manual AGENTS.md appears during the override staged write', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-barrier-race-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"');
  // Host has only the override (no host AGENTS.md).
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const realWrite = atomicWrite.atomicWriteFileSync;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    boundary.beforeWrite?.(args[0]);
    return realWrite(...args);
  });
  boundary.beforeWrite = path => {
    if (!basename(path).startsWith('.AGENTS.override.md.')) return;
    boundary.beforeWrite = undefined;
    // Operator creates a custom base during the override staged write.
    writeFileSync(join(codex, 'AGENTS.md'), 'manual base');
  };
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('manual base');
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
});

// R4: a base WE published can still be edited by the operator while the
// override is staging. The guard must verify the base bytes, not just ownership.
it.each(['in-place', 'atomic-replace'] as const)(
  'does not publish override after a late %s edit of the published base',
  editKind => {
    const root = mkdtempSync(join(tmpdir(), 'codex-late-edit-'));
    roots.push(root);
    const hostHome = join(root, 'host');
    const host = join(hostHome, '.codex');
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, 'config.toml'), 'model = "host"');
    writeFileSync(join(host, 'AGENTS.md'), 'host base');
    writeFileSync(join(host, 'AGENTS.override.md'), 'host override');
    const botHome = join(root, 'bot');
    const codex = join(botHome, 'codex');
    const baseTarget = join(codex, 'AGENTS.md');
    const realWrite = atomicWrite.atomicWriteFileSync;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
      boundary.beforeWrite?.(args[0]);
      return realWrite(...args);
    });
    boundary.beforeWrite = path => {
      if (!basename(path).startsWith('.AGENTS.override.md.')) return;
      boundary.beforeWrite = undefined;
      if (editKind === 'in-place') {
        writeFileSync(baseTarget, 'manual late base');
      } else {
        const tmp = join(codex, `.AGENTS.md.late-${process.pid}`);
        writeFileSync(tmp, 'manual late base');
        renameSync(tmp, baseTarget);
      }
    };
    seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
    expect(readFileSync(baseTarget, 'utf8')).toBe('manual late base');
    expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
    expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
  },
);

it('recovers missing AGENTS.override.md on the next cold start after a transient EIO during first provisioning', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-recover-eio-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);

  const realWrite = atomicWrite.atomicWriteFileSync;
  let injected = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!injected && basename(args[0]).startsWith('.AGENTS.override.md.')) {
      injected = true;
      const err = Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      throw err;
    }
    return realWrite(...args);
  });

  expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
  expect(injected).toBe(true);
  expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe('model = "host"\n');
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('host base\n');
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(readdirSync(codex).some(name => name.endsWith('.seed'))).toBe(false);
  expect(existsSync(markerPath)).toBe(true);
  if (process.platform !== 'win32') {
    expect(lstatSync(markerPath).mode & 0o777).toBe(0o600);
  }

  // Next cold start recovers the missing override and clears the marker.
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
  if (process.platform !== 'win32') {
    expect(lstatSync(join(codex, 'AGENTS.override.md')).mode & 0o777).toBe(0o600);
  }
  expect(existsSync(markerPath)).toBe(false);

  // Subsequent cold starts do not overwrite after recovery completes.
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override v2\n');
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
});

it('recovers when host AGENTS.override.md was temporarily unreadable on first provisioning', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-recover-unreadable-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  const hostOverride = join(host, 'AGENTS.override.md');
  // Dangling symlink yields host_agents_unreadable without requiring non-root chmod.
  symlinkSync('missing-target', hostOverride);
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('host base\n');
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(markerPath)).toBe(true);

  rmSync(hostOverride);
  writeFileSync(hostOverride, 'host override restored\n');
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override restored\n');
  expect(existsSync(markerPath)).toBe(false);
});

it.each(['edit', 'delete', 'symlink'] as const)(
  'treats manual %s of AGENTS.md before recovery as a customization barrier and clears the marker',
  mutation => {
    const root = mkdtempSync(join(tmpdir(), 'codex-seed-barrier-'));
    roots.push(root);
    const hostHome = join(root, 'host');
    const host = join(hostHome, '.codex');
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
    writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
    writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
    const botHome = join(root, 'bot');
    const codex = join(botHome, 'codex');
    const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);
    const baseTarget = join(codex, 'AGENTS.md');

    const realWrite = atomicWrite.atomicWriteFileSync;
    let injected = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
      if (!injected && basename(args[0]).startsWith('.AGENTS.override.md.')) {
        injected = true;
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return realWrite(...args);
    });
    expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
    expect(existsSync(markerPath)).toBe(true);

    if (mutation === 'edit') {
      writeFileSync(baseTarget, 'operator custom base\n');
    } else if (mutation === 'delete') {
      rmSync(baseTarget);
    } else {
      rmSync(baseTarget);
      const external = join(root, 'external-base.md');
      writeFileSync(external, 'linked base\n');
      symlinkSync(external, baseTarget);
    }

    seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
    expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
  },
);

it.each(['corrupt', 'symlink', 'dir'] as const)(
  'fails closed when the pending seed marker is %s without auto-seeding or deleting non-regular entries',
  kind => {
    const root = mkdtempSync(join(tmpdir(), 'codex-seed-marker-bad-'));
    roots.push(root);
    const hostHome = join(root, 'host');
    const host = join(hostHome, '.codex');
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
    writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
    writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
    const botHome = join(root, 'bot');
    const codex = join(botHome, 'codex');
    mkdirSync(codex, { recursive: true, mode: 0o700 });
    writeFileSync(join(codex, 'config.toml'), 'model = "host"\n', { mode: 0o600 });
    writeFileSync(join(codex, 'AGENTS.md'), 'host base\n', { mode: 0o600 });
    const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);
    const victim = join(root, 'victim.json');
    if (kind === 'corrupt') {
      writeFileSync(markerPath, '{not valid json', { mode: 0o600 });
    } else if (kind === 'symlink') {
      writeFileSync(victim, JSON.stringify({ version: 1, baseSha256: null, overrideSha256: null }));
      symlinkSync(victim, markerPath);
    } else {
      mkdirSync(markerPath);
    }

    const logs: string[] = [];
    seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log: m => logs.push(m) });
    expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
    expect(logs.some(m => m.includes('WARN'))).toBe(true);
    if (kind === 'symlink') {
      expect(lstatSync(markerPath).isSymbolicLink()).toBe(true);
      expect(existsSync(victim)).toBe(true);
    } else if (kind === 'dir') {
      expect(lstatSync(markerPath).isDirectory()).toBe(true);
    }
  },
);

if (process.platform !== 'win32') {
  it('fails closed on a FIFO pending seed marker without blocking or unlinking it', () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-seed-marker-fifo-'));
    roots.push(root);
    const hostHome = join(root, 'host');
    const host = join(hostHome, '.codex');
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
    writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
    const botHome = join(root, 'bot');
    const codex = join(botHome, 'codex');
    mkdirSync(codex, { recursive: true, mode: 0o700 });
    writeFileSync(join(codex, 'config.toml'), 'model = "host"\n', { mode: 0o600 });
    const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);
    execFileSync('mkfifo', [markerPath]);

    seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
    expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
    expect(lstatSync(markerPath).isFIFO()).toBe(true);
  });
}

it('clears a pending seed marker after explicit resyncIsolatedCodexConfig succeeds and never backfills legacy bots without a marker', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-resync-legacy-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  const hostConfigPath = join(host, 'config.toml');
  const hostAgentsPath = join(host, 'AGENTS.md');
  const hostAgentsOverridePath = join(host, 'AGENTS.override.md');
  writeFileSync(hostConfigPath, 'model = "host"\n');
  writeFileSync(hostAgentsPath, 'host base\n');
  writeFileSync(hostAgentsOverridePath, 'host override\n');

  // Legacy bot with config + AGENTS.md and no marker is never backfilled.
  const legacyBotHome = join(root, 'legacy-bot');
  mkdirSync(join(legacyBotHome, 'codex'), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacyBotHome, 'codex', 'config.toml'), 'model = "host"\n', { mode: 0o600 });
  writeFileSync(join(legacyBotHome, 'codex', 'AGENTS.md'), 'host base\n', { mode: 0o600 });
  seedIsolatedCodexHome({ botHome: legacyBotHome, hostHome, mode: 'isolated', log() {} });
  expect(existsSync(join(legacyBotHome, 'codex', 'AGENTS.override.md'))).toBe(false);

  // Bot with a pending marker: explicit resync clears the marker.
  const botHome = join(root, 'pending-bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);
  const realWrite = atomicWrite.atomicWriteFileSync;
  let injected = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!injected && basename(args[0]).startsWith('.AGENTS.override.md.')) {
      injected = true;
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    }
    return realWrite(...args);
  });
  expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
  expect(existsSync(markerPath)).toBe(true);
  vi.restoreAllMocks();

  const resyncResult = resyncIsolatedCodexConfig({
    botHome,
    hostConfigPath,
    hostAgentsPath,
    hostAgentsOverridePath,
    expectedHostAgents: true,
    expectedHostAgentsOverride: true,
  });
  expect(resyncResult.ok).toBe(true);
  expect(existsSync(markerPath)).toBe(false);
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
});

it('still recovers AGENTS.override.md when marker promotion fails after AGENTS.md is linked', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-postlink-fail-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);

  const realWrite = atomicWrite.atomicWriteFileSync;
  let markerWrites = 0;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (basename(args[0]) === CODEX_AGENTS_SEED_MARKER_FILE) {
      markerWrites += 1;
      // Call 1 = initial marker, Call 2 = base staging (before link),
      // Call 3 = base seeded promotion (right after linkSync). Fail Call 3.
      if (markerWrites === 3) {
        throw Object.assign(new Error('EIO on marker promote'), { code: 'EIO' });
      }
    }
    return realWrite(...args);
  });

  expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('host base\n');
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(markerPath)).toBe(true);
  vi.restoreAllMocks();

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
  expect(existsSync(markerPath)).toBe(false);
});

it('does not resurrect the pending marker when a legacy resync clears it mid-seed', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-legacy-resync-race-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  const hostConfigPath = join(host, 'config.toml');
  const hostAgentsPath = join(host, 'AGENTS.md');
  const hostAgentsOverridePath = join(host, 'AGENTS.override.md');
  writeFileSync(hostConfigPath, 'model = "host"\n');
  writeFileSync(hostAgentsPath, 'host base\n');
  symlinkSync('missing-target', hostAgentsOverridePath);
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);

  const realWrite = atomicWrite.atomicWriteFileSync;
  let markerWrites = 0;
  let interleaved = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!interleaved && basename(args[0]) === CODEX_AGENTS_SEED_MARKER_FILE) {
      markerWrites += 1;
      // Right before promoting base to 'seeded', a legacy resync (no override
      // confirmation) completes with identical base bytes and clears the marker.
      if (markerWrites === 3) {
        interleaved = true;
        expect(resyncIsolatedCodexConfig({
          botHome,
          hostConfigPath,
          hostAgentsPath,
          expectedHostAgents: true,
        })).toMatchObject({ ok: true });
        expect(existsSync(markerPath)).toBe(false);
      }
    }
    return realWrite(...args);
  });

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(interleaved).toBe(true);
  expect(existsSync(markerPath)).toBe(false);

  // Even after host override becomes readable, a later cold start must not install it.
  rmSync(hostAgentsOverridePath);
  writeFileSync(hostAgentsOverridePath, 'host override later\n');
  vi.restoreAllMocks();
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
});

it('does not re-seed instructions on late config.toml arrival after the operator deleted the seeded base', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-late-config-barrier-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  // Host initially has instructions but NO config.toml.
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let injected = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!injected && basename(args[0]).startsWith('.AGENTS.override.md.')) {
      injected = true;
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    }
    return realWrite(...args);
  });
  expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
  vi.restoreAllMocks();

  // Operator deletes AGENTS.md before the next cold start.
  rmSync(join(codex, 'AGENTS.md'));
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);

  // Later host adds config.toml: config is seeded, but deleted instructions stay gone.
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe('model = "host"\n');
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});

it('recovers instructions on the next cold start after a config.toml write failure during first provisioning', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-config-eio-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let injected = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!injected && basename(args[0]).startsWith('.config.toml.')) {
      injected = true;
      throw Object.assign(new Error('EIO on config'), { code: 'EIO' });
    }
    return realWrite(...args);
  });
  expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
  vi.restoreAllMocks();

  // Even if a fallback path creates config.toml before the next cold start,
  // the pending marker still recovers both instruction files.
  writeFileSync(join(codex, 'config.toml'), '[mcp_servers.botmux]\n', { mode: 0o600 });
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('host base\n');
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});

it('recovers instructions after a config.toml write failure on an already-created codex dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-existing-dir-cfg-eio-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  mkdirSync(codex, { recursive: true, mode: 0o700 });

  const realWrite = atomicWrite.atomicWriteFileSync;
  let injected = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!injected && basename(args[0]).startsWith('.config.toml.')) {
      injected = true;
      throw Object.assign(new Error('EIO on config'), { code: 'EIO' });
    }
    return realWrite(...args);
  });
  expect(() => seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} })).toThrow(/EIO/);
  vi.restoreAllMocks();

  writeFileSync(join(codex, 'config.toml'), '[mcp_servers.botmux]\n', { mode: 0o600 });
  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('host base\n');
  expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('host override\n');
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});

it('does not install host override when a legacy resync clears the marker during config.toml write', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-resync-during-cfg-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  const hostConfigPath = join(host, 'config.toml');
  const hostAgentsPath = join(host, 'AGENTS.md');
  writeFileSync(hostConfigPath, 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let interleaved = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!interleaved && basename(args[0]).startsWith('.config.toml.')) {
      interleaved = true;
      expect(resyncIsolatedCodexConfig({
        botHome,
        hostConfigPath,
        hostAgentsPath,
        expectedHostAgents: false,
      })).toMatchObject({ ok: true });
    }
    return realWrite(...args);
  });

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(interleaved).toBe(true);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});

it('does not shadow AGENTS.md edited while the override staging marker is being written', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-edit-during-marker-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let markerWrites = 0;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    const result = realWrite(...args);
    if (basename(args[0]) === CODEX_AGENTS_SEED_MARKER_FILE) {
      markerWrites += 1;
      // Call 1 = initial, 2 = base staging, 3 = base seeded, 4 = override staging.
      // Operator edits AGENTS.md during Call 4 before linkSync(AGENTS.override.md).
      if (markerWrites === 4) {
        writeFileSync(join(codex, 'AGENTS.md'), 'operator edited base\n');
      }
    }
    return result;
  });

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(markerWrites).toBe(4);
  expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('operator edited base\n');
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});

it('refuses to overwrite a settled marker even from a stale attempt with the same attemptId', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-settled-race-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);

  const realWrite = atomicWrite.atomicWriteFileSync;
  let interleaved = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!interleaved && basename(args[0]).startsWith('.AGENTS.md.')) {
      interleaved = true;
      const existing = JSON.parse(readFileSync(markerPath, 'utf8'));
      writeFileSync(markerPath, `${JSON.stringify({
        version: 1,
        attemptId: existing.attemptId,
        settled: true,
        base: { state: 'none' },
        override: { state: 'none' },
      })}\n`);
    }
    return realWrite(...args);
  });

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(interleaved).toBe(true);
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(JSON.parse(readFileSync(markerPath, 'utf8')).settled).toBe(true);
});

it('does not let a stale attempt overwrite a marker owned by a different attempt id', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-foreign-attempt-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');
  const markerPath = join(codex, CODEX_AGENTS_SEED_MARKER_FILE);
  const foreignAttempt = 'foreign-attempt-0123456789abcdef';

  const realWrite = atomicWrite.atomicWriteFileSync;
  let interleaved = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!interleaved && basename(args[0]).startsWith('.AGENTS.md.')) {
      interleaved = true;
      // A concurrent caller owns a fresh, non-settled marker with another id.
      writeFileSync(markerPath, `${JSON.stringify({
        version: 1,
        attemptId: foreignAttempt,
        base: { state: 'none' },
        override: { state: 'none' },
      })}\n`);
    }
    return realWrite(...args);
  });

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(interleaved).toBe(true);
  // The stale attempt must not publish or hijack the foreign journal.
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(JSON.parse(readFileSync(markerPath, 'utf8')).attemptId).toBe(foreignAttempt);
});

/**
 * Cross-process cold-start overlap: several workers for ONE bot can be spawned
 * together (daemon restart restores multiple sessions of the same bot). Each
 * drives the marker state machine in its own process; an in-process mock cannot
 * cover the preRename→rename window or the shared attempt id. Without
 * serialization a loser can classify the winner's linked AGENTS.md as a
 * barrier and clear the journal while the winner is still publishing the
 * override, leaving the override permanently absent with no marker to recover.
 */
it('concurrent cold starts across processes converge with both instruction files and no marker', async () => {
  const childSource = `
import { seedIsolatedCodexHome } from './src/services/codex-isolated-config.js';
seedIsolatedCodexHome({
  botHome: process.env.SEED_RACE_ROOT + '/bot',
  hostHome: process.env.SEED_RACE_ROOT + '/host',
  mode: 'isolated',
  log() {},
});
`;
  const rounds = 8;
  const workers = 10;
  // Larger snapshots widen the publish window so the overlap is real rather
  // than a lucky no-collision burst.
  const padding = 'z'.repeat(120_000);
  for (let round = 0; round < rounds; round++) {
    const root = mkdtempSync(join(tmpdir(), `codex-mp-race-${round}-`));
    roots.push(root);
    const host = join(root, 'host', '.codex');
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, 'config.toml'), 'model = "host"\n');
    writeFileSync(join(host, 'AGENTS.md'), `base-${round}\n${padding}\n`);
    writeFileSync(join(host, 'AGENTS.override.md'), `override-${round}\n${padding}\n`);

    const children = Array.from({ length: workers }, () =>
      spawnTsEvalWithRepoImports(childSource, {
        cwd: process.cwd(),
        env: { ...process.env, SEED_RACE_ROOT: root },
        stdio: ['ignore', 'ignore', 'pipe'],
      }));
    const exits = await Promise.all(children.map(child => new Promise<{ code: number | null; stderr: string }>((resolve) => {
      let stderr = '';
      child.stderr?.on('data', d => { stderr += d.toString(); });
      child.on('exit', code => resolve({ code, stderr }));
    })));
    const failed = exits.filter(e => e.code !== 0);
    expect(failed, `round ${round} child failures: ${failed.map(f => f.stderr).join(' | ')}`).toHaveLength(0);

    const codex = join(root, 'bot', 'codex');
    expect(existsSync(join(codex, 'AGENTS.md')), `round ${round} base missing`).toBe(true);
    expect(existsSync(join(codex, 'AGENTS.override.md')), `round ${round} override missing`).toBe(true);
    expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE)), `round ${round} marker left behind`).toBe(false);
    expect(readdirSync(codex).filter(n => n.endsWith('.seed') || n.endsWith('.tmp')), `round ${round} temp residue`).toEqual([]);
  }
}, 120_000);

it.each([false, true])(
  'does not overwrite a confirmed resync config.toml with an older in-flight seed snapshot (withInstructions=%s)',
  withInstructions => {
    const root = mkdtempSync(join(tmpdir(), 'codex-seed-resync-config-race-'));
    roots.push(root);
    const hostHome = join(root, 'host');
    const host = join(hostHome, '.codex');
    mkdirSync(host, { recursive: true });
    const hostConfigPath = join(host, 'config.toml');
    const hostAgentsPath = join(host, 'AGENTS.md');
    const hostAgentsOverridePath = join(host, 'AGENTS.override.md');
    writeFileSync(hostConfigPath, 'model = "old-seed-snapshot"\n');
    if (withInstructions) {
      writeFileSync(hostAgentsPath, 'old base\n');
      writeFileSync(hostAgentsOverridePath, 'old override\n');
    }
    const botHome = join(root, 'bot');
    const codex = join(botHome, 'codex');

    const realWrite = atomicWrite.atomicWriteFileSync;
    let interleaved = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
      if (!interleaved && basename(args[0]).startsWith('.config.toml.')) {
        interleaved = true;
        writeFileSync(hostConfigPath, 'model = "confirmed-resync"\n');
        if (withInstructions) {
          writeFileSync(hostAgentsPath, 'confirmed base\n');
          writeFileSync(hostAgentsOverridePath, 'confirmed override\n');
        }
        expect(resyncIsolatedCodexConfig({
          botHome,
          hostConfigPath,
          hostAgentsPath,
          hostAgentsOverridePath,
          expectedHostAgents: withInstructions,
          expectedHostAgentsOverride: withInstructions,
        })).toMatchObject({ ok: true });
      }
      return realWrite(...args);
    });

    seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
    expect(interleaved).toBe(true);
    expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe('model = "confirmed-resync"\n');
    if (withInstructions) {
      expect(readFileSync(join(codex, 'AGENTS.md'), 'utf8')).toBe('confirmed base\n');
      expect(readFileSync(join(codex, 'AGENTS.override.md'), 'utf8')).toBe('confirmed override\n');
    }
    expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
    expect(readdirSync(codex).filter(n => n.endsWith('.tmp') || n.endsWith('.seed') || n.endsWith('.lock'))).toEqual([]);
  },
);

it('cancels instruction seeding and clears its fresh marker when a config-only resync finishes before marker creation', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seed-resync-before-marker-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const host = join(hostHome, '.codex');
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'model = "seed-old"\n');
  writeFileSync(join(host, 'AGENTS.md'), 'host base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'host override\n');

  const resyncHost = join(root, 'resync-host');
  mkdirSync(resyncHost, { recursive: true });
  writeFileSync(join(resyncHost, 'config.toml'), 'model = "confirmed-resync-only"\n');

  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  // Seed already checked targetAbsent=true and is about to write its initial
  // marker when a config-only resync completes (leaving no marker to clear).
  // Seed's atomic linkSync(config.toml) must hit EEXIST, clear the marker it
  // just created, and skip installing host instructions.
  const realWrite = atomicWrite.atomicWriteFileSync;
  let interleaved = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!interleaved && basename(args[0]) === CODEX_AGENTS_SEED_MARKER_FILE) {
      interleaved = true;
      expect(resyncIsolatedCodexConfig({
        botHome,
        hostConfigPath: join(resyncHost, 'config.toml'),
        hostAgentsPath: join(resyncHost, 'AGENTS.md'),
        hostAgentsOverridePath: join(resyncHost, 'AGENTS.override.md'),
        expectedHostAgents: false,
        expectedHostAgentsOverride: false,
      })).toMatchObject({ ok: true });
    }
    return realWrite(...args);
  });

  seedIsolatedCodexHome({ botHome, hostHome, mode: 'isolated', log() {} });
  expect(interleaved).toBe(true);
  expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe('model = "confirmed-resync-only"\n');
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
  expect(readdirSync(codex).filter(n => n.endsWith('.tmp') || n.endsWith('.seed') || n.endsWith('.lock'))).toEqual([]);
});

// R2 P2-1: the host has no config.toml (so the config hardlink cancel branch
// never runs), but a config-only resync wins config.toml before the seed's
// initial marker settles. The seed must not publish its stale instructions.
it('does not seed instructions when a config-only resync wins config despite no host config', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-r2-no-host-config-'));
  roots.push(root);
  const host = join(root, 'host', '.codex');
  const resyncHost = join(root, 'resync-host');
  mkdirSync(host, { recursive: true });
  mkdirSync(resyncHost, { recursive: true });
  writeFileSync(join(host, 'AGENTS.md'), 'old base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'old override\n');
  writeFileSync(join(resyncHost, 'config.toml'), 'model = "confirmed-resync-only"\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let markerCalls = 0;
  let pinned = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    if (!pinned && basename(String(args[0])) === CODEX_AGENTS_SEED_MARKER_FILE) {
      markerCalls += 1;
      if (markerCalls === 1) {
        // BEFORE the seed's initial marker write: config-only resync lands first.
        pinned = true;
        const res = resyncIsolatedCodexConfig({
          botHome,
          hostConfigPath: join(resyncHost, 'config.toml'),
          hostAgentsPath: join(resyncHost, 'AGENTS.md'),
          hostAgentsOverridePath: join(resyncHost, 'AGENTS.override.md'),
          expectedHostAgents: false,
          expectedHostAgentsOverride: false,
        });
        expect(res).toMatchObject({ ok: true });
      }
    }
    return realWrite(...args);
  });

  seedIsolatedCodexHome({ botHome, hostHome: join(root, 'host'), mode: 'isolated', log() {} });
  expect(pinned).toBe(true);
  expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe('model = "confirmed-resync-only"\n');
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});

// R2 P2-2: a config-only resync clears the marker AFTER the base staging
// marker is written but before the base link. The final marker fence must block
// the stale base publish.
it('blocks the stale base link when resync clears the marker after base staging', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-r2-base-gap-'));
  roots.push(root);
  const host = join(root, 'host', '.codex');
  const resyncHost = join(root, 'resync-host');
  mkdirSync(host, { recursive: true });
  mkdirSync(resyncHost, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'seed-cfg\n');
  writeFileSync(join(host, 'AGENTS.md'), 'old base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'old override\n');
  writeFileSync(join(resyncHost, 'config.toml'), 'confirmed-resync-only\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let pinned = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    const out = realWrite(...args);
    const data = typeof args[1] === 'string' ? args[1] : '';
    if (!pinned && basename(String(args[0])) === CODEX_AGENTS_SEED_MARKER_FILE
      && /"base":\{"state":"staging"/.test(data)) {
      pinned = true;
      const res = resyncIsolatedCodexConfig({
        botHome,
        hostConfigPath: join(resyncHost, 'config.toml'),
        hostAgentsPath: join(resyncHost, 'AGENTS.md'),
        hostAgentsOverridePath: join(resyncHost, 'AGENTS.override.md'),
        expectedHostAgents: false,
        expectedHostAgentsOverride: false,
      });
      expect(res).toMatchObject({ ok: true });
    }
    return out;
  });

  seedIsolatedCodexHome({ botHome, hostHome: join(root, 'host'), mode: 'isolated', log() {} });
  expect(pinned).toBe(true);
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
});

// R2 P2-2: same gap for the higher-precedence override.
it('blocks the stale override link when resync clears the marker after override staging', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-r2-override-gap-'));
  roots.push(root);
  const host = join(root, 'host', '.codex');
  const resyncHost = join(root, 'resync-host');
  mkdirSync(host, { recursive: true });
  mkdirSync(resyncHost, { recursive: true });
  writeFileSync(join(host, 'config.toml'), 'seed-cfg\n');
  writeFileSync(join(host, 'AGENTS.md'), 'old base\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'old override\n');
  writeFileSync(join(resyncHost, 'config.toml'), 'confirmed-resync-only\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realWrite = atomicWrite.atomicWriteFileSync;
  let pinned = false;
  vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args) => {
    const out = realWrite(...args);
    const data = typeof args[1] === 'string' ? args[1] : '';
    if (!pinned && basename(String(args[0])) === CODEX_AGENTS_SEED_MARKER_FILE
      && /"override":\{"state":"staging"/.test(data)) {
      pinned = true;
      const res = resyncIsolatedCodexConfig({
        botHome,
        hostConfigPath: join(resyncHost, 'config.toml'),
        hostAgentsPath: join(resyncHost, 'AGENTS.md'),
        hostAgentsOverridePath: join(resyncHost, 'AGENTS.override.md'),
        expectedHostAgents: false,
        expectedHostAgentsOverride: false,
      });
      expect(res).toMatchObject({ ok: true });
    }
    return out;
  });

  seedIsolatedCodexHome({ botHome, hostHome: join(root, 'host'), mode: 'isolated', log() {} });
  expect(pinned).toBe(true);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
});

// H1: firstProvision is captured before the lock. A config-only resync that
// wins the lock first commits config.toml before the seed body's lstat, so the
// seed sees targetAbsent=false but still has stale firstProvision=true and
// would publish its own fresh-marker instructions. The broad fresh-marker
// cancel gate must catch this ordering too.
it('H1: config-only resync winning before the seed body cancels stale instruction publish', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-r2-h1-'));
  roots.push(root);
  const host = join(root, 'host', '.codex');
  const resyncHost = join(root, 'resync-host');
  mkdirSync(host, { recursive: true });
  mkdirSync(resyncHost, { recursive: true });
  // Seed host has instructions but NO config.toml.
  writeFileSync(join(host, 'AGENTS.md'), 'SEED-BASE\n');
  writeFileSync(join(host, 'AGENTS.override.md'), 'SEED-OVERRIDE\n');
  writeFileSync(join(resyncHost, 'config.toml'), 'RESYNC-CONFIG-ONLY\n');
  const botHome = join(root, 'bot');
  const codex = join(botHome, 'codex');

  const realProvision = codexAuthSync.provisionCodexAuth;
  vi.spyOn(codexAuthSync, 'provisionCodexAuth').mockImplementation((opts) => {
    const home = realProvision(opts);
    // Provision created codex/ but the seed has not taken the lock or run its
    // body lstat yet: a config-only resync wins config.toml here.
    const res = resyncIsolatedCodexConfig({
      botHome: opts.botHome,
      hostConfigPath: join(resyncHost, 'config.toml'),
      hostAgentsPath: join(resyncHost, 'AGENTS.md'),
      hostAgentsOverridePath: join(resyncHost, 'AGENTS.override.md'),
      expectedHostAgents: false,
      expectedHostAgentsOverride: false,
    });
    expect(res).toMatchObject({ ok: true });
    return home;
  });

  seedIsolatedCodexHome({ botHome, hostHome: join(root, 'host'), mode: 'isolated', log() {} });
  expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe('RESYNC-CONFIG-ONLY\n');
  expect(existsSync(join(codex, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(codex, 'AGENTS.override.md'))).toBe(false);
  expect(existsSync(join(codex, CODEX_AGENTS_SEED_MARKER_FILE))).toBe(false);
});
