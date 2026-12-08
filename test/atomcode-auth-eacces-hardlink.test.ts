import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const control = { destination: '', enabled: false, denied: 0 };

vi.mock('node:fs', async () => {
  const { createRequire: requireFrom } = await import('node:module');
  const actual = requireFrom(import.meta.url)('node:fs') as typeof import('node:fs');
  const openSyncProxy = ((path: unknown, flags?: unknown, mode?: unknown) => {
    const candidate = String(path);
    const isDestination = candidate === control.destination
      || /^\/proc\/self\/fd\/\d+\/auth\.toml$/.test(candidate);
    if (control.enabled && isDestination) {
      control.denied++;
      const error = new Error('injected destination EACCES') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }
    return actual.openSync(
      path as Parameters<typeof actual.openSync>[0],
      flags as Parameters<typeof actual.openSync>[1],
      mode as Parameters<typeof actual.openSync>[2],
    );
  }) as typeof actual.openSync;
  return { ...actual, openSync: openSyncProxy };
});

import { seedIsolatedAtomcodeHome } from '../src/services/atomcode-isolated-home.js';

const roots: string[] = [];
afterEach(() => {
  control.destination = '';
  control.enabled = false;
  control.denied = 0;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('AtomCode auth EACCES recovery', () => {
  it('atomically detaches an unreadable hard-linked destination without changing the shared victim', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-eacces-hardlink-'));
    roots.push(root);
    const host = join(root, 'host');
    const botHome = join(root, 'bot');
    const atomHome = join(botHome, 'atomcode');
    const victim = join(root, 'victim.toml');
    const destination = join(atomHome, 'auth.toml');
    mkdirSync(host, { recursive: true });
    mkdirSync(atomHome, { recursive: true });
    writeFileSync(join(host, 'auth.toml'), 'access_token = "fresh"\n', { mode: 0o600 });
    writeFileSync(victim, 'SHARED-ORIGINAL\n', { mode: 0o644 });
    chmodSync(victim, 0o644);
    linkSync(victim, destination);

    control.destination = destination;
    control.enabled = true;
    seedIsolatedAtomcodeHome({ botHome, sourceDir: host, log: () => {} });

    expect(control.denied).toBeGreaterThan(0);
    expect(readFileSync(destination, 'utf8')).toContain('fresh');
    expect(lstatSync(destination).nlink).toBe(1);
    expect(lstatSync(victim).nlink).toBe(1);
    expect(readFileSync(victim, 'utf8')).toBe('SHARED-ORIGINAL\n');
    if (process.platform !== 'win32') {
      expect(lstatSync(destination).mode & 0o777).toBe(0o600);
      expect(lstatSync(victim).mode & 0o777).toBe(0o644);
    }
  });
});
