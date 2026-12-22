import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import {
  invalidateResolveCurrentVersionCache,
  resolveCurrentVersionAt,
} from '../src/utils/install-diagnostics.js';

// Resolve the real git binary once, BEFORE installing a counting shim that
// prepends a shim dir to PATH. Setup commands invoke this absolute path so
// they are never counted; only the code under test's `git describe` goes via
// PATH and hits the shim.
const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();

function git(args: string[], cwd: string): string {
  return execFileSync(realGit, args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function makeRoot(version = '0.0.0'): string {
  const root = mkdtempSync(join(tmpdir(), 'botmux-version-cache-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version }));
  return root;
}

function initTaggedRepo(tag: string): string {
  const root = makeRoot();
  git(['init'], root);
  git(['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'add', '-A'], root);
  writeFileSync(join(root, 'README.md'), 'hello\n');
  git(['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'first'], root);
  git(['tag', tag], root);
  return root;
}

interface GitCounter {
  count: () => number;
  restore: () => void;
}

/** Prepend a `git` shim that records every PATH-resolved invocation. */
function installGitCounter(): GitCounter {
  const shimDir = mkdtempSync(join(tmpdir(), 'botmux-git-shim-'));
  const logPath = join(shimDir, 'calls.log');
  writeFileSync(
    join(shimDir, 'git'),
    [
      '#!/bin/sh',
      'printf x >> "$BOTMUX_GIT_SHIM_LOG"',
      'exec "$BOTMUX_REAL_GIT" "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const oldPath = process.env.PATH ?? '';
  const oldLog = process.env.BOTMUX_GIT_SHIM_LOG;
  const oldReal = process.env.BOTMUX_REAL_GIT;
  process.env.PATH = `${shimDir}${delimiter}${oldPath}`;
  process.env.BOTMUX_GIT_SHIM_LOG = logPath;
  process.env.BOTMUX_REAL_GIT = realGit;
  return {
    count: () => {
      try {
        return readFileSync(logPath, 'utf8').length;
      } catch {
        return 0;
      }
    },
    restore: () => {
      process.env.PATH = oldPath;
      if (oldLog === undefined) delete process.env.BOTMUX_GIT_SHIM_LOG;
      else process.env.BOTMUX_GIT_SHIM_LOG = oldLog;
      if (oldReal === undefined) delete process.env.BOTMUX_REAL_GIT;
      else process.env.BOTMUX_REAL_GIT = oldReal;
      rmSync(shimDir, { recursive: true, force: true });
    },
  };
}

describe('resolveCurrentVersionAt cache', () => {
  const roots: string[] = [];
  const counters: GitCounter[] = [];

  beforeEach(() => {
    invalidateResolveCurrentVersionCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (counters.length) counters.pop()?.restore();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('does not spawn git for a real package.json version', () => {
    const root = makeRoot('3.4.5');
    roots.push(root);
    const counter = installGitCounter();
    counters.push(counter);
    expect(resolveCurrentVersionAt(root)).toBe('3.4.5');
    expect(counter.count()).toBe(0);
  });

  it('runs git describe once per root within the cache window and isolates roots', () => {
    const rootA = initTaggedRepo('v1.0.0');
    const rootB = initTaggedRepo('v2.0.0');
    roots.push(rootA, rootB);
    const counter = installGitCounter();
    counters.push(counter);

    expect(resolveCurrentVersionAt(rootA)).toBe('1.0.0');
    expect(resolveCurrentVersionAt(rootA)).toBe('1.0.0');
    expect(resolveCurrentVersionAt(rootB)).toBe('2.0.0');
    expect(resolveCurrentVersionAt(rootB)).toBe('2.0.0');
    expect(counter.count()).toBe(2);
  });

  it('keeps distinct checkouts from sharing a cached tag', () => {
    const rootA = initTaggedRepo('v1.0.0');
    const rootB = initTaggedRepo('v9.9.9');
    roots.push(rootA, rootB);

    expect(resolveCurrentVersionAt(rootA)).toBe('1.0.0');
    expect(resolveCurrentVersionAt(rootB)).toBe('9.9.9');
    expect(resolveCurrentVersionAt(rootA)).toBe('1.0.0');
    expect(resolveCurrentVersionAt(rootB)).toBe('9.9.9');
  });

  it('re-runs git describe after explicit per-root and global invalidation', () => {
    const root = initTaggedRepo('v1.0.0');
    roots.push(root);
    const counter = installGitCounter();
    counters.push(counter);

    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(1);

    invalidateResolveCurrentVersionCache(root);
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(2);

    invalidateResolveCurrentVersionCache();
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(3);
  });

  it('detects HEAD/refs changes via the signature and re-runs without invalidation', () => {
    const root = initTaggedRepo('v1.0.0');
    roots.push(root);
    const counter = installGitCounter();
    counters.push(counter);

    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(1);

    // Advance HEAD and add a new tag — the same ref mutation a local-dev
    // `git pull` plus fetched tags produces.
    writeFileSync(join(root, 'README.md'), 'second\n');
    git(['add', '-A'], root);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'second'], root);
    git(['tag', 'v2.0.0'], root);

    expect(resolveCurrentVersionAt(root)).toBe('2.0.0');
    expect(counter.count()).toBe(2);
  });

  it('invalidates on a loose-tag-only ref change at the same HEAD', () => {
    const root = initTaggedRepo('v1.0.0');
    roots.push(root);
    const counter = installGitCounter();
    counters.push(counter);

    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(1);

    // Swap the loose tag ref directly (no `git tag -d`, which would rewrite
    // packed-refs and mask which signature component changed). HEAD and the
    // branch ref stay byte-identical; only refs/tags changes.
    const headSha = git(['rev-parse', 'HEAD'], root).trim();
    rmSync(join(root, '.git', 'refs', 'tags', 'v1.0.0'), { force: true });
    writeFileSync(join(root, '.git', 'refs', 'tags', 'v2.0.0'), `${headSha}\n`);

    expect(resolveCurrentVersionAt(root)).toBe('2.0.0');
    expect(counter.count()).toBe(2);
  });

  it('stays correct across pack-refs moving loose refs into packed-refs', () => {
    const root = initTaggedRepo('v1.0.0');
    roots.push(root);
    const counter = installGitCounter();
    counters.push(counter);

    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(1);

    // Packing rewrites ref storage (loose tags disappear, packed-refs appears).
    git(['pack-refs', '--all'], root);
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(2);

    // Advance, tag again, and repack into packed-refs.
    writeFileSync(join(root, 'README.md'), 'third\n');
    git(['add', '-A'], root);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'third'], root);
    git(['tag', 'v2.0.0'], root);
    git(['pack-refs', '--all'], root);

    expect(resolveCurrentVersionAt(root)).toBe('2.0.0');
    expect(counter.count()).toBe(3);
  });

  it('expires on the TTL boundary even when the signature is unchanged', () => {
    const root = initTaggedRepo('v1.0.0');
    roots.push(root);
    const counter = installGitCounter();
    counters.push(counter);
    const nowSpy = vi.spyOn(Date, 'now');
    const base = 1_700_000_000_000;
    nowSpy.mockReturnValue(base);

    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(1);

    nowSpy.mockReturnValue(base + 9_999);
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(1);

    // The TTL check is strict `<`; at exactly 10_000ms the entry is stale.
    nowSpy.mockReturnValue(base + 10_000);
    expect(resolveCurrentVersionAt(root)).toBe('1.0.0');
    expect(counter.count()).toBe(2);
  });
});
