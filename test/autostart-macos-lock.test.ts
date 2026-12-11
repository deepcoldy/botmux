/**
 * Cross-process serialization for the macOS autostart enable/disable/refresh
 * state machine (#5064 review P2-3).
 *
 * The stale-snapshot race is inherently cross-process: a `botmux autostart
 * disable` can land inside the read-modify-write of a `start`/`restart`
 * `refreshAutostart`. Both must take the same `autostart.lock` so the two
 * sequences are atomic relative to each other. These tests spawn a REAL second
 * process that holds that lock (signalled via a ready file) and assert the
 * in-process operation waits for it rather than racing ahead.
 *
 * No `node:child_process` mock here: the holder is a real process and the
 * parent's launchctl calls are allowed to fail on non-macOS CI (launchctl is
 * absent on Linux); only the lock timing/ordering is asserted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { disableAutostart, refreshAutostart } from '../src/autostart.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

let home: string;
let fakeLaunchctlLog: string;

function opts() {
  return {
    pkgRoot: join(home, 'pkg'),
    configDir: join(home, '.botmux'),
    logDir: join(home, '.botmux', 'logs'),
    standalone: true,
    execPath: '/opt/botmux',
    environmentPath: '/usr/bin',
  };
}
function agentsDir() {
  return join(home, 'Library', 'LaunchAgents');
}
function readyPath() {
  return join(home, '.botmux', 'lock-ready');
}

function waitForReady(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (existsSync(readyPath())) return resolve();
      if (Date.now() > deadline) return reject(new Error('lock holder never became ready'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

// Spawn a real child that acquires `<configDir>/autostart.lock`, writes a ready
// marker while holding it, then keeps the lock for holdMs before releasing.
function holdLockInChild(holdMs: number): Promise<{ code: number | null; stderr: string }> {
  const lockDir = join(home, '.botmux');
  const ready = readyPath();
  const source = `
    import { withFileLockSync } from './src/utils/file-lock.js';
    import { mkdirSync, writeFileSync } from 'node:fs';
    const dir = ${JSON.stringify(lockDir)};
    const ready = ${JSON.stringify(ready)};
    mkdirSync(dir, { recursive: true });
    withFileLockSync(dir + '/autostart', () => {
      writeFileSync(ready, 'held');
      const end = Date.now() + ${holdMs};
      while (Date.now() < end) {}
    });
  `;
  const child = spawnTsEvalWithRepoImports(source, { cwd: process.cwd(), env: { ...process.env } });
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => { stderr += String(d); });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })));
}

describe('macOS autostart lock serializes across processes', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mac-lock-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Isolate launchctl: a temp PATH-first fake NEVER talks to the host launchd
    // GUI domain (critical on real macOS, where the real command would
    // bootout/bootstrap the user's actual com.botmux.* agents). `print`
    // reports absent (exit 3); mutating commands succeed.
    const fakeBin = join(home, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    fakeLaunchctlLog = join(home, 'launchctl-calls.log');
    const fake = join(fakeBin, 'launchctl');
    writeFileSync(fake, `#!/bin/sh
echo "$@" >> "${fakeLaunchctlLog}"
case "$1" in
  print) echo 'Could not find service "com.botmux" in domain for user gui: 0' >&2; exit 3 ;;
  *) exit 0 ;;
esac
`);
    chmodSync(fake, 0o755);
    vi.stubEnv('PATH', `${fakeBin}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('FAKE_LAUNCHCTL_LOG', fakeLaunchctlLog);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function launchctlCallLog(): string {
    return existsSync(fakeLaunchctlLog) ? readFileSync(fakeLaunchctlLog, 'utf8') : '';
  }

  it('refresh waits for a lock held by another process instead of racing', async () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(join(agentsDir(), 'com.botmux.daemon.plist'), '<plist/>');
    writeFileSync(join(agentsDir(), 'com.botmux.watchdog.plist'), '<plist/>');

    const holder = holdLockInChild(1400);
    await waitForReady();
    // withFileLockSync appends '.lock'; the wrapper targets 'autostart', so the
    // real lock file must be autostart.lock (not autostart.lock.lock).
    expect(existsSync(join(home, '.botmux', 'autostart.lock'))).toBe(true);

    const start = Date.now();
    expect(() => refreshAutostart(opts())).not.toThrow();
    const elapsed = Date.now() - start;

    const { code, stderr } = await holder;
    expect(code, stderr).toBe(0);
    // The parent could not finish before the live holder released the lock.
    expect(elapsed).toBeGreaterThanOrEqual(800);
  }, 30_000);

  it('disable waits for the same lock and only then removes the plists', async () => {
    mkdirSync(agentsDir(), { recursive: true });
    const watchdogPlist = join(agentsDir(), 'com.botmux.watchdog.plist');
    const daemonPlist = join(agentsDir(), 'com.botmux.daemon.plist');
    writeFileSync(daemonPlist, '<plist/>');
    writeFileSync(watchdogPlist, '<plist/>');

    const holder = holdLockInChild(1400);
    await waitForReady();

    const start = Date.now();
    expect(() => disableAutostart(opts())).not.toThrow();
    const elapsed = Date.now() - start;

    const { code, stderr } = await holder;
    expect(code, stderr).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(existsSync(watchdogPlist)).toBe(false);
    expect(existsSync(daemonPlist)).toBe(false);
    // Guardrail: every launchctl invocation was intercepted by the PATH-first
    // fake and addressed the temp GUI domain label, never the host's launchd.
    const log = launchctlCallLog();
    expect(log).toContain(`gui/${userInfo().uid}/com.botmux.watchdog`);
    expect(log).toContain('bootout');
  }, 30_000);

  it('refresh skips promptly (bounded wait) instead of blocking on a held lock', async () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(join(agentsDir(), 'com.botmux.daemon.plist'), '<plist/>');

    // Holder keeps the lock well beyond refresh's short bound.
    const holder = holdLockInChild(3200);
    await waitForReady();

    const start = Date.now();
    const changed = refreshAutostart(opts());
    const elapsed = Date.now() - start;

    const { code, stderr } = await holder;
    expect(code, stderr).toBe(0);
    // Timeout → skip this pass (false), without waiting for the full hold.
    expect(changed).toBe(false);
    expect(elapsed).toBeLessThan(4000);
  }, 30_000);
});
