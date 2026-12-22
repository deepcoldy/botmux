/**
 * Regression tests for the Bun 1.5 AOT `/$bunfs/node_modules` Linux bwrap crash
 * (2026-12-22 incident on v3.84.0 / PR #5800).
 *
 * Covers:
 *   1. `fs-policy` boundary (`buildFsPolicy` via `normalizeFsPath`, plus
 *      `compileToBwrap` for raw `FsPolicy` callers) drops Bun virtual
 *      filesystem paths (`/$bunfs`, `/$bunfs/node_modules`, `//$bunfs/...`,
 *      `/./$bunfs/...`, Windows `C:\~BUN\...`).
 *   2. `buildFsPolicy` -> `compileToSeatbelt` produces zero `/$bunfs` rules.
 *   3. `src/worker.ts` guards `botmuxInstallRoot` / `botmuxDependencyRoot` /
 *      `botmuxInstallRootMaskPaths` on `isStandaloneBinary()`, and every
 *      `fileURLToPath(import.meta.url)` in `src/worker.ts` is guarded against
 *      standalone `/$bunfs` escape.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildFsPolicy,
  compileToBwrap,
  compileToSeatbelt,
  type FsPolicy,
} from '../src/adapters/cli/fs-policy.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const WORKER_SRC = readFileSync(join(REPO_ROOT, 'src', 'worker.ts'), 'utf-8');

describe('fs-policy Bun virtual filesystem boundary', () => {
  const baseCtx = {
    platform: 'linux' as const,
    homeDir: '/home/tester',
    botmuxHome: '/home/tester/.botmux',
    sessionDataDir: '/home/tester/.botmux/data',
    workingDir: '/work/project',
    currentAppId: 'cli_test_app',
    sessionId: 'sid-bunfs-regression',
    botHome: '/home/tester/.botmux/bots/cli_test_app',
    outbox: '/home/tester/.botmux/data/outbox/sid-bunfs-regression',
    redirectedCliData: true,
    net: true,
  };

  it('buildFsPolicy drops /$bunfs and Windows ~BUN paths from every policy input slot', () => {
    const policy = buildFsPolicy({
      ...baseCtx,
      botmuxInstallRoot: '/$bunfs',
      botmuxInstallRootMaskPaths: ['/$bunfs/.git', '/$bunfs/.env'],
      readonlyRoots: ['/$bunfs/node_modules', '//$bunfs/node_modules', '/./$bunfs/root', '/opt/real-ro'],
      execPaths: ['/$bunfs/bin', '/usr/local/bin'],
      extraWritePaths: ['/$bunfs/tmp', '/tmp/real-rw'],
      mandatoryReadOnlyPaths: ['/$bunfs/mandatory-ro'],
      mandatoryDenyPaths: ['/$bunfs/secret'],
      userPaths: {
        readOnly: ['/$bunfs/user-ro', 'C:\\~BUN\\node_modules', '/srv/docs'],
        readWrite: ['/$bunfs/user-rw'],
        deny: ['/$bunfs/user-deny'],
      },
    });

    const leaked = policy.rules.filter(
      rule => rule.path.includes('$bunfs') || /~BUN/i.test(rule.path),
    );
    expect(leaked).toEqual([]);
    expect(policy.rules.some(rule => rule.path === '/opt/real-ro' && rule.access === 'readOnly')).toBe(true);
    expect(policy.rules.some(rule => rule.path === '/srv/docs' && rule.access === 'readOnly')).toBe(true);
  });

  it('compileToBwrap never emits /$bunfs bind arguments even for a raw FsPolicy bypassing buildFsPolicy', () => {
    const rawPolicy: FsPolicy = {
      rules: [
        { path: '/$bunfs', access: 'readOnly', source: 'internal' },
        { path: '/$bunfs/node_modules', access: 'readOnly', source: 'internal' },
        { path: '/$bunfs/secret', access: 'deny', source: 'mandatory' },
        { path: '/usr', access: 'readOnly', source: 'baseline' },
        { path: '/work/project', access: 'readWrite', source: 'internal' },
      ],
      net: true,
      writeRegexes: [],
    };

    const compiled = compileToBwrap(rawPolicy, {
      emptyDir: '/tmp/empty-dir',
      emptiesDir: '/tmp/empties',
      chdir: '/work/project',
    });

    const leakedArgs = compiled.args.filter(arg => arg.includes('$bunfs') || /~BUN/i.test(arg));
    expect(leakedArgs).toEqual([]);
    expect(compiled.args).toContain('/usr');
    expect(compiled.args).toContain('/work/project');
  });

  it('buildFsPolicy -> compileToSeatbelt emits zero /$bunfs rules on darwin', () => {
    const policy = buildFsPolicy({
      ...baseCtx,
      platform: 'darwin',
      botmuxInstallRoot: '/$bunfs',
      readonlyRoots: ['/$bunfs/node_modules'],
    });

    const profile = compileToSeatbelt(policy);
    expect(profile).not.toContain('$bunfs');
    expect(profile).toContain('/work/project');
  });
});

describe('worker.ts standalone binary sandbox path derivation', () => {
  // 源码结构护栏(K1/K3)：该推导埋在 spawnCliBody 超大闭包里、没有可导出 seam；
  // 守的是编译态 import.meta.url 落在 /$bunfs VFS 会让 bwrap 启动即崩的高危回归。
  it('guards botmuxInstallRoot, botmuxDependencyRoot, and botmuxInstallRootMaskPaths against standalone binaries', () => {
    const installRootLine = WORKER_SRC.match(/const botmuxInstallRoot\s*=[^;]+;/);
    expect(installRootLine?.[0]).toBeDefined();
    expect(installRootLine![0]).toContain('isStandaloneBinary()');

    const depRootLine = WORKER_SRC.match(/const botmuxDependencyRoot\s*=[^;]+;/);
    expect(depRootLine?.[0]).toBeDefined();
    expect(depRootLine![0]).toContain('botmuxInstallRoot ?');

    const maskCall = WORKER_SRC.match(/const installRootMasks\s*=[^;]+;/);
    expect(maskCall?.[0]).toBeDefined();
    expect(maskCall![0]).toContain('botmuxInstallRoot ?');
  });

  // 源码结构护栏(K1/K3)：worker.ts 内所有 import.meta.url 推导都必须在编译态
  // 被隔离或改走自 spawn 入口，否则 VFS 路径会漏进 bwrap/子进程参数。
  it('keeps every fileURLToPath(import.meta.url) in src/worker.ts guarded against standalone /$bunfs escape', () => {
    const lines = WORKER_SRC.split('\n');
    const unguarded: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('fileURLToPath(import.meta.url)')) continue;
      const window = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 4)).join('\n');
      const guarded = window.includes('isStandaloneBinary()')
        || window.includes('prepareBytedcliTracePath(')
        || window.includes('resolveEntrySpawn(');
      if (!guarded) unguarded.push(`src/worker.ts:${i + 1}: ${lines[i].trim()}`);
    }
    expect(unguarded).toEqual([]);
  });
});
