/**
 * Concurrent automatic worktree creation against one repository.
 *
 * Real git, local "remote" clone source. Automatic sessions with the same
 * semantic seed (two topics with the same title, retries, multiple bots sharing
 * one default checkout) must each get their own branch/dir, a contended
 * `git fetch` must not turn into a spurious strict-fetch failure, and a failed
 * `worktree add` must not leave a registered worktree / branch / dir behind —
 * while never touching a registration, branch or directory it did not create.
 * Checkouts themselves run outside the per-repository lock, side by side.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRepoWorktree } from '../src/services/git-worktree.js';

let tempRoot: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

function makeUpstreamAndClone(): { upstream: string; repo: string } {
  const upstream = join(tempRoot, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-b', 'master');
  git(upstream, 'commit', '--allow-empty', '-m', 'init');
  const repo = join(tempRoot, 'repo');
  git(tempRoot, 'clone', upstream, repo);
  return { upstream, repo };
}

function registeredWorktrees(repo: string): string[] {
  return git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length));
}

/**
 * Put a `git` in front of the real one that can log each fetch and, while
 * botmux fetches a given branch, create that branch the way a person would.
 */
function useGitShim(env: Record<string, string>): void {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  const dir = join(tempRoot, 'shim');
  mkdirSync(dir);
  writeFileSync(join(dir, 'git'), [
    '#!/bin/sh',
    'if [ "$1" = fetch ]; then',
    '  if [ -n "$WT_TEST_FETCH_LOG" ]; then echo "$3" >> "$WT_TEST_FETCH_LOG"; fi',
    '  if [ -n "$WT_TEST_BRANCH_ON_FETCH" ] && [ "$3" = "$WT_TEST_BRANCH_ON_FETCH" ]; then',
    `    "${real}" branch "$3" "$WT_TEST_BRANCH_AT"`,
    '  fi',
    'fi',
    `exec "${real}" "$@"`,
  ].join('\n') + '\n', { mode: 0o755 });
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

function failCheckout(repo: string, body = ''): void {
  writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\n${body}exit 7\n`, { mode: 0o755 });
}

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'git-worktree-concurrency-')));
  // A host-level core.hooksPath would make git ignore the repo-local hooks below.
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe('createRepoWorktree concurrency', () => {
  it('gives every concurrent same-slug request its own branch and directory', async () => {
    const { repo } = makeUpstreamAndClone();
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => createRepoWorktree(repo, { slug: 'same topic' })),
    );

    const rejected = results.filter(r => r.status === 'rejected');
    expect(rejected.map(r => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const created = results.map(r => (r as PromiseFulfilledResult<{ path: string; branch: string }>).value);
    expect(new Set(created.map(c => c.branch))).toEqual(new Set([
      'wt/same-topic', 'wt/same-topic-2', 'wt/same-topic-3', 'wt/same-topic-4',
    ]));
    expect(new Set(created.map(c => c.path)).size).toBe(4);
    for (const c of created) {
      expect(git(c.path, 'branch', '--show-current')).toBe(c.branch);
    }
    expect(registeredWorktrees(repo)).toHaveLength(5);
  });

  it('serializes the base-ref fetch so strict fetch does not fail on a contended ref lock', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    // Several rounds with the remote moving between them: concurrent fetches
    // updating refs/remotes/origin/master collide on the ref lock unless the
    // per-repository creation lock serializes them.
    for (let round = 0; round < 4; round++) {
      git(upstream, 'commit', '--allow-empty', '-m', `advance ${round}`);
      const head = git(upstream, 'rev-parse', 'HEAD');
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, (_, i) => createRepoWorktree(repo, { slug: `r${round}-${i}`, strictFetch: true })),
      );
      const rejected = results.filter(r => r.status === 'rejected');
      expect(rejected.map(r => String((r as PromiseRejectedResult).reason))).toEqual([]);
      for (const r of results) {
        const { path } = (r as PromiseFulfilledResult<{ path: string }>).value;
        expect(git(path, 'rev-parse', 'HEAD')).toBe(head);
      }
    }
  });

  it('removes the half-created worktree and branch when checkout fails, so the slot is reusable', async () => {
    const { repo } = makeUpstreamAndClone();
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 7\n', { mode: 0o755 });

    await expect(createRepoWorktree(repo, { slug: 'hook fails' })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toEqual([repo]);
    expect(git(repo, 'branch', '--list', 'wt/hook-fails')).toBe('');
    expect(existsSync(join(tempRoot, 'repo-wt-hook-fails'))).toBe(false);

    rmSync(hook);
    const retry = await createRepoWorktree(repo, { slug: 'hook fails' });
    // The failed attempt left nothing behind, so the retry gets the base name
    // instead of drifting to `-2` around an orphaned checkout.
    expect(retry.branch).toBe('wt/hook-fails');
    expect(retry.path).toBe(join(tempRoot, 'repo-wt-hook-fails'));
  });

  it('keeps a complete checkout that a reuseExisting add left behind after a hook failure', async () => {
    const { repo } = makeUpstreamAndClone();
    failCheckout(repo);
    const target = join(tempRoot, 'reuse-hook-wt');

    // A failing post-checkout hook makes `worktree add` exit non-zero but git
    // still registers the fully checked-out worktree. reuseExisting callers
    // (principal lanes, shared topics) historically salvaged it; the
    // reservation cleanup must not destroy that usable checkout.
    const created = await createRepoWorktree(repo, {
      branch: 'wt/reuse-hook',
      worktreePath: target,
      reuseExisting: true,
    });
    expect(created.reused).toBe(true);
    expect(created.path).toBe(realpathSync(target));
    expect(git(target, 'branch', '--show-current')).toBe('wt/reuse-hook');
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
  });

  it('cleans up a checkout killed by the creation timeout', async () => {
    const { repo } = makeUpstreamAndClone();
    vi.stubEnv('BOTMUX_WORKTREE_CREATE_TIMEOUT_MS', '400');
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 });

    await expect(createRepoWorktree(repo, { slug: 'slow' })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toEqual([repo]);
    expect(git(repo, 'branch', '--list', 'wt/slow')).toBe('');
    expect(existsSync(join(tempRoot, 'repo-wt-slow'))).toBe(false);
  });

  it('leaves no lock artifact next to the repository or inside its git dir', async () => {
    const { repo } = makeUpstreamAndClone();
    await Promise.all([
      createRepoWorktree(repo, { slug: 'a' }),
      createRepoWorktree(repo, { slug: 'a' }),
    ]);
    const gitDir = join(repo, '.git');
    expect(readdirSync(gitDir).filter(name => name.endsWith('.lock'))).toEqual([]);
    expect(readdirSync(tempRoot).filter(name => name.endsWith('.lock'))).toEqual([]);
  });

  it('checks out concurrent creations side by side instead of queueing them behind one lock', async () => {
    const { repo } = makeUpstreamAndClone();
    // Each checkout hook waits until all four checkouts are inside their hooks:
    // checkouts run one at a time would never meet, and fail after 15 s.
    const barrier = join(tempRoot, 'barrier');
    mkdirSync(barrier);
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), [
      '#!/bin/sh',
      `touch "${barrier}/$$"`,
      'i=0',
      `while [ "$(ls "${barrier}" | wc -l)" -lt 4 ]; do`,
      '  i=$((i+1)); if [ "$i" -gt 150 ]; then exit 9; fi',
      '  sleep 0.1',
      'done',
    ].join('\n') + '\n', { mode: 0o755 });

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => createRepoWorktree(repo, { slug: 'busy topic' })),
    );
    expect(results.filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason))).toEqual([]);
  }, 60_000);

  it('lets a burst of queued creations share one base fetch, while a later creation fetches again', async () => {
    const { repo } = makeUpstreamAndClone();
    const fetchLog = join(tempRoot, 'fetches.log');
    useGitShim({ WT_TEST_FETCH_LOG: fetchLog });
    const fetches = () => (existsSync(fetchLog) ? readFileSync(fetchLog, 'utf-8').trim().split('\n') : []);

    await Promise.all(Array.from({ length: 6 }, () => createRepoWorktree(repo, { slug: 'burst' })));
    // The first holder's fetch started before the others asked; the second
    // started after all of them, so it serves every remaining one.
    const burst = fetches().length;
    expect(burst).toBeGreaterThanOrEqual(1);
    expect(burst).toBeLessThanOrEqual(2);

    await createRepoWorktree(repo, { slug: 'later' });
    expect(fetches()).toHaveLength(burst + 1);
  });

  it('keeps a branch someone creates while botmux fetches it, even when the checkout then fails', async () => {
    const { repo } = makeUpstreamAndClone();
    const userCommit = git(repo, 'commit-tree', '-m', 'user work', 'HEAD^{tree}', '-p', 'HEAD');
    useGitShim({ WT_TEST_BRANCH_ON_FETCH: 'feature-x', WT_TEST_BRANCH_AT: userCommit });
    failCheckout(repo);

    await expect(createRepoWorktree(repo, { branch: 'feature-x' })).rejects.toThrow();
    expect(git(repo, 'rev-parse', 'refs/heads/feature-x')).toBe(userCommit);
    expect(registeredWorktrees(repo)).toEqual([repo]);
  });

  it('checks out a branch someone creates while botmux fetches it instead of failing on it', async () => {
    const { repo } = makeUpstreamAndClone();
    const userCommit = git(repo, 'commit-tree', '-m', 'user work', 'HEAD^{tree}', '-p', 'HEAD');
    useGitShim({ WT_TEST_BRANCH_ON_FETCH: 'feature-y', WT_TEST_BRANCH_AT: userCommit });

    const created = await createRepoWorktree(repo, { branch: 'feature-y' });
    expect(created.baseRef).toBe('feature-y');
    expect(git(created.path, 'rev-parse', 'HEAD')).toBe(userCommit);
  });

  it('keeps a new branch that gained a commit before its checkout failed', async () => {
    const { repo } = makeUpstreamAndClone();
    const base = git(repo, 'rev-parse', 'HEAD');
    failCheckout(repo, 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m "work in hook"\n');

    await expect(createRepoWorktree(repo, { slug: 'moved' })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toEqual([repo]);
    expect(git(repo, 'rev-parse', 'refs/heads/wt/moved^')).toBe(base);
  });

  it('never removes a worktree registration it did not make', async () => {
    const { repo } = makeUpstreamAndClone();
    // Someone's worktree on a drive that is currently unplugged, sitting at the
    // first automatic target path.
    const offline = join(tempRoot, 'repo-wt-1');
    git(repo, 'worktree', 'add', '-q', '-b', 'user-offline', offline);
    git(repo, 'worktree', 'lock', '--reason', 'offline drive', offline);
    rmSync(offline, { recursive: true, force: true });

    const created = await createRepoWorktree(repo, {});
    expect(created.path).toBe(join(tempRoot, 'repo-wt-2'));

    await expect(createRepoWorktree(repo, { branch: 'explicit', worktreePath: offline })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toContain(offline);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('locked offline drive');
    expect(existsSync(offline)).toBe(false);
    expect(git(repo, 'branch', '--list', 'explicit')).toBe('');
  });

  it('treats a requested branch name that looks like an option as a name, not as a git option', async () => {
    const { repo } = makeUpstreamAndClone();
    const branchesBefore = git(repo, 'branch', '--list');

    // Read as an option, `-f` would force-create a stray local branch.
    await expect(createRepoWorktree(repo, { branch: '-f' })).rejects.toThrow();
    expect(git(repo, 'branch', '--list')).toBe(branchesBefore);
    expect(registeredWorktrees(repo)).toEqual([repo]);
    expect(readdirSync(tempRoot).filter(name => name.startsWith('repo-'))).toEqual([]);
  });

  it('cleans up a failed checkout reached through a symlinked directory', async () => {
    const { repo } = makeUpstreamAndClone();
    mkdirSync(join(tempRoot, 'real'));
    symlinkSync(join(tempRoot, 'real'), join(tempRoot, 'link'));
    failCheckout(repo);

    await expect(createRepoWorktree(repo, { branch: 'feat-d', worktreePath: join(tempRoot, 'link', 'wt-d') })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toEqual([repo]);
    expect(existsSync(join(tempRoot, 'real', 'wt-d'))).toBe(false);
    expect(git(repo, 'branch', '--list', 'feat-d')).toBe('');
  });
});
