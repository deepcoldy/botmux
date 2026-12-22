import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  accessForPath,
  buildFsPolicy,
  compileToBwrap,
  compileToSeatbelt,
  normalizeFsPath,
  type FsPolicy,
  type FsPolicyContext,
} from '../src/adapters/cli/fs-policy.js';
import {
  botmuxInstallRootMaskPaths,
  resolveSandboxInstallLayout,
} from '../src/adapters/cli/install-root-masks.js';
import { compileHostBwrap, hostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';

const BUNFS_ENTRY = '/$bunfs/root/cli.js';
const BUNFS_WORKER_URL = 'file:///$bunfs/root/worker.js';
const scratches: string[] = [];
let originalEntry: string | undefined;

beforeEach(() => {
  originalEntry = process.argv[1];
});

afterEach(() => {
  if (originalEntry === undefined) process.argv.splice(1, 1);
  else process.argv[1] = originalEntry;
  while (scratches.length) rmSync(scratches.pop()!, { recursive: true, force: true });
});

function asCompiledBinary(): void {
  process.argv[1] = BUNFS_ENTRY;
}

function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-standalone-sandbox-')));
  scratches.push(root);
  return root;
}

function binaryFixture() {
  const root = scratch();
  const binDir = join(root, 'user-bin');
  mkdirSync(binDir, { recursive: true });
  const installRoot = join(root, 'real-botmux');
  copyFileSync(realpathSync('/bin/sh'), installRoot);
  chmodSync(installRoot, 0o755);
  const execPath = join(binDir, 'botmux');
  symlinkSync(installRoot, execPath);
  const sibling = join(binDir, 'unrelated-secret');
  writeFileSync(sibling, 'fake-not-a-secret');
  return { root, binDir, execPath, installRoot, sibling };
}

function context(platform: 'linux' | 'darwin', overrides: Partial<FsPolicyContext> = {}): FsPolicyContext {
  const homeDir = platform === 'linux' ? '/home/u' : '/Users/u';
  const botmuxHome = `${homeDir}/.botmux`;
  return {
    platform,
    homeDir,
    botmuxHome,
    defaultBotmuxHome: botmuxHome,
    sessionDataDir: `${botmuxHome}/data`,
    sessionId: 'standalone-session',
    workingDir: `${homeDir}/proj`,
    currentAppId: 'cli_self',
    botHome: `${botmuxHome}/bots/cli_self`,
    loadedBotsConfigPath: `${botmuxHome}/bots.json`,
    redirectedCliData: true,
    net: true,
    ...overrides,
  };
}

const bwrapUsable = process.platform === 'linux'
  && spawnSync(hostBwrap(), [
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    ...(existsSync('/lib') ? ['--ro-bind', '/lib', '/lib'] : []),
    ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
    '--unshare-user', '--unshare-pid', '/bin/true',
  ], { stdio: 'ignore' }).status === 0;

describe('standalone sandbox install layout', () => {
  it('keeps the source/npm checkout, dependency and interpreter-directory grants', () => {
    expect(resolveSandboxInstallLayout({
      workerModuleUrl: 'file:///opt/botmux/dist/worker.js',
      execPath: '/usr/bin/node',
      standalone: false,
      canonicalize: path => path,
    })).toEqual({
      installRoot: '/opt/botmux',
      dependencyRoot: '/opt/botmux/node_modules',
      standaloneBinary: false,
      parentDirExecPaths: ['/usr/bin/node'],
    });
  });

  it('uses isStandaloneBinary plus a virtual worker URL and grants only realpath(execPath)', () => {
    asCompiledBinary();
    const fixture = binaryFixture();
    const layout = resolveSandboxInstallLayout({
      workerModuleUrl: BUNFS_WORKER_URL,
      execPath: fixture.execPath,
    });
    expect(layout).toEqual({ installRoot: fixture.installRoot, standaloneBinary: true, parentDirExecPaths: [] });
    expect(layout.installRoot).not.toBe(dirname(fixture.execPath));
    expect(botmuxInstallRootMaskPaths(layout.installRoot)).toEqual({ paths: [] });
  });

  it('treats a virtual module URL as an independent standalone signal', () => {
    const fixture = binaryFixture();
    const layout = resolveSandboxInstallLayout({
      workerModuleUrl: BUNFS_WORKER_URL,
      execPath: fixture.execPath,
      standalone: false,
    });
    expect(layout.installRoot).toBe(fixture.installRoot);
    expect(layout.parentDirExecPaths).toEqual([]);
  });

  it('refuses to turn a virtual or non-file executable into a host grant', () => {
    for (const execPath of ['/$bunfs/root/botmux', '/']) {
      expect(() => resolveSandboxInstallLayout({
        workerModuleUrl: BUNFS_WORKER_URL,
        execPath,
        standalone: true,
      })).toThrow(/not a real host file/);
    }
  });
});

