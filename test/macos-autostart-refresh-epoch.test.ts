/**
 * macOS autostart refresh generation/epoch ordering (#5070).
 *
 * `autostart.lock` serializes access across processes, but mutual exclusion
 * alone does not stop an older in-flight restart from overwriting both
 * `com.botmux.daemon.plist` and `com.botmux.watchdog.plist` AFTER a newer
 * upgrade/restart has already refreshed them.
 *
 * Every test here uses the real filesystem, real `autostart.lock`, real plist
 * files, real executable/entry files on disk, and a PATH-first fake `launchctl`
 * (so host launchd is never touched on macOS and the suite runs identically on
 * Linux and macOS under both Vitest and Bun).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  AUTOSTART_LAUNCH_TARGET_FILE,
  autostartLaunchTargetPath,
  enableAutostart,
  readAutostartLaunchTarget,
  readAutostartLaunchTargetEpoch,
  refreshAutostart,
  type AutostartOpts,
} from '../src/autostart.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

let home: string;
let fakeBin: string;

function configDir(): string {
  return join(home, '.botmux');
}

function logDir(): string {
  return join(home, '.botmux', 'logs');
}

function agentsDir(): string {
  return join(home, 'Library', 'LaunchAgents');
}

function daemonPlist(): string {
  return join(agentsDir(), 'com.botmux.daemon.plist');
}

function watchdogPlist(): string {
  return join(agentsDir(), 'com.botmux.watchdog.plist');
}

function createFakeBinary(name: string): string {
  const dir = join(home, 'installs', name);
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, 'botmux');
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return binPath;
}

function createFakeNodeInstall(name: string, version: string): { execPath: string; pkgRoot: string; entryPath: string } {
  const root = join(home, 'node-installs', name);
  const binDir = join(root, 'bin');
  const pkgRoot = join(root, 'pkg');
  const distDir = join(pkgRoot, 'dist');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });
  const execPath = join(binDir, 'node');
  const entryPath = join(distDir, 'cli.js');
  writeFileSync(execPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(entryPath, 'console.log("ok");\n');
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'botmux', version }) + '\n');
  return { execPath, pkgRoot, entryPath };
}

function extractProgramArguments(plistXml: string): string[] {
  const arrayMatch = plistXml.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!arrayMatch) return [];
  return [...arrayMatch[1]!.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
}

function seedExistingPlists(): void {
  mkdirSync(agentsDir(), { recursive: true });
  writeFileSync(daemonPlist(), '<plist/>');
  writeFileSync(watchdogPlist(), '<plist/>');
}

function baseOpts(over: Partial<AutostartOpts> = {}): AutostartOpts {
  return {
    pkgRoot: join(home, 'pkg'),
    configDir: configDir(),
    logDir: logDir(),
    standalone: true,
    environmentPath: '/usr/local/bin:/usr/bin:/bin',
    loginShellPath: '/usr/local/bin:/usr/bin:/bin',
    ...over,
  };
}

describe('macOS autostart refresh generation/epoch ordering (#5070)', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mac-epoch-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Isolate launchctl via a stateful PATH-first stub backed by a temp file
    // so bootstrap/bootout/print behave like real launchd without ever touching
    // the host GUI domain.
    fakeBin = join(home, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    const fakeLaunchctl = join(fakeBin, 'launchctl');
    const launchdStateFile = join(home, 'launchctl-loaded.txt');
    writeFileSync(
      fakeLaunchctl,
      `#!/bin/sh
STATE="${launchdStateFile}"
touch "$STATE"
cmd="$1"
case "$cmd" in
  print)
    label="\${2##*/}"
    if grep -Fxq "$label" "$STATE"; then
      echo "service = $label"
      exit 0
    fi
    echo "Could not find service \\"$label\\" in domain for user gui: 0" >&2
    exit 3
    ;;
  bootstrap)
    plist="$3"
    label="$(basename "$plist" .plist)"
    grep -Fxq "$label" "$STATE" || echo "$label" >> "$STATE"
    exit 0
    ;;
  bootout)
    label="\${2##*/}"
    grep -Fxv "$label" "$STATE" > "$STATE.tmp" || true
    mv "$STATE.tmp" "$STATE"
    exit 0
    ;;
  load)
    plist="$3"
    label="$(basename "$plist" .plist)"
    grep -Fxq "$label" "$STATE" || echo "$label" >> "$STATE"
    exit 0
    ;;
  unload)
    plist="$3"
    label="$(basename "$plist" .plist)"
    grep -Fxv "$label" "$STATE" > "$STATE.tmp" || true
    mv "$STATE.tmp" "$STATE"
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`,
    );
    chmodSync(fakeLaunchctl, 0o755);
    vi.stubEnv('PATH', `${fakeBin}${delimiter}${process.env.PATH ?? ''}`);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('newer -> older refreshAutostart keeps newer ProgramArguments in both plists', () => {
    seedExistingPlists();
    const newBin = createFakeBinary('opt-new-botmux');
    const oldBin = createFakeBinary('opt-old-botmux');

    const firstChanged = refreshAutostart(baseOpts({
      execPath: newBin,
      pkgRoot: join(home, 'installs', 'opt-new-botmux'),
      version: '3.67.0',
    }));
    expect(firstChanged).toBe(true);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([newBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([newBin, '__watchdog']);

    const statePath = autostartLaunchTargetPath(configDir());
    expect(existsSync(statePath)).toBe(true);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      schemaVersion: 1,
      epoch: 1,
      version: '3.67.0',
      program: [newBin],
      execPath: newBin,
      entryPath: newBin,
      standalone: true,
    });

    // Delayed older restart arrives afterwards: must NOT regress either plist.
    const secondChanged = refreshAutostart(baseOpts({
      execPath: oldBin,
      pkgRoot: join(home, 'installs', 'opt-old-botmux'),
      version: '3.66.0',
    }));
    expect(secondChanged).toBe(false);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([newBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([newBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.67.0',
      execPath: newBin,
    });
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('older-version'))).toBe(true);
  });

  it('infers semver from Node package.json and blocks newer -> older regression (including prereleases)', () => {
    seedExistingPlists();
    const stableInstall = createFakeNodeInstall('v3-67-0', '3.67.0');
    const canaryInstall = createFakeNodeInstall('v3-67-0-canary', '3.67.0-canary.2');
    const olderInstall = createFakeNodeInstall('v3-66-0', '3.66.0');

    // No explicit `version` option: inferred automatically from <pkgRoot>/package.json.
    expect(refreshAutostart(baseOpts({
      standalone: false,
      execPath: stableInstall.execPath,
      pkgRoot: stableInstall.pkgRoot,
    }))).toBe(true);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([
      stableInstall.execPath,
      stableInstall.entryPath,
      'start',
    ]);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([
      stableInstall.execPath,
      stableInstall.entryPath,
      '__watchdog',
    ]);

    // Pre-release of same core version ranks below stable release -> blocked.
    expect(refreshAutostart(baseOpts({
      standalone: false,
      execPath: canaryInstall.execPath,
      pkgRoot: canaryInstall.pkgRoot,
    }))).toBe(false);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([
      stableInstall.execPath,
      stableInstall.entryPath,
      'start',
    ]);

    // Strictly older minor version -> blocked.
    expect(refreshAutostart(baseOpts({
      standalone: false,
      execPath: olderInstall.execPath,
      pkgRoot: olderInstall.pkgRoot,
    }))).toBe(false);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([
      stableInstall.execPath,
      stableInstall.entryPath,
      '__watchdog',
    ]);
  });

  it('same-version overlap: pre-captured older claimEpoch cannot overwrite newer refresh', () => {
    seedExistingPlists();
    const binA = createFakeBinary('same-ver-a');
    const binB = createFakeBinary('same-ver-b');

    // Both overlapping processes capture the baseline epoch before doing restart work.
    const capturedEpochA = readAutostartLaunchTargetEpoch(configDir());
    const capturedEpochB = readAutostartLaunchTargetEpoch(configDir());
    expect(capturedEpochA).toBe(0);
    expect(capturedEpochB).toBe(0);

    // Process B refreshes first -> advances epoch from 0 -> 1.
    expect(refreshAutostart(baseOpts({
      execPath: binB,
      pkgRoot: join(home, 'installs', 'same-ver-b'),
      version: '3.67.0',
      claimEpoch: capturedEpochB,
    }))).toBe(true);
    expect(readAutostartLaunchTargetEpoch(configDir())).toBe(1);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([binB, 'start']);

    // Process A arrives later with its pre-captured older epoch (0 < 1) -> blocked.
    expect(refreshAutostart(baseOpts({
      execPath: binA,
      pkgRoot: join(home, 'installs', 'same-ver-a'),
      version: '3.67.0',
      claimEpoch: capturedEpochA,
    }))).toBe(false);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([binB, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([binB, '__watchdog']);
    expect(readAutostartLaunchTargetEpoch(configDir())).toBe(1);
  });

  it('unversioned / dev builds (0.0.0): explicit lower claimEpoch cannot clobber higher epoch', () => {
    seedExistingPlists();
    const newDevBin = createFakeBinary('dev-new');
    const oldDevBin = createFakeBinary('dev-old');

    expect(refreshAutostart(baseOpts({
      execPath: newDevBin,
      pkgRoot: join(home, 'installs', 'dev-new'),
      version: '0.0.0',
      claimEpoch: 5,
    }))).toBe(true);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 5,
      execPath: newDevBin,
    });
    expect(readAutostartLaunchTarget(configDir())?.version).toBeUndefined();

    expect(refreshAutostart(baseOpts({
      execPath: oldDevBin,
      pkgRoot: join(home, 'installs', 'dev-old'),
      version: '0.0.0',
      claimEpoch: 4,
    }))).toBe(false);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([newDevBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([newDevBin, '__watchdog']);
    expect(readAutostartLaunchTargetEpoch(configDir())).toBe(5);
  });

  it('rollback: when recorded newer binary is deleted from disk, valid older install takes over and bumps epoch', () => {
    seedExistingPlists();
    const newBin = createFakeBinary('rollback-new');
    const oldBin = createFakeBinary('rollback-old');

    expect(refreshAutostart(baseOpts({
      execPath: newBin,
      pkgRoot: join(home, 'installs', 'rollback-new'),
      version: '3.67.0',
    }))).toBe(true);
    expect(readAutostartLaunchTargetEpoch(configDir())).toBe(1);

    // User uninstalls the newer version before running the rolled-back binary.
    unlinkSync(newBin);
    expect(existsSync(newBin)).toBe(false);

    expect(refreshAutostart(baseOpts({
      execPath: oldBin,
      pkgRoot: join(home, 'installs', 'rollback-old'),
      version: '3.66.0',
    }))).toBe(true);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([oldBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([oldBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 2,
      version: '3.66.0',
      execPath: oldBin,
    });
  });

  it('Node rollback: deleting newer dist/cli.js allows valid older Node install to take over', () => {
    seedExistingPlists();
    const newer = createFakeNodeInstall('node-new', '3.67.0');
    const older = createFakeNodeInstall('node-old', '3.66.0');

    expect(refreshAutostart(baseOpts({
      standalone: false,
      execPath: newer.execPath,
      pkgRoot: newer.pkgRoot,
    }))).toBe(true);
    expect(readAutostartLaunchTargetEpoch(configDir())).toBe(1);

    // Node binary still exists, but the newer package's dist/cli.js was uninstalled.
    unlinkSync(newer.entryPath);

    expect(refreshAutostart(baseOpts({
      standalone: false,
      execPath: older.execPath,
      pkgRoot: older.pkgRoot,
    }))).toBe(true);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([
      older.execPath,
      older.entryPath,
      'start',
    ]);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 2,
      version: '3.66.0',
      entryPath: older.entryPath,
    });
  });

  it('epoch rollback for unversioned/dev builds: deleted recorded target lets a stale-claim caller take over', () => {
    seedExistingPlists();
    const newDevBin = createFakeBinary('epoch-rollback-new');
    const oldDevBin = createFakeBinary('epoch-rollback-old');

    // Dev builds carry no comparable version (0.0.0 normalizes away); the record
    // is therefore ordered by epoch alone.
    expect(refreshAutostart(baseOpts({
      execPath: newDevBin,
      pkgRoot: join(home, 'installs', 'epoch-rollback-new'),
      version: '0.0.0',
      claimEpoch: 0,
    }))).toBe(true);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({ epoch: 1, execPath: newDevBin });
    expect(readAutostartLaunchTarget(configDir())?.version).toBeUndefined();

    // The recorded newer dev install is removed (genuine uninstall/rollback).
    unlinkSync(newDevBin);

    // A late older dev process carries its pre-captured epoch 0 (< 1) but its
    // own target is valid on disk: it must be allowed to take over.
    expect(refreshAutostart(baseOpts({
      execPath: oldDevBin,
      pkgRoot: join(home, 'installs', 'epoch-rollback-old'),
      version: '0.0.0',
      claimEpoch: 0,
    }))).toBe(true);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([oldDevBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([oldDevBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({ epoch: 2, execPath: oldDevBin });
  });

  it('fails closed before touching plists when the authority record cannot be persisted', () => {
    seedExistingPlists();
    const newBin = createFakeBinary('fault-new');
    const oldBin = createFakeBinary('fault-old');

    // The record path itself is a directory: reads see "not a regular file" and
    // every atomic rename onto it fails with EISDIR. This models a persistent
    // record-write failure (immutable file / read-only config dir / wrong type).
    mkdirSync(configDir(), { recursive: true });
    mkdirSync(autostartLaunchTargetPath(configDir()));

    const newerChanged = refreshAutostart(baseOpts({
      execPath: newBin,
      pkgRoot: join(home, 'installs', 'fault-new'),
      version: '3.67.0',
    }));
    expect(newerChanged).toBe(false);
    expect(readFileSync(daemonPlist(), 'utf-8')).not.toContain(newBin);

    // A late older caller in the same broken state must also abort instead of
    // writing its older target over the plist.
    const olderChanged = refreshAutostart(baseOpts({
      execPath: oldBin,
      pkgRoot: join(home, 'installs', 'fault-old'),
      version: '3.66.0',
      claimEpoch: 1,
    }));
    expect(olderChanged).toBe(false);
    expect(readFileSync(daemonPlist(), 'utf-8')).not.toContain(oldBin);
  });

  it('explicit enable refuses to claim authority when its record cannot be persisted', () => {
    const newBin = createFakeBinary('enable-fault-new');
    mkdirSync(configDir(), { recursive: true });
    mkdirSync(autostartLaunchTargetPath(configDir()));

    expect(() => enableAutostart(baseOpts({
      execPath: newBin,
      pkgRoot: join(home, 'installs', 'enable-fault-new'),
      version: '3.67.0',
    }))).toThrow();
    // The plist must not be written ahead of the authority record.
    expect(existsSync(daemonPlist())).toBe(false);
  });

  it('normal upgrade (older -> newer) advances both plists and increments epoch even with pre-captured claimEpoch', () => {
    seedExistingPlists();
    const oldBin = createFakeBinary('upgrade-old');
    const newBin = createFakeBinary('upgrade-new');

    // Both start on a legacy install with epoch 0; older happens to refresh first.
    const newerCapturedEpoch = readAutostartLaunchTargetEpoch(configDir());
    expect(newerCapturedEpoch).toBe(0);

    expect(refreshAutostart(baseOpts({
      execPath: oldBin,
      pkgRoot: join(home, 'installs', 'upgrade-old'),
      version: '3.66.0',
      claimEpoch: 0,
    }))).toBe(true);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.66.0',
      execPath: oldBin,
    });

    // Strictly newer semver still advances even though its pre-captured epoch was 0.
    expect(refreshAutostart(baseOpts({
      execPath: newBin,
      pkgRoot: join(home, 'installs', 'upgrade-new'),
      version: '3.67.0',
      claimEpoch: newerCapturedEpoch,
    }))).toBe(true);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([newBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([newBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 2,
      version: '3.67.0',
      execPath: newBin,
    });
  });

  it('explicit enableAutostart intentionally switches launch target and bumps epoch', () => {
    const newBin = createFakeBinary('enable-new');
    const oldBin = createFakeBinary('enable-old');

    enableAutostart(baseOpts({
      execPath: newBin,
      pkgRoot: join(home, 'installs', 'enable-new'),
      version: '3.67.0',
    }));
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.67.0',
      execPath: newBin,
    });

    // Explicit `botmux autostart enable` from an older install switches intentionally.
    enableAutostart(baseOpts({
      execPath: oldBin,
      pkgRoot: join(home, 'installs', 'enable-old'),
      version: '3.66.0',
    }));
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([oldBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([oldBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 2,
      version: '3.66.0',
      execPath: oldBin,
    });
  });

  it('recovers cleanly from corrupt, truncated, and symlinked state files', () => {
    seedExistingPlists();
    const bin = createFakeBinary('recover-bin');
    mkdirSync(configDir(), { recursive: true });
    const statePath = join(configDir(), AUTOSTART_LAUNCH_TARGET_FILE);

    // 1. Truncated JSON
    writeFileSync(statePath, '{"schemaVersion": 1, "epoch": ');
    expect(readAutostartLaunchTargetEpoch(configDir())).toBe(0);
    expect(() => refreshAutostart(baseOpts({
      execPath: bin,
      pkgRoot: join(home, 'installs', 'recover-bin'),
      version: '3.67.0',
    }))).not.toThrow();
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([bin, 'start']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.67.0',
      execPath: bin,
    });

    // 2. Invalid schema payload
    writeFileSync(statePath, JSON.stringify({ schemaVersion: 99, epoch: -5 }));
    expect(readAutostartLaunchTarget(configDir())).toBeUndefined();
    expect(() => refreshAutostart(baseOpts({
      execPath: bin,
      pkgRoot: join(home, 'installs', 'recover-bin'),
      version: '3.67.0',
    }))).not.toThrow();
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.67.0',
      execPath: bin,
    });

    // 3. Symlink at state file path: must be ignored on read and replaced (never followed) on write
    const decoyPath = join(home, 'decoy-target.json');
    writeFileSync(decoyPath, 'DO-NOT-OVERWRITE');
    unlinkSync(statePath);
    symlinkSync(decoyPath, statePath);
    expect(readAutostartLaunchTarget(configDir())).toBeUndefined();

    expect(() => refreshAutostart(baseOpts({
      execPath: bin,
      pkgRoot: join(home, 'installs', 'recover-bin'),
      version: '3.68.0',
    }))).not.toThrow();
    expect(lstatSync(statePath).isSymbolicLink()).toBe(false);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(readFileSync(decoyPath, 'utf-8')).toBe('DO-NOT-OVERWRITE');
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.68.0',
      execPath: bin,
    });
  });

  it('concurrent cross-process lock contention serializes cleanly and never regresses to older version', async () => {
    seedExistingPlists();
    const newBin = createFakeBinary('concurrent-new');
    const oldBin = createFakeBinary('concurrent-old');

    const runRefreshChild = (args: {
      execPath: string;
      pkgRoot: string;
      version: string;
      delayBeforeMs: number;
    }): Promise<{ code: number | null; stdout: string; stderr: string }> => {
      const source = `
        import { refreshAutostart } from './src/autostart.js';
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        if (${args.delayBeforeMs} > 0) {
          const end = Date.now() + ${args.delayBeforeMs};
          while (Date.now() < end) {}
        }
        const changed = refreshAutostart({
          pkgRoot: ${JSON.stringify(args.pkgRoot)},
          configDir: ${JSON.stringify(configDir())},
          logDir: ${JSON.stringify(logDir())},
          standalone: true,
          execPath: ${JSON.stringify(args.execPath)},
          version: ${JSON.stringify(args.version)},
          environmentPath: '/usr/local/bin:/usr/bin:/bin',
          loginShellPath: '/usr/local/bin:/usr/bin:/bin',
        });
        console.log('CHANGED=' + String(changed));
      `;
      const child = spawnTsEvalWithRepoImports(source, {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HOME: home,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => { stdout += String(d); });
      child.stderr?.on('data', (d: Buffer) => { stderr += String(d); });
      return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
    };

    // Launch both processes concurrently: even under lock contention, the final
    // on-disk plists must deterministically point to the newer 3.67.0 target.
    const [newerRes, olderRes] = await Promise.all([
      runRefreshChild({
        execPath: newBin,
        pkgRoot: join(home, 'installs', 'concurrent-new'),
        version: '3.67.0',
        delayBeforeMs: 0,
      }),
      runRefreshChild({
        execPath: oldBin,
        pkgRoot: join(home, 'installs', 'concurrent-old'),
        version: '3.66.0',
        delayBeforeMs: 50,
      }),
    ]);

    expect(newerRes.code, newerRes.stderr).toBe(0);
    expect(olderRes.code, olderRes.stderr).toBe(0);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([newBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([newBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      version: '3.67.0',
      execPath: newBin,
    });
  }, 30_000);

  it('in-place upgrade at the same binary path refuses to downgrade recorded version metadata', () => {
    seedExistingPlists();
    const sharedBin = createFakeBinary('in-place-botmux');

    expect(refreshAutostart(baseOpts({
      execPath: sharedBin,
      pkgRoot: join(home, 'installs', 'in-place-botmux'),
      version: '3.67.0',
    }))).toBe(true);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.67.0',
      execPath: sharedBin,
    });

    // Stale in-memory v3.66.0 process running from the same path arrives later.
    expect(refreshAutostart(baseOpts({
      execPath: sharedBin,
      pkgRoot: join(home, 'installs', 'in-place-botmux'),
      version: '3.66.0',
    }))).toBe(false);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      epoch: 1,
      version: '3.67.0',
      execPath: sharedBin,
    });
  });

  it('reverse cross-process ordering (older starts first, newer follows) still converges to newer target', async () => {
    seedExistingPlists();
    const newBin = createFakeBinary('reverse-new');
    const oldBin = createFakeBinary('reverse-old');

    const runChild = (args: {
      execPath: string;
      pkgRoot: string;
      version: string;
      holdLockMs: number;
      delayBeforeMs: number;
    }): Promise<{ code: number | null; stderr: string }> => {
      const source = `
        import { refreshAutostart } from './src/autostart.js';
        import { withFileLockSync } from './src/utils/file-lock.js';
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        if (${args.delayBeforeMs} > 0) {
          const end = Date.now() + ${args.delayBeforeMs};
          while (Date.now() < end) {}
        }
        const opts = {
          pkgRoot: ${JSON.stringify(args.pkgRoot)},
          configDir: ${JSON.stringify(configDir())},
          logDir: ${JSON.stringify(logDir())},
          standalone: true,
          execPath: ${JSON.stringify(args.execPath)},
          version: ${JSON.stringify(args.version)},
          environmentPath: '/usr/local/bin:/usr/bin:/bin',
          loginShellPath: '/usr/local/bin:/usr/bin:/bin',
        };
        refreshAutostart(opts);
        if (${args.holdLockMs} > 0) {
          withFileLockSync(${JSON.stringify(join(configDir(), 'autostart'))}, () => {
            const end = Date.now() + ${args.holdLockMs};
            while (Date.now() < end) {}
          });
        }
      `;
      const child = spawnTsEvalWithRepoImports(source, {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HOME: home,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      let stderr = '';
      child.stderr?.on('data', (d: Buffer) => { stderr += String(d); });
      return new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })));
    };

    const [olderRes, newerRes] = await Promise.all([
      runChild({
        execPath: oldBin,
        pkgRoot: join(home, 'installs', 'reverse-old'),
        version: '3.66.0',
        holdLockMs: 250,
        delayBeforeMs: 0,
      }),
      runChild({
        execPath: newBin,
        pkgRoot: join(home, 'installs', 'reverse-new'),
        version: '3.67.0',
        holdLockMs: 0,
        delayBeforeMs: 80,
      }),
    ]);

    expect(olderRes.code, olderRes.stderr).toBe(0);
    expect(newerRes.code, newerRes.stderr).toBe(0);
    expect(extractProgramArguments(readFileSync(daemonPlist(), 'utf-8'))).toEqual([newBin, 'start']);
    expect(extractProgramArguments(readFileSync(watchdogPlist(), 'utf-8'))).toEqual([newBin, '__watchdog']);
    expect(readAutostartLaunchTarget(configDir())).toMatchObject({
      version: '3.67.0',
      execPath: newBin,
    });
    expect(readAutostartLaunchTargetEpoch(configDir())).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
