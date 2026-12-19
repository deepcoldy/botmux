/**
 * Linux bwrap robustness (board #86):
 *   1. credential-only isolation gets its own /dev and the probe really uses it;
 *   2. the distro bwrap wins over a PATH one (Codex ships its own build);
 *   3. symlinked baseline dirs (/opt -> /data00/opt) are rebuilt as links;
 *   4. namespace refusals are recognised for the startup-failure notice.
 *
 * The bwrap-gated cases need a host that can create user + PID namespaces.
 * Run them inside isolate-run (with a spare procfs mounted, see the PR) —
 * never start a real sandbox on a shared host directly.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCredentialOnlySandboxArgs,
  CREDENTIAL_ONLY_PROBE_ARGS,
  prepareCredentialOnlySandbox,
  __testOnly_resetPidNamespaceProbe,
  bwrapNamespaceFailure,
  prepareDirectSandbox,
  probeHostCredentialIsolationMechanism,
} from '../src/adapters/backend/sandbox.js';
import { accessForPath, compileToBwrap, relocateSymlinkedBaselineRules, type FsRule } from '../src/adapters/cli/fs-policy.js';
import {
  __testOnly_resetBwrapWarnings,
  __testOnly_resetBwrapCapabilityCache,
  bwrapSupportsDisableUserns,
  bwrapUsernsSeal,
  bwrapSupportsRoBindFd,
  bwrapExecutable,
  bwrapNamespaceDocUrl,
  classifyBwrapNamespaceFailure,
  diagnoseSandboxNamespaceFailure,
  resolveBwrap,
  setuidRootBwrap,
  systemBwrapPath,
} from '../src/core/system-bwrap.js';
import { sandboxNamespaceNotice } from '../src/core/system-bwrap-notice.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { resolveStoredSandboxPaths } from '../src/services/sandbox-path-guard.js';

const linux = process.platform === 'linux';
const credentialBwrapUsable = linux && probeHostCredentialIsolationMechanism().mechanism === 'bwrap';
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function fakeExecutable(path: string): string {
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

describe('bwrap --disable-userns 能力探测', () => {
  const ok = { status: 0, signal: null };
  afterEach(__testOnly_resetBwrapCapabilityCache);

  it('按完整选项识别帮助文本，替换同路径文件后重新探测', () => {
    const root = tmp('bwrap-cap-');
    try {
      const path = fakeExecutable(join(root, 'bwrap'));
      const legacyHelp = 'usage: bwrap [OPTIONS...]\n  --cap-drop CAP\n';
      const readHelp = vi.fn()
        .mockReturnValueOnce({ ...ok, stdout: '--disable-userns-extra' })
        .mockReturnValueOnce({ ...ok, stderr: '--other\n  --disable-userns  description' })
        .mockReturnValueOnce({ ...ok, stdout: legacyHelp });
      expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(false);
      expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(false);
      renameSync(fakeExecutable(join(root, 'upgrade')), path);
      expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(true);
      expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(true);
      utimesSync(path, 1, 1);
      expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(false);
      expect(readHelp).toHaveBeenCalledTimes(3);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { status: 1, signal: null }, { ...ok, error: new Error('ENOENT') },
    { status: null, signal: 'SIGTERM' }, { status: null, signal: null, error: new Error('ETIMEDOUT') },
    { ...ok, stdout: '' }, { ...ok, stdout: ' \n\t ', stderr: '' },
  ])('探测失败或空输出时保留原生选项，下次继续探测 %j', failure => {
    const readHelp = vi.fn().mockReturnValueOnce(failure).mockReturnValue({ ...ok, stdout: 'usage: bwrap [OPTIONS...]\n' });
    expect(bwrapSupportsDisableUserns(process.execPath, { readHelp })).toBe(true);
    expect(bwrapSupportsDisableUserns(process.execPath, { readHelp })).toBe(false);
    expect(readHelp).toHaveBeenCalledTimes(2);
  });

  it('无法 stat 时使用本次帮助结果并跳过缓存', () => {
    const readHelp = vi.fn()
      .mockReturnValueOnce({ ...ok, stdout: 'usage: bwrap [OPTIONS...]\n' })
      .mockReturnValueOnce({ ...ok, stdout: '--disable-userns' });
    const path = join(process.execPath, 'missing');
    expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(false);
    expect(bwrapSupportsDisableUserns(path, { readHelp })).toBe(true);
  });
});

describe('bwrap userns 密封决策（setuid 感知）', () => {
  afterEach(__testOnly_resetBwrapCapabilityCache);
  const helpWithFlag = { status: 0 as const, signal: null, stdout: '  --disable-userns\n' };
  const helpLegacy = { status: 0 as const, signal: null, stdout: 'usage: bwrap [OPTIONS...]\n' };

  it('非 setuid 且帮助支持时走 native 配对', () => {
    const root = tmp('bwrap-seal-');
    try {
      const path = fakeExecutable(join(root, 'bwrap'));
      const decision = bwrapUsernsSeal(path, {
        readHelp: () => helpWithFlag,
        statFile: () => ({ mode: 0o100755, uid: 0 }),
      });
      expect(decision).toEqual({ seal: 'native', setuid: false });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('非 setuid 旧版走 seccomp 回退', () => {
    const root = tmp('bwrap-seal-');
    try {
      const path = fakeExecutable(join(root, 'bwrap'));
      const decision = bwrapUsernsSeal(path, {
        readHelp: () => helpLegacy,
        statFile: () => ({ mode: 0o100755, uid: 0 }),
      });
      expect(decision).toEqual({ seal: 'seccomp', setuid: false });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('setuid-root bwrap 即使帮助支持也强制 seccomp，避免 --unshare-user 的 uid map EINVAL', () => {
    const root = tmp('bwrap-seal-');
    try {
      const path = fakeExecutable(join(root, 'bwrap'));
      const decision = bwrapUsernsSeal(path, {
        readHelp: () => helpWithFlag,
        statFile: () => ({ mode: 0o104755, uid: 0 }),
      });
      expect(decision).toEqual({ seal: 'seccomp', setuid: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('bwrap --ro-bind-fd 能力探测', () => {
  const ok = { status: 0, signal: null };
  afterEach(__testOnly_resetBwrapCapabilityCache);

  it('识别 0.10+/Debian 安全回填的选项，旧帮助文本判为不支持', () => {
    const newHelp = '    --bind-fd FD DEST            Bind open directory or path fd on DEST\n'
      + '    --ro-bind-fd FD DEST         Bind open directory or path fd read-only on DEST\n';
    const oldHelp = 'usage: bwrap [OPTIONS...]\n  --ro-bind SRC DEST\n';
    const probe = (stdout: string) => bwrapSupportsRoBindFd('/usr/bin/bwrap', { readHelp: () => ({ ...ok, stdout }) });
    expect(probe(newHelp)).toBe(true);
    __testOnly_resetBwrapCapabilityCache();
    expect(probe(oldHelp)).toBe(false);
    __testOnly_resetBwrapCapabilityCache();
    // 不能把 --ro-bind 前缀误判成 --ro-bind-fd。
    expect(probe('  --ro-bind SRC DEST\n')).toBe(false);
  });

  it('空帮助视为明确不支持并缓存，不会误判前缀', () => {
    const readHelp = vi.fn().mockReturnValue({ ...ok, stdout: '' });
    expect(bwrapSupportsRoBindFd(process.execPath, { readHelp })).toBe(false);
    expect(bwrapSupportsRoBindFd(process.execPath, { readHelp })).toBe(false);
    expect(readHelp).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 1, signal: null }, { ...ok, error: new Error('ENOENT') },
    { status: null, signal: 'SIGTERM' },
  ])('探测失败时保守降级为普通 path bind，且不缓存、下次重新探测 %j', failure => {
    const readHelp = vi.fn().mockReturnValueOnce(failure).mockReturnValue({ ...ok, stdout: '  --ro-bind-fd FD DEST\n' });
    expect(bwrapSupportsRoBindFd(process.execPath, { readHelp })).toBe(false);
    expect(bwrapSupportsRoBindFd(process.execPath, { readHelp })).toBe(true);
    expect(readHelp).toHaveBeenCalledTimes(2);
  });
});

describe('bwrap executable resolution', () => {
  afterEach(() => { __testOnly_resetBwrapWarnings(); vi.restoreAllMocks(); });

  it('prefers the first existing system candidate over a bwrap earlier on PATH', () => {
    const root = tmp('bwrap-resolve-');
    const system = fakeExecutable(join(root, 'system-bwrap'));
    const pathDir = join(root, 'path');
    mkdirSync(pathDir);
    fakeExecutable(join(pathDir, 'bwrap'));
    const readVersion = vi.fn(() => 'bubblewrap 0.11.0 (built for Codex)');
    expect(resolveBwrap({
      candidates: [join(root, 'absent'), system],
      env: { PATH: pathDir },
      readVersion,
    })).toEqual({ path: system, system: true });
    expect(readVersion).not.toHaveBeenCalled();
  });

  it('falls back to PATH with a warning and names the Codex build', () => {
    const root = tmp('bwrap-resolve-');
    const pathDir = join(root, 'path');
    mkdirSync(pathDir);
    const onPath = fakeExecutable(join(pathDir, 'bwrap'));
    const codex = resolveBwrap({
      candidates: [join(root, 'absent')],
      env: { PATH: pathDir },
      readVersion: () => 'bubblewrap 0.11.0 (built for Codex)\n',
    });
    expect(codex?.path).toBe(onPath);
    expect(codex?.system).toBe(false);
    expect(codex?.warning).toContain(onPath);
    expect(codex?.warning).toMatch(/Codex-bundled/);

    const plain = resolveBwrap({
      candidates: [join(root, 'absent')],
      env: { PATH: pathDir },
      readVersion: () => 'bubblewrap 0.9.0',
    });
    expect(plain?.warning).toContain(onPath);
    expect(plain?.warning).not.toMatch(/Codex/);
  });

  it('names the bwrap it runs only when that one is setuid root', () => {
    const root = tmp('bwrap-resolve-');
    const system = fakeExecutable(join(root, 'system-bwrap'));
    const candidates = [system];
    expect(setuidRootBwrap({ candidates, statFile: () => ({ mode: 0o104755, uid: 0 }) })).toBe(system);
    expect(setuidRootBwrap({ candidates, statFile: () => ({ mode: 0o100755, uid: 0 }) })).toBeUndefined();
    // setuid to some other owner does not make bwrap create root's namespaces.
    expect(setuidRootBwrap({ candidates, statFile: () => ({ mode: 0o104755, uid: 1000 }) })).toBeUndefined();
    expect(setuidRootBwrap({ candidates: [join(root, 'absent')], env: { PATH: root } })).toBeUndefined();
  });

  it('returns undefined when no bwrap exists anywhere', () => {
    const root = tmp('bwrap-resolve-');
    expect(resolveBwrap({ candidates: [join(root, 'absent')], env: { PATH: root } })).toBeUndefined();
    expect(systemBwrapPath([join(root, 'absent')])).toBeUndefined();
  });

  it('skips a non-executable system candidate', () => {
    const root = tmp('bwrap-resolve-');
    const plain = join(root, 'not-exec');
    writeFileSync(plain, '');
    const good = fakeExecutable(join(root, 'good'));
    expect(systemBwrapPath([plain, good])).toBe(good);
  });

  it('logs the fallback warning once per executable', () => {
    const root = tmp('bwrap-resolve-');
    const pathDir = join(root, 'path');
    mkdirSync(pathDir);
    fakeExecutable(join(pathDir, 'bwrap'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = { candidates: [join(root, 'absent')], env: { PATH: pathDir }, readVersion: () => 'bubblewrap 0.9.0' };
    bwrapExecutable(deps);
    bwrapExecutable(deps);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('every Linux sandbox launch names the resolved executable, not a bare bwrap', () => {
    if (!linux) return;
    const bwrap = bwrapExecutable();
    if (!bwrap) return;
    const root = tmp('bwrap-launch-');
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'resolve-launch', dataDir: join(root, 'data'),
        policy: { rules: [], net: true, writeRegexes: [] },
        chdir: root, home: root, cliBin: '/bin/true', cliArgs: [],
      });
      if (!plan) return;
      expect(plan.args).toContain(bwrap);
      expect(plan.args).not.toContain('bwrap');
    } finally { plan?.cleanup(); rmSandboxScratch(root); }
  });
});

describe('credential-only isolation /dev', () => {
  const input = {
    hideDirectories: ['/srv/botmux/device-authority'],
    hideFiles: ['/srv/botmux/.dashboard-secret'],
    workingDir: '/workspace',
    cliBin: '/usr/bin/true',
    cliArgs: [],
  };

  it('mounts its own /dev before any credential mask', () => {
    const args = buildCredentialOnlySandboxArgs(input);
    const devAt = args.findIndex((value, i) => value === '--dev' && args[i + 1] === '/dev');
    expect(devAt).toBeGreaterThan(args.indexOf('/'));
    const firstMask = args.findIndex((value, i) => (value === '--tmpfs' || value === '--ro-bind') && i > 1);
    expect(devAt).toBeLessThan(firstMask);
    // The file masks still bind the host /dev/null as their source.
    expect(args).toContain('/srv/botmux/.dashboard-secret');
    expect(args).not.toContain('--dev-bind');
  });

  it('probes with the same /dev and real device I/O', () => {
    expect(CREDENTIAL_ONLY_PROBE_ARGS).toContain('--dev');
    const command = CREDENTIAL_ONLY_PROBE_ARGS.at(-1)!;
    expect(command).toContain('/dev/null');
    expect(command).toContain('/dev/urandom');
  });

  it.skipIf(!credentialBwrapUsable)('lets the confined CLI write /dev/null and read /dev/urandom', () => {
    const root = tmp('cred-dev-');
    const hidden = join(root, 'authority');
    mkdirSync(hidden);
    writeFileSync(join(hidden, 'secret'), 'top');
    // A file mask binds the HOST /dev/null (nodev): its content stays unreadable.
    const hiddenFile = join(root, '.dashboard-secret');
    writeFileSync(hiddenFile, 'token');
    const spawn = prepareCredentialOnlySandbox({
      hideDirectories: [hidden],
      hideFiles: [hiddenFile],
      workingDir: root,
      cliBin: '/bin/sh',
      cliArgs: ['-c', `printf x >/dev/null && head -c 8 /dev/urandom | wc -c && ls ${hidden} | wc -l && { cat ${hiddenFile} 2>/dev/null || echo masked; }`],
    });
    expect(spawn).not.toBeNull();
    const r = spawnSync(spawn!.bin, spawn!.args, { encoding: 'utf8', timeout: 10_000 });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split(/\s+/)).toEqual(['8', '0', 'masked']);
    rmSandboxScratch(root);
  });
});

describe('symlinked baseline directories', () => {
  const io = (links: Record<string, string>, real: string[] = []) => ({
    isSymlink: (p: string) => p in links,
    realpath: (p: string) => {
      if (p in links) return links[p] || undefined;
      const hit = Object.entries(links).find(([from]) => p.startsWith(`${from}/`));
      if (hit) return hit[1] + p.slice(hit[0].length);
      return real.includes(p) || p === '/' || !p.startsWith('/opt') ? p : undefined;
    },
  });
  const ro = (path: string, source: FsRule['source'] = 'baseline'): FsRule => ({ path, access: 'readOnly', source });

  it('rebinds the real path and recreates the link', () => {
    const out = relocateSymlinkedBaselineRules([ro('/etc'), ro('/opt'), ro('/usr')], io({ '/opt': '/data00/opt' }));
    expect(out.symlinks).toEqual([{ path: '/opt', target: '/data00/opt' }]);
    expect(out.rules.map(r => r.path)).toEqual(['/etc', '/usr', '/data00/opt']);
  });

  it('moves rules below the link and lets an explicit rule for the real path win', () => {
    const out = relocateSymlinkedBaselineRules([
      ro('/opt'),
      { path: '/opt/secret', access: 'deny', source: 'user' },
      { path: '/data00/opt', access: 'readWrite', source: 'user' },
    ], io({ '/opt': '/data00/opt' }));
    expect(out.rules).toEqual([
      { path: '/data00/opt', access: 'readWrite', source: 'user' },
      { path: '/data00/opt/secret', access: 'deny', source: 'user' },
    ]);
  });

  it('keeps an explicit rule for a shallower real path over the relocated baseline', () => {
    // Sorted input puts the explicit /c before the deeper lexical link.
    const out = relocateSymlinkedBaselineRules([
      { path: '/c', access: 'readWrite', source: 'user' },
      ro('/srv/cache'),
    ], { isSymlink: p => p === '/srv/cache', realpath: p => (p === '/srv/cache' ? '/c' : p) });
    expect(out.symlinks).toEqual([{ path: '/srv/cache', target: '/c' }]);
    expect(out.rules).toEqual([{ path: '/c', access: 'readWrite', source: 'user' }]);
  });

  it('drops a dangling baseline link and leaves real dirs and non-baseline rules alone', () => {
    const rules = [ro('/opt'), ro('/srv', 'user')];
    const out = relocateSymlinkedBaselineRules(rules, io({ '/opt': '', '/srv': '/data00/srv' }));
    expect(out.symlinks).toEqual([]);
    expect(out.rules).toEqual([ro('/srv', 'user')]);
    const untouched = relocateSymlinkedBaselineRules([ro('/etc')], io({}));
    expect(untouched).toEqual({ rules: [ro('/etc')], symlinks: [] });
  });

  // The stock devbox layout: /opt is a link to the root of a separate data
  // disk that also holds projects, logs and other checkouts.
  const diskRootPolicy = (extra: FsRule[] = []): FsRule[] => [
    ro('/etc'), ro('/opt'), ro('/usr'),
    { path: '/data00/proj', access: 'readWrite', source: 'internal' },
    { path: '/data00/node/bin', access: 'readOnly', source: 'internal' },
    ...extra,
  ];
  const compileRelocated = (rules: FsRule[], links: Record<string, string>) => {
    const out = relocateSymlinkedBaselineRules(rules, io(links));
    const { args } = compileToBwrap({ rules: out.rules, net: true, writeRegexes: [] }, {
      symlinks: out.symlinks, emptyDir: '/sbx/empty', emptiesDir: '/sbx/empties', chdir: '/data00/proj',
    });
    return { out, args };
  };
  /** [source, dest] of every --bind / --ro-bind in the argv. */
  const binds = (args: string[]) => args.flatMap((a, i) =>
    a === '--bind' || a === '--ro-bind' ? [[args[i + 1], args[i + 2]]] : []);

  it('recreates a system dir linked to a disk root as a link without granting the disk', () => {
    const { out, args } = compileRelocated(diskRootPolicy(), { '/opt': '/data00' });
    // Nothing mounts the disk itself, under either name; the granted subtrees still do.
    expect(binds(args).filter(([src, dest]) => src === '/data00' || dest === '/data00' || dest === '/opt')).toEqual([]);
    expect(binds(args)).toEqual(expect.arrayContaining([['/data00/proj', '/data00/proj'], ['/data00/node/bin', '/data00/node/bin']]));
    expect(accessForPath(out.rules, '/data00/other-project').access).toBe('none');
    expect(accessForPath(out.rules, '/data00/proj').access).toBe('readWrite');
    // The link itself is still rebuilt, so /opt/<granted> resolves inside.
    const symlinkAt = args.indexOf('--symlink');
    expect(args.slice(symlinkAt, symlinkAt + 3)).toEqual(['--symlink', '/data00', '/opt']);
    expect(out.symlinks).toEqual([{ path: '/opt', target: '/data00' }]);
    expect(out.withheld).toEqual([{ path: '/opt', target: '/data00' }]);
  });

  it('keeps an explicit grant of the disk root and rules under the lexical link', () => {
    // sandboxPaths `/opt` arrives canonicalized; a lexical rule below the link
    // (e.g. a non-canonical install root) still moves to its real path.
    const { out, args } = compileRelocated(diskRootPolicy([
      { path: '/data00', access: 'readOnly', source: 'user' },
      { path: '/opt/tool', access: 'readOnly', source: 'internal' },
    ]), { '/opt': '/data00' });
    expect(out.rules).toEqual(expect.arrayContaining([
      { path: '/data00', access: 'readOnly', source: 'user' },
      { path: '/data00/tool', access: 'readOnly', source: 'internal' },
    ]));
    expect(out.rules.some(r => r.path === '/opt' || r.path.startsWith('/opt/'))).toBe(false);
    expect(binds(args)).toEqual(expect.arrayContaining([['/data00', '/data00'], ['/data00/tool', '/data00/tool']]));
  });

  it('withholds a system dir linked to the root itself', () => {
    const out = relocateSymlinkedBaselineRules(
      [ro('/etc'), ro('/opt'), { path: '/opt/tool', access: 'readOnly', source: 'internal' }, ro('/usr')],
      io({ '/opt': '/' }),
    );
    expect(out.symlinks).toEqual([{ path: '/opt', target: '/' }]);
    expect(out.rules.map(r => r.path)).toEqual(['/etc', '/tool', '/usr']);
  });

  it('keeps relocating a home-level link to a differently named directory', () => {
    // Per-user cache/toolchain dirs are commonly moved to a data disk under
    // another name; withholding a readWrite cache would break the CLI.
    const cache: FsRule = { path: '/home/u/.cache', access: 'readWrite', source: 'baseline' };
    const out = relocateSymlinkedBaselineRules([cache], io({ '/home/u/.cache': '/data00/cache' }));
    expect(out.symlinks).toEqual([{ path: '/home/u/.cache', target: '/data00/cache' }]);
    expect(out.rules).toEqual([{ ...cache, path: '/data00/cache' }]);
    expect(out.withheld).toBeUndefined();
  });

  it('only rebuilds a link whose parent is already canonical', () => {
    const out = relocateSymlinkedBaselineRules(
      [ro('/home/u/.cache')],
      { isSymlink: () => true, realpath: (p: string) => p === '/home/u' ? '/data00/home/u' : '/data00/cache' },
    );
    expect(out.symlinks).toEqual([]);
    expect(out.rules).toEqual([ro('/home/u/.cache')]);
  });

  it.skipIf(!credentialBwrapUsable)('exposes the link target and masks a deny under the real path', () => {
    const root = tmp('sbx-optlink-');
    const realOpt = join(root, 'data00', 'opt');
    mkdirSync(join(realOpt, 'tool'), { recursive: true });
    mkdirSync(join(realOpt, 'secret'));
    writeFileSync(join(realOpt, 'tool', 'f'), 'hi');
    writeFileSync(join(realOpt, 'secret', 'key'), 'leak');
    const lexicalOpt = join(root, 'opt');
    symlinkSync(realOpt, lexicalOpt);
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'opt-link', dataDir: join(root, 'botmux'),
        policy: {
          rules: [
            { path: '/etc', access: 'readOnly', source: 'baseline' },
            { path: '/usr', access: 'readOnly', source: 'baseline' },
            { path: lexicalOpt, access: 'readOnly', source: 'baseline' },
            // The worker canonicalizes user denies: /opt/secret arrives as its real path.
            { path: join(realOpt, 'secret'), access: 'deny', source: 'user' },
          ],
          net: true,
          writeRegexes: [],
        },
        chdir: '/', home: root, cliBin: '/bin/sh',
        cliArgs: ['-c', `cat ${lexicalOpt}/tool/f; readlink ${lexicalOpt}; cat ${lexicalOpt}/secret/key 2>/dev/null || echo denied`],
      });
      expect(plan).not.toBeNull();
      const r = spawnSync(plan!.bin, plan!.args, { encoding: 'utf8', timeout: 10_000 });
      expect(r.stderr).toBe('');
      expect(r.stdout.split('\n')).toEqual(['hi' + realOpt, 'denied', '']);
    } finally { plan?.cleanup(); rmSandboxScratch(root); }
  });
});

