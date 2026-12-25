import './helpers/require-fenced-data-dir.js';
import {
  activePlatformCredentialBindingKey,
  platformAuthorizeUrl,
  platformBindingUrlForTransport,
} from '../src/core/platform-credential-source.js';
import { existsSync, lstatSync, chmodSync, readFileSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_MAX_BYTES,
  clearPlatformBinding,
  normalizePlatformUrl,
  platformBrowserAuthorities,
  platformMachineBaseUrl,
  platformTerminalBaseUrl,
  readPlatformBinding,
  readPlatformBindingByUrl,
  readPlatformBindingRevision,
  readPlatformBindings,
  removePlatformBinding,
  setPlatformTeams,
  setPrimaryPlatformBinding,
  upsertPlatformBinding,
  writePlatformBinding,
  type PlatformBinding,
} from '../src/platform/binding.js';
import { writeSecureHostFileSync } from '../src/platform/secure-host-file.js';

const A = 'https://platform-a.example.com';
const B = 'https://staging.example.com';

function binding(platformUrl: string, machineId: string, token = `token-${machineId}`): PlatformBinding {
  return { platformUrl, machineId, machineToken: token, name: `machine-${machineId}`, teams: [] };
}

function writeRaw(value: unknown): void {
  writeSecureHostFileSync(PLATFORM_BINDING_PATH, `${JSON.stringify(value, null, 2)}\n`);
}

beforeEach(() => clearPlatformBinding());
afterEach(() => {
  try { chmodSync(PLATFORM_BINDING_PATH, 0o600); } catch { /* absent */ }
  clearPlatformBinding();
});

