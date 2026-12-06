import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realTmuxBinary } from './helpers/tmux-fence.js';
import { refreshTmuxVersion, tmuxClientEnv, tmuxEnv } from '../src/setup/ensure-tmux.js';
import {
  isLiveServerTmuxShimDir,
  liveServerTmuxBinDirIfNewer,
  resolveLinuxListeningTmuxExecutable,
  resolveLinuxProcTmuxExe,
  resetLiveServerTmuxPathCacheForTests,
} from '../src/setup/tmux-live-server-path.js';
import { resetManagedTmuxVerificationForTests } from '../src/setup/tmux-managed-path.js';
import { parseTmuxRelease } from '../src/setup/tmux-recommended.js';

const FENCE_KEYS = ['BOTMUX_TMUX_FENCE_LOG', 'BOTMUX_FENCED_RUN'] as const;

let root: string;
let savedEnv: Record<string, string | undefined> = {};
const servers: net.Server[] = [];

beforeEach(() => {
  savedEnv = {
    HOME: process.env.HOME,
    TMUX_TMPDIR: process.env.TMUX_TMPDIR,
    BOTMUX_TMUX_SOCKET: process.env.BOTMUX_TMUX_SOCKET,
    ...Object.fromEntries(FENCE_KEYS.map(k => [k, process.env[k]])),
  };
  // Short root under /tmp (not $TMPDIR, which under fenced-run can exceed 80
  // bytes and push unix socket pathnames past Linux's 108-byte sun_path limit).
  root = realpathSync(mkdtempSync('/tmp/bmxls-'));
  process.env.HOME = join(root, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
  resetLiveServerTmuxPathCacheForTests();
  resetManagedTmuxVerificationForTests();
});

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
  resetLiveServerTmuxPathCacheForTests();
  resetManagedTmuxVerificationForTests();
});

async function bindUnixSocket(socketPath: string): Promise<void> {
  const srv = net.createServer();
  servers.push(srv);
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(socketPath, () => resolve());
  });
}

function makeFakeTmux(dir: string, version: string, extraTool?: string): string {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'tmux');
  writeFileSync(bin, `#!/bin/sh\necho "tmux ${version}"\n`, { mode: 0o755 });
  if (extraTool) {
    writeFileSync(join(dir, extraTool), '#!/bin/sh\necho "unexpected-tool"\n', { mode: 0o755 });
  }
  return realpathSync(bin);
}

