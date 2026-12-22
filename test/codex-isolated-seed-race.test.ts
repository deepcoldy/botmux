import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import * as atomicWrite from '../src/utils/atomic-write.js';
const boundary = { beforeWrite: undefined as undefined | ((path: string) => void) };
import { resyncIsolatedCodexConfig, seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';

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
  },
);
