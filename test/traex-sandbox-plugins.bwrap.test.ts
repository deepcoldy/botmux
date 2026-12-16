import { describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFsPolicy } from '../src/adapters/cli/fs-policy.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { prepareDirectSandbox } from '../src/adapters/backend/sandbox.js';
import * as systemBwrap from '../src/core/system-bwrap.js';
import { hostBwrap } from './helpers/host-bwrap.js';

const bwrapUsable = process.platform === 'linux'
  && spawnSync(hostBwrap(), [
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    ...(existsSync('/lib') ? ['--ro-bind', '/lib', '/lib'] : []),
    ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
    '--unshare-user', '--unshare-pid', '/bin/true',
  ], { stdio: 'ignore' }).status === 0;
// The TOCTOU rejection guarantees only hold on a bwrap that supports
// --ro-bind-fd. On older bwrap the production code intentionally degrades to an
// ordinary path bind (covered by the dedicated fallback test below).
const fdPinUsable = bwrapUsable && systemBwrap.bwrapSupportsRoBindFd(hostBwrap());
const hasBinary = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0;
const helpHas = (bin: string, flags: string[]) => {
  const r = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: 5_000 });
  const help = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  return flags.every(flag => help.includes(flag));
};
// Mirror sandboxNetworkLaunch's own capability requirements so the real
// network test skips on present-but-too-old tooling rather than failing.
const hasNetworkToolchain = process.platform === 'linux'
  && ['slirp4netns', 'nft', 'ip', 'unshare'].every(hasBinary)
  && helpHas(hostBwrap(), ['--add-seccomp-fd', '--disable-userns'])
  && helpHas('slirp4netns', ['--disable-host-loopback', '--disable-dns'])
  && helpHas('unshare', ['--kill-child', '--mount-proc']);
const d = bwrapUsable ? describe : describe.skip;
const fdIt = fdPinUsable ? it : it.skip;
const fdItEach = fdPinUsable ? it.each([false, true]) : it.skip.each([false, true]);
const netIt = hasNetworkToolchain ? it : it.skip;

