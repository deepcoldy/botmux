import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDmgRetryOptions,
  createDmgWithRetry,
  DMG_CREATE_MAX_ATTEMPTS,
  DMG_CREATE_RETRY_DELAY_MS,
  isDmgVolumeMountPoint,
  isOwnedHdiImage,
  isTransientHdiutilBusy,
  parseHdiutilInfoPlist,
} from '../../scripts/build-native-desktop.mjs';

type HdiResult = { status: number | null; stdout?: string; stderr?: string };

interface Harness {
  run: () => { ok: true; attempts: number };
  calls: string[][];
  sleeps: number[];
  cleanups: number[];
  logs: string[];
}

function setup(scripted: HdiResult[]): Harness {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const cleanups: number[] = [];
  const logs: string[] = [];
  const runHdiutilCreate = (args: string[]): HdiResult => {
    calls.push(args);
    // Reuse the last scripted result once the scripted sequence is exhausted.
    return scripted[Math.min(calls.length - 1, scripted.length - 1)];
  };
  const run = () =>
    createDmgWithRetry({
      dmgPath: '/tmp/Botmux-0.0.0-ci-mac-x64.dmg',
      stagingDir: '/tmp/botmux-dmg-staging',
      runHdiutilCreate,
      sleep: (ms) => sleeps.push(ms),
      cleanupBetweenRetries: () => cleanups.push(1),
      log: (message) => logs.push(message),
    });
  return { run, calls, sleeps, cleanups, logs };
}

const busyResult = (arch: 'arm64' | 'x64' = 'x64'): HdiResult => ({
  status: 1,
  stdout: `created: /tmp/Botmux-0.0.0-ci-mac-${arch}.dmg (partial)\n`,
  stderr: 'hdiutil: create failed - Resource busy\n',
});

const okResult: HdiResult = {
  status: 0,
  stdout: 'created: /tmp/Botmux-0.0.0-ci-mac-x64.dmg\n',
  stderr: '',
};

const nonBusyResult: HdiResult = {
  status: 1,
  stdout: '',
  stderr: 'hdiutil: create failed - Device not configured\n',
};

const expectedArgs = [
  'create', '-volname', 'Botmux', '-srcfolder', '/tmp/botmux-dmg-staging',
  '-ov', '-format', 'UDZO', '/tmp/Botmux-0.0.0-ci-mac-x64.dmg',
];

describe('isTransientHdiutilBusy', () => {
  it('matches the Resource busy contention signature case-insensitively', () => {
    expect(isTransientHdiutilBusy('hdiutil: create failed - Resource busy')).toBe(true);
    expect(isTransientHdiutilBusy('resource busy')).toBe(true);
    expect(isTransientHdiutilBusy('HDIUTIL: CREATE FAILED - RESOURCE BUSY')).toBe(true);
  });

  it('does not match unrelated hdiutil failures or empty output', () => {
    expect(isTransientHdiutilBusy('hdiutil: create failed - Device not configured')).toBe(false);
    expect(isTransientHdiutilBusy('hdiutil: create failed - Operation not permitted')).toBe(false);
    expect(isTransientHdiutilBusy('')).toBe(false);
    expect(isTransientHdiutilBusy(undefined)).toBe(false);
  });
});