describe('readOnly entries covering a launcher mount point', () => {
  // Real bwrap on the production plan: a readOnly `/run` (or `/var/run`, a
  // link to it on most distros) re-covers the launcher's tmpfs /run, so
  // `/run/sbxbin` cannot be created and the session exits at launch. The
  // stored-entry step drops such entries; this pins the two together so the
  // guard cannot regress to matching one literal path again.
  function launch(readOnly: string[]) {
    const root = tmp('sbx-ro-run-');
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'ro-run', dataDir: join(root, 'botmux'),
        policy: {
          rules: [
            { path: '/etc', access: 'readOnly', source: 'baseline' },
            { path: '/usr', access: 'readOnly', source: 'baseline' },
            // The worker canonicalizes user entries before building the policy.
            ...readOnly.map(path => ({ path: realpathSync(path), access: 'readOnly' as const, source: 'user' as const })),
          ],
          net: true,
          writeRegexes: [],
        },
        // No shell: the probe only needs a process to start inside the plan.
        chdir: '/', home: root, cliBin: '/usr/bin/echo', cliArgs: ['started'],
      });
      expect(plan).not.toBeNull();
      return spawnSync(plan!.bin, plan!.args, { encoding: 'utf8', timeout: 10_000 });
    } finally { plan?.cleanup(); rmSandboxScratch(root); }
  }

  const entries = ['/run', ...(linux && realpathSync('/var/run') === '/run' ? ['/var/run'] : [])];
  it.skipIf(!credentialBwrapUsable).each(entries)('%s exits at launch as stored, and starts once dropped', entry => {
    const stored = launch([entry]);
    expect(stored.status).not.toBe(0);
    expect(stored.stderr).toContain('sbxbin');

    const { lists, droppedReadOnlyRoot } = resolveStoredSandboxPaths({ readOnly: [entry, '/run/lock'] }, { platform: 'linux' });
    expect(droppedReadOnlyRoot).toEqual([entry]);
    const started = launch(lists!.readOnly!);
    expect(started.stderr).toBe('');
    expect(started.stdout).toBe('started\n');
  });
});

