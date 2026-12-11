/**
 * Linux disable must be idempotent when no user systemd bus is reachable
 * (container / ssh-without-DBus). The Dashboard always invokes the CLI for an
 * explicit toggle; an already-disabled host with no unit files must succeed
 * instead of exiting 1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every systemctl call fails: no user manager is reachable.
vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 1, stdout: '', stderr: 'Failed to connect to bus' })),
}));

import { disableAutostart } from '../src/autostart.js';

let home: string;
const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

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

describe('Linux disable without user systemd bus', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-nobus-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    exitSpy.mockClear();
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('succeeds as a no-op when no unit files exist', () => {
    expect(() => disableAutostart(opts())).not.toThrow();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('removes leftover unit files and still succeeds', () => {
    const unitDir = join(home, '.config', 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    const unit = join(unitDir, 'botmux.service');
    const timer = join(unitDir, 'botmux-watchdog.timer');
    writeFileSync(unit, '[Unit]\n');
    writeFileSync(timer, '[Unit]\n');

    disableAutostart(opts());

    expect(existsSync(unit)).toBe(false);
    expect(existsSync(timer)).toBe(false);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
