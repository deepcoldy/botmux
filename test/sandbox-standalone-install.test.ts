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
  filterSelfBinaryExecEntries,
  selectCliExecutableCarveBin,
} from '../src/adapters/cli/install-root-masks.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { buildCliExecutableReadCarveOuts } from '../src/adapters/cli/read-isolation.js';
import { execEntriesWithCliIdentityShell } from '../src/utils/child-env.js';
import { prepareDirectSandbox } from '../src/adapters/backend/sandbox.js';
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
    // Virtual ALLOW/bind entries are dropped (no host source), ...
    expect(profile).not.toContain('(allow file-read* (subpath "/$bunfs"');
    expect(profile).not.toContain('/$bunfs/root/cli.js');
    expect(profile).not.toContain('/$bunfs/root/final');
    expect(profile).not.toContain('/$bunfs/root/carve');
    expect(profile).not.toContain('^/$bunfs/root/write$');
    // ... but virtual DENY constraints are retained as security rules.
    expect(profile).toContain('(deny file-read* (subpath "/$bunfs/root/deny"))');
    expect(profile).toContain('(deny file-read* (regex #"^/$bunfs/root/deny$"))');
    expect(profile).toContain('(deny file-write-unlink (literal "/$bunfs/root"))');
    expect(profile).toContain('(allow file-read* (subpath "/opt/botmux/botmux"))');
    expect(profile).toContain('^/tmp/real$');
  });

  it.each(['linux', 'darwin'] as const)(
    'explicitly rejects a virtual DENY in user config instead of materialising it on the host on %s',
    platform => {
      // A virtual deny cannot be realised by the host sandbox: under a read-write
      // '/' ancestor bwrap/createMaskMount would mkdir /$bunfs on the host
      // (EACCES unprivileged, host-root mountpoint as root). Fail the config
      // closed with a typed error rather than silently dropping or half-applying it.
      expect(() => buildFsPolicy(context(platform, {
        userPaths: { readWrite: ['/'], deny: ['/$bunfs/private'] },
      }))).toThrowError(/sandbox-path-bun-virtual-fs|private virtual filesystem/);
    },
  );

  it('does not reject a virtual ALLOW in user config (dropped as an unusable bind source)', () => {
    const policy = buildFsPolicy(context('linux', {
      userPaths: { readOnly: ['/$bunfs/root/user'] },
    }));
    expect(JSON.stringify(policy)).not.toContain('$bunfs');
  });

  it('keeps a virtual deny at the raw compiler boundary when an ancestor allow is reachable', () => {
    const policy: FsPolicy = {
      rules: [
        { path: '/', access: 'readWrite', source: 'user' },
        { path: '/$bunfs/private', access: 'deny', source: 'user' },
      ],
      net: true,
      writeRegexes: [],
      denyRegexes: [],
    };
    const compiled = compileToBwrap(policy, {
      emptyDir: '/tmp/botmux-empty', emptiesDir: '/tmp/botmux-empties', chdir: '/tmp',
    });
    expect(compiled.maskMounts.some(m => m.path === '/$bunfs/private')).toBe(true);
    expect(compileToSeatbelt(policy)).toContain('(deny file-read* (subpath "/$bunfs/private"))');
  });

  it.skipIf(process.platform !== 'linux' || !bwrapUsable)(
    'prepareDirectSandbox refuses a virtual-FS deny mask without creating /$bunfs on the host',
    () => {
      const root = scratch();
      const data = join(root, 'data');
      mkdirSync(data, { recursive: true });
      const hostVirtualBefore = existsSync('/$bunfs');
      // Hand-built policy bypasses buildFsPolicy's config rejection; the
      // prepare lifecycle must still fail closed before host pre-creation.
      const policy: FsPolicy = {
        rules: [
          { path: '/', access: 'readWrite', source: 'user' },
          { path: '/$bunfs/private', access: 'deny', source: 'user' },
        ],
        net: true,
        writeRegexes: [],
        denyRegexes: [],
      };
      const plan = prepareDirectSandbox({
        sessionId: 'virtual-deny-lifecycle',
        dataDir: data,
        policy,
        home: root,
        chdir: root,
        cliBin: '/bin/sh',
        cliArgs: ['-c', 'true'],
      });
      expect(plan).toBeNull();
      // The guard must not materialise the virtual root on the real host.
      expect(existsSync('/$bunfs')).toBe(hostVirtualBefore);
      if (!hostVirtualBefore) expect(existsSync('/$bunfs')).toBe(false);
    },
  );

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

