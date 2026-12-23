/** Offering and running durable worktree cleanup jobs (shared by /cleanup-wt and the /dismiss receipt). */
import './helpers/require-fenced-data-dir.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeCleanupJob } from '../src/services/worktree-cleanup-store.js';

const h = {
  linked: new Set<string>(),
  active: new Map<string, number>(),
  fingerprint: 'fp-1',
  jobs: new Map<string, WorktreeCleanupJob>(),
  remove: vi.fn(async () => {}),
  lock: vi.fn(async (_dir: string, fn: () => Promise<unknown>) => fn()),
  safety: new Map<string, { dirty?: boolean; ahead?: number; aheadKnown?: boolean; omitAheadKnown?: boolean }>(),
};
vi.mock('node:fs', () => ({
  ...process.getBuiltinModule('node:fs'),
  existsSync: (dir: string) => dir !== '/gone',
}));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '/data' } } }));
vi.mock('../src/services/git-worktree.js', () => ({
  worktreeRootFor: vi.fn(async (dir: string) => dir === '/gone' || dir === '/outside' ? null : dir.replace(/^(\/wt\/[a-z]+).*$/, '$1')),
  isLinkedWorktree: vi.fn(async (dir: string) => h.linked.has(dir)),
  mainWorktreeFor: vi.fn(async () => '/repo'),
  worktreeSafetyStatus: vi.fn(async (dir: string) => {
    if (dir === '/wt/broken') throw new Error('git status failed');
    const patch = h.safety.get(dir);
    return {
      dirty: patch?.dirty ?? false,
      dirtyCount: patch?.dirty ? 1 : 0,
      dirtyFiles: patch?.dirty ? ['local'] : [],
      uncommittedCount: patch?.dirty ? 1 : 0,
      uncommittedFiles: patch?.dirty ? ['local'] : [],
      ignoredCount: 0,
      ignoredFiles: [],
      ahead: patch?.ahead ?? 0,
      ...(patch?.omitAheadKnown ? {} : { aheadKnown: patch?.aheadKnown ?? true }),
      unpushedCommits: patch?.ahead ? ['abc123 local'] : [],
      fingerprint: h.fingerprint,
    };
  }),
  withWorktreeTargetLock: (...a: any[]) => h.lock(...a),
  removeRepoWorktree: (...a: any[]) => h.remove(...a),
}));
vi.mock('../src/services/session-store.js', () => ({
  findActiveSessionsByWorkingDirStrict: (dir: string) => Array.from({ length: h.active.get(dir) ?? 0 }, () => ({})),
}));
vi.mock('../src/services/worktree-cleanup-store.js', () => ({
  worktreeCleanupStorePath: (data: string) => `${data}/worktree-cleanup-jobs.json`,
  putWorktreeCleanupJob: vi.fn((_data: string, input: Omit<WorktreeCleanupJob, 'id' | 'createdAt' | 'updatedAt'>) => {
    const job = { ...input, id: `job-${input.worktreeDir.split('/').pop()}`, createdAt: 1, updatedAt: 1 };
    h.jobs.set(job.id, job);
    return job;
  }),
  getWorktreeCleanupJob: vi.fn((_data: string, id: string) => {
    if (id === 'corrupt') throw new Error('invalid worktree cleanup job store');
    return h.jobs.get(id);
  }),
  deleteWorktreeCleanupJob: vi.fn((_data: string, id: string) => h.jobs.delete(id)),
}));
import { cleanupDismissWorktrees, offerWorktreeCleanup, runWorktreeCleanupJob } from '../src/core/worktree-cleanup-run.js';

const APP = 'cli_app';
beforeEach(() => {
  vi.clearAllMocks();
  h.linked = new Set(['/wt/a', '/wt/b', '/wt/broken']); h.active.clear(); h.fingerprint = 'fp-1'; h.jobs.clear(); h.safety.clear();
  h.remove.mockImplementation(async () => {});
});

describe('offerWorktreeCleanup', () => {
  it('offers each linked worktree once, never a main checkout or a vanished dir', async () => {
    const offers = await offerWorktreeCleanup(APP, ['/wt/a', '/wt/a/pkg', '/repo', '/gone']);
    expect(offers).toEqual([expect.objectContaining({ dir: '/wt/a', status: 'ready', jobId: 'job-a' })]);
    expect(h.jobs.get('job-a')).toMatchObject({ larkAppId: APP, worktreeMain: '/repo', worktreeDir: '/wt/a', safetyFingerprint: 'fp-1' });
  });
  it('reports a worktree still in use without creating a job', async () => {
    h.active.set('/wt/b', 2);
    expect(await offerWorktreeCleanup(APP, ['/wt/b'])).toEqual([{ dir: '/wt/b', status: 'busy', activeCount: 2 }]);
    expect(h.jobs.size).toBe(0);
  });
  it('reports a worktree whose safety cannot be checked without creating a job', async () => {
    expect(await offerWorktreeCleanup(APP, ['/wt/broken'])).toEqual([{ dir: '/wt/broken', status: 'unchecked', error: 'git status failed' }]);
    expect(h.jobs.size).toBe(0);
  });
});

