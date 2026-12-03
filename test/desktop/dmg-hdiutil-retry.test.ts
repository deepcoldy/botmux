import { describe, expect, it } from 'vitest';
import {
  buildDmgRetryOptions,
  createDmgWithRetry,
  detachAttemptOwnedMounts,
  DMG_CREATE_MAX_ATTEMPTS,
  DMG_CREATE_RETRY_DELAY_MS,
  isDmgVolumeMountPoint,
  isTransientHdiutilBusy,
  parseHdiutilInfoMountPoints,
  selectAttemptOwnedMounts,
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

describe('hdiutil mount ownership boundary', () => {
  // Realistic columnar `hdiutil info` output: disk entities carry the mount
  // point as the last column; image metadata lines carry image paths (which may
  // themselves live under /Volumes and must not be treated as mount points).
  const hdiutilInfoFixture = [
    'framework       : 670.100.1',
    '/dev/disk4              GUID_partition_scheme                        *123.4 MB',
    '/dev/disk4s1            Apple_HFS                       /Volumes/Botmux',
    '/dev/disk5              GUID_partition_scheme',
    '/dev/disk5s1            Apple_HFS                       /Volumes/Botmux 1',
    '/dev/disk6s1            Apple_HFS                       /Volumes/Installer',
    '================================================================================',
    'image-path      : /Users/runner/work/botmux/botmux/dist/native-desktop/Botmux-0.0.0-ci.dmg',
    'image-type      : UDIF compressed (UDZO)',
    'image-path      : /Volumes/Installer/old-build.dmg',
  ].join('\n');

  it('parses /Volumes candidates from hdiutil info without the line prefix', () => {
    expect(parseHdiutilInfoMountPoints(hdiutilInfoFixture)).toEqual([
      '/Volumes/Botmux',
      '/Volumes/Botmux 1',
      '/Volumes/Installer',
      '/Volumes/Installer/old-build.dmg',
    ]);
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

  it('does not detach a same-name mount that predates the attempt (foreign/user mount)', () => {
    // P2 regression (review 6176741951): the user already has a Botmux
    // installer mounted at the base path; this attempt's temporary image is
    // mounted at "/Volumes/Botmux 1". The pre-existing base mount is not ours.
    const detached: string[] = [];
    const owned = detachAttemptOwnedMounts({
      beforeMountPoints: ['/Volumes/Botmux'],
      afterMountPoints: ['/Volumes/Botmux', '/Volumes/Botmux 1'],
      detach: (mountPoint) => detached.push(mountPoint),
    });
    expect(owned).toEqual(['/Volumes/Botmux 1']);
    expect(detached).toEqual(['/Volumes/Botmux 1']);
  });

  it('detaches the base-name mount on a fresh runner where nothing predates the attempt', () => {
    const detached: string[] = [];
    const owned = detachAttemptOwnedMounts({
      beforeMountPoints: [],
      afterMountPoints: ['/Volumes/Botmux'],
      detach: (mountPoint) => detached.push(mountPoint),
    });
    expect(owned).toEqual(['/Volumes/Botmux']);
    expect(detached).toEqual(['/Volumes/Botmux']);
  });

  it('never selects mounts of unrelated volumes even when they are newly appeared', () => {
    const detached: string[] = [];
    const owned = selectAttemptOwnedMounts([], ['/Volumes/Installer', '/Volumes/Other 2']);
    expect(owned).toEqual([]);
    detachAttemptOwnedMounts({
      beforeMountPoints: [],
      afterMountPoints: ['/Volumes/Installer', '/Volumes/Other 2'],
      detach: (mountPoint) => detached.push(mountPoint),
    });
    expect(detached).toEqual([]);
  });

  it('scopes the snapshot diff to the custom volume name', () => {
    expect(
      selectAttemptOwnedMounts(
        ['/Volumes/CustomVol'],
        ['/Volumes/CustomVol', '/Volumes/CustomVol 1'],
        'CustomVol',
      ),
    ).toEqual(['/Volumes/CustomVol 1']);
  });
});

describe('buildDmgRetryOptions production wiring', () => {
  it('wires the retry logger to console.log so retries are observable in CI', () => {
    const options = buildDmgRetryOptions({
      root: '/tmp',
      dmgPath: '/tmp/Botmux-0.0.0.dmg',
      stagingDir: '/tmp/botmux-dmg-staging',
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
    // Kimi non-blocking #1: replacing the production log with a noop must make
    // this assertion go red (the wiring is now behavior-covered).
    expect(seen).toEqual([['⚠ hdiutil DMG create hit transient "Resource busy" (attempt 1/3)']]);
  });

  it('returns real spawn-backed seams and does not throw when hdiutil is absent (Linux hosts)', () => {
    const options = buildDmgRetryOptions({
      root: '/tmp',
      dmgPath: '/tmp/Botmux-0.0.0.dmg',
      stagingDir: '/tmp/botmux-dmg-staging',
    });
    expect(typeof options.runHdiutilCreate).toBe('function');
    // The unit/bun legs run on Linux where hdiutil does not exist; the wrapper
    // must surface a null status (spawn failure) instead of throwing. On macOS
    // CI the same wrapper invokes the real hdiutil.
    const result = options.runHdiutilCreate(['create', '-volname', 'Botmux']);
    expect(result.status).toBeNull();
  });
});
