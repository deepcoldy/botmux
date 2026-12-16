import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFsPolicy } from '../src/adapters/cli/fs-policy.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { prepareDirectSandbox } from '../src/adapters/backend/sandbox.js';
import { hostBwrap } from './helpers/host-bwrap.js';

const bwrapUsable = process.platform === 'linux'
  && spawnSync(hostBwrap(), [
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    ...(existsSync('/lib') ? ['--ro-bind', '/lib', '/lib'] : []),
    ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
    '--unshare-user', '--unshare-pid', '/bin/true',
  ], { stdio: 'ignore' }).status === 0;
const d = bwrapUsable ? describe : describe.skip;

d('TRAE plugin cache mount identity (real bubblewrap)', () => {
  it.each([false, true])('rejects replacement after policy generation and still mounts the original directory (argsFile=%s)', useBwrapArgsFile => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-pin-')));
    const home = join(root, 'home');
    const traeHome = join(home, '.trae');
    const plugins = join(traeHome, 'plugins');
    const heldOriginal = join(traeHome, 'plugins-original');
    const privateDir = join(root, 'private');
    const project = join(root, 'project');
    const dataDir = join(root, 'data');
    for (const dir of [plugins, join(traeHome, 'cli'), privateDir, project]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(plugins, 'cache.txt'), 'original-plugin-cache\n');
    writeFileSync(join(privateDir, 'secret.txt'), 'cross-boundary-secret\n');
    writeFileSync(join(traeHome, 'traecli.toml'), 'model = "probe"\n');
    const previousTraeHome = process.env.TRAE_HOME;
    process.env.TRAE_HOME = traeHome;
    let activeCleanup: (() => void) | undefined;
    const cleanupAll = () => {
      activeCleanup?.();
      activeCleanup = undefined;
      try { unlinkSync(plugins); } catch { /* not a symlink */ }
      if (existsSync(heldOriginal)) renameSync(heldOriginal, plugins);
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
      rmSync(root, { recursive: true, force: true });
    };

    function makeLaunch(checkRuntimeFd = false) {
      const adapter = createTraexAdapter('/bin/true');
      const env = { ...process.env, TRAE_HOME: traeHome };
      const pinnedPath = adapter.sandboxPinnedReadonlyPath?.(env);
      const readonlyRoots = [
        ...(adapter.sandboxReadonlyPaths?.(env) ?? []),
        ...(pinnedPath ? [pinnedPath] : []),
      ].filter(path => existsSync(path)).map(path => realpathSync(path));
      const pin = pinnedPath ? (() => {
        const identity = lstatSync(pinnedPath, { bigint: true });
        return { path: realpathSync(pinnedPath), device: identity.dev.toString(), inode: identity.ino.toString() };
      })() : undefined;
      const policy = buildFsPolicy({
        platform: 'linux', homeDir: home,
        botmuxHome: join(home, '.botmux'), sessionDataDir: dataDir,
        sessionId: 'trae-plugin-pin', workingDir: project,
        currentAppId: 'cli_trae', botHome: join(home, '.botmux/bots/cli_trae'),
        redirectedCliData: true, execPaths: [], authPaths: [join(traeHome, 'cli')],
        readonlyRoots, net: true, writeRegexes: [],
      });
      policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
      const command = `if [ -f ${JSON.stringify(join(plugins, 'secret.txt'))} ]; then cat ${JSON.stringify(join(plugins, 'secret.txt'))}; else cat ${JSON.stringify(join(plugins, 'cache.txt'))}; fi`
        + (checkRuntimeFd
          ? `; cacheStatus=$?; [ "$cacheStatus" -eq 0 ] || exit "$cacheStatus"; fd4=$(readlink /proc/self/fd/4 2>/dev/null || true); case "$fd4" in *eventpoll*) printf 'runtime-fd-leak\\n'; exit 42;; esac`
          : '');
      const launch = prepareDirectSandbox({
        sessionId: 'trae-plugin-pin', dataDir, policy, chdir: project, home,
        cliBin: '/bin/sh', cliArgs: ['-c', command], effectivePath: process.env.PATH,
        useBwrapArgsFile,
        ...(pin ? { pinnedReadOnlyDirectory: pin } : {}),
      });
      expect(launch).not.toBeNull();
      activeCleanup = () => launch!.cleanup();
      return launch!;
    }
    function run(launch: NonNullable<ReturnType<typeof prepareDirectSandbox>>, timeout = 15_000) {
      return spawnSync(launch.bin, launch.args, { encoding: 'utf8', timeout });
    }

    try {
      const ordinary = makeLaunch(true);
      const normal = run(ordinary);
      expect(normal.status, normal.stderr).toBe(0);
      expect(normal.stdout).toBe('original-plugin-cache\n');
      ordinary.cleanup();
      activeCleanup = undefined;

      const attacked = makeLaunch();
      // This is the check→exec TOCTOU window: prepare has returned a complete
      // policy, but the backend has not executed its launcher yet.
      renameSync(plugins, heldOriginal);
      symlinkSync(privateDir, plugins, 'dir');
      const result = run(attacked);
      expect(result.status, result.stdout).not.toBe(0);
      expect(result.stdout).not.toContain('cross-boundary-secret');
      expect(readFileSync(join(privateDir, 'secret.txt'), 'utf8')).toBe('cross-boundary-secret\n');
      attacked.cleanup();
      activeCleanup = undefined;

      unlinkSync(plugins);
      renameSync(heldOriginal, plugins);
      const fifoLaunch = makeLaunch();
      renameSync(plugins, heldOriginal);
      expect(spawnSync('mkfifo', [plugins]).status).toBe(0);
      // A FIFO must fail in the launcher itself. Reaching spawnSync's timeout
      // means its open(2) blocked before the directory identity check.
      const fifoResult = run(fifoLaunch, 700);
      expect(fifoResult.error).toBeUndefined();
      expect(fifoResult.status, fifoResult.stderr).not.toBe(0);
    } finally {
      cleanupAll();
    }
  }, 20_000);
});
