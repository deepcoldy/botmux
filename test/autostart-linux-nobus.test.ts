/**
 * Linux disable must be idempotent when no user systemd bus is reachable
 * (container / ssh-without-DBus). The Dashboard always invokes the CLI for an
 * explicit toggle; an already-disabled host with no unit files must succeed
 * instead of exiting 1.
 *
 * When unit files DO exist but the manager cannot be reached, disable must fail
 * closed AND stay failing across retries: deleting the files would make a second
 * call see "nothing installed" and report success while an in-memory timer may
 * still be active. The files are therefore preserved as durable evidence.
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
let exitSpy: ReturnType<typeof vi.spyOn>;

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

function unitDir(): string {
  return join(home, '.config', 'systemd', 'user');
}

function writeInstalledUnits(): string[] {
  const dir = unitDir();
  mkdirSync(dir, { recursive: true });
  const files = [
    join(dir, 'botmux.service'),
    join(dir, 'botmux-watchdog.service'),
    join(dir, 'botmux-watchdog.timer'),
  ];
  for (const f of files) writeFileSync(f, '[Unit]\n');
  return files;
}

describe('Linux disable without user systemd bus', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-nobus-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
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

  it('fails closed and preserves the unit files when the manager cannot be reached', () => {
    // File deletion is not proof an in-memory timer was unloaded; with files
    // present and every systemctl call failing, disable must report failure
    // (process.exit(1)) and must NOT remove the evidence.
    const files = writeInstalledUnits();

    disableAutostart(opts());

    expect(exitSpy).toHaveBeenCalledWith(1);
    for (const f of files) expect(existsSync(f), `expected ${f} to be preserved`).toBe(true);
  });

  it('keeps failing on a second consecutive disable instead of reporting success', () => {
    // Cross-retry invariant: the first failed call must not delete the files,
    // otherwise the second call would take the "nothing installed" no-op branch
    // and exit 0 while the resident timer is still active.
    const files = writeInstalledUnits();

    disableAutostart(opts());
    disableAutostart(opts());

    expect(exitSpy).toHaveBeenCalledTimes(2);
    expect(exitSpy).toHaveBeenNthCalledWith(1, 1);
    expect(exitSpy).toHaveBeenNthCalledWith(2, 1);
    for (const f of files) expect(existsSync(f), `expected ${f} to survive both calls`).toBe(true);
  });
});