describe('createDmgWithRetry', () => {
  it('succeeds on the first attempt with the exact hdiutil arguments and no retry side effects', () => {
    const h = setup([okResult]);
    expect(h.run()).toEqual({ ok: true, attempts: 1 });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toEqual(expectedArgs);
    expect(h.sleeps).toEqual([]);
    expect(h.cleanups).toEqual([]);
  });

  it('retries after one transient Resource busy, cleans up, backs off, and then succeeds', () => {
    const h = setup([busyResult('x64'), okResult]);
    expect(h.run()).toEqual({ ok: true, attempts: 2 });
    expect(h.calls).toHaveLength(2);
    expect(h.sleeps).toEqual([DMG_CREATE_RETRY_DELAY_MS[0]]);
    expect(h.cleanups).toHaveLength(1);
    // The retry must announce itself with the signature, attempt budget and delay
    // so the production logger wiring keeps the retry observable in CI logs.
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/Resource busy/);
    expect(h.logs[0]).toMatch(new RegExp(`attempt 1/${DMG_CREATE_MAX_ATTEMPTS}`));
    expect(h.logs[0]).toContain(String(DMG_CREATE_RETRY_DELAY_MS[0]));
  });

  it('exhausts all attempts on persistent Resource busy and throws with the busy cause', () => {
    const h = setup([busyResult('arm64')]);
    expect(() => h.run()).toThrow(/Resource busy/);
    expect(h.calls).toHaveLength(DMG_CREATE_MAX_ATTEMPTS);
    expect(h.sleeps).toEqual(DMG_CREATE_RETRY_DELAY_MS);
    // Cleanup runs before each retry, i.e. after attempts 1..max-1.
    expect(h.cleanups).toHaveLength(DMG_CREATE_MAX_ATTEMPTS - 1);
    // One announcement per retry (after attempts 1..max-1), each naming its attempt.
    expect(h.logs).toHaveLength(DMG_CREATE_MAX_ATTEMPTS - 1);
    expect(h.logs[0]).toMatch(new RegExp(`attempt 1/${DMG_CREATE_MAX_ATTEMPTS}`));
    expect(h.logs[1]).toMatch(new RegExp(`attempt 2/${DMG_CREATE_MAX_ATTEMPTS}`));
  });

  it('does not retry non-busy hdiutil errors and does not sleep or clean up', () => {
    const h = setup([nonBusyResult]);
    expect(() => h.run()).toThrow(/non-retryable|Device not configured/);
    expect(h.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.cleanups).toEqual([]);
  });

  it('fails immediately when the runner cannot spawn hdiutil (null status)', () => {
    const h = setup([{ status: null, stderr: 'spawn hdiutil ENOENT' }]);
    expect(() => h.run()).toThrow();
    expect(h.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.cleanups).toEqual([]);
  });

  it('honors a custom volume name and attempt budget', () => {
    const calls: string[][] = [];
    const sleeps: number[] = [];
    const run = () =>
      createDmgWithRetry({
        dmgPath: '/tmp/Custom.dmg',
        stagingDir: '/tmp/stage',
        volumeName: 'CustomVol',
        maxAttempts: 2,
        retryDelayMs: [10],
        runHdiutilCreate: (args) => {
          calls.push(args);
          return calls.length === 1 ? busyResult() : okResult;
        },
        sleep: (ms) => sleeps.push(ms),
        log: () => {},
      });
    expect(run()).toEqual({ ok: true, attempts: 2 });
    expect(calls[0][2]).toBe('CustomVol');
    expect(sleeps).toEqual([10]);
  });
});

