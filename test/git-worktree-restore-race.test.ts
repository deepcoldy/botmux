/**
 * Deterministic TOCTOU coverage for restoreDeletedWorktree's rechecks.
 *
 * test/git-worktree.test.ts's "disk returns while recovery is being checked"
 * case renames the root back right after calling restore, but the function's
 * synchronous upfront root guard rejects before the first await, so that
 * interleaving never reaches the post-listing checks. These cases suspend the
 * real `git worktree list` / `git worktree remove` child calls behind a gate
 * (the real git process is only spawned when the test releases the gate),
 * move the real dirty worktree back during the suspension, and then assert
 * the safe outcome. Mutating the post-listing rechecks or the plain remove
 * to `--force` must make these cases red.
 *
 * Real git against temp repos; only the execFile boundary is gated.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createRepoWorktree, restoreDeletedWorktree } from '../src/services/git-worktree.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';

// Gate state shared with the hoisted vi.mock factory below.
const race = vi.hoisted(() => {
  type HeldCall = {
    file: string;
    args: string[];
    options: unknown;
    callback: (err: unknown, stdout?: string | Buffer, stderr?: string | Buffer) => void;
  };
  return {
    armed: new Set<string>(),
    realExecFile: null as null | ((...args: unknown[]) => unknown),
    held: {} as Record<string, HeldCall>,
    ready: {} as Record<string, { promise: Promise<void>; resolve: () => void }>,
    reset() {
      this.armed = new Set<string>();
      this.held = {};
      this.ready = {};
    },
    arm(phase: string) {
      let resolve!: () => void;
      const promise = new Promise<void>(r => {
        resolve = r;
      });
      this.ready[phase] = { promise, resolve };
      this.armed.add(phase);
    },
    async waitReady(phase: string): Promise<void> {
      await this.ready[phase]!.promise;
    },
    release(phase: string): void {
      const call = this.held[phase]!;
      this.armed.delete(phase);
      this.realExecFile!(call.file, call.args, call.options, call.callback);
    },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  race.realExecFile = actual.execFile as unknown as (...args: unknown[]) => unknown;

  const gatedExecFile = function execFileMock(
    file: string,
    args: string[],
    options: unknown,
    callback: (err: unknown, stdout?: string | Buffer, stderr?: string | Buffer) => void,
  ) {
    const phase = Array.isArray(args)
      ? args.includes('list') && args.includes('--porcelain')
        ? 'list'
        : args.includes('remove')
          ? 'remove'
          : null
      : null;
    if (phase && race.armed.has(phase)) {
      race.held[phase] = { file, args, options, callback };
      race.ready[phase]?.resolve();
      // promisify ignores the returned ChildProcess; the callback is what
      // settles the production promise.
      return undefined;
    }
    return actual.execFile(
      file,
      args as Parameters<typeof actual.execFile>[1],
      options as Parameters<typeof actual.execFile>[2],
      callback as Parameters<typeof actual.execFile>[3],
    );
  } as unknown as typeof actual.execFile;

  // The production module runs `promisify(execFile)` and destructures
  // `{ stdout }`; the real execFile carries util.promisify.custom for that
  // contract. Attach an equivalent custom promisifier that routes through the
  // gate so held calls still settle as { stdout, stderr }.
  (gatedExecFile as unknown as Record<symbol, unknown>)[promisify.custom] = (
    file: string,
    args: string[],
    options: unknown,
  ) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      gatedExecFile(file, args, options, (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve({ stdout: stdout as string, stderr: stderr as string });
      });
    });

  return {
    ...actual,
    execFile: gatedExecFile,
  };
});

let tempRoot: string;
let configFile: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

/** A repo with one commit on `master`, usable as a clone source ("remote"). */
function makeUpstream(name: string): string {
  const dir = join(tempRoot, name);
  mkdirSync(dir);
  git(dir, 'init', '-b', 'master');
  git(dir, 'commit', '--allow-empty', '-m', 'init');
  return dir;
}

function makeClone(upstream: string, name: string): string {
  const dir = join(tempRoot, name);
  git(tempRoot, 'clone', upstream, dir);
  return dir;
}

