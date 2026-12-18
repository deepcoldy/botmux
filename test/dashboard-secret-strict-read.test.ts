import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDashboardSecretLoader, signCliAuth, verifyHmac } from '../src/dashboard/auth.js';
import { UnsafeHostAuthorityFileError, writeSecureHostFileSync } from '../src/platform/secure-host-file.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('dashboard secret strict reads', () => {
  it('re-reads every time and rejects an HMAC signed by the previous equal-length secret', () => {
    const oldSecret = 'A'.repeat(43);
    const newSecret = 'C'.repeat(43);
    let current = oldSecret;
    let reads = 0;
    const load = createDashboardSecretLoader({ read: () => { reads++; return current; } });
    const oldAttempt = signCliAuth(oldSecret);

    expect(load('/fixture/secret')).toBe(oldSecret);
    current = newSecret;
    expect(load('/fixture/secret')).toBe(newSecret);
    expect(reads).toBe(2);
    expect(verifyHmac(newSecret, oldAttempt, '127.0.0.1')).toEqual({ ok: false, reason: 'sig_mismatch' });
    expect(verifyHmac(newSecret, signCliAuth(newSecret), '127.0.0.1').ok).toBe(true);
  });

  it('observes an equal-length in-place rewrite on the real secure host file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-secret-strict-read-'));
    dirs.push(dir);
    const path = join(dir, '.dashboard-secret');
    const load = createDashboardSecretLoader();
    writeFileSync(path, 'A'.repeat(43), { mode: 0o600 });
    expect(load(path)).toBe('A'.repeat(43));

    writeFileSync(path, 'C'.repeat(43), { mode: 0o600 });
    expect(load(path)).toBe('C'.repeat(43));
  });

  it('observes atomic rotation and still rejects every unsafe file shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-secret-strict-read-'));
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