d('TRAE plugin cache mount identity (real bubblewrap)', () => {
  fdItEach('rejects replacement after policy generation and still mounts the original directory (argsFile=%s)', useBwrapArgsFile => {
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

  // The symlink/FIFO attacks are rejected by O_NOFOLLOW/O_DIRECTORY at open.
  // A replacement that is itself a REAL directory passes those flags, so the
  // helper's fstat dev/inode re-check is the only layer that stops it. This
  // case must go red if that identity comparison is neutered.
  fdIt('rejects a real-directory replacement whose identity changed before exec', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-realdir-')));
    const home = join(root, 'home');
    const traeHome = join(home, '.trae');
    const plugins = join(traeHome, 'plugins');
    const heldOriginal = join(traeHome, 'plugins-held');
    const replacement = join(root, 'replacement');
    const project = join(root, 'project');
    const dataDir = join(root, 'data');
    for (const dir of [plugins, replacement, project]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(plugins, 'cache.txt'), 'original-plugin-cache\n');
    writeFileSync(join(replacement, 'secret.txt'), 'real-dir-replacement-secret\n');
    const previousTraeHome = process.env.TRAE_HOME;
    process.env.TRAE_HOME = traeHome;
    let launch: ReturnType<typeof prepareDirectSandbox> | null = null;
    try {
      const adapter = createTraexAdapter('/bin/true');
      const env = { ...process.env, TRAE_HOME: traeHome };
      const pinnedPath = adapter.sandboxPinnedReadonlyPath?.(env)!;
      const identity = lstatSync(pinnedPath, { bigint: true });
      const pin = {
        path: realpathSync(pinnedPath),
        device: identity.dev.toString(),
        inode: identity.ino.toString(),
      };
      const readonlyRoots = [
        ...(adapter.sandboxReadonlyPaths?.(env) ?? []),
        pinnedPath,
      ].filter(p => existsSync(p)).map(p => realpathSync(p));
      const policy = buildFsPolicy({
        platform: 'linux', homeDir: home,
        botmuxHome: join(home, '.botmux'), sessionDataDir: dataDir,
        sessionId: 'trae-plugin-realdir', workingDir: project,
        currentAppId: 'cli_trae', botHome: join(home, '.botmux/bots/cli_trae'),
        redirectedCliData: true, execPaths: [], authPaths: [],
        readonlyRoots, net: true, writeRegexes: [],
      });
      policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
      launch = prepareDirectSandbox({
        sessionId: 'trae-plugin-realdir', dataDir, policy, chdir: project, home,
        cliBin: '/bin/sh', cliArgs: ['-c', `cat ${JSON.stringify(join(plugins, 'secret.txt'))}`],
        effectivePath: process.env.PATH,
        pinnedReadOnlyDirectory: pin,
      });
      expect(launch).not.toBeNull();
      // prepare has captured the original identity; swap in a different real dir.
      renameSync(plugins, heldOriginal);
      renameSync(replacement, plugins);
      const result = spawnSync(launch!.bin, launch!.args, { encoding: 'utf8', timeout: 15_000 });
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stdout).not.toContain('real-dir-replacement-secret');
    } finally {
      try { launch?.cleanup(); } catch { /* best effort */ }
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  // On bwrap builds without --ro-bind-fd (pre-0.10 / un-backported 0.8/0.9)
  // the launch must still work via the ordinary path bind, rather than die on
  // "Unknown option". Both inline and tmux args-file shapes degrade.
  it.each([false, true])('falls back to ordinary path bind without --ro-bind-fd (argsFile=%s)', useBwrapArgsFile => {
    const probe = vi.spyOn(systemBwrap, 'bwrapSupportsRoBindFd').mockReturnValue(false);
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-fallback-')));
    const home = join(root, 'home');
    const traeHome = join(home, '.trae');
    const plugins = join(traeHome, 'plugins');
    const project = join(root, 'project');
    const dataDir = join(root, 'data');
    for (const dir of [plugins, project]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(plugins, 'cache.txt'), 'original-plugin-cache\n');
    const previousTraeHome = process.env.TRAE_HOME;
    process.env.TRAE_HOME = traeHome;
    let launch: ReturnType<typeof prepareDirectSandbox> | null = null;
    try {
      const adapter = createTraexAdapter('/bin/true');
      const env = { ...process.env, TRAE_HOME: traeHome };
      const pinnedPath = adapter.sandboxPinnedReadonlyPath?.(env)!;
      const identity = lstatSync(pinnedPath, { bigint: true });
      const pin = {
        path: realpathSync(pinnedPath),
        device: identity.dev.toString(),
        inode: identity.ino.toString(),
      };
      const readonlyRoots = [
        ...(adapter.sandboxReadonlyPaths?.(env) ?? []),
        pinnedPath,
      ].filter(p => existsSync(p)).map(p => realpathSync(p));
      const policy = buildFsPolicy({
        platform: 'linux', homeDir: home,
        botmuxHome: join(home, '.botmux'), sessionDataDir: dataDir,
        sessionId: 'trae-plugin-fallback', workingDir: project,
        currentAppId: 'cli_trae', botHome: join(home, '.botmux/bots/cli_trae'),
        redirectedCliData: true, execPaths: [], authPaths: [],
        readonlyRoots, net: true, writeRegexes: [],
      });
      policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
      launch = prepareDirectSandbox({
        sessionId: 'trae-plugin-fallback', dataDir, policy, chdir: project, home,
        cliBin: '/bin/sh', cliArgs: ['-c', `cat ${JSON.stringify(join(plugins, 'cache.txt'))}`],
        effectivePath: process.env.PATH, useBwrapArgsFile,
        pinnedReadOnlyDirectory: pin,
      });
      expect(launch).not.toBeNull();
      const argv = [launch!.bin, ...launch!.args];
      expect(argv).not.toContain('--ro-bind-fd');
      expect(argv).not.toContain('botmux-isolation-pinned');
      const optionBytes = useBwrapArgsFile && (launch as { argsFile?: string }).argsFile
        ? readFileSync((launch as { argsFile: string }).argsFile, 'utf8').split('\0')
        : launch!.args;
      expect(optionBytes).not.toContain('--ro-bind-fd');
      expect(optionBytes.some((arg, i) =>
        arg === '--ro-bind' && optionBytes[i + 1] === pin.path && optionBytes[i + 2] === pin.path)).toBe(true);
      const result = spawnSync(launch!.bin, launch!.args, { encoding: 'utf8', timeout: 15_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('original-plugin-cache\n');
    } finally {
      probe.mockRestore();
      try { launch?.cleanup(); } catch { /* best effort */ }
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  // The mount helper must forward parent fd 5 when bwrap reads a stacked
  // seccomp filter from it (network policy) or an args file. A plain argv
  // assertion cannot catch the descriptor being replaced by /dev/null, so this
  // drives the real built helper with a pipe on fd 5.
  it('forwards descriptor 5 to bwrap for --add-seccomp-fd 5', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-fd5-')));
    const dir = join(root, 'plugins');
    mkdirSync(dir, { recursive: true });
    const identity = lstatSync(dir, { bigint: true });
    const helper = join(process.cwd(), 'dist', 'sandbox-mount-launcher.js');
    const marker = 'fd5-seccomp-marker';
    const script = 'read -r line <&5; printf "%s" "$line"';
    const child = spawn(process.execPath, [
      helper, dir, identity.dev.toString(), identity.ino.toString(),
      '/bin/sh', '-c', script, 'sh', '--add-seccomp-fd', '5',
    ], { stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.stdout?.on('error', () => { /* child teardown can reset the pipe */ });
    child.stderr?.on('error', () => { /* child teardown can reset the pipe */ });
    const fd5 = child.stdio[5] as unknown as { write: (s: string) => void; end: () => void; on: (...args: unknown[]) => void } | null;
    fd5?.on('error', () => { /* peer may close first */ });
    fd5?.write(`${marker}\n`);
    fd5?.end();
    let code: number | null = null;
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } resolve(null); }, 15_000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', exitCode => { clearTimeout(timer); resolve(exitCode); });
      });
    } finally {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      rmSync(root, { recursive: true, force: true });
    }
    expect(code, stderr).toBe(0);
    expect(stdout).toBe(marker);
  }, 20_000);

  // Companion negative: a CLI business option shaped like an fd option AFTER
  // bwrap's `--` must not make the helper inherit its own fd 5 into the child.
  // The marker written to the helper's fd 5 pipe must therefore not be read.
  it('does not forward fd5 when the matching option only occurs after --', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-fd5-neg-')));
    const dir = join(root, 'plugins');
    mkdirSync(dir, { recursive: true });
    const identity = lstatSync(dir, { bigint: true });
    const helper = join(process.cwd(), 'dist', 'sandbox-mount-launcher.js');
    const script = 'read -r line <&5; printf "read=[%s]" "$line"';
    const child = spawn(process.execPath, [
      helper, dir, identity.dev.toString(), identity.ino.toString(),
      '/bin/sh', '-c', script, 'sh', '--', '--seccomp', '5',
    ], { stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.stdout?.on('error', () => { /* child teardown can reset the pipe */ });
    child.stderr?.on('error', () => { /* child teardown can reset the pipe */ });
    const fd5 = child.stdio[5] as unknown as { write: (s: string) => void; end: () => void; on: (...args: unknown[]) => void } | null;
    fd5?.on('error', () => { /* peer may close first */ });
    fd5?.write('RUNTIME-FD-MARKER\n');
    fd5?.end();
    let code: number | null = null;
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } resolve(null); }, 15_000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', exitCode => { clearTimeout(timer); resolve(exitCode); });
      });
    } finally {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      rmSync(root, { recursive: true, force: true });
    }
    expect(code, stderr).toBe(0);
    expect(stdout).toBe('read=[]');
  }, 20_000);

  // End-to-end descriptor regression for network policy + fd pin. The network
  // runner feeds its second seccomp filter on fd 5; before the helper forwarded
  // it this combination exited 1 with "Can't read seccomp data: Bad file
  // descriptor". Skipped where the network toolchain/namespaces are unavailable.
  netIt('boots the pinned plugin mount together with the real network policy', async () => {
    // The network runner resolves its own entry relative to the sandbox module
    // URL; against src/ under Node that maps to a nonexistent src/*.js, so (like
    // sandbox-network-linux.test.ts) exercise the built entry for this real launch.
    const { prepareDirectSandbox: prepareDistSandbox } = await import('../dist/adapters/backend/sandbox.js');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-netpin-')));
    const home = join(root, 'home');
    const traeHome = join(home, '.trae');
    const plugins = join(traeHome, 'plugins');
    const project = join(root, 'project');
    const dataDir = join(root, 'data');
    mkdirSync(plugins, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(join(plugins, 'cache.txt'), 'network-pinned-cache\n');
    const previousTraeHome = process.env.TRAE_HOME;
    process.env.TRAE_HOME = traeHome;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let launch: any = null;
    try {
      const adapter = createTraexAdapter('/bin/true');
      const env = { ...process.env, TRAE_HOME: traeHome };
      const pinnedPath = adapter.sandboxPinnedReadonlyPath?.(env)!;
      const identity = lstatSync(pinnedPath, { bigint: true });
      const pin = { path: realpathSync(pinnedPath), device: identity.dev.toString(), inode: identity.ino.toString() };
      const readonlyRoots = [
        ...(adapter.sandboxReadonlyPaths?.(env) ?? []),
        pinnedPath,
      ].filter(p => existsSync(p)).map(p => realpathSync(p));
      const policy = buildFsPolicy({
        platform: 'linux', homeDir: home,
        botmuxHome: join(home, '.botmux'), sessionDataDir: dataDir,
        sessionId: 'trae-plugin-netpin', workingDir: project,
        currentAppId: 'cli_trae', botHome: join(home, '.botmux/bots/cli_trae'),
        redirectedCliData: true, execPaths: [], authPaths: [],
        readonlyRoots, net: true, writeRegexes: [],
      });
      policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
      launch = prepareDistSandbox({
        sessionId: 'trae-plugin-netpin', dataDir, policy, chdir: project, home,
        cliBin: '/bin/sh', cliArgs: ['-c', `cat ${JSON.stringify(join(plugins, 'cache.txt'))}`],
        effectivePath: process.env.PATH,
        networkPolicy: { version: 1, public: { mode: 'allow' }, private: { mode: 'allow' } },
        pinnedReadOnlyDirectory: pin,
      });
      expect(launch).not.toBeNull();
      const result = spawnSync(launch!.bin, launch!.args, { encoding: 'utf8', timeout: 60_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('network-pinned-cache\n');
    } finally {
      try { launch?.cleanup(); } catch { /* best effort */ }
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
