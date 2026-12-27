import { describe, expect, it } from 'vitest';
import {
  FsPolicyConfigError,
  accessForPath,
  buildFsPolicy,
  compileToBwrap,
  compileToSeatbelt,
  mergeFsRules,
  normalizeFsDenyPath,
  normalizeFsPath,
  relocateSymlinkedBaselineRules,
  type FsPolicyContext,
  type FsRule,
  type SymlinkProbe,
} from '../src/adapters/cli/fs-policy.js';

function makeContext(platform: 'darwin' | 'linux', overrides: Partial<FsPolicyContext> = {}): FsPolicyContext {
  const homeDir = platform === 'darwin' ? '/Users/u' : '/home/u';
  const botmuxHome = `${homeDir}/.botmux`;
  const sessionDataDir = `${botmuxHome}/data`;
  return {
    platform,
    homeDir,
    botmuxHome,
    sessionDataDir,
    workingDir: `${homeDir}/proj`,
    currentAppId: 'cli_a',
    sessionId: 'sess-1',
    botHome: `${botmuxHome}/bots/cli_a`,
    redirectedCliData: true,
    ...overrides,
  };
}

describe('normalizeFsPath / normalizeFsDenyPath 路径规范化与安全拒绝', () => {
  it.each([
    '/tmp/a\0b',
    '/tmp/a\nb',
    '/tmp/a\rb',
    '/tmp/ok\n(allow default)',
    '/tmp/ok\r\n/etc/passwd',
    '/$bunfs/root\0',
    '/$bunfs/root\n',
  ])('拒绝包含 NUL 或换行符的路径：%j', (badPath) => {
    expect(normalizeFsPath(badPath)).toBeNull();
    expect(normalizeFsDenyPath(badPath)).toBeNull();
  });

  it.each([
    '/$bunfs',
    '/$bunfs/',
    '/$bunfs/root/cli.js',
    '//$bunfs',
    '//$bunfs/',
    '//$bunfs/root/cli.js',
    '///$bunfs//root/./cli.js',
    '/./$bunfs',
    '/./$bunfs/',
    '/./$bunfs/root/cli.js',
    '//.///$bunfs/./root',
  ])('先折叠 // 与 /./ 再拒绝 /$bunfs 虚拟路径：%s', (virtualPath) => {
    expect(normalizeFsPath(virtualPath)).toBeNull();
    const denyNormalized = normalizeFsDenyPath(virtualPath);
    expect(denyNormalized).not.toBeNull();
    expect(denyNormalized === '/$bunfs' || denyNormalized!.startsWith('/$bunfs/')).toBe(true);
  });

  it('继续拒绝 .. 穿越并保留合法普通路径', () => {
    expect(normalizeFsPath('/$bunfs/../etc/passwd')).toBeNull();
    expect(normalizeFsDenyPath('/$bunfs/../etc/passwd')).toBeNull();
    expect(normalizeFsPath('/a//b/./c/')).toBe('/a/b/c');
    expect(normalizeFsPath('/$bunfs_real/file')).toBe('/$bunfs_real/file');
    expect(normalizeFsPath('/tmp/$bunfs/file')).toBe('/tmp/$bunfs/file');
  });

  it('mergeFsRules 丢弃非规范 /$bunfs 允许规则以及含控制字符的任意规则', () => {
    const merged = mergeFsRules([
      { path: '//$bunfs/root/cli.js', access: 'readOnly', source: 'user' },
      { path: '/./$bunfs/root/app', access: 'readWrite', source: 'user' },
      { path: '/tmp/inject\n(allow default)', access: 'readWrite', source: 'user' },
      { path: '/tmp/nul\0path', access: 'deny', source: 'mandatory' },
      { path: '/tmp/cr\rpath', access: 'readOnly', source: 'internal' },
      { path: '/tmp//safe/./dir/', access: 'readOnly', source: 'user' },
    ]);
    expect(merged).toEqual([{ path: '/tmp/safe/dir', access: 'readOnly', source: 'user' }]);
  });
});

