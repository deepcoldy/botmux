import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDashboardSecretLoader } from '../src/dashboard/auth.js';
import { UnsafeHostAuthorityFileError, writeSecureHostFileSync } from '../src/platform/secure-host-file.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('dashboard secret metadata cache', () => {
  it('reuses unchanged bytes and invalidates on the path metadata change', () => {
    let stamp = 'a';
    let secret: string | null = 'first';
    let reads = 0;
    const load = createDashboardSecretLoader({
      stamp: () => stamp,
      read: () => { reads++; return secret; },
    });
    expect(load('/fixture/secret')).toBe('first');
    expect(load('/fixture/secret')).toBe('first');
    expect(reads).toBe(1);

    stamp = 'b';
    secret = 'second';
    expect(load('/fixture/secret')).toBe('second');
    expect(load('/fixture/secret')).toBe('second');
    expect(reads).toBe(2);

    stamp = 'gone';
    secret = null;
    expect(load('/fixture/secret')).toBeNull();
    stamp = 'recreated';
    secret = 'third';
    expect(load('/fixture/secret')).toBe('third');
  });

  it('never associates an old read with new metadata when rotation overlaps a miss', () => {
    const stamps = ['old', 'new', 'new', 'new'];
    const secrets = ['old-secret', 'new-secret'];
    let reads = 0;
    const load = createDashboardSecretLoader({
      stamp: () => stamps.shift() ?? 'new',
      read: () => secrets[reads++] ?? 'new-secret',
    });
    expect(load('/fixture/secret')).toBe('new-secret');
    expect(load('/fixture/secret')).toBe('new-secret');
    expect(reads).toBe(2);
  });

  it('observes atomic rotation and still rejects unsafe file changes on cache hits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-secret-cache-'));
    dirs.push(dir);
    const path = join(dir, '.dashboard-secret');
    const load = createDashboardSecretLoader();
    writeSecureHostFileSync(path, 'first');
    expect(load(path)).toBe('first');
    expect(load(path)).toBe('first');

    writeSecureHostFileSync(path, 'second');
    expect(load(path)).toBe('second');

    chmodSync(path, 0o644);
    expect(() => load(path)).toThrow(UnsafeHostAuthorityFileError);
    chmodSync(path, 0o600);
    expect(load(path)).toBe('second');

    unlinkSync(path);
    expect(load(path)).toBeNull();
    writeFileSync(path, 'third', { mode: 0o600 });
    expect(load(path)).toBe('third');

    unlinkSync(path);
    const target = join(dir, 'target');
    writeFileSync(target, 'attacker-controlled', { mode: 0o600 });
    symlinkSync(target, path);
    expect(() => load(path)).toThrow(UnsafeHostAuthorityFileError);
  });
});
