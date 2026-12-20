/** Clean-only dismissal cleanup against real Git repositories and worktrees. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/services/session-store.js', () => ({
  findActiveSessionsByWorkingDirStrict: vi.fn(),
}));

import { cleanupDismissWorktrees } from '../src/core/worktree-cleanup-run.js';
import { createRepoWorktree, worktreeSafetyStatus } from '../src/services/git-worktree.js';
import { findActiveSessionsByWorkingDirStrict } from '../src/services/session-store.js';

const h = { active: vi.mocked(findActiveSessionsByWorkingDirStrict) };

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

function makeLocalRepo(remote: 'none' | 'empty'): string {
  const repo = join(tempRoot, `local-${remote}`);
  mkdirSync(repo);
  git(repo, 'init', '-b', 'master');
  writeFileSync(join(repo, 'README.md'), 'local base\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'local base');
  if (remote === 'empty') {
    const origin = join(tempRoot, 'empty-origin.git');
    git(tempRoot, 'init', '--bare', origin);
    git(repo, 'remote', 'add', 'origin', origin);
  }
  return realpathSync(repo);
}

function addLocalWorktree(repo: string, name: string): string {
  const path = join(tempRoot, name);
  git(repo, 'worktree', 'add', '-b', `local/${name}`, path);
  return realpathSync(path);
}

function commitLocal(dir: string): void {
  writeFileSync(join(dir, 'local-only.txt'), 'local only\n');
  git(dir, 'add', 'local-only.txt');
  git(dir, 'commit', '-m', 'local only');
}

async function expectUnknownBaselineSkipped(worktree: string): Promise<void> {
  const safety = await worktreeSafetyStatus(worktree);
  expect(safety.ahead).toBe(0);
  expect(safety.aheadKnown).not.toBe(true);
  expect(await cleanupDismissWorktrees([worktree])).toEqual({
    worktreesRemoved: [],
    worktreesSkipped: [{ dir: worktree, reason: 'unpushed_unknown' }],
  });
  expect(existsSync(worktree)).toBe(true);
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

  it('does not treat a local commit without any remote as published', async () => {
    const repo = makeLocalRepo('none');
    const worktree = addLocalWorktree(repo, 'no-remote');
    commitLocal(worktree);
    await expectUnknownBaselineSkipped(worktree);
  });

  it('does not treat a local commit without upstream or baseline refs as published', async () => {
    const repo = makeLocalRepo('empty');
    expect(git(repo, 'remote')).toBe('origin');
    const worktree = addLocalWorktree(repo, 'no-upstream');
    commitLocal(worktree);
    await expectUnknownBaselineSkipped(worktree);
  });

  it.each(['merge-base', 'rev-list'])('fails closed when every publication baseline probe or %s fails', async failedCommand => {
    const repo = realpathSync(makeRepo());
    const worktree = await addWorktree(repo, `probe-${failedCommand}`);
    try { git(worktree, 'branch', '--unset-upstream'); } catch { /* already unset */ }
    commitLocal(worktree);
    const realGit = realpathSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim());
    const wrapperDir = join(tempRoot, 'git-wrapper');
    mkdirSync(wrapperDir);
    const wrapper = join(wrapperDir, 'git');
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = ${JSON.stringify(failedCommand)} ]; then\n  exit 128\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
    chmodSync(wrapper, 0o755);
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = `${wrapperDir}:${previousPath}`;
      await expectUnknownBaselineSkipped(worktree);
    } finally {
      process.env.PATH = previousPath;
    }
  });
});
