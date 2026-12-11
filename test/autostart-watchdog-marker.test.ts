/**
 * End-to-end semantics of the exact command the macOS watchdog LaunchAgent
 * runs (`botmux __watchdog`), focused on the stop-intent marker that keeps an
 * intentional `botmux stop` from being resurrected by the new periodic tick
 * (#5059). The plist wiring is asserted in autostart-macos-watchdog.test.ts;
 * this file proves the command itself honors `watchdog-stopped` in a real CLI
 * process against a disposable HOME.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { watchdogStopRequested } from '../src/autostart.js';

// Env pointers that bypass HOME-derived resolution and could reach a live
// fleet; the unit/bun fences already delete these, but scrub them for the
// spawned child too so the test is safe when run standalone.
const EXACT_PATH_OVERRIDES = [
  'BOTS_CONFIG',
  'PM2_HOME',
  'PLUGIN_PM2_HOME',
  'BOTMUX_USAGE_DIR',
  'BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH',
  'BOTMUX_CORE_STATE_DIR',
  'BOTMUX_GLOBAL_CONFIG_FILE',
  'BOTMUX_DATA_DIR',
];

describe('__watchdog stop-intent marker', () => {
  let home: string;

  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('exits quietly and starts nothing when watchdog-stopped is present', () => {
    home = mkdtempSync(join(tmpdir(), 'botmux-wd-marker-'));
    const configDir = join(home, '.botmux');
    mkdirSync(configDir, { recursive: true });
    // `hasConfig()` must be true or cmdStart exits 1 before the marker check;
    // an empty bots registry is a valid configured host.
    writeFileSync(join(configDir, 'bots.json'), '[]');
    const marker = join(configDir, 'watchdog-stopped');
    writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });

    // Positive control: the gate's own predicate sees the seeded marker at the
    // exact HOME-derived path the CLI process reads.
    expect(watchdogStopRequested(configDir)).toBe(true);

    const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of EXACT_PATH_OVERRIDES) delete childEnv[key];

    const result = spawnSyncTsScript('src/cli.ts', ['__watchdog'], {
      cwd: process.cwd(),
      env: childEnv,
      encoding: 'utf8',
      timeout: 120_000,
    }) as SpawnSyncReturns<string>;

    // The periodic entry must never fail loudly (a non-zero exit could drive a
    // launchd restart loop); the marker makes it a quiet no-op.
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('');
    // No fleet state / mutation lock may be created: the tick returned before
    // the liveness/start path.
    expect(existsSync(join(configDir, 'fleet-state.json'))).toBe(false);
    const lockFiles = readdirSync(configDir).filter((name) => name.endsWith('.lock'));
    expect(lockFiles).toEqual([]);
    // The marker is consumed only by an explicit start, not by a watchdog tick.
    expect(existsSync(marker)).toBe(true);
  }, 150_000);

  it('exits quietly and starts nothing when the mac disable marker is present', () => {
    home = mkdtempSync(join(tmpdir(), 'botmux-wd-disable-'));
    const configDir = join(home, '.botmux');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'bots.json'), '[]');
    const marker = join(configDir, 'watchdog-disabled');
    writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });

    const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of EXACT_PATH_OVERRIDES) delete childEnv[key];

    const result = spawnSyncTsScript('src/cli.ts', ['__watchdog'], {
      cwd: process.cwd(),
      env: childEnv,
      encoding: 'utf8',
      timeout: 120_000,
    }) as SpawnSyncReturns<string>;

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('');
    expect(existsSync(join(configDir, 'fleet-state.json'))).toBe(false);
    const lockFiles = readdirSync(configDir).filter((name) => name.endsWith('.lock'));
    expect(lockFiles).toEqual([]);
    expect(existsSync(marker)).toBe(true);
  }, 150_000);
});
