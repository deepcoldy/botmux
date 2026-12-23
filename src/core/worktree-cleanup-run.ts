/**
 * Durable worktree cleanup jobs: offering them and running them.
 *
 * A job pins one linked worktree to the safety fingerprint the operator saw.
 * Running it re-proves identity, idleness and that fingerprint under the
 * worktree target lock before `git worktree remove --force`, so `/cleanup-wt`
 * and the `/dismiss` receipt button delete through this one path.
 */
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { config } from '../config.js';
import {
  isLinkedWorktree,
  mainWorktreeFor,
  removeRepoWorktree,
  withWorktreeTargetLock,
  worktreeRootFor,
  worktreeSafetyStatus,
  type WorktreeSafetyStatus,
} from '../services/git-worktree.js';
import { deleteWorktreeCleanupJob, getWorktreeCleanupJob, putWorktreeCleanupJob, worktreeCleanupStorePath } from '../services/worktree-cleanup-store.js';
import * as sessionStore from '../services/session-store.js';
import { attachedHostDiagnosticPaths } from '../services/worktree-notice-privacy.js';

type WorktreeCleanupError =
  | { status: 'unreadable'; error: string; errorPaths?: readonly string[] }
  | { status: 'failed'; dir: string; error: string; errorPaths?: readonly string[] };

export type WorktreeCleanupRun =
  | WorktreeCleanupError
  | { status: 'not_found' }
  | { status: 'identity_changed' | 'changed' | 'removed'; dir: string }
  | { status: 'busy'; dir: string; activeCount: number };

export function scrubWorktreeCleanupError(
  run: WorktreeCleanupError,
  scrub: (text: string, ...literalPaths: Array<string | undefined>) => string,
): string {
  return scrub(run.error, 'dir' in run ? run.dir : undefined, ...run.errorPaths ?? []);
}

const message = (err: unknown) => err instanceof Error ? err.message : String(err);

type CheckedWorktreeRemoval =
  | { status: 'identity_changed' | 'changed' | 'removed'; dir: string }
  | { status: 'busy'; dir: string; activeCount: number }
  | { status: 'dirty'; dir: string }
  | { status: 'unpushed'; dir: string }
  | { status: 'unpushed_unknown'; dir: string }
  | { status: 'dirty_and_unpushed'; dir: string }
  | Extract<WorktreeCleanupError, { status: 'failed' }>;

/** The single destructive core shared by fingerprint-confirmed receipt jobs and
 *  host-requested clean-only cleanup. Every check that guards deletion is
 *  repeated under the target lock; neither path deletes a main checkout. */
async function removeCheckedWorktree(
  dir: string,
  policy: { expectedMain: string; expectedFingerprint: string; afterRemoved?: () => void } | { cleanOnly: true },
): Promise<CheckedWorktreeRemoval> {
  try {
    return await withWorktreeTargetLock(dir, async (): Promise<CheckedWorktreeRemoval> => {
      const containingRoot = await worktreeRootFor(dir);
      const main = containingRoot ? await mainWorktreeFor(containingRoot) : undefined;
      if (!containingRoot || resolve(containingRoot) !== resolve(dir)
        || !(await isLinkedWorktree(containingRoot))
        || ('expectedMain' in policy && resolve(main ?? '') !== resolve(policy.expectedMain))) {
        return { status: 'identity_changed', dir };
      }
      const active = sessionStore.findActiveSessionsByWorkingDirStrict(dir);
      if (active.length > 0) return { status: 'busy', dir, activeCount: active.length };
      const safety = await worktreeSafetyStatus(dir);
      if ('expectedFingerprint' in policy) {
        if (safety.fingerprint !== policy.expectedFingerprint) return { status: 'changed', dir };
      } else {
        if (safety.dirty && safety.ahead > 0) return { status: 'dirty_and_unpushed', dir };
        if (safety.dirty) return { status: 'dirty', dir };
        if (safety.ahead > 0) return { status: 'unpushed', dir };
        if (safety.aheadKnown !== true) return { status: 'unpushed_unknown', dir };
      }
      await removeRepoWorktree(main!, dir);
      if ('afterRemoved' in policy) policy.afterRemoved?.();
      return { status: 'removed', dir };
    });
  } catch (err) {
    return { status: 'failed', dir, error: message(err), errorPaths: attachedHostDiagnosticPaths(err) };
  }
}

