import { describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hcDownloadsDisabled,
  inspectManagedHc,
  installManagedHc,
  managedHcBin,
  managedHcManifestPath,
  prepareHc,
  sha256Hex,
  verifyHcArchive,
  type HcInstallIo,
} from '../src/setup/hc-prebuilt.js';
import { HC_PREBUILT_VERSION, type HcPrebuiltTarget } from '../src/setup/hc-prebuilt-manifest.js';
import { resetHcAvailabilityCache } from '../src/setup/ensure-hc.js';

function octal(value: number, length: number): Buffer {
  return Buffer.from(`${value.toString(8).padStart(length - 1, '0')}\0`, 'ascii');
}

function tarEntry(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  octal(0o755, 8).copy(header, 100);
  octal(0, 8).copy(header, 108);
  octal(0, 8).copy(header, 116);
  octal(data.length, 12).copy(header, 124);
  octal(0, 12).copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = 48;
  header.write('ustar', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  octal(checksum, 7).copy(header, 148);
  return Buffer.concat([header, data, Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length)]);
}

function archiveWith(binary: Buffer): Buffer {
  return gzipSync(Buffer.concat([
    tarEntry('herdr-core', binary),
    tarEntry('LICENSE', Buffer.from('Apache-2.0\n')),
    tarEntry('THIRD-PARTY-NOTICES', Buffer.from('fixture notices\n')),
    Buffer.alloc(1024),
  ]));
}

function targetFor(archive: Buffer, binary: Buffer): HcPrebuiltTarget {
  return {
    releaseTarget: 'linux-x86_64',
    url: `https://releases.herdr.dev/core/${HC_PREBUILT_VERSION}/herdr-core-linux-x86_64.tar.gz`,
    archiveBytes: archive.length,
    archiveSha256: sha256Hex(archive),
    binaryBytes: binary.length,
    binarySha256: sha256Hex(binary),
  };
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'bm-hc-prebuilt-'));
  const binary = Buffer.from('not-a-native-binary\n');
  const archive = archiveWith(binary);
  const target = targetFor(archive, binary);
  const env = {
    HOME: join(root, 'home'),
    SESSION_DATA_DIR: join(root, 'botmux', 'data'),
    PATH: '/usr/bin:/bin',
  } satisfies NodeJS.ProcessEnv;
  mkdirSync(env.SESSION_DATA_DIR, { recursive: true });
  const io: HcInstallIo = {
    download: vi.fn(async () => archive),
    probeVersion: vi.fn(async () => ({ ok: true, output: `hc ${HC_PREBUILT_VERSION}\n` })),
    now: () => new Date('2026-12-20T00:00:00Z'),
  };
  return { root, binary, archive, target, env, io };
}

