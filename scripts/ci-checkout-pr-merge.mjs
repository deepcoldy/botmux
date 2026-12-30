#!/usr/bin/env node
/**
 * Synthesize a verified, deterministic 2-parent PR test merge commit from an
 * already checked-out trusted `base_sha` and an exact 40-char `head_sha`.
 *
 * Security invariants:
 *   1. Executed strictly from trusted `base_sha` (or trusted default branch
 *      `master` when an older PR's `base_sha` predates this script) BEFORE any
 *      PR code enters the working tree.
 *   2. Verifies `HEAD == base_sha` prior to fetching.
 *   3. Fetches exact `head_sha` (falling back to `refs/pull/<pr>/head` only to
 *      populate objects if the remote rejects bare-SHA wants) and NEVER merges
 *      `FETCH_HEAD` — strictly binds to `${head_sha}^{commit}` so force-pushes
 *      after review cannot introduce unreviewed commits (zero TOCTOU).
 *   4. Produces a true 2-parent merge commit (`HEAD^1 == base_sha`,
 *      `HEAD^2 == head_sha`, no `HEAD^3`, `HEAD != head_sha`) with deterministic
 *      committer metadata so every shard sees the exact same commit topology and
 *      `git show HEAD^1:scripts/ci-binary-trigger.mjs` always executes the
 *      trusted base classifier.
 *   5. On merge conflict, aborts the merge cleanly, emits an explicit error
 *      annotation, and exits non-zero.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA40_LOWER_PATTERN = /^[0-9a-f]{40}$/;
const DEEPEN_STEPS = Object.freeze([50, 200, 1000]);

function defaultRunGit(args, { cwd, env } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const stdout = error && typeof error === 'object' && 'stdout' in error && error.stdout
      ? String(error.stdout)
      : '';
    const stderr = error && typeof error === 'object' && 'stderr' in error && error.stderr
      ? String(error.stderr)
      : '';
    return {
      ok: false,
      stdout,
      stderr,
      error: (stderr || stdout || (error instanceof Error ? error.message : String(error))).trim(),
    };
  }
}

function revParse(runGit, cwd, spec) {
  const res = runGit(['rev-parse', '--verify', '--quiet', spec], { cwd });
  return res.ok ? res.stdout.trim().toLowerCase() : null;
}

function hasVerifiedMergeBase(runGit, cwd, baseSha, headSha) {
  const res = runGit(['merge-base', '--all', baseSha, headSha], { cwd });
  if (!res.ok || !res.stdout.trim()) return false;
  const candidate = res.stdout.trim();
  if (candidate === baseSha || candidate === headSha) return true;

  const shallow = runGit(['rev-parse', '--is-shallow-repository'], { cwd });
  if (!shallow.ok) return false;
  if (shallow.stdout.trim() === 'false') return true;

  // A sync merge can expose the PR's original fork while its longer parent
  // path to a newer common ancestor is still cut off. Shallow boundaries
  // appear as roots. Only roots outside the candidate's ancestry matter:
  // a normal fork needn't download any more of its shared history. Deepen
  // conservatively if multiple bases could still turn out to be related.
  if (!SHA40_LOWER_PATTERN.test(candidate)) return false;
  const roots = runGit(
    ['rev-list', '--max-parents=0', '--max-count=1', baseSha, headSha, `^${candidate}`],
    { cwd },
  );
  return roots.ok && !roots.stdout.trim();
}

function fetchCommitAtDepth(runGit, cwd, sha, depth, fallbackRef = null) {
  const depthArgs = depth === null ? [] : [`--depth=${depth}`];
  const direct = runGit(['fetch', '--no-tags', ...depthArgs, 'origin', sha], { cwd });
  if (direct.ok && revParse(runGit, cwd, `${sha}^{commit}`) === sha) {
    return { ok: true };
  }
  if (fallbackRef) {
    const refRes = runGit(['fetch', '--no-tags', ...depthArgs, 'origin', fallbackRef], { cwd });
    if (refRes.ok && revParse(runGit, cwd, `${sha}^{commit}`) === sha) {
      return { ok: true };
    }
    return { ok: false, error: refRes.error || direct.error || `unable to fetch ${sha}` };
  }
  return { ok: false, error: direct.error || `unable to fetch ${sha}` };
}

function writeGithubOutput(outputPath, key, value) {
  if (!outputPath) return;
  appendFileSync(outputPath, `${key}=${String(value).replace(/[\r\n]/g, '')}\n`, 'utf8');
}

/**
 * Synthesize a verified 2-parent merge of `headSha` onto checked-out `baseSha`.
 */
