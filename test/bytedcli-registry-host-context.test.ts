import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useExistingBytedcliConfiguration } from '../src/core/bytedcli-registry-host-context.js';
import { currentBytedcliRegistry } from '../src/core/bytedcli-registry-context.js';

const homes: string[] = [];
const previousHome = process.env.HOME;
afterEach(() => {
  process.env.HOME = previousHome;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('best-effort existing registry context', () => {
  it('does not throw or install a reader when the registry is corrupt, isolating unrelated CLI commands', () => {
    const home = mkdtempSync(join(tmpdir(), 'host-context-'));
    homes.push(home);
    const versions = join(home, '.botmux', 'host-authority', 'bytedcli-broker', 'registry', 'versions');
    mkdirSync(versions, { recursive: true, mode: 0o700 });
    // Orphan content revision with no active pointer => store.read() fails closed.
    writeFileSync(join(versions, 'a'.repeat(64) + '.json'), '{}', { mode: 0o600 });
    process.env.HOME = home;

    expect(() => useExistingBytedcliConfiguration()).not.toThrow();
    expect(currentBytedcliRegistry()).toBeUndefined();
  });

  it('is a no-op when no registry directory exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'host-context-empty-'));
    homes.push(home);
    process.env.HOME = home;
    expect(() => useExistingBytedcliConfiguration()).not.toThrow();
  });

  it('isolates a missing/deleted HOME where store construction itself fails', () => {
    const parent = mkdtempSync(join(tmpdir(), 'host-context-missing-'));
    homes.push(parent);
    const missing = join(parent, 'never-existed-home');
    process.env.HOME = missing;
    expect(() => useExistingBytedcliConfiguration()).not.toThrow();
    expect(currentBytedcliRegistry()).toBeUndefined();
  });
});