describe('hdiutil info plist ownership parsing', () => {
  const plistFixture = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>images</key>
  <array>
    <dict>
      <key>image-path</key>
      <string>/tmp/build-4507/hdiutil-tmp/hdiutil.intermediate.dmg</string>
      <key>image-type</key>
      <string>UDIF read/write</string>
      <key>entities</key>
      <array>
        <dict>
          <key>dev-entry</key><string>/dev/disk7s1</string>
          <key>mount-point</key><string>/Volumes/Botmux 1</string>
        </dict>
      </array>
    </dict>
    <dict>
      <key>image-path</key>
      <string>/Users/runner/Downloads/Botmux-3.60.0-mac-arm64.dmg</string>
      <key>image-type</key>
      <string>UDIF read-only compressed (UDZO)</string>
      <key>entities</key>
      <array>
        <dict>
          <key>dev-entry</key><string>/dev/disk8s1</string>
          <key>mount-point</key><string>/Volumes/Botmux</string>
        </dict>
      </array>
    </dict>
    <dict>
      <key>image-path</key>
      <string>/Volumes/Installer/Installer.dmg</string>
      <key>entities</key>
      <array>
        <dict>
          <key>mount-point</key><string>/Volumes/Installer</string>
        </dict>
      </array>
    </dict>
  </array>
</dict>
</plist>`;

  it('associates each image path with the mount points in its record', () => {
    expect(parseHdiutilInfoPlist(plistFixture)).toEqual([
      { imagePath: '/tmp/build-4507/hdiutil-tmp/hdiutil.intermediate.dmg', mountPoints: ['/Volumes/Botmux 1'] },
      { imagePath: '/Users/runner/Downloads/Botmux-3.60.0-mac-arm64.dmg', mountPoints: ['/Volumes/Botmux'] },
      { imagePath: '/Volumes/Installer/Installer.dmg', mountPoints: ['/Volumes/Installer'] },
    ]);
  });

  it('returns no images for empty or non-plist output', () => {
    expect(parseHdiutilInfoPlist('')).toEqual([]);
    expect(parseHdiutilInfoPlist('hdiutil: info failed')).toEqual([]);
  });

  it('matches only images under an owned prefix at a path boundary', () => {
    const prefixes = ['/tmp/build-4507/hdiutil-tmp', '/tmp/build-4507/Botmux.dmg'];
    expect(isOwnedHdiImage('/tmp/build-4507/hdiutil-tmp/intermediate.dmg', prefixes)).toBe(true);
    expect(isOwnedHdiImage('/tmp/build-4507/Botmux.dmg', prefixes)).toBe(true);
    expect(isOwnedHdiImage('/tmp/build-4507/hdiutil-tmp2/evil.dmg', prefixes)).toBe(false);
    expect(isOwnedHdiImage('/tmp/build-4507-evil/x.dmg', prefixes)).toBe(false);
    expect(isOwnedHdiImage('/Users/runner/Downloads/Botmux.dmg', prefixes)).toBe(false);
  });

  it('recognizes exactly the requested volume mount and its macOS suffixed names', () => {
    expect(isDmgVolumeMountPoint('/Volumes/Botmux')).toBe(true);
    expect(isDmgVolumeMountPoint('/Volumes/Botmux 1')).toBe(true);
    expect(isDmgVolumeMountPoint('/Volumes/Botmux 12')).toBe(true);
    expect(isDmgVolumeMountPoint('/Volumes/Botmux/contents.dmg')).toBe(false);
    expect(isDmgVolumeMountPoint('/Volumes/BotmuxBackup')).toBe(false);
    expect(isDmgVolumeMountPoint('/Volumes/Other')).toBe(false);
    expect(isDmgVolumeMountPoint('/Volumes/CustomVol 2', 'CustomVol')).toBe(true);
    expect(isDmgVolumeMountPoint('/Volumes/Botmux 2', 'CustomVol')).toBe(false);
  });
});

// Injected-spawn harness for factory-level scenarios: no real hdiutil or sleep
// is ever executed, so the tests behave identically on Linux and macOS.
type FakeSpawnResult = { status: number | null; stdout: string; stderr: string };
type SpawnCall = { cmd: string; args: string[]; opts: Record<string, unknown> };

function plistWith(images: Array<{ imagePath: string; mounts: string[] }>): string {
  const imageXml = images
    .map(
      (img) => `
    <dict>
      <key>image-path</key><string>${img.imagePath}</string>
      <key>entities</key>
      <array>
        ${img.mounts.map((m) => `<dict><key>mount-point</key><string>${m}</string></dict>`).join('\n        ')}
      </array>
    </dict>`,
    )
    .join('\n    ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>images</key><array>${imageXml}</array></dict></plist>`;
}

function makeFakeSpawn(script: {
  info?: FakeSpawnResult;
  detachStatus?: number;
  createResults?: FakeSpawnResult[];
}) {
  const calls: SpawnCall[] = [];
  let createN = 0;
  const busy: FakeSpawnResult = { status: 1, stdout: '', stderr: 'hdiutil: create failed - Resource busy\n' };
  const ok: FakeSpawnResult = { status: 0, stdout: 'created: /tmp/probe/Botmux.dmg\n', stderr: '' };
  const spawnSyncImpl = (cmd: string, args: string[], opts: Record<string, unknown> = {}): FakeSpawnResult => {
    calls.push({ cmd, args, opts });
    if (cmd === 'sleep') return { status: 0, stdout: '', stderr: '' };
    if (cmd !== 'hdiutil') return { status: 0, stdout: '', stderr: '' };
    const sub = args[0];
    if (sub === 'info') return script.info ?? { status: 0, stdout: '', stderr: '' };
    if (sub === 'detach') return { status: script.detachStatus ?? 0, stdout: '', stderr: '' };
    if (sub === 'create') {
      const results = script.createResults ?? [busy];
      const result = results[Math.min(createN, results.length - 1)] ?? busy;
      createN += 1;
      return result;
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { spawnSyncImpl, calls, busy, ok };
}

describe('buildDmgRetryOptions ownership-scoped cleanup', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function setup(script: Parameters<typeof makeFakeSpawn>[0], volumeName?: string) {
    const root = mkdtempSync(join(tmpdir(), 'dmg-retry-r3-'));
    roots.push(root);
    const dmgPath = join(root, 'Botmux.dmg');
    const stagingDir = join(root, 'dmg-staging');
    writeFileSync(dmgPath, 'partial-dmg-bytes');
    const fake = makeFakeSpawn(script);
    const options = buildDmgRetryOptions({
      root,
      dmgPath,
      stagingDir,
      ...(volumeName ? { volumeName } : {}),
      spawnSyncImpl: fake.spawnSyncImpl as never,
    });
    return {
      root,
      dmgPath,
      tmpDir: join(root, 'hdiutil-tmp'),
      options,
      calls: fake.calls,
    };
  }

  it('never detaches a mount attributed to a concurrent/foreign build and passes the private TMPDIR to hdiutil', () => {
    // A mount whose backing image lives under another build's private temp
    // directory shares the volume name but is not ours to detach.
    const { options, calls, dmgPath, tmpDir } = setup({
      info: {
        status: 0,
        stdout: plistWith([{ imagePath: '/tmp/other-build/hdiutil-tmp/foreign.dmg', mounts: ['/Volumes/Botmux'] }]),
        stderr: '',
      },
      createResults: [busyResult(), okResult],
    });
    expect(createDmgWithRetry(options)).toEqual({ ok: true, attempts: 2 });
    expect(calls.filter((c) => c.args[0] === 'detach')).toHaveLength(0);
    // The target DMG owned by this job is still removed between attempts.
    expect(existsSync(dmgPath)).toBe(false);
    const createCall = calls.find((c) => c.args[0] === 'create');
    expect((createCall?.opts.env as { TMPDIR?: string } | undefined)?.TMPDIR).toBe(tmpDir);
  });

  it('fails closed when the hdiutil listing errors: no detach, but the owned DMG is removed', () => {
    // An unavailable device/image listing must not be treated as "no mounts".
    const { options, calls, dmgPath } = setup({
      info: { status: 1, stdout: '', stderr: 'hdiutil: info failed' },
    });
    options.cleanupBetweenRetries();
    expect(calls.filter((c) => c.args[0] === 'detach')).toHaveLength(0);
    expect(existsSync(dmgPath)).toBe(false);
  });

  it('does not detach a user-mounted same-name DMG whose image is outside this build temp dir', () => {
    const { options, calls } = setup({
      info: {
        status: 0,
        stdout: plistWith([{ imagePath: '/Users/someone/Downloads/Botmux-3.60.0.dmg', mounts: ['/Volumes/Botmux'] }]),
        stderr: '',
      },
    });
    options.cleanupBetweenRetries();
    expect(calls.filter((c) => c.args[0] === 'detach')).toHaveLength(0);
  });

  it('retries a failed detach of an owned mount on the next attempt', () => {
    // A detach that fails leaves the mount attributed to this build by its
    // image path; the next cleanup selects and detaches it again.
    const root = mkdtempSync(join(tmpdir(), 'dmg-retry-r3-c-'));
    roots.push(root);
    const tmpDir = join(root, 'hdiutil-tmp');
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(' '));
    };
    try {
      const fake = makeFakeSpawn({
        info: {
          status: 0,
          stdout: plistWith([{ imagePath: join(tmpDir, 'intermediate.dmg'), mounts: ['/Volumes/Botmux'] }]),
          stderr: '',
        },
        detachStatus: 1,
        createResults: [busyResult('arm64')],
      });
      const options = buildDmgRetryOptions({
        root,
        dmgPath: join(root, 'Botmux.dmg'),
        stagingDir: join(root, 'dmg-staging'),
        spawnSyncImpl: fake.spawnSyncImpl as never,
      });
      expect(() => createDmgWithRetry(options)).toThrow(/Resource busy/);
      const detaches = fake.calls.filter((c) => c.args[0] === 'detach');
      expect(detaches).toHaveLength(DMG_CREATE_MAX_ATTEMPTS - 1);
      const expectedDetachArgs = Array.from(
        { length: DMG_CREATE_MAX_ATTEMPTS - 1 },
        () => 'detach /Volumes/Botmux -force',
      );
      expect(detaches.map((c) => c.args.join(' '))).toEqual(expectedDetachArgs);
      expect(logs.some((line) => line.includes('detach /Volumes/Botmux failed'))).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });

  it('detaches only the mount attributed to this build, including the macOS suffixed name', () => {
    const root = mkdtempSync(join(tmpdir(), 'dmg-retry-r3-'));
    roots.push(root);
    const dmgPath = join(root, 'Botmux.dmg');
    writeFileSync(dmgPath, 'partial');
    const tmpDir = join(root, 'hdiutil-tmp');
    const fake = makeFakeSpawn({
      info: {
        status: 0,
        stdout: plistWith([
          { imagePath: join(tmpDir, 'intermediate.dmg'), mounts: ['/Volumes/Botmux 1'] },
          { imagePath: '/Users/runner/Downloads/Botmux-3.60.dmg', mounts: ['/Volumes/Botmux'] },
        ]),
        stderr: '',
      },
    });
    const options = buildDmgRetryOptions({
      root,
      dmgPath,
      stagingDir: join(root, 'dmg-staging'),
      spawnSyncImpl: fake.spawnSyncImpl as never,
    });
    options.cleanupBetweenRetries();
    expect(fake.calls.filter((c) => c.args[0] === 'detach').map((c) => c.args.join(' '))).toEqual([
      'detach /Volumes/Botmux 1 -force',
    ]);
    expect(existsSync(dmgPath)).toBe(false);
  });

  it('applies the volume-family filter with a custom volume name', () => {
    const root = mkdtempSync(join(tmpdir(), 'dmg-retry-r3-'));
    roots.push(root);
    const tmpDir = join(root, 'hdiutil-tmp');
    const fake = makeFakeSpawn({
      info: {
        status: 0,
        stdout: plistWith([{ imagePath: join(tmpDir, 'intermediate.dmg'), mounts: ['/Volumes/CustomVol 1'] }]),
        stderr: '',
      },
    });
    const options = buildDmgRetryOptions({
      root,
      dmgPath: join(root, 'Custom.dmg'),
      stagingDir: join(root, 'dmg-staging'),
      volumeName: 'CustomVol',
      spawnSyncImpl: fake.spawnSyncImpl as never,
    });
    options.cleanupBetweenRetries();
    expect(fake.calls.filter((c) => c.args[0] === 'detach').map((c) => c.args.join(' '))).toEqual([
      'detach /Volumes/CustomVol 1 -force',
    ]);
  });
});

describe('buildDmgRetryOptions logger wiring', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('wires the retry logger to console.log so retries are observable in CI', () => {
    const root = mkdtempSync(join(tmpdir(), 'dmg-retry-r3-log-'));
    roots.push(root);
    const options = buildDmgRetryOptions({
      root,
      dmgPath: join(root, 'Botmux.dmg'),
      stagingDir: join(root, 'dmg-staging'),
    });
    const originalLog = console.log;
    const seen: unknown[][] = [];
    console.log = (...args: unknown[]) => {
      seen.push(args);
    };
    try {
      options.log('⚠ hdiutil DMG create hit transient "Resource busy" (attempt 1/3)');
    } finally {
      console.log = originalLog;
    }
    // A mutation that wires the production logger to a noop must make this red.
    expect(seen).toEqual([['⚠ hdiutil DMG create hit transient "Resource busy" (attempt 1/3)']]);
  });
});