export function synthesizePrTestMerge({
  cwd = process.cwd(),
  baseSha: rawBaseSha,
  headSha: rawHeadSha,
  prNumber,
  runGit = defaultRunGit,
  githubOutputPath = '',
  log = (msg) => console.log(msg),
} = {}) {
  const baseSha = String(rawBaseSha ?? '').trim().toLowerCase();
  const headSha = String(rawHeadSha ?? '').trim().toLowerCase();
  const parsedPr = Number.parseInt(String(prNumber ?? ''), 10);

  if (!SHA40_LOWER_PATTERN.test(baseSha)) {
    return { ok: false, mergeConflict: false, error: `Invalid DISPATCH_BASE_SHA: ${rawBaseSha}` };
  }
  if (!SHA40_LOWER_PATTERN.test(headSha)) {
    return { ok: false, mergeConflict: false, error: `Invalid DISPATCH_HEAD_SHA: ${rawHeadSha}` };
  }
  if (!Number.isInteger(parsedPr) || parsedPr <= 0) {
    return { ok: false, mergeConflict: false, error: `Invalid DISPATCH_PR_NUMBER: ${prNumber}` };
  }

  // Step 1: Confirm the checked-out commit is exact trusted baseSha.
  const currentHead = revParse(runGit, cwd, 'HEAD^{commit}');
  if (currentHead !== baseSha) {
    return {
      ok: false,
      mergeConflict: false,
      error: `Expected HEAD to be trusted base_sha ${baseSha}, got ${currentHead ?? '<none>'}`,
    };
  }

  const prHeadFallbackRef = `refs/pull/${parsedPr}/head:refs/remotes/origin/pr-${parsedPr}-head`;

  // Step 2: Fetch exact headSha and deepen until the merge base is reliable.
  let headFetched = revParse(runGit, cwd, `${headSha}^{commit}`) === headSha;
  if (!headFetched) {
    const initialHead = fetchCommitAtDepth(runGit, cwd, headSha, DEEPEN_STEPS[0], prHeadFallbackRef);
    if (!initialHead.ok) {
      return {
        ok: false,
        mergeConflict: false,
        error: `Failed to fetch exact requested head_sha ${headSha} (possible force-push/TOCTOU): ${initialHead.error}`,
      };
    }
    headFetched = true;
  }

  let mergeBaseFound = hasVerifiedMergeBase(runGit, cwd, baseSha, headSha);
  for (const depth of DEEPEN_STEPS) {
    if (mergeBaseFound) break;
    fetchCommitAtDepth(runGit, cwd, baseSha, depth);
    fetchCommitAtDepth(runGit, cwd, headSha, depth, prHeadFallbackRef);
    mergeBaseFound = hasVerifiedMergeBase(runGit, cwd, baseSha, headSha);
  }

  if (!mergeBaseFound) {
    // Deep PR (>1000 commits behind base): unshallow cleanly.
    const isShallow = runGit(['rev-parse', '--is-shallow-repository'], { cwd });
    if (isShallow.ok && isShallow.stdout.trim() === 'true') {
      runGit(['fetch', '--no-tags', '--unshallow', 'origin', baseSha], { cwd });
    } else {
      runGit(['fetch', '--no-tags', 'origin', baseSha], { cwd });
    }
    fetchCommitAtDepth(runGit, cwd, headSha, null, prHeadFallbackRef);
    mergeBaseFound = hasVerifiedMergeBase(runGit, cwd, baseSha, headSha);
  }

  if (!mergeBaseFound) {
    return {
      ok: false,
      mergeConflict: false,
      error: `Cannot verify merge-base between ${baseSha} and ${headSha} (unrelated or incomplete histories)`,
    };
  }

  // Deterministic commit metadata so all jobs in a workflow run synthesize the
  // exact same merge commit SHA.
  const headDateRes = runGit(['show', '-s', '--format=%cI', `${headSha}^{commit}`], { cwd });
  const commitDate = headDateRes.ok && headDateRes.stdout.trim()
    ? headDateRes.stdout.trim()
    : '2026-01-01T00:00:00Z';
  const commitEnv = {
    GIT_AUTHOR_NAME: 'botmux-ci',
    GIT_AUTHOR_EMAIL: 'botmux-ci@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'botmux-ci',
    GIT_COMMITTER_EMAIL: 'botmux-ci@users.noreply.github.com',
    GIT_AUTHOR_DATE: commitDate,
    GIT_COMMITTER_DATE: commitDate,
  };
  const mergeMessage = `CI synthetic test merge of ${headSha} into ${baseSha} (PR #${parsedPr})`;

  // Step 3: Perform synthetic 2-parent merge.
  const alreadyAncestor = runGit(['merge-base', '--is-ancestor', `${headSha}^{commit}`, `${baseSha}^{commit}`], { cwd });
  if (alreadyAncestor.ok) {
    const commitTree = runGit(
      ['commit-tree', `${baseSha}^{tree}`, '-p', baseSha, '-p', headSha, '-m', mergeMessage],
      { cwd, env: commitEnv },
    );
    if (!commitTree.ok || !SHA40_LOWER_PATTERN.test(commitTree.stdout.trim().toLowerCase())) {
      return {
        ok: false,
        mergeConflict: false,
        error: `Failed to synthesize 2-parent commit for already-merged head ${headSha}: ${commitTree.error}`,
      };
    }
    const resetRes = runGit(['reset', '--hard', commitTree.stdout.trim()], { cwd });
    if (!resetRes.ok) {
      return { ok: false, mergeConflict: false, error: `Failed to reset to synthetic merge commit: ${resetRes.error}` };
    }
  } else {
    const mergeRes = runGit(
      [
        '-c', 'user.name=botmux-ci',
        '-c', 'user.email=botmux-ci@users.noreply.github.com',
        'merge', '--no-ff', '--no-edit', '-m', mergeMessage, `${headSha}^{commit}`,
      ],
      { cwd, env: commitEnv },
    );
    if (!mergeRes.ok) {
      const conflictsRes = runGit(['diff', '--name-only', '--diff-filter=U'], { cwd });
      const conflictedFiles = conflictsRes.ok
        ? conflictsRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        : [];
      runGit(['merge', '--abort'], { cwd });
      writeGithubOutput(githubOutputPath, 'merge_conflict', 'true');
      return {
        ok: false,
        mergeConflict: true,
        conflictedFiles,
        error: conflictedFiles.length > 0
          ? `Merge conflict synthesizing test merge of ${headSha} into ${baseSha}: ${conflictedFiles.join(', ')}`
          : `Merge failed synthesizing test merge of ${headSha} into ${baseSha}: ${mergeRes.error}`,
      };
    }
  }

  // Step 4: Cryptographically verify the 2-parent merge topology.
  const mergeSha = revParse(runGit, cwd, 'HEAD^{commit}');
  const parent1 = revParse(runGit, cwd, 'HEAD^1^{commit}');
  const parent2 = revParse(runGit, cwd, 'HEAD^2^{commit}');
  const parent3 = revParse(runGit, cwd, 'HEAD^3^{commit}');

  if (!mergeSha || mergeSha === headSha || parent1 !== baseSha || parent2 !== headSha || parent3 !== null) {
    return {
      ok: false,
      mergeConflict: false,
      error: `Post-merge parent verification failed: HEAD=${mergeSha} HEAD^1=${parent1} HEAD^2=${parent2} HEAD^3=${parent3}`,
    };
  }

  writeGithubOutput(githubOutputPath, 'merge_conflict', 'false');
  writeGithubOutput(githubOutputPath, 'merge_sha', mergeSha);
  log(`[ci-merge] Synthesized verified test merge ${mergeSha} (base=${baseSha}, head=${headSha}, PR=#${parsedPr})`);
  return {
    ok: true,
    mergeConflict: false,
    mergeSha,
    baseSha,
    headSha,
  };
}

function main() {
  const result = synthesizePrTestMerge({
    cwd: process.cwd(),
    baseSha: process.env.DISPATCH_BASE_SHA,
    headSha: process.env.DISPATCH_HEAD_SHA,
    prNumber: process.env.DISPATCH_PR_NUMBER,
    githubOutputPath: process.env.GITHUB_OUTPUT ?? '',
  });
  if (!result.ok) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main();
}