describe('bwrap namespace failure diagnosis', () => {
  it.each([
    ["bwrap: Can't mount proc on /newroot/proc: Operation not permitted", 'pid'],
    ['bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces.', 'user'],
    ['bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.', 'user'],
    ['bwrap: setting up uid map: Permission denied', 'user'],
    ['bwrap: Creating new namespace failed: Operation not permitted', 'user'],
  ] as const)('recognises %s', (text, kind) => {
    expect(classifyBwrapNamespaceFailure(`some output\n${text}\n`)).toBe(kind);
  });

  it('ignores unrelated bwrap failures', () => {
    expect(classifyBwrapNamespaceFailure("bwrap: Can't bind mount /oldroot/x on /newroot/x: Unable to apply mount flags")).toBeUndefined();
    expect(classifyBwrapNamespaceFailure(undefined)).toBeUndefined();
  });

  it('renders a localized notice with the docs link', () => {
    expect(sandboxNamespaceNotice('pid', 'zh')).toContain('PID namespace');
    expect(sandboxNamespaceNotice('pid', 'zh')).toContain(bwrapNamespaceDocUrl('zh'));
    expect(sandboxNamespaceNotice('user', 'en')).toContain('user namespace');
    expect(sandboxNamespaceNotice('user', 'en')).toContain(bwrapNamespaceDocUrl('en'));
  });

  it('diagnoses from bwrap output first, then the host probe, only for bwrap launches', () => {
    const probe = vi.fn(() => 'pid' as const);
    const base = { probe, pidNamespaceDropped: () => false };
    expect(diagnoseSandboxNamespaceFailure({ ...base, linuxBwrap: false, text: "Can't mount proc on /newroot/proc" })).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(diagnoseSandboxNamespaceFailure({ ...base, linuxBwrap: true, text: 'No permissions to create new namespace' })).toBe('user');
    expect(probe).not.toHaveBeenCalled();
    // A pane that died with no output: the cached host probe decides.
    expect(diagnoseSandboxNamespaceFailure({ ...base, linuxBwrap: true, text: undefined })).toBe('pid');
    expect(diagnoseSandboxNamespaceFailure({ ...base, linuxBwrap: true, text: 'segfault' })).toBe('pid');
    // Core-only already ran without --unshare-pid on this host.
    expect(diagnoseSandboxNamespaceFailure({ ...base, linuxBwrap: true, text: undefined, pidNamespaceDropped: () => true })).toBeUndefined();
    expect(diagnoseSandboxNamespaceFailure({ linuxBwrap: true, text: undefined, probe: () => undefined, pidNamespaceDropped: () => false })).toBeUndefined();
  });

  it.skipIf(!linux || !bwrapExecutable())('host probe agrees with whether bwrap can create the namespaces', () => {
    __testOnly_resetPidNamespaceProbe();
    try {
      if (credentialBwrapUsable) expect(bwrapNamespaceFailure()).toBeUndefined();
      // isolate-run without a spare procfs: the nested PID namespace is refused.
      else expect(bwrapNamespaceFailure()).toMatch(/^(pid|user)$/);
    } finally { __testOnly_resetPidNamespaceProbe(); }
  });

  it.skipIf(!linux || credentialBwrapUsable || !bwrapExecutable())('reports the namespace refusal in the credential-only probe reason', () => {
    // Only reachable on a host whose bwrap cannot create the namespaces
    // (isolate-run without a spare procfs reproduces the PID case).
    const probe = probeHostCredentialIsolationMechanism();
    expect(probe.supported).toBe(false);
    if (probe.supported) return;
    expect(probe.reason).toMatch(/Can't mount proc|new namespace|uid map/);
    expect(probe.reason).toContain(bwrapNamespaceDocUrl('en'));
  });
});