describe('Bun virtual filesystem policy boundary', () => {
  it.each(['linux', 'darwin'] as const)('drops virtual paths from buildFsPolicy and both compilers on %s', platform => {
    const options = context(platform, {
      botmuxInstallRoot: '/$bunfs',
      botmuxInstallRootMaskPaths: ['/$bunfs/.env'],
      execPaths: ['/$bunfs/root'],
      readonlyRoots: ['/$bunfs/root/node_modules'],
      mandatoryReadOnlyPaths: ['/$bunfs/root/mandatory'],
      userPaths: { readOnly: ['/$bunfs/root/user'] },
    });
    const policy = buildFsPolicy(options);
    expect(JSON.stringify(policy)).not.toContain('$bunfs');
    expect(policy.rules.some(rule => rule.source === 'internal' && rule.path === '/')).toBe(false);

    const compiled = compileToBwrap(policy, {
      emptyDir: '/tmp/botmux-empty', emptiesDir: '/tmp/botmux-empties', chdir: options.workingDir,
    });
    expect(compiled.args.join('\0')).not.toContain('$bunfs');
    expect(compileToSeatbelt(policy)).not.toContain('$bunfs');
  });

  it.each(['linux', 'darwin'] as const)('never widens the install grant to / or the whole home on %s', platform => {
    const homeDir = platform === 'linux' ? '/home/u' : '/Users/u';
    for (const botmuxInstallRoot of ['/', homeDir]) {
      const policy = buildFsPolicy(context(platform, { botmuxInstallRoot }));
      expect(policy.rules.some(rule => rule.source === 'internal' && rule.path === botmuxInstallRoot)).toBe(false);
    }
  });

  it('filters hand-built policies at both compiler boundaries while preserving real entries', () => {
    const policy: FsPolicy = {
      rules: [
        { path: '/$bunfs', access: 'readOnly', source: 'internal' },
        { path: '/$bunfs/root/cli.js', access: 'readOnly', source: 'internal' },
        { path: '/opt/botmux/botmux', access: 'readOnly', source: 'internal' },
      ],
      net: true,
      writeRegexes: ['^/$bunfs/root/write$', '^/tmp/real$'],
      denyRegexes: ['^/$bunfs/root/deny$'],
      finalReadOnlyPaths: ['/$bunfs/root/final', '/opt/botmux/botmux'],
      finalDenyPaths: ['/$bunfs/root/deny'],
      finalReadOnlyCarvePaths: ['/$bunfs/root/carve'],
      pinnedDirs: ['/$bunfs/root'],
    };
    const compiled = compileToBwrap(policy, {
      emptyDir: '/tmp/botmux-empty', emptiesDir: '/tmp/botmux-empties', chdir: '/tmp',
      symlinks: [
        { path: '/$bunfs/bin', target: '/usr/bin' },
        { path: '/bin', target: '/$bunfs/usr/bin' },
      ],
    });
    expect(compiled.args.join('\0')).not.toContain('$bunfs');
    expect(compiled.args).toContain('/opt/botmux/botmux');

    const profile = compileToSeatbelt(policy);
    expect(profile).not.toContain('$bunfs');
    expect(profile).toContain('(allow file-read* (subpath "/opt/botmux/botmux"))');
    expect(profile).toContain('^/tmp/real$');
  });

  it('normalizes virtual paths as unusable host paths', () => {
    expect(normalizeFsPath('/$bunfs')).toBeNull();
    expect(normalizeFsPath('/$bunfs/root/worker.js')).toBeNull();
    expect(normalizeFsPath('/$bunfs-real/path')).toBe('/$bunfs-real/path');
  });
});

