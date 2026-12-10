/** Clean-only dismissal cleanup against real Git repositories and worktrees. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({ active: vi.fn((_dir: string) => [] as object[]) }));
vi.mock('../src/services/session-store.js', () => ({
  findActiveSessionsByWorkingDirStrict: h.active,
}));

import { cleanupDismissWorktrees } from '../src/core/worktree-cleanup-run.js';
import { createRepoWorktree } from '../src/services/git-worktree.js';

let tempRoot: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeRepo(): string {
  const upstream = join(tempRoot, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-b', 'master');
  writeFileSync(join(upstream, 'README.md'), 'base\n');
  writeFileSync(join(upstream, '.gitignore'), 'node_modules/\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-m', 'init');
  const repo = join(tempRoot, 'repo');
  git(tempRoot, 'clone', upstream, repo);
  return repo;
}

async function addWorktree(repo: string, name: string): Promise<string> {
  const path = join(tempRoot, name);
  const created = await createRepoWorktree(repo, {
    branch: `cleanup/${name}`,
    worktreePath: path,
  });
  return realpathSync(created.path);
}

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'dismiss-wt-cleanup-')));
  h.active.mockReset();
  h.active.mockReturnValue([]);
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe('cleanupDismissWorktrees with real Git', () => {
  it('removes only a clean unoccupied linked worktree and preserves every unsafe path', async () => {
    const repo = realpathSync(makeRepo());
    const clean = await addWorktree(repo, 'clean');
    const dirty = await addWorktree(repo, 'dirty');
    const ignored = await addWorktree(repo, 'ignored');
    const unpushed = await addWorktree(repo, 'unpushed');
    const busy = await addWorktree(repo, 'busy');

    writeFileSync(join(dirty, 'local.txt'), 'do not lose\n');
    mkdirSync(join(ignored, 'node_modules'));
    writeFileSync(join(ignored, 'node_modules', 'local.txt'), 'do not lose\n');
    writeFileSync(join(unpushed, 'feature.txt'), 'commit but do not push\n');
    git(unpushed, 'add', 'feature.txt');
    git(unpushed, 'commit', '-m', 'local only');
    h.active.mockImplementation((dir: string) => realpathSync(dir) === busy ? [{}] : []);

    const result = await cleanupDismissWorktrees([clean, dirty, ignored, unpushed, busy, repo]);

    expect(result.worktreesRemoved).toEqual([clean]);
    expect(result.worktreesSkipped).toEqual([
      { dir: dirty, reason: 'dirty' },
      { dir: ignored, reason: 'dirty' },
      { dir: unpushed, reason: 'unpushed' },
      { dir: busy, reason: 'busy', activeCount: 1 },
      { dir: repo, reason: 'main_worktree' },
    ]);
    expect(existsSync(clean)).toBe(false);
    for (const preserved of [dirty, ignored, unpushed, busy, repo]) {
      expect(existsSync(preserved)).toBe(true);
    }
    expect(git(repo, 'branch', '--list', 'cleanup/clean')).toContain('cleanup/clean');
  });
});