describe('herdr-core pinned archive and managed installation', () => {
  it('verifies archive and binary hashes before accepting bytes', () => {
    const { archive, binary, target } = harness();
    expect(verifyHcArchive(archive, target).binary).toEqual(binary);
    const tampered = Buffer.from(archive);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => verifyHcArchive(tampered, target)).toThrow('SHA256');
  });

  it('installs only the verified binary atomically, with notices and no ~/.local/bin/hc write', async () => {
    const { root, env, io, target, binary } = harness();
    const localHc = join(env.HOME, '.local', 'bin', 'hc');
    mkdirSync(join(env.HOME, '.local', 'bin'), { recursive: true });
    writeFileSync(localHc, 'user-owned');

    const result = await installManagedHc({ env, target, io });
    expect(result).toEqual({ ok: true, bin: managedHcBin(env) });
    expect(readFileSync(managedHcBin(env))).toEqual(binary);
    expect(statSync(managedHcBin(env)).mode & 0o777).toBe(0o755);
    expect(readFileSync(localHc, 'utf8')).toBe('user-owned');
    expect(readFileSync(join(root, 'botmux', 'bin', 'herdr-core.LICENSE'), 'utf8')).toBe('Apache-2.0\n');
    expect(readFileSync(join(root, 'botmux', 'bin', 'herdr-core.THIRD-PARTY-NOTICES'), 'utf8')).toBe('fixture notices\n');
    expect(inspectManagedHc(env, [target]).state).toBe('valid');
    expect(io.probeVersion).toHaveBeenCalledOnce();
    rmSync(root, { recursive: true, force: true });
  });

  it('never overwrites an unowned existing binary, and leaves managed bytes intact on checksum failure', async () => {
    const first = harness();
    mkdirSync(join(first.root, 'botmux', 'bin'), { recursive: true });
    writeFileSync(managedHcBin(first.env), 'foreign');
    const refused = await installManagedHc({ env: first.env, target: first.target, io: first.io });
    expect(refused.ok).toBe(false);
    expect(readFileSync(managedHcBin(first.env), 'utf8')).toBe('foreign');
    expect(first.io.download).not.toHaveBeenCalled();
    rmSync(first.root, { recursive: true, force: true });

    const next = harness();
    expect((await installManagedHc({ env: next.env, target: next.target, io: next.io })).ok).toBe(true);
    const before = readFileSync(managedHcBin(next.env));
    const badArchive = Buffer.from(next.archive);
    badArchive[0]! ^= 1;
    next.io.download = vi.fn(async () => badArchive);
    const failed = await installManagedHc({ env: next.env, target: next.target, io: next.io });
    expect(failed.ok).toBe(false);
    expect(readFileSync(managedHcBin(next.env))).toEqual(before);
    rmSync(next.root, { recursive: true, force: true });
  });

  it('does not let a managed manifest authorize foreign replacement bytes', async () => {
    const { root, env, io, target } = harness();
    try {
      expect((await installManagedHc({ env, target, io })).ok).toBe(true);
      writeFileSync(managedHcBin(env), 'foreign-after-install');
      io.download = vi.fn(async () => {
        throw new Error('a foreign replacement must be refused before download');
      });
      expect(inspectManagedHc(env, [target]).state).toBe('foreign');
      await expect(installManagedHc({ env, target, io })).resolves.toMatchObject({ ok: false });
      expect(readFileSync(managedHcBin(env), 'utf8')).toBe('foreign-after-install');
      expect(io.download).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['download', 'probe'] as const)('refuses a foreign file created during %s without overwriting it', async stage => {
    const { root, env, io, archive, target } = harness();
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    let release: () => void = () => { throw new Error('release was not installed'); };
    if (stage === 'download') {
      const response = new Promise<Buffer>(resolve => { release = () => resolve(archive); });
      io.download = vi.fn(() => { markEntered(); return response; });
    } else {
      const response = new Promise<{ ok: boolean; output: string }>(resolve => {
        release = () => resolve({ ok: true, output: `hc ${HC_PREBUILT_VERSION}\n` });
      });
      io.probeVersion = vi.fn(() => { markEntered(); return response; });
    }
    try {
      const installing = installManagedHc({ env, target, io });
      await entered;
      writeFileSync(managedHcBin(env), `foreign-during-${stage}`);
      release();
      await expect(installing).resolves.toMatchObject({ ok: false });
      expect(readFileSync(managedHcBin(env), 'utf8')).toBe(`foreign-during-${stage}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['LICENSE', 'THIRD-PARTY-NOTICES', 'manifest'] as const)('repairs a partial install that failed at %s before claiming success', async failurePoint => {
    const { root, env, io } = harness();
    const binary = Buffer.from(`#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'hc ${HC_PREBUILT_VERSION}'; fi\nexit 0\n`);
    const archive = archiveWith(binary);
    const target = targetFor(archive, binary);
    io.download = vi.fn(async () => archive);
    const licensePath = join(root, 'botmux', 'bin', 'herdr-core.LICENSE');
    const noticesPath = join(root, 'botmux', 'bin', 'herdr-core.THIRD-PARTY-NOTICES');
    const blocked = failurePoint === 'LICENSE' ? licensePath
      : failurePoint === 'THIRD-PARTY-NOTICES' ? noticesPath : managedHcManifestPath(env);
    mkdirSync(blocked, { recursive: true });
    try {
      await expect(installManagedHc({ env, target, io })).resolves.toMatchObject({ ok: false });
      expect(readFileSync(managedHcBin(env))).toEqual(binary);
      expect(existsSync(managedHcManifestPath(env)) && statSync(managedHcManifestPath(env)).isFile()).toBe(false);

      rmSync(blocked, { recursive: true, force: true });
      const repaired = await installManagedHc({ env, target, io });
      expect(repaired).toEqual({ ok: true, bin: managedHcBin(env) });
      expect(readFileSync(licensePath, 'utf8')).toBe('Apache-2.0\n');
      expect(readFileSync(noticesPath, 'utf8')).toBe('fixture notices\n');
      expect(statSync(managedHcManifestPath(env)).isFile()).toBe(true);
      expect(inspectManagedHc(env, [target]).state).toBe('valid');
      await expect(installManagedHc({ env, target, io })).resolves.toEqual({
        ok: true, bin: managedHcBin(env), alreadyInstalled: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses a compatible pre-existing hc without claiming it or ignoring a conflicting manifest', async () => {
    const { root, env, target } = harness();
    const bin = managedHcBin(env);
    const script = "#!/bin/sh\necho 'hc 0.1.22'\n";
    const installHc = vi.fn(async () => ({ ok: false as const, reason: 'unexpected install' }));
    try {
      mkdirSync(join(root, 'botmux', 'bin'), { recursive: true });
      writeFileSync(bin, script, { mode: 0o755 });
      resetHcAvailabilityCache();
      expect(inspectManagedHc(env, [target]).state).toBe('foreign');
      await expect(prepareHc({ env, target, installHc })).resolves.toMatchObject({ ok: true, bin });
      expect(installHc).not.toHaveBeenCalled();
      expect(readFileSync(bin, 'utf8')).toBe(script);
      expect(existsSync(managedHcManifestPath(env))).toBe(false);
      writeFileSync(managedHcManifestPath(env), '{}');
      await expect(prepareHc({ env, target, allowDownload: false })).resolves.toMatchObject({ ok: false });
    } finally {
      resetHcAvailabilityCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('repairs a partial managed install through the production prepareHc entry', async () => {
    const { root, env, io } = harness();
    const binary = Buffer.from(`#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'hc ${HC_PREBUILT_VERSION}'; fi\nexit 0\n`);
    const archive = archiveWith(binary);
    const target = targetFor(archive, binary);
    io.download = vi.fn(async () => archive);
    const blocked = join(root, 'botmux', 'bin', 'herdr-core.LICENSE');
    mkdirSync(blocked, { recursive: true });
    try {
      expect((await installManagedHc({ env, target, io })).ok).toBe(false);
      rmSync(blocked, { recursive: true, force: true });
      resetHcAvailabilityCache();

      await expect(prepareHc({ env, target, allowDownload: false })).resolves.toMatchObject({ ok: false });
      const installHc = vi.fn((options: Parameters<typeof installManagedHc>[0]) =>
        installManagedHc({ ...options, io }));
      await expect(prepareHc({ env, target, installHc })).resolves.toMatchObject({ ok: true, version: `hc ${HC_PREBUILT_VERSION}` });
      expect(installHc).toHaveBeenCalledOnce();
      expect(statSync(blocked).isFile()).toBe(true);
      expect(statSync(managedHcManifestPath(env)).isFile()).toBe(true);
    } finally {
      resetHcAvailabilityCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets a concurrent installer finish behind a slow first download, then reuses the verified install', async () => {
    const { root, env, io } = harness();
    const binary = Buffer.from(`#!/bin/sh\necho 'hc ${HC_PREBUILT_VERSION}'\n`);
    const targetArchive = archiveWith(binary);
    const target = targetFor(targetArchive, binary);
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let release!: () => void;
    io.download = vi.fn(() => {
      markStarted();
      return new Promise<Buffer>(resolve => { release = () => resolve(targetArchive); });
    });
    try {
      const first = installManagedHc({ env, target, io });
      await started;
      const second = installManagedHc({ env, target, io });
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      await expect(Promise.all([first, second]).then(results => results.map(result => result.ok))).resolves.toEqual([true, true]);
      await expect(installManagedHc({ env, target, io })).resolves.toMatchObject({ ok: true, alreadyInstalled: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes an explicit platform and the current architecture through preparation without downloading', async () => {
    const { env, root } = harness();
    resetHcAvailabilityCache();
    const installHc = vi.fn(async () => ({ ok: false as const, reason: 'stop before network' }));
    try {
      await expect(prepareHc({
        env: { ...env, PATH: '' }, platform: 'darwin', arch: 'arm64', installHc,
      })).resolves.toMatchObject({ ok: false });
      expect(installHc).toHaveBeenCalledWith(expect.objectContaining({ platform: 'darwin', arch: 'arm64' }));
    } finally {
      resetHcAvailabilityCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('honours BOTMUX_HC_BIN and offline/fenced runs without attempting preparation', async () => {
    const { env, root } = harness();
    resetHcAvailabilityCache();
    const explicit = await prepareHc({ env: { ...env, BOTMUX_HC_BIN: join(root, 'missing-explicit') } });
    expect(explicit.ok).toBe(false);
    expect(hcDownloadsDisabled({ BOTMUX_HC_BIN: '/pinned/hc' })).toBe(true);
    expect(hcDownloadsDisabled({ BOTMUX_FENCED_RUN: '1' })).toBe(true);
    expect(hcDownloadsDisabled({ BOTMUX_HC_OFFLINE: '1' })).toBe(true);
    expect(hcDownloadsDisabled({ CI: 'true' })).toBe(true);
    expect(hcDownloadsDisabled({})).toBe(false);
    resetHcAvailabilityCache();
    rmSync(root, { recursive: true, force: true });
  });
});