describe('buildFsPolicy 对非规范 /$bunfs 与控制字符路径 fail-closed', () => {
  it.each([
    ['linux', '//$bunfs/private'],
    ['linux', '/./$bunfs/private'],
    ['linux', '///./$bunfs/'],
    ['darwin', '//$bunfs/private'],
    ['darwin', '/./$bunfs/private'],
    ['darwin', '//./$bunfs'],
  ] as const)('在 %s 上拒绝非规范 userPaths.deny 虚拟路径：%s', (platform, rawDeny) => {
    let caught: unknown;
    try {
      buildFsPolicy(makeContext(platform, {
        userPaths: { readWrite: ['/'], deny: [rawDeny] },
      }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FsPolicyConfigError);
    expect((caught as FsPolicyConfigError).kind).toBe('sandbox-path-bun-virtual-fs');
  });

  it.each(['linux', 'darwin'] as const)('在 %s 上丢弃非规范 /$bunfs allow 与含 NUL/换行符的用户路径', (platform) => {
    const policy = buildFsPolicy(makeContext(platform, {
      botmuxInstallRoot: '/./$bunfs/root/botmux',
      readonlyRoots: ['//$bunfs/root/skills'],
      userPaths: {
        readOnly: ['//$bunfs/root/ro', '/./$bunfs/root/ro2', '/tmp/ro\ninjected'],
        readWrite: ['//$bunfs/root/rw', '/tmp/rw\0truncated', '/tmp/rw\rline'],
        deny: ['/tmp/deny\ninjected', '/tmp/deny\0truncated'],
      },
    }));
    const serialized = JSON.stringify(policy.rules);
    expect(serialized).not.toContain('$bunfs');
    expect(serialized).not.toContain('injected');
    expect(serialized).not.toContain('truncated');
    expect(serialized).not.toContain('\r');

    if (platform === 'darwin') {
      const seatbelt = compileToSeatbelt(policy);
      expect(seatbelt).not.toContain('$bunfs');
      expect(seatbelt).not.toContain('injected');
      expect(seatbelt).not.toContain('truncated');
    } else {
      const bwrap = compileToBwrap(policy, {
        emptyDir: '/tmp/empty',
        emptiesDir: '/tmp/empties',
        chdir: '/home/u/proj',
      });
      expect(bwrap.args.join('\0')).not.toContain('$bunfs');
      expect(bwrap.args.join('\0')).not.toContain('injected');
      expect(bwrap.args.join('\0')).not.toContain('truncated');
    }
  });
});

describe('relocateSymlinkedBaselineRules 安全合并与最长前缀匹配', () => {
  const probeFromMap = (
    links: Record<string, string>,
    canonicalParents: ReadonlySet<string> = new Set(),
  ): SymlinkProbe => ({
    isSymlink: (p) => p in links,
    realpath: (p) => {
      if (p in links) return links[p] || undefined;
      if (canonicalParents.has(p)) return p;
      const ordered = Object.entries(links).sort((a, b) => b[0].length - a[0].length);
      const hit = ordered.find(([from]) => p.startsWith(`${from}/`));
      if (hit) return hit[1] + p.slice(hit[0].length);
      return p;
    },
  });

  it('浅→深 symlink 搬迁冲突时，mandatory deny 始终压过 user readWrite（双向输入顺序）', () => {
    const io = probeFromMap({ '/opt': '/data00/opt' });
    const base: FsRule = { path: '/opt', access: 'readOnly', source: 'baseline' };
    const mandatoryOnLink: FsRule = { path: '/opt/secret', access: 'deny', source: 'mandatory' };
    const userOnReal: FsRule = { path: '/data00/opt/secret', access: 'readWrite', source: 'user' };

    // 按 shallow->deep 排序时 /opt/secret（depth 2）在 /data00/opt/secret（depth 3）之前
    const forward = relocateSymlinkedBaselineRules([base, mandatoryOnLink, userOnReal], io);
    expect(accessForPath(forward.rules, '/data00/opt/secret/key')).toEqual({
      access: 'deny',
      rule: { path: '/data00/opt/secret', access: 'deny', source: 'mandatory' },
    });

    // 反向输入顺序：真实路径上的 user readWrite 在前，搬迁后的 mandatory deny 在后
    const reversed = relocateSymlinkedBaselineRules([userOnReal, base, mandatoryOnLink], io);
    expect(accessForPath(reversed.rules, '/data00/opt/secret/key')).toEqual({
      access: 'deny',
      rule: { path: '/data00/opt/secret', access: 'deny', source: 'mandatory' },
    });

    // user readWrite 在 symlink 侧、mandatory deny 在真实路径侧，同样 mandatory deny 获胜
    const flipped = relocateSymlinkedBaselineRules([
      base,
      { path: '/opt/secret', access: 'readWrite', source: 'user' },
      { path: '/data00/opt/secret', access: 'deny', source: 'mandatory' },
    ], io);
    expect(accessForPath(flipped.rules, '/data00/opt/secret/key')).toEqual({
      access: 'deny',
      rule: { path: '/data00/opt/secret', access: 'deny', source: 'mandatory' },
    });
  });

  it('深→浅 symlink 搬迁冲突时，mandatory deny 始终压过更浅真实路径上的 user readWrite', () => {
    const io = probeFromMap({ '/home/u/.local/share': '/s' });
    const base: FsRule = { path: '/home/u/.local/share', access: 'readOnly', source: 'baseline' };
    // 按 shallow->deep 排序时 /s/lark-cli（depth 2）排在 /home/u/.local/share/lark-cli（depth 5）之前
    const userOnShallowReal: FsRule = { path: '/s/lark-cli', access: 'readWrite', source: 'user' };
    const mandatoryOnDeepLink: FsRule = { path: '/home/u/.local/share/lark-cli', access: 'deny', source: 'mandatory' };

    const out = relocateSymlinkedBaselineRules([userOnShallowReal, base, mandatoryOnDeepLink], io);
    expect(accessForPath(out.rules, '/s/lark-cli/master.key')).toEqual({
      access: 'deny',
      rule: { path: '/s/lark-cli', access: 'deny', source: 'mandatory' },
    });

    // 真实路径侧是 mandatory deny，symlink 侧是 user readWrite
    const flipped = relocateSymlinkedBaselineRules([
      { path: '/s/lark-cli', access: 'deny', source: 'mandatory' },
      base,
      { path: '/home/u/.local/share/lark-cli', access: 'readWrite', source: 'user' },
    ], io);
    expect(accessForPath(flipped.rules, '/s/lark-cli/master.key')).toEqual({
      access: 'deny',
      rule: { path: '/s/lark-cli', access: 'deny', source: 'mandatory' },
    });
  });

  it('同 source 冲突时按更严格权限（deny > readOnly > readWrite）合并，不受搬迁顺序影响', () => {
    const io = probeFromMap({ '/opt': '/data00/opt' });
    const out = relocateSymlinkedBaselineRules([
      { path: '/opt', access: 'readOnly', source: 'baseline' },
      { path: '/opt/cfg', access: 'deny', source: 'user' },
      { path: '/opt/ro', access: 'readOnly', source: 'user' },
      { path: '/data00/opt/cfg', access: 'readWrite', source: 'user' },
      { path: '/data00/opt/ro', access: 'readWrite', source: 'user' },
    ], io);
    expect(accessForPath(out.rules, '/data00/opt/cfg/token').access).toBe('deny');
    expect(accessForPath(out.rules, '/data00/opt/ro/file').access).toBe('readOnly');
  });

  it('嵌套 symlink 使用最长前缀匹配搬迁规则，并保留 mandatory deny 优先级', () => {
    // /opt -> /data00/opt（浅）与 /opt/nested/sub -> /fast/sub（深）同时出现在 moves 中；
    // 输入 rules 按浅到深排列，/opt 会先进入 moves。
    const io = probeFromMap(
      {
        '/opt': '/data00/opt',
        '/opt/nested/sub': '/fast/sub',
      },
      new Set(['/opt/nested']),
    );
    const out = relocateSymlinkedBaselineRules([
      { path: '/opt', access: 'readOnly', source: 'baseline' },
      { path: '/opt/other', access: 'readOnly', source: 'internal' },
      { path: '/fast/sub/secret', access: 'readWrite', source: 'user' },
      { path: '/opt/nested/sub', access: 'readOnly', source: 'baseline' },
      { path: '/opt/nested/sub/secret', access: 'deny', source: 'mandatory' },
    ], io);

    // 较深规则必须走 /opt/nested/sub -> /fast/sub，而非被浅层 /opt 截胡到 /data00/opt/nested/sub
    expect(accessForPath(out.rules, '/fast/sub/secret/key')).toEqual({
      access: 'deny',
      rule: { path: '/fast/sub/secret', access: 'deny', source: 'mandatory' },
    });
    expect(out.rules.some(r => r.path === '/data00/opt/nested/sub/secret')).toBe(false);
    // 非嵌套分支仍走浅层 /opt -> /data00/opt
    expect(accessForPath(out.rules, '/data00/opt/other/bin').access).toBe('readOnly');
  });

  it('withheld 系统目录 symlink 搬迁子规则时，mandatory deny 依然压过真实路径上的 user readWrite', () => {
    const io = probeFromMap({ '/opt': '/data00' });
    const out = relocateSymlinkedBaselineRules([
      { path: '/opt', access: 'readOnly', source: 'baseline' },
      { path: '/opt/secret', access: 'deny', source: 'mandatory' },
      { path: '/data00/secret', access: 'readWrite', source: 'user' },
    ], io);
    expect(out.withheld).toEqual([{ path: '/opt', target: '/data00' }]);
    expect(accessForPath(out.rules, '/data00/secret/key')).toEqual({
      access: 'deny',
      rule: { path: '/data00/secret', access: 'deny', source: 'mandatory' },
    });
    expect(accessForPath(out.rules, '/data00/other').access).toBe('none');
  });
});
