import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