describe('filterSelfBinaryExecEntries — standalone self runner parent-dir leak', () => {
  it('drops the self binary but keeps genuine second-stage CLI entries', () => {
    const canonicalize = (p: string) => p;
    const out = filterSelfBinaryExecEntries(
      ['/opt/botmux/bin/botmux', '/usr/local/bin/codex'],
      { standaloneBinary: true, installRoot: '/opt/botmux/bin/botmux', canonicalize },
    );
    expect(out).toEqual(['/usr/local/bin/codex']);
  });

  it('resolves symlinks before comparing to the canonical install root', () => {
    const out = filterSelfBinaryExecEntries(
      ['/custom/bin/botmux-link', '/usr/bin/codex'],
      {
        standaloneBinary: true,
        installRoot: '/custom/real-botmux',
        canonicalize: (p) => (p === '/custom/bin/botmux-link' ? '/custom/real-botmux' : p),
      },
    );
    expect(out).toEqual(['/usr/bin/codex']);
  });

  it('is a no-op for source/npm layouts', () => {
    const entries = ['/root/.bun/bin/bun', '/opt/botmux/dist/worker.js'];
    expect(filterSelfBinaryExecEntries(entries, {
      standaloneBinary: false,
      installRoot: '/opt/botmux',
      canonicalize: (p) => p,
    })).toEqual(entries);
  });

  it('keeps a resolvedBin === process.execPath adapter from granting the sibling dir', () => {
    asCompiledBinary();
    const fixture = binaryFixture();
    // Hermetic stand-in for a genuine second-stage CLI binary (e.g. the real
    // codex bin): the host may not have `codex` on PATH in CI, so do not call
    // adapter.sandboxExtraExecPaths(), which resolves the host binary.
    const extraBinDir = join(fixture.root, 'real-cli');
    mkdirSync(extraBinDir, { recursive: true });
    const extraBin = join(extraBinDir, 'codex');
    writeFileSync(extraBin, '#!/bin/sh\n');
    chmodSync(extraBin, 0o755);

    const safeCanonical = (p: string): string => {
      try { return realpathSync(p); } catch { return p; }
    };
    const savedExecPath = process.execPath;
    try {
      process.execPath = fixture.execPath;
      const adapter = createCodexAppAdapter();
      expect(adapter.resolvedBin).toBe(fixture.execPath);

      const layout = resolveSandboxInstallLayout({
        workerModuleUrl: BUNFS_WORKER_URL,
        execPath: fixture.execPath,
      });
      // Mirror worker.ts's exact exec-dir composition.
      const rawEntries = [
        adapter.resolvedBin,
        ...layout.parentDirExecPaths,
        extraBin,
      ];
      const filtered = filterSelfBinaryExecEntries(rawEntries, {
        standaloneBinary: layout.standaloneBinary,
        installRoot: layout.installRoot,
        canonicalize: safeCanonical,
      });
      const execDirs = execEntriesWithCliIdentityShell(filtered, {})
        .filter((p): p is string => typeof p === 'string' && !!p)
        .map(p => dirname(safeCanonical(p)));

      // The real second-stage CLI bin dir is retained; the self binary's parent
      // and the symlink bin dir are not granted.
      expect(execDirs).toContain(extraBinDir);
      expect(execDirs).not.toContain(dirname(fixture.installRoot));
      expect(execDirs).not.toContain(fixture.binDir);

      const policy = buildFsPolicy(context('linux', {
        botmuxInstallRoot: layout.installRoot,
        execPaths: execDirs,
      }));
      expect(accessForPath(policy.rules, fixture.installRoot).access).toBe('readOnly');
      expect(accessForPath(policy.rules, extraBin).access).toBe('readOnly');
      expect(accessForPath(policy.rules, fixture.sibling).access).toBe('none');
      expect(accessForPath(policy.rules, fixture.binDir).access).toBe('none');
    } finally {
      process.execPath = savedExecPath;
    }
  });
});

