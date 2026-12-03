import { describe, expect, it } from 'vitest';
import {
  createDmgWithRetry,
  DMG_CREATE_MAX_ATTEMPTS,
  DMG_CREATE_RETRY_DELAY_MS,
  isTransientHdiutilBusy,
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
    expect(h.logs[0]).toMatch(/attempt 1\/3/);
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
    expect(h.logs[0]).toMatch(/attempt 1\/3/);
    expect(h.logs[1]).toMatch(/attempt 2\/3/);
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