function useRoot(name: string): string {
  const root = join(tempRoot, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ worktreeRoot: root }));
  invalidateGlobalConfigCache();
  return root;
}

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'gw-restore-race-')));
  configFile = join(tempRoot, 'config.json');
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configFile);
  writeFileSync(configFile, JSON.stringify({}));
  invalidateGlobalConfigCache();
  race.reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  invalidateGlobalConfigCache();
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe('restoreDeletedWorktree TOCTOU barriers', () => {
  it('rejects at the post-listing existsSync recheck when the checkout returns during the list hang', async () => {
    const repo = makeClone(makeUpstream('upstream'), 'proj');
    useRoot('mounted');
    const created = await createRepoWorktree(repo, { branch: 'topic' });
    writeFileSync(join(created.path, 'uncommitted.txt'), 'user file');

    // Move the real linked worktree aside: the registration stays in the
    // main repo and the target path is missing at function entry.
    const heldPath = join(tempRoot, 'held-topic');
    renameSync(created.path, heldPath);
    expect(existsSync(created.path)).toBe(false);

    race.arm('list');
    const recovery = restoreDeletedWorktree({ repo, branch: 'topic' }, created.path);
    await race.waitReady('list'); // listing call captured before git spawns

    // The checkout (with its uncommitted file) comes back while listing is
    // suspended — the "disk returns after the entry checks" interleaving.
    renameSync(heldPath, created.path);
    expect(existsSync(join(created.path, 'uncommitted.txt'))).toBe(true);

    race.release('list');

    await expect(recovery).rejects.toThrow(/worktree target already exists/);
    // The restored checkout is untouched and still on its branch.
    expect(readFileSync(join(created.path, 'uncommitted.txt'), 'utf8')).toBe('user file');
    expect(git(created.path, 'branch', '--show-current')).toBe('topic');
    expect(git(created.path, 'status', '--porcelain')).toContain('?? uncommitted.txt');
  });

  it('lets plain git remove refuse a dirty checkout that returns after the final existsSync', async () => {
    const repo = makeClone(makeUpstream('upstream'), 'proj');
    useRoot('mounted');
    const created = await createRepoWorktree(repo, { branch: 'topic' });
    writeFileSync(join(created.path, 'uncommitted.txt'), 'only on this checkout');

    const heldPath = join(tempRoot, 'held-topic-2');
    renameSync(created.path, heldPath);

    // Let listing and the post-listing existsSync/root checks run for real
    // with the target absent; capture only the remove call.
    race.arm('remove');
    const recovery = restoreDeletedWorktree({ repo, branch: 'topic' }, created.path);
    await race.waitReady('remove');

    // Return the real dirty checkout in the window after the last existsSync.
    renameSync(heldPath, created.path);
    race.release('remove'); // spawns the real plain `git worktree remove`

    await expect(recovery).rejects.toThrow(/contains modified or untracked files/);
    expect(existsSync(join(created.path, 'uncommitted.txt'))).toBe(true);
    expect(readFileSync(join(created.path, 'uncommitted.txt'), 'utf8')).toBe(
      'only on this checkout',
    );
    expect(git(created.path, 'status', '--porcelain')).toContain('?? uncommitted.txt');
    // The registration must still be present because removal was refused.
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${created.path}`);
  });

  it('keeps the registration and the moved-aside checkout when the root goes offline during the list hang', async () => {
    const repo = makeClone(makeUpstream('upstream'), 'proj');
    const root = useRoot('mounted');
    const created = await createRepoWorktree(repo, { branch: 'topic' });
    writeFileSync(join(created.path, 'uncommitted.txt'), 'offline-user-file');

    // Move the real worktree out of the (still healthy at entry) root so the
    // target path is missing while its registration remains.
    const heldPath = join(tempRoot, 'held-topic-3');
    renameSync(created.path, heldPath);
    expect(existsSync(created.path)).toBe(false);

    race.arm('list');
    const recovery = restoreDeletedWorktree({ repo, branch: 'topic' }, created.path);
    await race.waitReady('list'); // listing call captured before git spawns

    // The whole configured root (the data volume) goes offline while listing
    // is suspended; the target stays missing under the renamed root.
    renameSync(root, `${root}-offline`);
    expect(existsSync(root)).toBe(false);

    race.release('list');

    // The post-listing root recheck must fail closed BEFORE any remove.
    await expect(recovery).rejects.toThrow(/worktreeRoot is unavailable/);
    // The user's checkout content (moved aside) is untouched.
    expect(readFileSync(join(heldPath, 'uncommitted.txt'), 'utf8')).toBe('offline-user-file');
    // The registration must survive: the missing target must not be removed
    // while its root is unavailable (deleting the post-listing root recheck
    // lets plain remove clear the registration and this assertion bites).
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${created.path}`);
  });
});