describe('selectCliExecutableCarveBin — qoder self-derived carve', () => {
  const id = (p: string) => p;
  it('uses the real second-stage qoder bin when resolvedBin is the standalone self binary', () => {
    const out = selectCliExecutableCarveBin({
      standaloneBinary: true,
      installRoot: '/custom/real-botmux',
      resolvedBin: '/custom/bin/botmux-link',
      extraExecPaths: ['/real-qoder/qodercli'],
      canonicalize: (p) => (p === '/custom/bin/botmux-link' ? '/custom/real-botmux' : p),
    });
    expect(out).toBe('/real-qoder/qodercli');
  });

  it('returns empty when the only candidate is the self binary', () => {
    const out = selectCliExecutableCarveBin({
      standaloneBinary: true,
      installRoot: '/home/u/.qoder/bin/botmux',
      resolvedBin: '/home/u/.qoder/bin/botmux',
      extraExecPaths: [],
      canonicalize: id,
    });
    expect(out).toBe('');
  });

  it('keeps the adapter bin for source/npm layouts', () => {
    const out = selectCliExecutableCarveBin({
      standaloneBinary: false,
      installRoot: '/opt/botmux',
      resolvedBin: '/root/.bun/bin/bun',
      extraExecPaths: ['/usr/bin/qodercli'],
      canonicalize: id,
    });
    expect(out).toBe('/root/.bun/bin/bun');
  });

  it('qoder: no ~/.qoder/bin carve when the real qoder lives outside it (sibling stays denied)', () => {
    const root = scratch();
    const home = join(root, 'home');
    const qoderBin = join(home, '.qoder', 'bin');
    mkdirSync(qoderBin, { recursive: true });
    const selfBin = join(qoderBin, 'botmux');
    writeFileSync(selfBin, '#!/bin/sh\n'); chmodSync(selfBin, 0o755);
    const sibling = join(qoderBin, 'unrelated');
    writeFileSync(sibling, 'secret');
    const realQoderDir = join(root, 'real-qoder');
    mkdirSync(realQoderDir, { recursive: true });
    const realQoder = join(realQoderDir, 'qodercli');
    writeFileSync(realQoder, '#!/bin/sh\n'); chmodSync(realQoder, 0o755);

    const safe = (p: string) => { try { return realpathSync(p); } catch { return p; } };
    const carveBin = selectCliExecutableCarveBin({
      standaloneBinary: true,
      installRoot: safe(selfBin),
      resolvedBin: selfBin,
      extraExecPaths: [realQoder],
      canonicalize: safe,
    });
    const carve = buildCliExecutableReadCarveOuts({ homeDir: home, cliId: 'qodercli', resolvedBin: carveBin });
    expect(carve).toEqual([]);

    // Worker merges execCarve into execPaths; with an empty carve the
    // ~/.qoder/bin tree is not granted, so a sibling stays inaccessible.
    const policy = buildFsPolicy(context('linux', {
      homeDir: home,
      botmuxHome: join(home, '.botmux'),
      execPaths: carve,
      mandatoryDenyPaths: [join(home, '.qoder')],
    }));
    expect(policy.rules.some(r => r.path === qoderBin && r.access === 'readOnly')).toBe(false);
    expect(accessForPath(policy.rules, sibling).access).toBe('deny');
  });

  it('qoder: standard layout still carves ~/.qoder/bin from the real qoder binary', () => {
    const root = scratch();
    const home = join(root, 'home');
    const qoderBin = join(home, '.qoder', 'bin');
    mkdirSync(qoderBin, { recursive: true });
    const realQoder = join(qoderBin, 'qodercli');
    writeFileSync(realQoder, '#!/bin/sh\n'); chmodSync(realQoder, 0o755);
    const selfBin = join(home, '.botmux', 'bin', 'botmux');
    mkdirSync(dirname(selfBin), { recursive: true });
    writeFileSync(selfBin, '#!/bin/sh\n'); chmodSync(selfBin, 0o755);

    const safe = (p: string) => { try { return realpathSync(p); } catch { return p; } };
    const carveBin = selectCliExecutableCarveBin({
      standaloneBinary: true,
      installRoot: safe(selfBin),
      resolvedBin: selfBin,
      extraExecPaths: [realQoder],
      canonicalize: safe,
    });
    const carve = buildCliExecutableReadCarveOuts({ homeDir: home, cliId: 'qodercli', resolvedBin: carveBin });
    expect(carve.map(safe)).toContain(safe(qoderBin));
  });
});