describe('standalone executable sandbox access', () => {
  it('keeps the exact executable readable without granting its bin directory or siblings', () => {
    asCompiledBinary();
    const fixture = binaryFixture();
    const layout = resolveSandboxInstallLayout({ workerModuleUrl: BUNFS_WORKER_URL, execPath: fixture.execPath });
    const options = context('linux', {
      botmuxInstallRoot: layout.installRoot,
      execPaths: layout.parentDirExecPaths.map(path => dirname(path)),
    });
    const policy = buildFsPolicy(options);
    expect(accessForPath(policy.rules, fixture.installRoot).access).toBe('readOnly');
    expect(accessForPath(policy.rules, fixture.sibling).access).toBe('none');

    const compiled = compileToBwrap(policy, {
      emptyDir: '/tmp/botmux-empty', emptiesDir: '/tmp/botmux-empties', chdir: options.workingDir,
    });
    expect(compiled.args).toContain(fixture.installRoot);
    expect(compiled.args).not.toContain(fixture.binDir);
    const profile = compileToSeatbelt(policy);
    expect(profile).toContain(`(allow file-read* (subpath "${fixture.installRoot}"))`);
    expect(profile).not.toContain(`(allow file-read* (subpath "${fixture.binDir}"))`);
  });

  it.skipIf(!bwrapUsable)('executes the real single-file entry in bwrap without a virtual-path ENOENT or sibling mount', () => {
    asCompiledBinary();
    const fixture = binaryFixture();
    const layout = resolveSandboxInstallLayout({ workerModuleUrl: BUNFS_WORKER_URL, execPath: fixture.execPath });
    const homeDir = join(fixture.root, 'home');
    const botmuxHome = join(homeDir, '.botmux');
    const workingDir = join(fixture.root, 'proj');
    for (const dir of [homeDir, join(botmuxHome, 'data'), join(botmuxHome, 'bots/cli_self'), workingDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const policy = buildFsPolicy({
      platform: 'linux', homeDir, botmuxHome, defaultBotmuxHome: botmuxHome,
      sessionDataDir: join(botmuxHome, 'data'), sessionId: 'standalone-bwrap',
      workingDir, currentAppId: 'cli_self', botHome: join(botmuxHome, 'bots/cli_self'),
      loadedBotsConfigPath: join(botmuxHome, 'bots.json'), redirectedCliData: true,
      botmuxInstallRoot: layout.installRoot,
      execPaths: layout.parentDirExecPaths.map(path => dirname(path)),
      net: true,
    });
    // This smoke needs no deny masks: all fixture secrets are simply outside the
    // allow-listed tree. Keeping existing allows also mirrors the worker's filter.
    const launchPolicy: FsPolicy = {
      ...policy,
      rules: policy.rules.filter(rule => rule.access !== 'deny' && existsSync(rule.path)),
    };
    const emptyDir = join(fixture.root, 'empty');
    const emptiesDir = join(fixture.root, 'empties');
    mkdirSync(emptyDir, { recursive: true });
    mkdirSync(emptiesDir, { recursive: true });
    const symlinks: { path: string; target: string }[] = [];
    for (const path of ['/bin', '/lib', '/lib64', '/sbin', '/lib32', '/libx32']) {
      try { if (lstatSync(path).isSymbolicLink()) symlinks.push({ path, target: readlinkSync(path) }); } catch { /* absent */ }
    }
    const compiled = compileHostBwrap(launchPolicy, { symlinks, emptyDir, emptiesDir, chdir: workingDir });
    expect(compiled.args.join('\0')).not.toContain('$bunfs');
    expect(compiled.args).not.toContain(fixture.binDir);

    const result = spawnSync(...hostBwrapLaunch([
      ...compiled.args,
      layout.installRoot, '-c', 'printf "STANDALONE_OK\\n"; test ! -e "$1"', 'sh', fixture.sibling,
    ]), { encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('STANDALONE_OK');
  });
});