describe('runWorktreeCleanupJob', () => {
  async function offered(): Promise<string> {
    const [offer] = await offerWorktreeCleanup(APP, ['/wt/a']);
    if (offer?.status !== 'ready') throw new Error('not offered');
    return offer.jobId;
  }
  it('removes the offered worktree under its lock and consumes the job', async () => {
    const id = await offered();
    expect(await runWorktreeCleanupJob(APP, id)).toEqual({ status: 'removed', dir: '/wt/a' });
    expect(h.lock).toHaveBeenCalledWith('/wt/a', expect.any(Function));
    expect(h.remove).toHaveBeenCalledWith('/repo', '/wt/a');
    expect(h.jobs.has(id)).toBe(false);
  });
  it('refuses when the content changed after the offer', async () => {
    const id = await offered(); h.fingerprint = 'fp-2';
    expect(await runWorktreeCleanupJob(APP, id)).toEqual({ status: 'changed', dir: '/wt/a' });
    expect(h.remove).not.toHaveBeenCalled(); expect(h.jobs.has(id)).toBe(true);
  });
  it('refuses while a session uses the worktree again', async () => {
    const id = await offered(); h.active.set('/wt/a', 1);
    expect(await runWorktreeCleanupJob(APP, id)).toEqual({ status: 'busy', dir: '/wt/a', activeCount: 1 });
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('refuses when the path is no longer the same linked worktree', async () => {
    const id = await offered(); h.linked.delete('/wt/a');
    expect(await runWorktreeCleanupJob(APP, id)).toEqual({ status: 'identity_changed', dir: '/wt/a' });
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('keeps the job when removal fails', async () => {
    const id = await offered(); h.remove.mockRejectedValueOnce(new Error('busy device'));
    expect(await runWorktreeCleanupJob(APP, id)).toMatchObject({ status: 'failed', dir: '/wt/a', error: 'busy device' });
    expect(h.jobs.has(id)).toBe(true);
  });
  it('does not run another bot\'s job, a missing job, or an unreadable store', async () => {
    const id = await offered();
    expect(await runWorktreeCleanupJob('cli_other', id)).toEqual({ status: 'not_found' });
    expect(await runWorktreeCleanupJob(APP, 'missing')).toEqual({ status: 'not_found' });
    expect(await runWorktreeCleanupJob(APP, 'corrupt')).toMatchObject({ status: 'unreadable', error: 'invalid worktree cleanup job store' });
    expect(h.remove).not.toHaveBeenCalled();
  });
});

describe('cleanupDismissWorktrees', () => {
  it('removes each clean linked worktree once without creating a force-cleanup job', async () => {
    expect(await cleanupDismissWorktrees(['/wt/a/pkg', '/wt/a'])).toEqual({
      worktreesRemoved: ['/wt/a'], worktreesSkipped: [],
    });
    expect(h.remove).toHaveBeenCalledTimes(1);
    expect(h.remove).toHaveBeenCalledWith('/repo', '/wt/a');
    expect(h.lock).toHaveBeenCalledWith('/wt/a', expect.any(Function));
    expect(h.jobs.size).toBe(0);
  });

  it('skips main, missing, non-repository and vanished paths without calling Git removal', async () => {
    const result = await cleanupDismissWorktrees(['/repo', '/gone', '/outside']);
    expect(result.worktreesRemoved).toEqual([]);
    expect(result.worktreesSkipped).toEqual([
      { dir: '/repo', reason: 'main_worktree' },
      { dir: '/gone', reason: 'not_found' },
      { dir: '/outside', reason: 'not_a_worktree' },
    ]);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('preserves dirty and unpushed worktrees with their specific reasons', async () => {
    h.safety.set('/wt/a', { dirty: true });
    h.safety.set('/wt/b', { ahead: 2 });
    const result = await cleanupDismissWorktrees(['/wt/a', '/wt/b']);
    expect(result).toEqual({
      worktreesRemoved: [],
      worktreesSkipped: [
        { dir: '/wt/a', reason: 'dirty' },
        { dir: '/wt/b', reason: 'unpushed' },
      ],
    });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('fails closed when Git cannot establish a publication baseline', async () => {
    h.safety.set('/wt/a', { aheadKnown: false });
    expect(await cleanupDismissWorktrees(['/wt/a'])).toEqual({
      worktreesRemoved: [],
      worktreesSkipped: [{ dir: '/wt/a', reason: 'unpushed_unknown' }],
    });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('does not interpret a missing aheadKnown field as proof of a clean publication state', async () => {
    h.safety.set('/wt/a', { omitAheadKnown: true });
    expect(await cleanupDismissWorktrees(['/wt/a'])).toEqual({
      worktreesRemoved: [],
      worktreesSkipped: [{ dir: '/wt/a', reason: 'unpushed_unknown' }],
    });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('preserves occupied or uninspectable worktrees instead of forcing removal', async () => {
    h.active.set('/wt/a', 1);
    const result = await cleanupDismissWorktrees(['/wt/a', '/wt/broken']);
    expect(result).toEqual({
      worktreesRemoved: [],
      worktreesSkipped: [
        { dir: '/wt/a', reason: 'busy', activeCount: 1 },
        { dir: '/wt/broken', reason: 'failed', error: 'git status failed' },
      ],
    });
    expect(h.remove).not.toHaveBeenCalled();
  });
});