/** Run one job owned by `larkAppId`; the job is kept unless the worktree is removed. */
export async function runWorktreeCleanupJob(larkAppId: string, id: string): Promise<WorktreeCleanupRun> {
  let job;
  try {
    job = getWorktreeCleanupJob(config.session.dataDir, id);
  } catch (err) {
    const path = worktreeCleanupStorePath(config.session.dataDir);
    return { status: 'unreadable', error: message(err), errorPaths: [path, `${path}.lock`, ...attachedHostDiagnosticPaths(err)] };
  }
  if (!job || job.larkAppId !== larkAppId) return { status: 'not_found' };
  const outcome = await removeCheckedWorktree(job.worktreeDir, {
    expectedMain: job.worktreeMain,
    expectedFingerprint: job.safetyFingerprint,
    afterRemoved: () => { deleteWorktreeCleanupJob(config.session.dataDir, job.id); },
  });
  if (outcome.status === 'failed') {
    const path = worktreeCleanupStorePath(config.session.dataDir);
    return { ...outcome, errorPaths: [job.worktreeMain, path, `${path}.lock`, ...outcome.errorPaths ?? []] };
  }
  return outcome.status === 'dirty' || outcome.status === 'unpushed' || outcome.status === 'unpushed_unknown' || outcome.status === 'dirty_and_unpushed'
    ? { status: 'changed', dir: outcome.dir }
    : outcome;
}

export interface DismissWorktreeSkip {
  dir: string;
  reason: 'not_found' | 'not_a_worktree' | 'main_worktree' | 'identity_changed'
    | 'busy' | 'dirty' | 'unpushed' | 'unpushed_unknown' | 'dirty_and_unpushed' | 'failed';
  activeCount?: number;
  error?: string;
}

export interface DismissWorktreeCleanup {
  worktreesRemoved: string[];
  worktreesSkipped: DismissWorktreeSkip[];
}

/** Immediately remove only clean linked worktrees associated with this
 *  dismissal. Dirty (including ignored) content, unpushed commits, active
 *  sessions, identity changes and unknown Git outcomes all preserve the path. */
export async function cleanupDismissWorktrees(workingDirs: readonly string[]): Promise<DismissWorktreeCleanup> {
  const result: DismissWorktreeCleanup = { worktreesRemoved: [], worktreesSkipped: [] };
  const seen = new Set<string>();
  for (const workingDir of workingDirs) {
    const input = resolve(workingDir);
    if (!existsSync(input)) {
      result.worktreesSkipped.push({ dir: input, reason: 'not_found' });
      continue;
    }
    let root: string | null;
    try {
      root = await worktreeRootFor(input);
    } catch (err) {
      result.worktreesSkipped.push({ dir: input, reason: 'failed', error: message(err) });
      continue;
    }
    if (!root) {
      result.worktreesSkipped.push({ dir: input, reason: 'not_a_worktree' });
      continue;
    }
    root = resolve(root);
    if (seen.has(root)) continue;
    seen.add(root);
    try {
      if (!(await isLinkedWorktree(root))) {
        result.worktreesSkipped.push({ dir: root, reason: 'main_worktree' });
        continue;
      }
    } catch (err) {
      result.worktreesSkipped.push({ dir: root, reason: 'failed', error: message(err) });
      continue;
    }
    const outcome = await removeCheckedWorktree(root, { cleanOnly: true });
    if (outcome.status === 'removed') {
      result.worktreesRemoved.push(root);
    } else if (outcome.status === 'changed') {
      result.worktreesSkipped.push({ dir: root, reason: 'identity_changed' });
    } else if (outcome.status === 'busy') {
      result.worktreesSkipped.push({ dir: root, reason: 'busy', activeCount: outcome.activeCount });
    } else if (outcome.status === 'failed') {
      result.worktreesSkipped.push({ dir: root, reason: 'failed', error: outcome.error });
    } else {
      result.worktreesSkipped.push({ dir: root, reason: outcome.status });
    }
  }
  return result;
}

export type WorktreeCleanupOffer =
  | { dir: string; status: 'ready'; jobId: string; safety: WorktreeSafetyStatus }
  | { dir: string; status: 'busy'; activeCount: number }
  | { dir: string; status: 'unchecked'; error: string };

/**
 * Turn the working dirs of just-closed sessions into cleanup offers. Only
 * linked worktrees qualify (never a main checkout); one still used by an
 * active session is reported but gets no job.
 */
export async function offerWorktreeCleanup(larkAppId: string, workingDirs: readonly string[]): Promise<WorktreeCleanupOffer[]> {
  const offers = new Map<string, WorktreeCleanupOffer>();
  for (const workingDir of workingDirs) {
    let root: string | null;
    try {
      root = await worktreeRootFor(workingDir);
      if (!root || offers.has(root) || !(await isLinkedWorktree(root))) continue;
    } catch {
      continue;
    }
    try {
      const active = sessionStore.findActiveSessionsByWorkingDirStrict(root);
      if (active.length > 0) {
        offers.set(root, { dir: root, status: 'busy', activeCount: active.length });
        continue;
      }
      const safety = await worktreeSafetyStatus(root);
      const job = putWorktreeCleanupJob(config.session.dataDir, {
        larkAppId,
        worktreeMain: await mainWorktreeFor(root),
        worktreeDir: root,
        safetyFingerprint: safety.fingerprint,
        error: 'offered after /dismiss',
      });
      offers.set(root, { dir: root, status: 'ready', jobId: job.id, safety });
    } catch (err) {
      offers.set(root, { dir: root, status: 'unchecked', error: message(err) });
    }
  }
  return [...offers.values()];
}