describe('liveServerTmuxBinDirIfNewer & tmuxEnv protocol-skew protection', () => {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;

  function setupSocketRoot(): { sockRoot: string; uidDir: string; sockPath: string } {
    const sockRoot = join(root, 'sockroot');
    const uidDir = join(sockRoot, `tmux-${uid}`);
    mkdirSync(uidDir, { recursive: true, mode: 0o700 });
    chmodSync(uidDir, 0o700);
    return { sockRoot, uidDir, sockPath: join(uidDir, 'botmux') };
  }

  it('creates a single-file tmux symlink for a newer live server, preserves realpath, sweeps dead pids, and separates tmuxClientEnv', async () => {
    const { sockRoot, uidDir, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'usr-bin');
    const condaBin = join(root, 'miniconda3', 'bin');
    makeFakeTmux(sysBin, '3.5a');
    const condaTmux = makeFakeTmux(condaBin, '3.6a', 'python');

    // Pre-seed a dead-PID directory under .botmux-server-bin to verify cleanup.
    const stalePidDir = join(uidDir, '.botmux-server-bin', '999999999');
    mkdirSync(stalePidDir, { recursive: true, mode: 0o700 });

    const shimDir = liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux',
          uid: () => uid,
          resolveSocketServerPidAndExe: () => ({ pid: process.pid, exe: condaTmux, startTicks: 100 }),
          processStartTicks: () => 100,
        },
      },
    );

    expect(shimDir).toBe(join(uidDir, '.botmux-server-bin', String(process.pid)));
    // Only `tmux` exists in the shim directory — `python` from miniconda3/bin is NOT exposed.
    expect(readdirSync(shimDir!)).toEqual(['tmux']);
    expect(lstatSync(join(shimDir!, 'tmux')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(shimDir!, 'tmux'))).toBe(condaTmux);
    expect(realpathSync(join(shimDir!, 'tmux'))).toBe(condaTmux);
    if (process.platform === 'linux') {
      expect(existsSync(stalePidDir)).toBe(false);
    }

    // `tmuxClientEnv` always strips `.botmux-server-bin` so upgrade probes
    // inspect the real installed PATH binary that new servers boot from.
    const clientOnly = tmuxClientEnv({ PATH: `${shimDir}:${sysBin}:/bin`, TMUX_TMPDIR: sockRoot });
    expect(clientOnly.PATH!.split(':').some(isLiveServerTmuxShimDir)).toBe(false);
    expect(clientOnly.PATH!.split(':')[0]).toBe(sysBin);
  });

  it('recovers `/proc/<pid>/exe` when an in-place package upgrade marks it `(deleted)`', () => {
    const condaBin = join(root, 'conda-replaced', 'bin');
    const replacedTmux = makeFakeTmux(condaBin, '3.6a');
    // Case 1: atomic rename replaced on-disk tmux -> returns the live on-disk path.
    const recoveredDisk = resolveLinuxProcTmuxExe(4242, {
      realpath: p => {
        if (p === '/proc/4242/exe') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return realpathSync(p);
      },
      readlink: () => `${replacedTmux} (deleted)`,
      isExecutableFile: p => p === replacedTmux,
    });
    expect(recoveredDisk).toBe(replacedTmux);

    // Case 2: uninstalled from disk, but `/proc/<pid>/exe` itself is still runnable.
    const recoveredProc = resolveLinuxProcTmuxExe(4242, {
      realpath: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      readlink: () => '/opt/removed/bin/tmux (deleted)',
      isExecutableFile: p => p === '/proc/4242/exe',
    });
    expect(recoveredProc).toBe('/proc/4242/exe');
  });

  it('invalidates cached state immediately on client binary change, dead/recycled server PID, dangling symlink, or refreshTmuxVersion()', async () => {
    const { sockRoot, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const localBin = join(root, 'local-bin');
    const sysBin = join(root, 'sys-bin');
    const condaBin = join(root, 'conda-bin');
    mkdirSync(localBin, { recursive: true });
    makeFakeTmux(sysBin, '3.3a');
    const condaTmux = makeFakeTmux(condaBin, '3.6a');
    const localLink = join(localBin, 'tmux');
    symlinkSync(condaTmux, localLink);

    let now = 10_000;
    let aliveTicks: number | null = 500;
    const searchPath = `${localBin}:${sysBin}:/bin`;
    const callProbe = () => liveServerTmuxBinDirIfNewer(
      searchPath,
      { TMUX_TMPDIR: sockRoot, PATH: searchPath },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux',
          uid: () => uid,
          now: () => now,
          processStartTicks: () => aliveTicks,
          resolveSocketServerPidAndExe: () => (
            aliveTicks === null ? null : { pid: process.pid, exe: condaTmux, startTicks: aliveTicks }
          ),
        },
      },
    );

    // 1. Initially localBin/tmux -> condaTmux (3.6a == 3.6a) -> undefined cached.
    expect(callProbe()).toBeUndefined();

    // 2. 2s later (inside 30s TTL), user removes localBin/tmux so searchPath falls back to sysBin (3.3a).
    now += 2_000;
    unlinkSync(localLink);
    const shimDir = callProbe();
    expect(shimDir).toBeDefined();

    // 3. Corrupt `.botmux-server-bin/<pid>/tmux` into a dangling symlink inside TTL -> self-heals!
    now += 1_000;
    const shimLink = join(shimDir!, 'tmux');
    unlinkSync(shimLink);
    symlinkSync(join(root, 'nonexistent-tmux'), shimLink);
    const healed = callProbe();
    expect(healed).toBe(shimDir);
    expect(readlinkSync(shimLink)).toBe(condaTmux);

    // 4. Server exits (`kill-server` leaves socket file with same inode, but PID is gone) -> drops shim immediately!
    now += 1_000;
    aliveTicks = null;
    expect(callProbe()).toBeUndefined();

    // 5. Server restarts and then `refreshTmuxVersion()` runs -> clears cache cleanly.
    aliveTicks = 900;
    expect(callProbe()).toBe(shimDir);
    refreshTmuxVersion();
    aliveTicks = null;
    expect(callProbe()).toBeUndefined();
  });

  it('does nothing when PATH tmux is equal to or newer than the live server (post-upgrade pending_switch)', async () => {
    const { sockRoot, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const newBin = join(root, 'new-bin');
    const oldBin = join(root, 'old-bin');
    const newTmux = makeFakeTmux(newBin, '3.6a');
    const oldTmux = makeFakeTmux(oldBin, '3.5a');

    let versionReads = 0;
    const same = liveServerTmuxBinDirIfNewer(
      newBin,
      { TMUX_TMPDIR: sockRoot, PATH: newBin },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux',
          uid: () => uid,
          processStartTicks: () => 100,
          resolveSocketServerPidAndExe: () => ({ pid: process.pid, exe: newTmux, startTicks: 100 }),
          readTmuxRelease: () => { versionReads++; return '3.6a'; },
        },
      },
    );
    expect(same).toBeUndefined();
    expect(versionReads).toBe(0);

    resetLiveServerTmuxPathCacheForTests();
    const upgraded = liveServerTmuxBinDirIfNewer(
      newBin,
      { TMUX_TMPDIR: sockRoot, PATH: newBin },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux',
          uid: () => uid,
          processStartTicks: () => 100,
          resolveSocketServerPidAndExe: () => ({ pid: process.pid, exe: oldTmux, startTicks: 100 }),
        },
      },
    );
    expect(upgraded).toBeUndefined();
  });

  it('never activates on the shared default server, inside a test fence, or on insecure tmux-<uid> permissions', async () => {
    const { sockRoot, uidDir, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);
    const condaTmux = makeFakeTmux(join(root, 'conda'), '3.6a');
    const sysBin = join(root, 'sys');
    makeFakeTmux(sysBin, '3.3a');

    const io = {
      platform: 'linux' as const,
      uid: () => uid,
      processStartTicks: () => 100,
      resolveSocketServerPidAndExe: () => ({ pid: process.pid, exe: condaTmux, startTicks: 100 }),
    };

    expect(liveServerTmuxBinDirIfNewer(sysBin, {
      TMUX_TMPDIR: sockRoot,
      PATH: sysBin,
      BOTMUX_FENCED_RUN: '1',
    }, { io })).toBeUndefined();

    const fencedEnv = tmuxEnv({
      PATH: `/tmp/tmux-1000/.botmux-server-bin/42:${sysBin}`,
      BOTMUX_FENCED_RUN: '1',
    });
    expect(fencedEnv.PATH!.split(':').some(isLiveServerTmuxShimDir)).toBe(false);
    expect(fencedEnv.PATH!.split(':')[0]).toBe(sysBin);

    resetLiveServerTmuxPathCacheForTests();
    expect(liveServerTmuxBinDirIfNewer(sysBin, {
      TMUX_TMPDIR: sockRoot,
      BOTMUX_TMUX_SOCKET: 'default',
      PATH: sysBin,
    }, { allowInFenceForTests: true, io })).toBeUndefined();

    resetLiveServerTmuxPathCacheForTests();
    chmodSync(uidDir, 0o755);
    expect(liveServerTmuxBinDirIfNewer(sysBin, {
      TMUX_TMPDIR: sockRoot,
      PATH: sysBin,
    }, { allowInFenceForTests: true, io })).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')('end-to-end on Linux /proc: picks newest listener over displaced orphan and resolves real running tmux ahead of older PATH binary', () => {
    const realTmux = realTmuxBinary();
    if (!realTmux) return;
    const realVerRaw = execFileSync(realTmux, ['-V'], { encoding: 'utf8' }).trim();
    const parsed = parseTmuxRelease(realVerRaw);
    if (!parsed || (parsed.major === 1 && parsed.minor === 0)) return;

    const { sockRoot, uidDir, sockPath } = setupSocketRoot();
    const olderVer = `${Math.max(1, parsed.major - 1)}.0a`;
    const olderBinDir = join(root, 'older-path-tmux');
    writeFileSync(
      makeFakeTmux(olderBinDir, olderVer),
      `#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux ${olderVer}"; exit 0; fi\necho "server exited unexpectedly" >&2\nexit 1\n`,
      { mode: 0o755 },
    );

    // Copy real tmux under two distinct paths (`orphan/tmux` vs `active/tmux`)
    // so `/proc/<pid>/exe` distinguishes the displaced orphan from the active server.
    const orphanDir = join(root, 'orphan-bin');
    const activeDir = join(root, 'active-bin');
    mkdirSync(orphanDir, { recursive: true });
    mkdirSync(activeDir, { recursive: true });
    const orphanTmux = join(orphanDir, 'tmux');
    const activeTmux = join(activeDir, 'tmux');
    // Symlink won't change realpath(/proc/pid/exe), so only test two-server exe
    // distinction via PID/startTicks: launch server 1, unlink socket, launch server 2!
    void orphanTmux; void activeTmux;

    const startOrphan = spawnSync(realTmux, ['-S', sockPath, 'new-session', '-d', '-s', 'bmx-orphan', 'sleep 30'], {
      stdio: 'pipe',
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMUX_TMPDIR: sockRoot },
    });
    expect(startOrphan.status, startOrphan.stderr?.toString()).toBe(0);
    const orphanPid = Number(execFileSync(realTmux, ['-S', sockPath, 'display-message', '-p', '#{pid}'], { encoding: 'utf8' }).trim());

    // Unlink socket under live orphan, wait a tick so starttime advances, then start active server 2 on same sockPath.
    unlinkSync(sockPath);
    spawnSync('/bin/sh', ['-c', 'sleep 0.05']);
    const startActive = spawnSync(realTmux, ['-S', sockPath, 'new-session', '-d', '-s', 'bmx-e2e', 'sleep 30'], {
      stdio: 'pipe',
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMUX_TMPDIR: sockRoot },
    });
    expect(startActive.status, startActive.stderr?.toString()).toBe(0);
    const activePid = Number(execFileSync(realTmux, ['-S', sockPath, 'display-message', '-p', '#{pid}'], { encoding: 'utf8' }).trim());

    try {
      const picked = resolveLinuxListeningTmuxExecutable(sockPath, uidDir, uid);
      expect(picked?.pid).toBe(activePid);
      expect(picked?.pid).not.toBe(orphanPid);

      for (const k of FENCE_KEYS) delete process.env[k];
      process.env.TMUX_TMPDIR = sockRoot;
      resetLiveServerTmuxPathCacheForTests();

      const derived = tmuxEnv({
        TMUX_TMPDIR: sockRoot,
        PATH: `${olderBinDir}:/usr/bin:/bin`,
      });
      const versionOut = execFileSync('tmux', ['-L', 'botmux', 'display-message', '-p', '#{version}'], {
        encoding: 'utf8',
        env: derived,
      }).trim();
      expect(parseTmuxRelease(versionOut)).toEqual(parsed);
    } finally {
      spawnSync(realTmux, ['-S', sockPath, 'kill-server'], { stdio: 'ignore' });
      try { process.kill(orphanPid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
});