describe('multi-platform binding store', () => {
  it('reads and normalizes a legacy v1 single object', () => {
    writeRaw({ ...binding(`${A}/`, 'aaaa1111bbbb2222'), name: 'legacy' });
    expect(readPlatformBinding()).toMatchObject({
      platformUrl: A,
      machineId: 'aaaa1111bbbb2222',
      name: 'legacy',
    });
    expect(readPlatformBindings()).toHaveLength(1);
  });

  it('writes a v2 list plus a complete v1 primary mirror', () => {
    writePlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    const raw = JSON.parse(readFileSync(PLATFORM_BINDING_PATH, 'utf8')) as Record<string, unknown>;
    expect(raw.version).toBe(2);
    expect(raw.primary).toBe(A);
    expect(raw.bindings).toHaveLength(2);
    expect(raw).toMatchObject({
      platformUrl: A,
      machineId: 'aaaa1111bbbb2222',
      machineToken: 'token-aaaa1111bbbb2222',
      name: 'machine-aaaa1111bbbb2222',
      teams: [],
    });
    expect(lstatSync(PLATFORM_BINDING_PATH).mode & 0o777).toBe(0o600);
  });

  it('keeps independent machine IDs and preserves the primary on append/rebind', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222', 'new-token'));
    expect(readPlatformBindings().map(item => [item.platformUrl, item.machineId])).toEqual([
      [A, 'aaaa1111bbbb2222'],
      [B, 'cccc3333dddd4444'],
    ]);
    expect(readPlatformBinding()?.machineToken).toBe('new-token');
    expect(readPlatformBindingByUrl(B)?.machineToken).toBe('token-cccc3333dddd4444');
  });

  it('switches primary explicitly and refreshes base URLs and mirrored fields', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    expect(setPrimaryPlatformBinding(B).machineId).toBe('cccc3333dddd4444');
    expect(readPlatformBinding()?.platformUrl).toBe(B);
    expect(platformMachineBaseUrl()).toBe('https://m-cccc3333dddd4444.staging.example.com');
    expect(platformTerminalBaseUrl()).toBe('https://t-cccc3333dddd4444.staging.example.com');
    const raw = JSON.parse(readFileSync(PLATFORM_BINDING_PATH, 'utf8')) as Record<string, unknown>;
    expect(raw.primary).toBe(B);
    expect(raw.platformUrl).toBe(B);
    expect(raw.machineId).toBe('cccc3333dddd4444');
  });

  it('removes by URL, promotes the next binding, and deletes an empty store', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    expect(removePlatformBinding(B).remaining.map(item => item.platformUrl)).toEqual([A]);
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    const removedPrimary = removePlatformBinding(A);
    expect(removedPrimary.removed.map(item => item.platformUrl)).toEqual([A]);
    expect(readPlatformBinding()?.platformUrl).toBe(B);
    removePlatformBinding(B);
    expect(existsSync(PLATFORM_BINDING_PATH)).toBe(false);
    expect(readPlatformBindings()).toEqual([]);
  });

  it('does not let a stale remote unbound delete a replacement identity', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222', 'new-token'));
    const result = removePlatformBinding(A, { machineId: 'old-machine', machineToken: 'old-token' });
    expect(result.removed).toEqual([]);
    expect(readPlatformBinding()?.machineToken).toBe('new-token');
  });

  it('writes teams back to their source platform only and rejects stale writers', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    setPlatformTeams([{ teamId: 'team-a', teamName: 'Team A' }], A, {
      machineId: 'aaaa1111bbbb2222',
      machineToken: 'token-aaaa1111bbbb2222',
    });
    expect(readPlatformBindingByUrl(A)?.teams).toEqual([{ teamId: 'team-a', teamName: 'Team A' }]);
    expect(readPlatformBindingByUrl(B)?.teams).toEqual([]);
    expect(setPlatformTeams([{ teamId: 'stale', teamName: 'Stale' }], A, { machineId: 'old-machine' })).toEqual([]);
    expect(readPlatformBindingByUrl(A)?.teams?.[0]?.teamId).toBe('team-a');
  });

  it('enumerates exact m-/t- authorities for every bound platform', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'));
    expect(platformBrowserAuthorities('terminal-upgrade')).toEqual([
      'm-aaaa1111bbbb2222.platform-a.example.com',
      't-aaaa1111bbbb2222.platform-a.example.com',
      'm-cccc3333dddd4444.staging.example.com',
      't-cccc3333dddd4444.staging.example.com',
    ]);
    expect(platformBrowserAuthorities()).toEqual([
      'm-aaaa1111bbbb2222.platform-a.example.com',
      'm-cccc3333dddd4444.staging.example.com',
    ]);
  });

  it('falls back to the first valid v2 entry and drops invalid/duplicate bindings', () => {
    writeRaw({
      version: 2,
      primary: 'https://missing.example.com',
      bindings: [
        binding(A, 'aaaa1111bbbb2222'),
        binding(A, 'duplicate-machine'),
        { platformUrl: 'https://user:password@invalid.example.com', machineId: 'bad', machineToken: 'bad' },
        binding(B, 'cccc3333dddd4444'),
      ],
    });
    expect(readPlatformBindings().map(item => item.machineId)).toEqual(['aaaa1111bbbb2222', 'cccc3333dddd4444']);
    expect(readPlatformBinding()?.platformUrl).toBe(A);
  });

  it('conditionally commits a device-auth generation without overwriting a later mutation', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    const generation = readPlatformBindingRevision();
    upsertPlatformBinding(binding(B, 'cccc3333dddd4444'), { expectedRevision: generation });
    expect(() => upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222', 'late-token'), {
      expectedRevision: generation,
    })).toThrow(/绑定过程中变化/);
    expect(readPlatformBindingByUrl(A)?.machineToken).toBe('token-aaaa1111bbbb2222');
    expect(readPlatformBindings()).toHaveLength(2);
  });

  it('fails closed for unsafe file permissions and invalid URL shapes', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    chmodSync(PLATFORM_BINDING_PATH, 0o640);
    expect(readPlatformBinding()).toBeNull();
    expect(platformBrowserAuthorities('terminal-upgrade')).toEqual([]);
    expect(() => normalizePlatformUrl('https://user:password@platform.example.com')).toThrow();
    expect(() => normalizePlatformUrl('https://platform.example.com/path')).toThrow();
    expect(() => normalizePlatformUrl('http://platform.example.com')).toThrow();
    expect(normalizePlatformUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
  });

  it('keeps reading legacy non-loopback HTTP v1 bindings after the HTTPS tightening', () => {
    // R2 P2-2: older versions stored any scheme with no validation. The strict
    // rule applies to NEW input; persisted legacy rows must not be silently dropped
    // (which would stop every tunnel after upgrade).
    const legacyHttp = 'http://platform.internal.example.com';
    writeRaw({
      platformUrl: legacyHttp,
      machineId: 'legacy-http-machine',
      machineToken: 'legacy-http-token',
    });
    expect(readPlatformBinding()).toMatchObject({
      platformUrl: legacyHttp,
      machineId: 'legacy-http-machine',
      machineToken: 'legacy-http-token',
    });
    expect(readPlatformBindings()).toHaveLength(1);
    // New CLI bind input still enforces HTTPS for non-loopback hosts.
    expect(() => normalizePlatformUrl(legacyHttp)).toThrow(/https/);
    // Existing identities remain fully operable: lookup, primary selection and
    // source-platform team writeback all use persisted-URL normalization.
    expect(readPlatformBindingByUrl(legacyHttp)?.machineId).toBe('legacy-http-machine');
    expect(setPrimaryPlatformBinding(legacyHttp).platformUrl).toBe(legacyHttp);
    expect(setPlatformTeams([{ teamId: 'legacy-team', teamName: 'Legacy Team' }], legacyHttp, {
      machineId: 'legacy-http-machine',
      machineToken: 'legacy-http-token',
    })).toEqual([{ teamId: 'legacy-team', teamName: 'Legacy Team' }]);
    expect(readPlatformBinding()?.teams).toEqual([{ teamId: 'legacy-team', teamName: 'Legacy Team' }]);
    expect(removePlatformBinding(legacyHttp, {
      machineId: 'legacy-http-machine',
      machineToken: 'legacy-http-token',
    }).removed).toHaveLength(1);
    expect(readPlatformBindings()).toEqual([]);
  });

  it('rejects an over-ceiling commit atomically without changing the existing binding', () => {
    upsertPlatformBinding(binding(A, 'aaaa1111bbbb2222'));
    const revisionBefore = readPlatformBindingRevision();
    const oversized: PlatformBinding = { ...binding(A, 'aaaa1111bbbb2222'), name: 'x'.repeat(PLATFORM_BINDING_MAX_BYTES + 4096) };
    expect(() => upsertPlatformBinding(oversized)).toThrow(/字节上限/);
    // The guard runs before the revision tombstone advances and before the leaf write.
    expect(readPlatformBindingRevision()).toBe(revisionBefore);
    expect(readPlatformBinding()?.name).toBe('machine-aaaa1111bbbb2222');
    expect(readPlatformBindings()).toHaveLength(1);
  });

  it('reads and removes a v2 store larger than the old 64 KiB default ceiling', () => {
    // R2 P3: the v2 store (bindings + v1 mirror) can exceed 64 KiB. Read, write
    // and remove must share the raised ceiling, otherwise a committed file is
    // unreadable and unremovable through the normal paths.
    upsertPlatformBinding({ ...binding(A, 'aaaa1111bbbb2222'), name: 'y'.repeat(100_000) });
    const saved = readPlatformBinding();
    expect(saved?.name).toHaveLength(100_000);
    expect(statSync(PLATFORM_BINDING_PATH).size).toBeGreaterThan(64 * 1024);
    const result = removePlatformBinding(A);
    expect(result.removed).toHaveLength(1);
    expect(existsSync(PLATFORM_BINDING_PATH)).toBe(false);
    expect(readPlatformBindings()).toEqual([]);
  });
});

describe('hosted transport platform binding URL helpers (#5299)', () => {
  it('resolves binding key and authorize URL for a non-primary hosted platform instead of the primary binding', () => {
    upsertPlatformBinding(binding(A, 'primary-machine'));
    upsertPlatformBinding(binding(B, 'secondary-machine'));
    setPrimaryPlatformBinding(A);

    const secondaryUrl = platformBindingUrlForTransport({ mode: 'hosted', platformUrl: B });
    expect(secondaryUrl).toBe(B);
    expect(platformBindingUrlForTransport({ mode: 'direct' })).toBeUndefined();

    const primaryKey = activePlatformCredentialBindingKey();
    const secondaryKey = activePlatformCredentialBindingKey(secondaryUrl);
    expect(secondaryKey).toBe(JSON.stringify([B, 'secondary-machine']));
    expect(secondaryKey).not.toBe(primaryKey);

    expect(platformAuthorizeUrl(secondaryUrl)).toContain(B);
    expect(platformAuthorizeUrl()).toContain(A);
  });
});
