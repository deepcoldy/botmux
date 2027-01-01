import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  prepareCreateGroupWorktree,
  rollbackCreateGroupWorktree,
  type CreateGroupWorktreeDeps,
} from '../src/cli/create-group-worktree.js';
import { findBotmuxWorktreeFor, getBotmuxWorktree, recordCreatedWorktree, setBotmuxWorktreeRollback } from '../src/services/botmux-worktree-store.js';
import { createRepoWorktree, readWorktreeCurrentBranch, removeCleanWorktree } from '../src/services/git-worktree.js';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';

const CRASH_FIXTURE = fileURLToPath(new URL('./fixtures/create-group-rollback-crash.ts', import.meta.url));

function fakeDeps(): CreateGroupWorktreeDeps {
  let currentBranch = 'wt/task';
  const deps: CreateGroupWorktreeDeps = {
    create: vi.fn(async (_repo, opts) => {
      currentBranch = opts?.branch ?? 'wt/task';
      return {
        path: '/tmp/repo-wt-task', branch: currentBranch, baseRef: opts?.baseRef ?? 'origin/master',
      };
    }),
    record: vi.fn(async (app, creation) => ({
      dir: creation.path, main: '/tmp/repo', branch: creation.branch,
      dev: 11, ino: 12, ...(app ? { larkAppId: app } : {}), createdAt: 1,
    })),
    remove: vi.fn(async () => {}),
    removeClaimed: vi.fn(async (repo, path) => { await deps.remove(repo, path); }),
    recoverClaimed: vi.fn(async () => false),
    hasRecord: vi.fn(() => true),
    deleteRecord: vi.fn(() => true),
    validBranch: vi.fn(async () => true),
    identify: vi.fn(() => ({ dev: 11, ino: 12, ctimeMs: 34 })),
    currentBranch: vi.fn(async () => currentBranch),
    mainWorktree: vi.fn(async () => '/tmp/repo'),
    deletedOrigin: vi.fn(async () => null),
    withTargetLock: async <T>(_path: string, fn: () => Promise<T>) => fn(),
  };
  return deps;
}

