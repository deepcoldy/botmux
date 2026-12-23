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
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realTmuxBinary } from './helpers/tmux-fence.js';
import { refreshTmuxVersion, tmuxClientEnv, tmuxEnv } from '../src/setup/ensure-tmux.js';
import {
  isLiveServerTmuxShimDir,
  liveServerTmuxBinDirIfNewer,
  readLinuxProcStartTicks,
  resolveLinuxListeningTmuxExecutable,
  resolveLinuxProcTmuxExe,
  resetLiveServerTmuxPathCacheForTests,
  sweepStaleLiveServerShimDirs,
  LIVE_SERVER_SHIM_GRACE_MS,
  LIVE_SERVER_SHIM_STALE_MARKER,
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
      // A dead generation's directory is NOT deleted on first observation: a
      // PATH already handed to a concurrent caller must stay usable across the
      // switch. It gets a tombstone and is reclaimed only after the grace window.
      expect(existsSync(stalePidDir)).toBe(true);
      const staleMarker = join(stalePidDir, LIVE_SERVER_SHIM_STALE_MARKER);
      expect(existsSync(staleMarker)).toBe(true);
      writeFileSync(staleMarker, String(Date.now() - LIVE_SERVER_SHIM_GRACE_MS - 1));
      expect(sweepStaleLiveServerShimDirs(join(uidDir, '.botmux-server-bin'), process.pid)).toBe(1);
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
    // Identity fingerprint of the exact orphan generation this test spawned, so
    // teardown never signals a PID that the host has recycled.
    const orphanTicks = readLinuxProcStartTicks(orphanPid);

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
      // sockPath now belongs to the active (second) server; kill it via socket.
      spawnSync(realTmux, ['-S', sockPath, 'kill-server'], { stdio: 'ignore' });
      // The displaced orphan holds the unlinked socket inode and is unreachable
      // via the path. Signal it ONLY if it is still the exact generation this
      // test spawned: both start-time fingerprints must be known (non-null) and
      // equal, and the exe must be tmux. A null===null read failure must NOT
      // count as a match; a recycled PID is left alone (its `sleep 30` session
      // bounds any residue).
      let sameGeneration = false;
      try {
        const currentTicks = readLinuxProcStartTicks(orphanPid);
        sameGeneration = orphanTicks !== null
          && currentTicks !== null
          && currentTicks === orphanTicks
          && basename(readlinkSync(`/proc/${orphanPid}/exe`)) === 'tmux';
      } catch { sameGeneration = false; }
      if (sameGeneration) {
        try { process.kill(orphanPid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  });

  it('keeps a previous generation shim directory usable during the grace window after a server switch', async () => {
    const { sockRoot, uidDir, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'sys-bin-grace');
    makeFakeTmux(sysBin, '3.3a');
    const condaBin = join(root, 'conda-bin-grace');
    const condaTmux = makeFakeTmux(condaBin, '3.6a', 'python');
    const shimRoot = join(uidDir, '.botmux-server-bin');
    // Above the host pid_max: guaranteed absent from /proc.
    const oldGenPid = 999999997;

    let now = 1_000_000;
    const ioFor = (serverPid: number, ticks: number) => ({
      platform: 'linux' as const,
      uid: () => uid,
      now: () => now,
      processStartTicks: () => ticks,
      resolveSocketServerPidAndExe: () => ({ pid: serverPid, exe: condaTmux, startTicks: ticks }),
    });

    // Generation A: its shim PATH is handed to a caller and saved.
    const aShimDir = liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      { allowInFenceForTests: true, io: ioFor(oldGenPid, 100) },
    );
    expect(aShimDir).toBe(join(shimRoot, String(oldGenPid)));
    const aLink = join(aShimDir!, 'tmux');
    expect(readlinkSync(aLink)).toBe(condaTmux);
    const savedAPath = `${aShimDir}:${sysBin}:/bin`;

    // A exits; generation B (this test process) takes the same socket path.
    resetLiveServerTmuxPathCacheForTests();
    now += 1_000;
    const bShimDir = liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      { allowInFenceForTests: true, io: ioFor(process.pid, 200) },
    );
    expect(bShimDir).toBe(join(shimRoot, String(process.pid)));

    // The saved A PATH still resolves a working tmux: A's directory was not
    // eagerly deleted, and a tombstone records the stale generation.
    expect(existsSync(aLink)).toBe(true);
    const marker = join(aShimDir!, LIVE_SERVER_SHIM_STALE_MARKER);
    expect(existsSync(marker)).toBe(true);
    const aVersion = spawnSync('/bin/sh', ['-c', 'tmux -V'], {
      encoding: 'utf8',
      env: { PATH: savedAPath, HOME: process.env.HOME ?? '' },
    });
    expect(aVersion.status, aVersion.stderr).toBe(0);
    expect(aVersion.stdout.trim()).toBe('tmux 3.6a');

    // Once the grace window elapses, the sweep reclaims the stale generation;
    // B's own shim is untouched.
    writeFileSync(marker, String(now - LIVE_SERVER_SHIM_GRACE_MS - 1));
    expect(sweepStaleLiveServerShimDirs(shimRoot, process.pid, now)).toBe(1);
    expect(existsSync(aShimDir)).toBe(false);
    expect(existsSync(join(bShimDir!, 'tmux'))).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('real tmux A→B generation switch keeps the saved A shim PATH working within grace', () => {
    const realTmux = realTmuxBinary();
    if (!realTmux) return;
    const realVerRaw = execFileSync(realTmux, ['-V'], { encoding: 'utf8' }).trim();
    const parsed = parseTmuxRelease(realVerRaw);
    if (!parsed || (parsed.major === 1 && parsed.minor === 0)) return;

    const { sockRoot, uidDir, sockPath } = setupSocketRoot();
    const olderVer = `${Math.max(1, parsed.major - 1)}.0a`;
    const olderBinDir = join(root, 'older-path-tmux-switch');
    writeFileSync(
      makeFakeTmux(olderBinDir, olderVer),
      `#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux ${olderVer}"; exit 0; fi\necho "server exited unexpectedly" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    const childEnv = { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '', TMUX_TMPDIR: sockRoot };
    const searchPath = `${olderBinDir}:/usr/bin:/bin`;

    const startGen = (session: string): number => {
      // Long-lived session command: under slow CI the server must stay up for
      // the whole switch/probe sequence; teardown is socket kill-server.
      const r = spawnSync(realTmux, ['-S', sockPath, 'new-session', '-d', '-s', session, 'sleep 60'], {
        stdio: 'pipe', env: childEnv,
      });
      expect(r.status, r.stderr?.toString()).toBe(0);
      return Number(execFileSync(realTmux, ['-S', sockPath, 'display-message', '-p', '#{pid}'], {
        encoding: 'utf8', env: childEnv,
      }).trim());
    };
    const killGen = () => spawnSync(realTmux, ['-S', sockPath, 'kill-server'], { stdio: 'ignore', env: childEnv });
    const waitPidGone = (pid: number, timeoutMs = 3000): boolean => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (!existsSync(`/proc/${pid}`)) return true;
        spawnSync('/bin/sh', ['-c', 'sleep 0.02']);
      }
      return false;
    };

    // Generation A starts first; every step after that (including the shim
    // derivation and assertions) is inside the socket-only cleanup guard so a
    // failure cannot leave a private tmux server behind. Never signal a
    // numeric PID after it may have been recycled by the host.
    const pidA = startGen('bmx-gen-a');
    let pidB = 0;
    try {
      for (const k of FENCE_KEYS) delete process.env[k];
      process.env.TMUX_TMPDIR = sockRoot;
      resetLiveServerTmuxPathCacheForTests();
      const aShimDir = liveServerTmuxBinDirIfNewer(searchPath, { TMUX_TMPDIR: sockRoot, PATH: searchPath });
      expect(aShimDir).toBe(join(uidDir, '.botmux-server-bin', String(pidA)));
      const savedAPath = `${aShimDir}:${searchPath}`;

      // Switch to generation B on the same socket path.
      killGen();
      // Explicit failure on timeout: a silently-continuing wait would let a
      // mutation that breaks reaping produce a false green.
      expect(waitPidGone(pidA)).toBe(true);
      try { unlinkSync(sockPath); } catch { /* tmux already removed it */ }
      pidB = startGen('bmx-gen-b');
      resetLiveServerTmuxPathCacheForTests();
      const bShimDir = liveServerTmuxBinDirIfNewer(searchPath, { TMUX_TMPDIR: sockRoot, PATH: searchPath });
      expect(bShimDir).toBe(join(uidDir, '.botmux-server-bin', String(pidB)));

      // The saved A PATH must still drive a working tmux client against B:
      // the grace retention must not have deleted A's pid directory.
      expect(existsSync(join(aShimDir!, 'tmux'))).toBe(true);
      const probe = spawnSync(
        '/bin/sh',
        ['-c', `tmux -S '${sockPath}' display-message -p '#{version}'`],
        { encoding: 'utf8', env: { PATH: savedAPath, HOME: process.env.HOME ?? '' }, timeout: 10_000 },
      );
      expect(probe.status, probe.stderr).toBe(0);
      expect(parseTmuxRelease(probe.stdout.trim())).toEqual(parsed);
    } finally {
      // Socket-only teardown for whichever generation owns the path now. The
      // private root is removed by afterEach; no process.kill on PIDs that
      // may be recycled.
      killGen();
      if (pidB) waitPidGone(pidB);
      else waitPidGone(pidA);
    }
  });

  it('uses a short negative cache for an unreadable server release and retries after it expires', async () => {
    const { sockRoot, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'sys-bin-ttl');
    makeFakeTmux(sysBin, '3.3a');
    const condaTmux = makeFakeTmux(join(root, 'conda-bin-ttl'), '3.6a');
    let now = 50_000;
    let serverReads = 0;
    let probeFails = true;
    const call = () => liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux',
          uid: () => uid,
          now: () => now,
          processStartTicks: () => 100,
          resolveSocketServerPidAndExe: () => ({ pid: process.pid, exe: condaTmux, startTicks: 100 }),
          readTmuxRelease: (binPath: string) => {
            if (binPath === condaTmux) {
              serverReads++;
              return probeFails ? null : '3.6a';
            }
            return '3.3a';
          },
        },
      },
    );

    expect(call()).toBeUndefined(); // server release unreadable -> short negative cache
    expect(serverReads).toBe(1);
    now += 1_000;
    expect(call()).toBeUndefined(); // inside the 5s short TTL: no re-read
    expect(serverReads).toBe(1);
    now += 5_000; // 6s elapsed: past the short TTL but well inside the 30s default
    probeFails = false;
    expect(call()).toBeDefined(); // retry reads the release and builds the shim
    expect(serverReads).toBe(2);
  });

  it('clears a stale tombstone when a recycled PID becomes the current generation, restarting the grace window', async () => {
    const { sockRoot, uidDir, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'sys-bin-reuse');
    makeFakeTmux(sysBin, '3.3a');
    const condaTmux = makeFakeTmux(join(root, 'conda-bin-reuse'), '3.6a', 'python');
    const oldTmux = makeFakeTmux(join(root, 'old-gen-bin'), '3.3a');
    const shimRoot = join(uidDir, '.botmux-server-bin');
    // Above the host pid_max: absent from /proc, so the sweep treats it as dead.
    const reusedPid = 999999996;
    const reusedDir = join(shimRoot, String(reusedPid));
    const marker = join(reusedDir, LIVE_SERVER_SHIM_STALE_MARKER);

    // A previous generation with the same PID died long ago: its directory
    // carries an expired tombstone and an old symlink.
    mkdirSync(reusedDir, { recursive: true, mode: 0o700 });
    symlinkSync(oldTmux, join(reusedDir, 'tmux'));
    writeFileSync(marker, String(Date.now() - LIVE_SERVER_SHIM_GRACE_MS - 60_000));

    // PID reuse: the live listener now owns this pid directory. Ensuring the
    // current-generation shim must reset the inherited tombstone and repoint
    // the symlink to the current server binary.
    const reusedShim = liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux' as const,
          uid: () => uid,
          now: () => Date.now(),
          processStartTicks: () => 999,
          resolveSocketServerPidAndExe: () => ({ pid: reusedPid, exe: condaTmux, startTicks: 999 }),
        },
      },
    );
    expect(reusedShim).toBe(reusedDir);
    expect(existsSync(marker)).toBe(false); // inherited tombstone cleared
    expect(readlinkSync(join(reusedDir, 'tmux'))).toBe(condaTmux);

    // That generation ends and a new one (different pid) takes the socket.
    resetLiveServerTmuxPathCacheForTests();
    const nextPid = 999999995;
    const nextDir = join(shimRoot, String(nextPid));
    const nextShim = liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      {
        allowInFenceForTests: true,
        io: {
          platform: 'linux' as const,
          uid: () => uid,
          now: () => Date.now(),
          processStartTicks: () => 1000,
          resolveSocketServerPidAndExe: () => ({ pid: nextPid, exe: condaTmux, startTicks: 1000 }),
        },
      },
    );
    expect(nextShim).toBe(nextDir);

    // The reused generation's dir survives the next sweep with a FRESH
    // tombstone (grace restarted from this death), and its saved PATH works.
    expect(existsSync(reusedDir)).toBe(true);
    const freshMarker = join(reusedDir, LIVE_SERVER_SHIM_STALE_MARKER);
    expect(existsSync(freshMarker)).toBe(true);
    const version = spawnSync('/bin/sh', ['-c', 'tmux -V'], {
      encoding: 'utf8',
      env: { PATH: `${reusedDir}:${sysBin}:/bin`, HOME: process.env.HOME ?? '' },
    });
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout.trim()).toBe('tmux 3.6a');

    // After the fresh grace elapses the sweep reclaims it.
    writeFileSync(freshMarker, String(Date.now() - LIVE_SERVER_SHIM_GRACE_MS - 1));
    expect(sweepStaleLiveServerShimDirs(shimRoot, nextPid, Date.now())).toBe(1);
    expect(existsSync(reusedDir)).toBe(false);
  });

  it('keeps a known-good shim when a refresh version probe fails transiently and retries on a short TTL', async () => {
    const { sockRoot, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'sys-bin-preserve');
    makeFakeTmux(sysBin, '3.3a');
    const condaTmux = makeFakeTmux(join(root, 'conda-bin-preserve'), '3.6a');
    let now = 0;
    let serverProbeCalls = 0;
    let serverProbeOk = true;
    const io = {
      platform: 'linux' as const,
      uid: () => uid,
      now: () => now,
      processStartTicks: () => 100,
      resolveSocketServerPidAndExe: () => ({ pid: process.pid, exe: condaTmux, startTicks: 100 }),
      readTmuxRelease: (binPath: string) => {
        if (binPath === condaTmux) {
          serverProbeCalls++;
          return serverProbeOk ? '3.6a' : null;
        }
        return '3.3a';
      },
    };
    const call = () => liveServerTmuxBinDirIfNewer(
      `${sysBin}:/bin`,
      { TMUX_TMPDIR: sockRoot, PATH: `${sysBin}:/bin` },
      { allowInFenceForTests: true, io },
    );

    // First call: full-TTL positive shim.
    const first = call();
    expect(first).toBeDefined();
    expect(serverProbeCalls).toBe(1);
    const shimLink = join(first!, 'tmux');
    expect(existsSync(shimLink)).toBe(true);

    // Past the 30s positive TTL; the refresh probe fails once. The good shim
    // for the unchanged server identity must be preserved, not downgraded.
    now += 30_001;
    serverProbeOk = false;
    const refreshed = call();
    expect(refreshed).toBe(first);
    expect(existsSync(shimLink)).toBe(true);
    expect(serverProbeCalls).toBe(2); // the failed refresh probe happened

    // Within the 5s short retry TTL the preserved entry is served from cache
    // without another version read.
    now += 1_000;
    expect(call()).toBe(first);
    expect(serverProbeCalls).toBe(2);

    // After the short TTL the probe retries and succeeds; the same shim stays.
    now += 5_000;
    serverProbeOk = true;
    expect(call()).toBe(first);
    expect(serverProbeCalls).toBe(3);
  });

  it('rejects preserving a prior shim when server identity or the state key cannot be strictly matched', async () => {
    const { sockRoot, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'sys-bin-matrix');
    makeFakeTmux(sysBin, '3.3a');
    const condaTmux = makeFakeTmux(join(root, 'conda-bin-matrix'), '3.6a', 'python');
    // PATH entries are directories: create the 3.7a client in its own bin dir
    // and put that DIRECTORY on the search path (not the tmux file itself).
    const newerClientDir = join(root, 'newer-client-matrix');
    makeFakeTmux(newerClientDir, '3.7a');
    const otherExe = makeFakeTmux(join(root, 'other-server-matrix'), '3.6a');
    const selfPid = process.pid;

    type Id = { pid: number; ticks: number | null; exe: string };
    const baseSeed = (): Id => ({ pid: selfPid, ticks: 100, exe: condaTmux });
    const baseRefresh = (): Id => ({ pid: selfPid, ticks: 100, exe: condaTmux });

    // Every case seeds a valid positive shim at now=0, advances past the 30s
    // positive TTL, then refreshes with a failing server probe under one
    // identity/state mutation. Preservation must be rejected in every case.
    const cases: Array<{
      name: string;
      seed?: (id: Id) => void;
      refresh: (id: Id) => void;
      searchPath?: string;
      corruptLink?: boolean;
    }> = [
      { name: 'pid mismatch', refresh: id => { id.pid = 999999994; } },
      { name: 'cached startTicks unknown', seed: id => { id.ticks = null; }, refresh: id => { id.ticks = 200; } },
      { name: 'current startTicks unknown', refresh: id => { id.ticks = null; } },
      { name: 'startTicks mismatch (recycled pid)', refresh: id => { id.ticks = 200; } },
      { name: 'exe mismatch', refresh: id => { id.exe = otherExe; } },
      { name: 'symlink invalid', refresh: () => { /* link corrupted after seed */ }, corruptLink: true },
      { name: 'state key changed (newer client PATH)', refresh: () => { /* path changes */ }, searchPath: `${newerClientDir}:/bin` },
    ];

    for (const c of cases) {
      resetLiveServerTmuxPathCacheForTests();
      const seedId = baseSeed();
      const refreshId = baseRefresh();
      c.seed?.(seedId);
      c.refresh(refreshId);
      let now = 0;
      let phase: 'seed' | 'refresh' = 'seed';
      let probeOk = true;
      const io = {
        platform: 'linux' as const,
        uid: () => uid,
        now: () => now,
        processStartTicks: () => (phase === 'seed' ? seedId.ticks : refreshId.ticks),
        resolveSocketServerPidAndExe: () => {
          const id = phase === 'seed' ? seedId : refreshId;
          return { pid: id.pid, exe: id.exe, startTicks: id.ticks };
        },
        readTmuxRelease: (binPath: string) => {
          const serverExe = phase === 'seed' ? seedId.exe : refreshId.exe;
          if (binPath === serverExe) return probeOk ? '3.6a' : null;
          return '3.3a';
        },
      };
      const seedPath = `${sysBin}:/bin`;
      const call = (pathValue: string) => liveServerTmuxBinDirIfNewer(
        pathValue,
        { TMUX_TMPDIR: sockRoot, PATH: pathValue },
        { allowInFenceForTests: true, io },
      );

      phase = 'seed';
      now = 0;
      probeOk = true;
      const seeded = call(seedPath);
      expect(seeded, `seed should build shim for ${c.name}`).toBeDefined();
      const linkPath = join(seeded!, 'tmux');
      if (c.corruptLink) {
        unlinkSync(linkPath);
        symlinkSync(join(root, `dangling-${c.name.replace(/\W/g, '')}`), linkPath);
      }

      phase = 'refresh';
      now = 30_001;
      probeOk = false;
      const result = call(c.searchPath ?? seedPath);
      expect(result, `preserve must be rejected for ${c.name}`).toBeUndefined();
    }
  });

  it('revalidates identity on a TTL cache hit when start ticks differ or are unknown (PID reuse)', async () => {
    const { sockRoot, sockPath } = setupSocketRoot();
    await bindUnixSocket(sockPath);

    const sysBin = join(root, 'sys-bin-hit');
    makeFakeTmux(sysBin, '3.3a');
    const condaTmux = makeFakeTmux(join(root, 'conda-bin-hit'), '3.6a');
    const selfPid = process.pid;

    // Inside the positive TTL, a recycled PID can keep the same numeric pid and
    // exe path while the starttime changes; an unknown tick on either side is
    // a wildcard. The cache-hit identity check must fail closed and re-resolve
    // the listener (which re-runs tombstone reset), never reuse the stale shim.
    const subCases = [
      { name: 'ticks mismatch', seedTicks: 100 as number | null, hitTicks: 200 as number | null, thirdResolves: 2 },
      { name: 'cached startTicks unknown', seedTicks: null, hitTicks: 200, thirdResolves: 2 },
      { name: 'current startTicks unknown', seedTicks: 100, hitTicks: null, thirdResolves: 3 },
    ];

    for (const sc of subCases) {
      resetLiveServerTmuxPathCacheForTests();
      let now = 0;
      let phase: 'seed' | 'hit' = 'seed';
      let resolverCalls = 0;
      const io = {
        platform: 'linux' as const,
        uid: () => uid,
        now: () => now,
        processStartTicks: () => (phase === 'seed' ? sc.seedTicks : sc.hitTicks),
        resolveSocketServerPidAndExe: () => {
          resolverCalls++;
          const ticks = phase === 'seed' ? sc.seedTicks : sc.hitTicks;
          return { pid: selfPid, exe: condaTmux, startTicks: ticks };
        },
        readTmuxRelease: (binPath: string) => (binPath === condaTmux ? '3.6a' : '3.3a'),
      };
      const pathValue = `${sysBin}:/bin`;
      const call = () => liveServerTmuxBinDirIfNewer(
        pathValue,
        { TMUX_TMPDIR: sockRoot, PATH: pathValue },
        { allowInFenceForTests: true, io },
      );

      // Seed: positive shim built and cached (listener resolved once).
      const seeded = call();
      expect(seeded, `seed ${sc.name}`).toBeDefined();
      expect(resolverCalls).toBe(1);

      // Second call INSIDE the 30s TTL with the recycled/unknown identity:
      // the strict hit check must reject the cache and re-resolve (call #2).
      phase = 'hit';
      now = 1_000;
      const second = call();
      expect(second, `re-resolve ${sc.name}`).toBeDefined();
      expect(resolverCalls, `listener re-resolved on TTL hit for ${sc.name}`).toBe(2);

      // Third call: matching known ticks are served from cache; an unknown
      // current tick keeps failing closed and re-resolving.
      now = 2_000;
      const third = call();
      expect(third).toBeDefined();
      expect(resolverCalls, `third-call resolution count for ${sc.name}`).toBe(sc.thirdResolves);
    }
  });
});