let tempRoot: string;
beforeEach(() => { tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'create-group-worktree-'))); });
afterEach(() => {
  vi.unstubAllEnvs();
  invalidateGlobalConfigCache();
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('create-group worktree lifecycle', () => {
  it('creates and registers an isolated checkout for the kickoff target', async () => {
    const deps = fakeDeps();
    const prepared = await prepareCreateGroupWorktree({
      repoPath: tempRoot, branch: 'wt/native-dispatch', baseRef: 'origin/release',
      name: 'ignored when branch is explicit', prompt: 'task', larkAppId: 'cli_worker',
    }, deps);
    expect(deps.validBranch).toHaveBeenCalledWith('wt/native-dispatch');
    expect(deps.create).toHaveBeenCalledWith(tempRoot, {
      branch: 'wt/native-dispatch', baseRef: 'origin/release', slug: 'ignored-when-branch-is-explicit',
    });
    expect(deps.record).toHaveBeenCalledWith('cli_worker', prepared.creation);
  });

  it('uses task text and a timestamp fallback for portable auto branch names', async () => {
    const fromText = fakeDeps();
    await prepareCreateGroupWorktree({ repoPath: tempRoot, prompt: 'Fix Native Dispatch!', larkAppId: 'cli_a' }, fromText);
    expect(fromText.create).toHaveBeenCalledWith(tempRoot, expect.objectContaining({ slug: 'fix-native-dispatch' }));

    const fromTime = fakeDeps();
    const now = 1_767_000_000_000;
    await prepareCreateGroupWorktree({ repoPath: tempRoot, name: '纯中文任务', prompt: '正文也是中文', larkAppId: 'cli_a', now: () => now }, fromTime);
    expect(fromTime.create).toHaveBeenCalledWith(tempRoot, expect.objectContaining({ slug: `task-${now.toString(36)}` }));
  });

  it('rejects an invalid branch before any create/record side effect', async () => {
    const deps = fakeDeps();
    deps.validBranch = vi.fn(async () => false);
    await expect(prepareCreateGroupWorktree({ repoPath: tempRoot, branch: '-bad', larkAppId: 'cli_a' }, deps))
      .rejects.toThrow('--worktree-branch');
    expect(deps.create).not.toHaveBeenCalled();
    expect(deps.record).not.toHaveBeenCalled();
  });

  it('rolls back a fresh checkout if recording unexpectedly throws', async () => {
    const deps = fakeDeps();
    deps.record = vi.fn(async () => { throw new Error('store failed'); });
    await expect(prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps))
      .rejects.toThrow('已回滚');
    expect(deps.remove).toHaveBeenCalledWith(tempRoot, '/tmp/repo-wt-task');
    expect(deps.deleteRecord).toHaveBeenCalledWith('/tmp/repo-wt-task');
  });

  it('keeps the store record when clean removal refuses, and never removes a reused checkout', async () => {
    const deps = fakeDeps();
    deps.remove = vi.fn(async () => { throw new Error('dirty'); });
    const prepared = await prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps);
    const failed = await rollbackCreateGroupWorktree(prepared, deps);
    expect(failed).toMatchObject({ removed: false, error: expect.stringContaining('/tmp/repo-wt-task') });
    expect(deps.deleteRecord).not.toHaveBeenCalled();

    const reusedDeps = fakeDeps();
    const reused = { repoPath: tempRoot, creation: { path: '/tmp/reused', branch: 'wt/reused', baseRef: 'wt/reused', reused: true as const } };
    await expect(rollbackCreateGroupWorktree(reused, reusedDeps)).resolves.toEqual({ removed: false });
    expect(reusedDeps.remove).not.toHaveBeenCalled();
    expect(reusedDeps.deleteRecord).not.toHaveBeenCalled();
  });

  it('keeps the ownership record when a missing path has a mismatched Git registration', async () => {
    const deps = fakeDeps();
    const prepared = await prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps);
    deps.identify = vi.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
    deps.deletedOrigin = vi.fn(async () => ({ repo: '/tmp/other', branch: 'wt/other' }));
    await expect(rollbackCreateGroupWorktree(prepared, deps)).resolves.toMatchObject({
      removed: false, error: expect.stringContaining('不属于本次'),
    });
    expect(deps.remove).not.toHaveBeenCalled();
    expect(deps.deleteRecord).not.toHaveBeenCalled();
  });

  it('detects a same-branch replacement even if the filesystem immediately reuses dev/ino', async () => {
    const deps = fakeDeps();
    const prepared = await prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps);
    deps.identify = vi.fn(() => ({ dev: 11, ino: 12, ctimeMs: 35 }));
    await expect(rollbackCreateGroupWorktree(prepared, deps)).resolves.toMatchObject({
      removed: false, error: expect.stringContaining('目录身份已变化'),
    });
    expect(deps.remove).not.toHaveBeenCalled();
    expect(deps.deleteRecord).not.toHaveBeenCalled();
  });

  it('refuses rollback when the checked-out branch changed even if directory identity is unchanged', async () => {
    const deps = fakeDeps();
    const prepared = await prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps);
    deps.currentBranch = vi.fn(async () => 'wt/switched-branch');
    await expect(rollbackCreateGroupWorktree(prepared, deps)).resolves.toMatchObject({
      removed: false, error: expect.stringContaining('分支已变化'),
    });
    expect(deps.remove).not.toHaveBeenCalled();
    expect(deps.deleteRecord).not.toHaveBeenCalled();
  });

  it('rolls back when the store record identity differs from the directory just created', async () => {
    const deps = fakeDeps();
    deps.record = vi.fn(async () => ({
      dir: '/tmp/repo-wt-task', main: '/tmp/repo', branch: 'wt/task',
      dev: 99, ino: 100, createdAt: 1,
    }));
    await expect(prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps))
      .rejects.toThrow('worktree_identity_changed_during_registration');
    expect(deps.remove).toHaveBeenCalledWith(tempRoot, '/tmp/repo-wt-task');
    expect(deps.deleteRecord).toHaveBeenCalledWith('/tmp/repo-wt-task');
  });

  it('rejects a branch-only change after registration with identical directory identity', async () => {
    const deps = fakeDeps();
    let branchAfterRecord = 'wt/task';
    deps.currentBranch = vi.fn(async () => branchAfterRecord);
    const record = deps.record;
    deps.record = vi.fn(async (app, creation) => {
      const result = await record(app, creation);
      branchAfterRecord = 'wt/human-branch-only';
      return result;
    });
    await expect(prepareCreateGroupWorktree({ repoPath: tempRoot, larkAppId: 'cli_a' }, deps))
      .rejects.toThrow('worktree_branch_changed_after_registration');
    expect(deps.identify).toHaveBeenCalled();
    expect(deps.remove).not.toHaveBeenCalled();
    expect(deps.deleteRecord).not.toHaveBeenCalled();
  });

  it('closes the branch-check to remove interleaving with an atomic claim', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    vi.stubEnv('SESSION_DATA_DIR', join(tempRoot, 'data'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    execFileSync('git', ['-C', repo, 'branch', 'wt/human']);
    let intervened = false;
    const outcome = await rollbackCreateGroupWorktree(prepared, {
      currentBranch: async path => {
        const observed = await readWorktreeCurrentBranch(path);
        if (!intervened) {
          intervened = true;
          execFileSync('git', ['-C', path, 'switch', 'wt/human']);
        }
        return observed;
      },
    });
    expect(outcome.removed).toBe(false);
    expect(existsSync(prepared.creation.path)).toBe(true);
    expect(await readWorktreeCurrentBranch(prepared.creation.path)).toBe('wt/human');
  });

  it('does not delete a same-branch replacement after the outer identity check', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    vi.stubEnv('SESSION_DATA_DIR', join(tempRoot, 'data'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    let intervened = false;
    const outcome = await rollbackCreateGroupWorktree(prepared, {
      currentBranch: async path => {
        const observed = await readWorktreeCurrentBranch(path);
        if (!intervened) {
          intervened = true;
          await removeCleanWorktree(repo, path);
          // Bypass Botmux's target lock just like an external human process.
          execFileSync('git', ['-C', repo, 'worktree', 'add', path, prepared.creation.branch]);
        }
        return observed;
      },
    });
    expect(outcome.removed).toBe(false);
    expect(existsSync(prepared.creation.path)).toBe(true);
    expect(await readWorktreeCurrentBranch(prepared.creation.path)).toBe(prepared.creation.branch);
    expect(findBotmuxWorktreeFor(join(tempRoot, 'data'), prepared.creation.path)).toBeDefined();
  });

  it('re-reads identity and branch after the durable registration write', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    execFileSync('git', ['-C', repo, 'branch', 'wt/human']);
    vi.stubEnv('SESSION_DATA_DIR', join(tempRoot, 'data'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    let replacedPath = '';
    await expect(prepareCreateGroupWorktree({
      repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker',
    }, {
      record: async (appId, creation) => {
        const record = await recordCreatedWorktree(appId, creation);
        replacedPath = creation.path;
        await removeCleanWorktree(repo, creation.path);
        execFileSync('git', ['-C', repo, 'worktree', 'add', creation.path, 'wt/human']);
        return record;
      },
    })).rejects.toThrow('worktree_identity_changed_after_registration');
    expect(existsSync(replacedPath)).toBe(true);
    expect(await readWorktreeCurrentBranch(replacedPath)).toBe('wt/human');
  });

  it('refuses to remove a replacement worktree created at the same path after human intervention', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    vi.stubEnv('SESSION_DATA_DIR', join(tempRoot, 'data'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const original = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    await removeCleanWorktree(repo, original.creation.path);
    const replacement = await createRepoWorktree(repo, {
      branch: 'wt/replacement', baseRef: 'HEAD', worktreePath: original.creation.path,
    });
    expect(replacement.path).toBe(original.creation.path);

    await expect(rollbackCreateGroupWorktree(original)).resolves.toMatchObject({
      removed: false, error: expect.stringMatching(/目录身份已变化|分支已变化/),
    });
    expect(existsSync(replacement.path)).toBe(true);
    expect(execFileSync('git', ['-C', replacement.path, 'branch', '--show-current'], { encoding: 'utf8' }).trim())
      .toBe('wt/replacement');
  });

  it('recovers a persisted claim after the rolling-back process is killed', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    const bin = join(tempRoot, 'bin');
    mkdirSync(bin);
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, `#!/bin/bash
set -u
if [[ "\${1:-}" == "branch" && "\${2:-}" == "--show-current" && "$PWD" == *botmux-rollback-* ]]; then
  kill -KILL "$PPID"
  sleep 1
  exit 0
fi
exec /bin/git "$@"
`);
    chmodSync(wrapper, 0o755);
    const child = spawnSyncTsScript(CRASH_FIXTURE, [], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PROBE_PREPARED_WORKTREE: JSON.stringify(prepared) },
    });
    expect(child.signal).toBe('SIGKILL');
    const claims = readdirSync(tempRoot).filter(name => name.includes('botmux-rollback'));
    expect(claims).toHaveLength(1);
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback?.phase).toBe('claimed');

    await expect(rollbackCreateGroupWorktree(prepared)).resolves.toEqual({ removed: true });
    expect(existsSync(join(tempRoot, claims[0]!))).toBe(false);
    expect(findBotmuxWorktreeFor(dataDir, prepared.creation.path)).toBeUndefined();
    const retried = await createRepoWorktree(repo, { branch: 'wt/original', baseRef: 'HEAD' });
    expect(existsSync(retried.path)).toBe(true);
  });

  it('settles the ownership row when removal committed before the caller result', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    const claim = join(tempRoot, '.repo-wt-committed.botmux-rollback-test');
    execFileSync('git', ['-C', repo, 'worktree', 'move', prepared.creation.path, claim]);
    setBotmuxWorktreeRollback(dataDir, prepared.creation.path, {
      claim, repo, branch: prepared.creation.branch, identity: prepared.identity, phase: 'admin-removed', updatedAt: Date.now(),
    });
    await removeCleanWorktree(repo, claim);

    await expect(rollbackCreateGroupWorktree(prepared)).resolves.toEqual({ removed: true });
    expect(findBotmuxWorktreeFor(dataDir, prepared.creation.path)).toBeUndefined();
    await expect(rollbackCreateGroupWorktree(prepared)).resolves.toEqual({ removed: true });
  });

  it('retains both original and replacement when the claim changes at the final Git wait', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    writeFileSync(join(repo, '.gitignore'), '*.local\n');
    writeFileSync(join(repo, 'tracked.txt'), 'original tracked bytes\n');
    execFileSync('git', ['-C', repo, 'add', '.gitignore', 'tracked.txt']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    execFileSync('git', ['-C', repo, 'branch', 'wt/human']);
    const saved = join(tempRoot, 'original-saved-by-human');
    const log = join(tempRoot, 'intervention.log');
    const bin = join(tempRoot, 'bin');
    mkdirSync(bin);
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, `#!/bin/bash
set -u
if [[ "\${1:-}" == "status" && "$PWD" == *botmux-rollback-* ]]; then
  printf '%s\\n' "$PWD" > ${JSON.stringify(log)}
  /bin/git worktree move "$PWD" ${JSON.stringify(saved)}
  /bin/git worktree add "$PWD" wt/human
  printf 'human ignored bytes\\n' > "$PWD/human.local"
fi
exec /bin/git "$@"
`);
    chmodSync(wrapper, 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    const outcome = await rollbackCreateGroupWorktree(prepared);
    expect(outcome.removed).toBe(false);
    const claim = readFileSync(log, 'utf8').trim();
    expect(existsSync(saved)).toBe(true);
    expect(await readWorktreeCurrentBranch(saved)).toBe('wt/original');
    expect(readFileSync(join(saved, 'tracked.txt'), 'utf8')).toBe('original tracked bytes\n');
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).not.toContain('prunable');
    expect(existsSync(claim)).toBe(true);
    expect(existsSync(join(claim, 'human.local'))).toBe(true);
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback).toBeDefined();
  });

  it('preserves tracked and untracked writes made at the last Git wait', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    writeFileSync(join(repo, 'tracked.txt'), 'original bytes\n');
    execFileSync('git', ['-C', repo, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    const bin = join(tempRoot, 'bin');
    mkdirSync(bin);
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, `#!/bin/bash
set -u
if [[ "\${1:-}" == "submodule" && "$PWD" == *botmux-rollback-* ]]; then
  printf 'human new file\\n' > "$PWD/human-after-status.txt"
  printf 'human tracked append\\n' >> "$PWD/tracked.txt"
fi
exec /bin/git "$@"
`);
    chmodSync(wrapper, 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    const outcome = await rollbackCreateGroupWorktree(prepared);
    expect(outcome.removed).toBe(false);
    expect(existsSync(prepared.creation.path)).toBe(true);
    expect(readFileSync(join(prepared.creation.path, 'human-after-status.txt'), 'utf8')).toBe('human new file\n');
    expect(readFileSync(join(prepared.creation.path, 'tracked.txt'), 'utf8'))
      .toBe('original bytes\nhuman tracked append\n');
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback).toBeUndefined();
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).not.toContain('prunable');
  });

  it('keeps deleting with a missing root uncertain instead of guessing from stale admin', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    const claim = join(tempRoot, '.repo-wt-rmdir-committed.botmux-rollback-test');
    execFileSync('git', ['-C', repo, 'worktree', 'move', prepared.creation.path, claim]);
    setBotmuxWorktreeRollback(dataDir, prepared.creation.path, {
      claim, repo, branch: prepared.creation.branch, identity: prepared.identity, phase: 'deleting', updatedAt: Date.now(),
    });
    // Root rmdir committed, but the entries-removed durable write did not.
    rmSync(claim, { recursive: true, force: false });
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).toContain('prunable');

    const first = await rollbackCreateGroupWorktree(prepared);
    expect(first.removed).toBe(false);
    expect(first.error).toContain('outcome uncertain');
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback?.phase).toBe('deleting');
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).toContain('prunable');
    const second = await rollbackCreateGroupWorktree(prepared);
    expect(second.removed).toBe(false);
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback?.phase).toBe('deleting');
  });

  it('does not settle a deleting journal when the whole claim moved elsewhere', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    writeFileSync(join(repo, 'tracked.txt'), 'original bytes\n');
    execFileSync('git', ['-C', repo, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    const claim = join(tempRoot, '.repo-wt-moved.botmux-rollback-test');
    const saved = join(tempRoot, 'saved-by-human');
    execFileSync('git', ['-C', repo, 'worktree', 'move', prepared.creation.path, claim]);
    setBotmuxWorktreeRollback(dataDir, prepared.creation.path, {
      claim, repo, branch: prepared.creation.branch, identity: prepared.identity, phase: 'deleting', updatedAt: Date.now(),
    });
    execFileSync('git', ['-C', repo, 'worktree', 'move', claim, saved]);

    const outcome = await rollbackCreateGroupWorktree(prepared);
    expect(outcome.removed).toBe(false);
    expect(outcome.error).toContain('outcome uncertain');
    expect(readFileSync(join(saved, 'tracked.txt'), 'utf8')).toBe('original bytes\n');
    expect(await readWorktreeCurrentBranch(saved)).toBe('wt/original');
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback?.phase).toBe('deleting');
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).not.toContain('prunable');
  });

  it('does not mistake a plain filesystem mv for committed root removal', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    writeFileSync(join(repo, 'tracked.txt'), 'original bytes\n');
    execFileSync('git', ['-C', repo, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const prepared = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/original', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    const claim = join(tempRoot, '.repo-wt-plain-mv.botmux-rollback-test');
    const saved = join(tempRoot, 'plain-mv-saved');
    execFileSync('git', ['-C', repo, 'worktree', 'move', prepared.creation.path, claim]);
    setBotmuxWorktreeRollback(dataDir, prepared.creation.path, {
      claim, repo, branch: prepared.creation.branch, identity: prepared.identity, phase: 'deleting', updatedAt: Date.now(),
    });
    renameSync(claim, saved);

    const outcome = await rollbackCreateGroupWorktree(prepared);
    expect(outcome.removed).toBe(false);
    expect(outcome.error).toContain('outcome uncertain');
    expect(readFileSync(join(saved, 'tracked.txt'), 'utf8')).toBe('original bytes\n');
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback?.phase).toBe('deleting');
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })).toContain('prunable');
    // A human can explicitly repair a moved checkout; rollback must not have
    // destroyed its admin metadata before this recovery decision.
    execFileSync('git', ['-C', repo, 'worktree', 'repair', saved]);
    expect(await readWorktreeCurrentBranch(saved)).toBe('wt/original');
    expect(getBotmuxWorktree(dataDir, prepared.creation.path)?.rollback?.phase).toBe('deleting');
  });

  it('clears a matching stale Git registration after direct deletion and allows same-branch retry', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    vi.stubEnv('SESSION_DATA_DIR', join(tempRoot, 'data'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();
    const original = await prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/missing', baseRef: 'HEAD', larkAppId: 'cli_worker' });
    rmSync(original.creation.path, { recursive: true, force: true });

    await expect(rollbackCreateGroupWorktree(original)).resolves.toEqual({ removed: true });
    expect(execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }))
      .not.toContain(original.creation.path);
    const retried = await createRepoWorktree(repo, { branch: 'wt/missing', baseRef: 'HEAD' });
    expect(retried.path).toBe(original.creation.path);
    expect(existsSync(retried.path)).toBe(true);
  });

  it('treats a real store write failure as strict registration failure and rolls back before chat creation', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'botmux-worktrees.json'), '{broken');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();

    await expect(prepareCreateGroupWorktree({ repoPath: repo, branch: 'wt/strict', baseRef: 'HEAD', larkAppId: 'cli_worker' }))
      .rejects.toThrow('worktree_registration_failed');
    expect(existsSync(join(tempRoot, 'repo-wt-strict'))).toBe(false);
    // The malformed pre-existing file is never overwritten or presented as a valid registration.
    expect(readFileSync(join(dataDir, 'botmux-worktrees.json'), 'utf8')).toBe('{broken');
  });

  it('uses real git + the real store: records a new worktree and removes both on rollback', async () => {
    const repo = join(tempRoot, 'repo');
    execFileSync('git', ['init', '-b', 'master', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
    const dataDir = join(tempRoot, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempRoot, 'config.json'));
    invalidateGlobalConfigCache();

    const prepared = await prepareCreateGroupWorktree({
      repoPath: repo, branch: 'wt/native-task', baseRef: 'HEAD', larkAppId: 'cli_worker',
    });
    expect(existsSync(prepared.creation.path)).toBe(true);
    expect(findBotmuxWorktreeFor(dataDir, prepared.creation.path)).toMatchObject({
      dir: prepared.creation.path, main: repo, branch: 'wt/native-task', larkAppId: 'cli_worker',
    });

    await expect(rollbackCreateGroupWorktree(prepared)).resolves.toEqual({ removed: true });
    expect(existsSync(prepared.creation.path)).toBe(false);
    expect(findBotmuxWorktreeFor(dataDir, prepared.creation.path)).toBeUndefined();
  });
});
