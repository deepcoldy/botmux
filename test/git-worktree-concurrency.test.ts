/**
 * Concurrent automatic worktree creation against one repository.
 *
 * Real git, local "remote" clone source. Automatic sessions with the same
 * semantic seed (two topics with the same title, retries, multiple bots sharing
 * one default checkout) must each get their own branch/dir, a contended
 * `git fetch` must not turn into a spurious strict-fetch failure, and an
 * unregistered reservation must be rolled back without touching pre-existing
 * state. A failed add that DID register a checkout is retained instead: git has
 * no identity-conditional removal, and a path-based remove could delete a clean
 * external replacement just as easily as our own partial checkout.
 * Checkouts themselves run outside the per-repository lock, side by side.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism, tmpdir } from 'node:os';

import { createRepoWorktree, GitWorktreeCommandError, removeCleanWorktree } from '../src/services/git-worktree.js';

let tempRoot: string;

// Readiness waits cross a real process chain (test git shim -> git -> its
// internal symbolic-ref child). On a congested Bun shard where several files
// oversubscribe a few vCPU runners, a marker that normally appears in tens of
// milliseconds can be stalled past the flat budget: CI run 51125052620 shard 9
// showed 0/4 cap `.ready` markers after 30s while the same tests pass in ~15s on
// an unloaded machine and under local 2-core CPU stress. That first wait is the
// RAW `git worktree add` chain, which bypasses botmux's repository lock/retry,
// so the evidence points to scheduling starvation rather than a deadlock.
//
// Keep the tight 30s budget on developer machines so real regressions surface
// quickly; give constrained CI runners a larger, still bounded ceiling. The
// predicates/assertions are unchanged, so contention buys wall-clock headroom,
// never weaker checks. A genuine deadlock still hits the ceiling and the
// diagnostic dump records which markers/logs/locks existed.
const CI_CONSTRAINED = process.env.CI === 'true' && availableParallelism() <= 4;
// Explicit override lets a maintenance run pin the budget (e.g. reproduce the
// original ubuntu-latest shape with a known value) without editing the test.
const READY_TIMEOUT_MS = Number(process.env.WT_READY_TIMEOUT_MS) > 0
  ? Number(process.env.WT_READY_TIMEOUT_MS)
  : (CI_CONSTRAINED ? 120_000 : 30_000);
// Leave room inside the outer `it` timeout for the failure diagnostic and the
// finally cleanup, so the inner dump always fires before the test runner kills
// the case.
const CLEANUP_MARGIN_MS = 30_000;
const HEAD_RACE_OUTER_MS = CI_CONSTRAINED ? 480_000 : 90_000;
const FOUR_HEAD_OUTER_MS = CI_CONSTRAINED ? 600_000 : 120_000;

let budgetLogged = false;
function logReadinessBudget(): void {
  if (budgetLogged) return;
  budgetLogged = true;
  // Recorded in CI logs so a run proves which budget branch took effect.
  console.log(
    `[git-worktree] readiness budget: cpus=${availableParallelism()} CI=${process.env.CI ?? ''} `
    + `CI_CONSTRAINED=${CI_CONSTRAINED} READY_TIMEOUT_MS=${READY_TIMEOUT_MS} `
    + `WT_READY_TIMEOUT_MS=${process.env.WT_READY_TIMEOUT_MS ?? '<unset>'}`,
  );
}

function dumpReadinessDiagnostic(label: string): string {
  const lines = [
    `[git-worktree] readiness "${label}" timed out (CI_CONSTRAINED=${CI_CONSTRAINED}, cpus=${availableParallelism()}, READY_TIMEOUT_MS=${READY_TIMEOUT_MS})`,
  ];
  try {
    const walk = (dir: string, depth: number): void => {
      if (depth > 2) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) { walk(full, depth + 1); continue; }
        try {
          const st = statSync(full);
          lines.push(`  ${full.replace(tempRoot, '<tmp>')} size=${st.size} ageMs=${Math.round(Date.now() - st.mtimeMs)}`);
        } catch { /* vanished */ }
      }
    };
    walk(tempRoot, 0);
  } catch { /* tempRoot gone */ }
  return lines.join('\n');
}

async function waitForReadiness(
  label: string,
  predicate: () => boolean,
  sharedDeadline?: number,
): Promise<void> {
  logReadinessBudget();
  // Self-managed polling: vi.waitFor only retries when the callback THROWS, so a
  // boolean predicate returning false would resolve immediately. Poll until the
  // predicate is truthy. elapsed/deadline use performance.now() (monotonic,
  // unaffected by clock changes). A shared per-test deadline bounds the SUM of
  // serial waits so the diagnostic fires before the outer `it` timeout.
  const nowMs = (): number => performance.now();
  const perWaitCeiling = nowMs() + READY_TIMEOUT_MS;
  const hardDeadline = sharedDeadline === undefined
    ? perWaitCeiling
    : Math.min(perWaitCeiling, Math.max(nowMs(), sharedDeadline));
  let lastError: unknown;
  for (;;) {
    try {
      if (predicate()) return;
    } catch (error) {
      lastError = error; // an expect()-style predicate may throw until ready
    }
    if (nowMs() >= hardDeadline) {
      throw new Error(`${dumpReadinessDiagnostic(label)}\nlast predicate error: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
}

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
    // A released cap add falls through to the REAL worktree add below, which
    // has its own brief null-HEAD prologue. Before the next real fetch, wait
    // for every released add to finish so that second prologue is not mistaken
    // for another observation of the four injected registrations.
    '  if [ -n "$WT_TEST_HOLD_CAP_HEADS_DIR" ]; then',
    '    for cap_go in "$WT_TEST_HOLD_CAP_HEADS_DIR"/*.go; do',
    '      [ -e "$cap_go" ] || continue',
    '      cap_done="${cap_go%.go}.done"',
    '      i=0; while [ ! -e "$cap_done" ] && [ "$i" -lt 60000 ]; do i=$((i+1)); sleep 0.01; done',
    '    done',
    '  fi',
    '  if [ -n "$WT_TEST_FETCH_LOG" ]; then echo "$3" >> "$WT_TEST_FETCH_LOG"; fi',
    '  if [ -n "$WT_TEST_FETCH_HOLD_READY" ] && [ ! -e "$WT_TEST_FETCH_HOLD_READY" ]; then',
    '    touch "$WT_TEST_FETCH_HOLD_READY"',
    '    while [ ! -e "$WT_TEST_FETCH_HOLD_GO" ]; do sleep 0.01; done',
    '  fi',
    '  if [ -n "$WT_TEST_BRANCH_ON_FETCH" ] && [ "$3" = "$WT_TEST_BRANCH_ON_FETCH" ]; then',
    `    "${real}" branch "$3" "$WT_TEST_BRANCH_AT"`,
    '  fi',
    // Expose the exact fetch failure to the test while preserving its exit
    // status and stderr. The half-initialized HEAD test releases the add only
    // after a real fetch has observed it and failed.
    // Record each real bad-worktree-HEAD error and preserve the fetch's stderr
    // for production parsing. In the four-head case, release that exact add in
    // the shim itself: runner scheduling must not hold a transient Git state
    // open past production's 5s monotonic recovery deadline.
    '  if [ -n "$WT_TEST_FETCH_BAD_HEAD_LOG" ]; then',
    '    stderr="$WT_TEST_FETCH_BAD_HEAD_LOG.$$.stderr"',
    `    "${real}" "$@" 2> "$stderr"`,
    '    status=$?',
    '    while IFS= read -r line || [ -n "$line" ]; do',
    '      printf "%s\\n" "$line" >&2',
    '      case "$line" in',
    '        "fatal: bad object worktrees/"*"/HEAD")',
    '          ref=${line#fatal: bad object worktrees/}',
    '          printf "%s\\n" "${ref%/HEAD}" >> "$WT_TEST_FETCH_BAD_HEAD_LOG"',
    '          if [ -n "$WT_TEST_HOLD_CAP_HEADS_DIR" ]; then touch "$WT_TEST_HOLD_CAP_HEADS_DIR/${ref%/HEAD}.go"; fi',
    '          ;;',
    '      esac',
    '    done < "$stderr"',
    '    rm -f "$stderr"',
    '    exit "$status"',
    '  fi',
    '  if [ -n "$WT_TEST_FETCH_FAILURE_LOG" ]; then',
    `    "${real}" "$@"`,
    '    status=$?',
    '    if [ "$status" -ne 0 ]; then printf "%s\\n" "$3" >> "$WT_TEST_FETCH_FAILURE_LOG"; fi',
    '    exit "$status"',
    '  fi',
    'fi',
    // The null-HEAD holds for the race tests are implemented at the OUTER
    // `git worktree add` shim below (after add_target is parsed), not by
    // intercepting the internal `symbolic-ref` child: git 2.56 on current
    // GitHub-hosted ubuntu images no longer routes that child through the
    // GIT_EXEC_PATH/PATH shim, so the old hold never fired there (verified on
    // ubuntu-latest and ubuntu-24.04 images, both git 2.56.1; git 2.39 works).
    // The outer-add injection is version-independent and is the same mechanism
    // the transient-null-HEAD retry test uses.
    // Records that a creation has passed its requestedAt timestamp (the
    // timestamp is taken immediately before this call). The burst test waits
    // for every queued creation to reach this point before releasing the held
    // fetch, instead of relying on a fixed sleep.
    'if [ "$1" = rev-parse ] && [ "$2" = --git-common-dir ] && [ -n "$WT_TEST_COMMON_DIR_LOG" ]; then',
    '  echo cd >> "$WT_TEST_COMMON_DIR_LOG"',
    'fi',
    // Move a just-created branch before the old implementation can read its
    // OID back. The fixed implementation resolved the start OID beforehand.
    'if [ "$1" = branch ] && { [ "$2" = -- ] || [ "$2" = --track ]; } && [ -n "$WT_TEST_MOVE_BRANCH_AFTER_CREATE" ]; then',
    `  "${real}" "$@" || exit $?`,
    `  "${real}" update-ref "refs/heads/$WT_TEST_MOVE_BRANCH_AFTER_CREATE" "$WT_TEST_BRANCH_AT" || exit $?`,
    '  exit 0',
    'fi',
    // One inconclusive compatibility probe on a non-empty reuse target.
    'if [ "$1" = branch ] && [ "$2" = --show-current ] && [ -n "$WT_TEST_FAIL_SHOW_CURRENT_ONCE" ]; then',
    '  if [ ! -e "$WT_TEST_FAIL_SHOW_CURRENT_ONCE" ]; then touch "$WT_TEST_FAIL_SHOW_CURRENT_ONCE"; exit 1; fi',
    'fi',
    // Fail one exact worktree-list call; later reads recover.
    'if [ "$1" = worktree ] && [ "$2" = list ] && [ "$3" = --porcelain ] && [ -n "$WT_TEST_LIST_COUNT" ]; then',
    '  count=0; if [ -f "$WT_TEST_LIST_COUNT" ]; then read -r count < "$WT_TEST_LIST_COUNT"; fi',
    '  count=$((count+1)); printf "%s\\n" "$count" > "$WT_TEST_LIST_COUNT"',
    '  if [ "$count" -eq "$WT_TEST_FAIL_LIST_CALL" ]; then',
    '    if [ -n "$WT_TEST_LIST_ERROR" ]; then printf "%s\\n" "$WT_TEST_LIST_ERROR" >&2; fi',
    '    exit 1',
    '  fi',
    'fi',
    'add_target=',
    'if [ "$1" = worktree ] && [ "$2" = add ]; then',
    '  if [ "$3" = --lock ]; then add_target=$6; else add_target=$3; fi',
    'fi',
    // Production must never issue a path-based remove for a failed registration.
    'if [ "$1" = worktree ] && [ "$2" = remove ] && [ -n "$WT_TEST_REMOVE_LOG" ]; then',
    '  printf "%s\\n" "$*" >> "$WT_TEST_REMOVE_LOG"',
    'fi',
    // A real, non-cooperating git process occupies our empty reservation.
    'if [ -n "$add_target" ] && [ "$add_target" = "$WT_TEST_FOREIGN_TARGET" ] && [ -n "$WT_TEST_FOREIGN_TARGET" ]; then',
    '  if [ ! -e "$WT_TEST_FOREIGN_DONE" ]; then',
    '    touch "$WT_TEST_FOREIGN_DONE"',
    `    "${real}" -C "$WT_TEST_REPO" branch "$WT_TEST_FOREIGN_BRANCH"`,
    `    "${real}" -C "$WT_TEST_REPO" -c core.hooksPath=/dev/null worktree add "$WT_TEST_FOREIGN_TARGET" "$WT_TEST_FOREIGN_BRANCH"`,
    '    printf "foreign user work\\n" > "$WT_TEST_FOREIGN_TARGET/user-work.txt"',
    '  fi',
    'fi',
    // Deterministic A-cleanup × B-add interleaving. On the fixed path B waits
    // on the branch lock, so A's bounded wait expires before B can enter add.
    'if [ "$1" = update-ref ] && [ "$2" = -d ] && [ "$3" = "refs/heads/$WT_TEST_CLEANUP_BRANCH" ] && [ -n "$WT_TEST_CLEANUP_BRANCH" ]; then',
    '  touch "$WT_TEST_CLEANUP_READY"',
    `  "${real}" "$@"`,
    '  status=$?; touch "$WT_TEST_CLEANUP_DONE"; exit "$status"',
    'fi',
    'if [ -n "$add_target" ] && [ "$add_target" = "$WT_TEST_FIRST_TARGET" ] && [ -n "$WT_TEST_FIRST_TARGET" ]; then',
    '  touch "$WT_TEST_FIRST_ADD_READY"',
    '  i=0; while [ ! -e "$WT_TEST_FIRST_ADD_GO" ] && [ "$i" -lt 500 ]; do i=$((i+1)); sleep 0.01; done',
    'fi',
    'if [ -n "$add_target" ] && [ "$add_target" = "$WT_TEST_SECOND_TARGET" ] && [ -n "$WT_TEST_SECOND_TARGET" ]; then',
    '  touch "$WT_TEST_SECOND_ADD_READY"',
    '  i=0; while [ ! -e "$WT_TEST_CLEANUP_DONE" ] && [ "$i" -lt 500 ]; do i=$((i+1)); sleep 0.01; done',
    'fi',
    // Git writes a linked worktree HEAD with the null OID before finishing the
    // registration. Hold that real transient state until another fetch has
    // observed it, then let the real add complete. When WT_TEST_NULL_HEAD_GO is
    // set the test controls release explicitly (so it can assert the null HEAD
    // is still present after the observing fetch fails); otherwise release as
    // soon as the failed fetch marker appears.
    'if [ -n "$add_target" ] && [ "$add_target" = "$WT_TEST_NULL_HEAD_TARGET" ] && [ -n "$WT_TEST_NULL_HEAD_TARGET" ]; then',
    `  mkdir -p "$WT_TEST_NULL_HEAD_METADATA" "$add_target"`,
    `  printf "%s/.git\\n" "$add_target" > "$WT_TEST_NULL_HEAD_METADATA/gitdir"`,
    '  printf "../..\\n" > "$WT_TEST_NULL_HEAD_METADATA/commondir"',
    '  printf "0000000000000000000000000000000000000000\\n" > "$WT_TEST_NULL_HEAD_METADATA/HEAD"',
    `  printf "gitdir: %s\\n" "$WT_TEST_NULL_HEAD_METADATA" > "$add_target/.git"`,
    '  touch "$WT_TEST_NULL_HEAD_READY"',
    '  wait_file="$WT_TEST_NULL_HEAD_FETCH_FAILED"',
    '  if [ -n "$WT_TEST_NULL_HEAD_GO" ]; then wait_file="$WT_TEST_NULL_HEAD_GO"; fi',
    '  max_iters="${WT_TEST_NULL_HEAD_MAX_ITERS:-3000}"',
    '  i=0; while [ ! -e "$wait_file" ] && [ "$i" -lt "$max_iters" ]; do i=$((i+1)); sleep 0.01; done',
    '  rm -f "$WT_TEST_NULL_HEAD_METADATA/HEAD" "$WT_TEST_NULL_HEAD_METADATA/gitdir" "$WT_TEST_NULL_HEAD_METADATA/commondir"',
    '  rmdir "$WT_TEST_NULL_HEAD_METADATA" 2>/dev/null || true',
    '  rm -rf "$add_target"',
    '  if [ -n "$WT_TEST_NULL_HEAD_FAIL" ]; then exit "${WT_TEST_NULL_HEAD_FAIL_CODE:-1}"; fi',
    'fi',
    // Version-independent multi-target hold for the four concurrent raw adds:
    // fabricate a COHERENT linked-worktree registration per add (admin null HEAD
    // plus a target .git back-pointer) so git 2.56 maintenance does not prune
    // the held entries; publish <dir>/<id>.ready and wait for <dir>/<id>.go.
    // id is the add target basename (the worktree admin id). This runs on every
    // git version because the outer `git worktree add` always passes this shim.
    'if [ "$1" = worktree ] && [ "$2" = add ] && [ -n "$WT_TEST_HOLD_CAP_HEADS_DIR" ]; then',
    '  cap_id=${add_target##*/}',
    '  case "$cap_id" in',
    '    repo-wt-cap*)',
    '      cap_meta="$WT_TEST_REPO/.git/worktrees/$cap_id"',
    '      mkdir -p "$cap_meta" "$add_target"',
    `      printf "%s/.git\\n" "$add_target" > "$cap_meta/gitdir"`,
    '      printf "../..\\n" > "$cap_meta/commondir"',
    '      printf "0000000000000000000000000000000000000000\\n" > "$cap_meta/HEAD"',
    `      printf "gitdir: %s\\n" "$cap_meta" > "$add_target/.git"`,
    '      touch "$WT_TEST_HOLD_CAP_HEADS_DIR/$cap_id.ready"',
    '      i=0; while [ ! -e "$WT_TEST_HOLD_CAP_HEADS_DIR/$cap_id.go" ] && [ "$i" -lt 60000 ]; do i=$((i+1)); sleep 0.01; done',
    '      rm -f "$cap_meta/HEAD" "$cap_meta/gitdir" "$cap_meta/commondir"',
    '      rmdir "$cap_meta" 2>/dev/null || true',
    '      rm -rf "$add_target"',
    `      "${real}" "$@"`,
    '      status=$?',
    '      touch "$WT_TEST_HOLD_CAP_HEADS_DIR/$cap_id.done"',
    '      exit "$status"',
    '      ;;',
    '  esac',
    'fi',
    // Fail after planning/branch creation but before git registers a checkout.
    'if [ -n "$add_target" ] && [ "$add_target" = "$WT_TEST_FAIL_ADD_TARGET" ] && [ -n "$WT_TEST_FAIL_ADD_TARGET" ]; then exit 1; fi',
    // Simulate a concurrent sibling `git worktree add` mid-registration: an
    // empty commondir file exists during the first attempt (real git aborts in
    // get_worktrees() before touching our target), then vanishes before retry.
    'if [ -n "$add_target" ] && [ "$add_target" = "$WT_TEST_COMMONDIR_RACE_TARGET" ] && [ -n "$WT_TEST_COMMONDIR_RACE_TARGET" ]; then',
    '  if [ -n "$WT_TEST_ADD_ATTEMPT_LOG" ]; then printf "1\\n" >> "$WT_TEST_ADD_ATTEMPT_LOG"; fi',
    '  if [ -n "$WT_TEST_ADD_ENV_LOG" ]; then printf "LC_ALL=%s LC_MESSAGES=%s LANGUAGE=%s LC_CTYPE=%s\\n" "${LC_ALL-}" "${LC_MESSAGES-}" "${LANGUAGE-}" "${LC_CTYPE-}" >> "$WT_TEST_ADD_ENV_LOG"; fi',
    '  if [ ! -e "$WT_TEST_COMMONDIR_RACE_DONE" ]; then',
    '    mkdir -p "$WT_TEST_COMMONDIR_RACE_METADATA"',
    '    printf "%s/.git\\n" "$WT_TEST_COMMONDIR_RACE_METADATA" > "$WT_TEST_COMMONDIR_RACE_METADATA/gitdir"',
    '    : > "$WT_TEST_COMMONDIR_RACE_METADATA/commondir"',
    '  fi',
    '  add_stderr="$WT_TEST_ADD_RESULT_LOG.$$.stderr"',
    `  "${real}" "$@" 2> "$add_stderr"`,
    '  status=$?',
    '  if [ -n "$WT_TEST_ADD_RESULT_LOG" ]; then printf "%s\\n" "$status" >> "$WT_TEST_ADD_RESULT_LOG"; fi',
    '  if [ -n "$WT_TEST_ADD_STDERR_LOG" ]; then cat "$add_stderr" >> "$WT_TEST_ADD_STDERR_LOG"; fi',
    '  cat "$add_stderr" >&2',
    '  rm -f "$add_stderr"',
    '  if [ "$status" -ne 0 ] && [ "$WT_TEST_COMMONDIR_RACE_PERSIST" != "1" ] && [ ! -e "$WT_TEST_COMMONDIR_RACE_DONE" ]; then',
    '    rm -f "$WT_TEST_COMMONDIR_RACE_METADATA/commondir" "$WT_TEST_COMMONDIR_RACE_METADATA/gitdir"',
    '    rmdir "$WT_TEST_COMMONDIR_RACE_METADATA" 2>/dev/null || true',
    '    touch "$WT_TEST_COMMONDIR_RACE_DONE"',
    '  fi',
    '  exit "$status"',
    'fi',
    'if [ "$1" = fetch ] && [ -n "$WT_TEST_FETCH_RESULT_LOG" ]; then',
    '  fetch_stderr="$WT_TEST_FETCH_RESULT_LOG.$$.stderr"',
    '  if [ -n "$WT_TEST_FETCH_ENV_LOG" ]; then printf "LC_ALL=%s LANGUAGE=%s\\n" "${LC_ALL-}" "${LANGUAGE-}" >> "$WT_TEST_FETCH_ENV_LOG"; fi',
    `  "${real}" "$@" 2> "$fetch_stderr"`,
    '  status=$?',
    '  printf "%s\\n" "$status" >> "$WT_TEST_FETCH_RESULT_LOG"',
    '  if [ -n "$WT_TEST_FETCH_STDERR_LOG" ]; then cat "$fetch_stderr" >> "$WT_TEST_FETCH_STDERR_LOG"; fi',
    '  cat "$fetch_stderr" >&2',
    '  rm -f "$fetch_stderr"',
    '  if [ "$status" -ne 0 ] && [ -n "$WT_TEST_NULL_HEAD_FETCH_FAILED" ]; then touch "$WT_TEST_NULL_HEAD_FETCH_FAILED"; fi',
    '  exit "$status"',
    'fi',
    // Delay the post-failure registry probe once the race is resolved (DONE is
    // touched by the failed-add branch), so a deadline-bound probe can be tested.
    // The arm marker gates the one-shot delay; the done marker is touched only
    // after the sleep finishes, so a deadline-killed probe never creates it.
    'if [ "$1" = worktree ] && [ "$2" = list ] && [ "$3" = --porcelain ] && [ -n "$WT_TEST_LIST_DELAY_SECS" ] && [ -e "$WT_TEST_COMMONDIR_RACE_DONE" ] && [ -n "$WT_TEST_LIST_DELAY_MARKER" ] && [ ! -e "$WT_TEST_LIST_DELAY_MARKER" ]; then',
    '  touch "$WT_TEST_LIST_DELAY_MARKER"',
    '  sleep "$WT_TEST_LIST_DELAY_SECS"',
    '  if [ -n "$WT_TEST_LIST_DONE_MARKER" ]; then touch "$WT_TEST_LIST_DONE_MARKER"; fi',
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

  it('recovers a strict fetch that observes an in-flight worktree add null HEAD', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'commit', '--allow-empty', '-m', 'advance before HEAD race');
    const upstreamHead = git(upstream, 'rev-parse', 'HEAD');
    const headReady = join(tempRoot, 'head-null.ready');
    const headGo = join(tempRoot, 'head-null.go');
    const fetchFailureLog = join(tempRoot, 'head-race-fetch-failures.log');
    const fetchLog = join(tempRoot, 'head-race-fetches.log');
    const headTarget = join(tempRoot, 'repo-wt-head-race');
    const headMetadata = join(repo, '.git', 'worktrees', 'repo-wt-head-race');
    const initializingHead = join(headMetadata, 'HEAD');
    useGitShim({
      WT_TEST_NULL_HEAD_TARGET: headTarget,
      WT_TEST_NULL_HEAD_METADATA: headMetadata,
      WT_TEST_NULL_HEAD_READY: headReady,
      WT_TEST_NULL_HEAD_GO: headGo,
      WT_TEST_NULL_HEAD_MAX_ITERS: '60000',
      WT_TEST_FETCH_FAILURE_LOG: fetchFailureLog,
      WT_TEST_FETCH_LOG: fetchLog,
    });

    // The first creation is a real `git worktree add` stopped by the outer shim
    // after it publishes the null placeholder HEAD and before the real add runs.
    const readinessDeadline = performance.now() + HEAD_RACE_OUTER_MS - CLEANUP_MARGIN_MS;
    const first = createRepoWorktree(repo, { slug: 'head-race' });
    let second: ReturnType<typeof createRepoWorktree> | undefined;
    try {
      await waitForReadiness('head-race: first add null-HEAD ready marker', () => existsSync(headReady), readinessDeadline);
      expect(readFileSync(initializingHead, 'utf8')).toBe(`${'0'.repeat(40)}\n`);
      // Ignore the first creation's already-finished base fetch. The strict
      // creation below must fetch once, hit the null HEAD, then fetch again
      // only after that exact ref has become valid.
      writeFileSync(fetchLog, '');
      second = createRepoWorktree(repo, { slug: 'after-head-race', strictFetch: true });
      void second.catch(() => {}); // observe the old implementation's deterministic rejection
      await waitForReadiness('head-race: strict fetch failure log', () => existsSync(fetchFailureLog), readinessDeadline);
      expect(readFileSync(initializingHead, 'utf8')).toBe(`${'0'.repeat(40)}\n`);
    } catch (error) {
      writeFileSync(headGo, 'release');
      await Promise.allSettled(second ? [first, second] : [first]);
      throw error;
    }
    writeFileSync(headGo, 'release');
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(firstResult.status).toBe('fulfilled');
    expect(secondResult.status).toBe('fulfilled');
    if (firstResult.status === 'fulfilled' && secondResult.status === 'fulfilled') {
      expect(git(firstResult.value.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
      expect(git(secondResult.value.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
    }
    const attempts = readFileSync(fetchLog, 'utf8').trim().split('\n');
    // Under load the first recovery retry can also observe the placeholder before
    // release lands. The recovery deadline and separate multi-HEAD test bound it;
    // this case proves the strict fetch eventually uses the correct ref, not a
    // particular number of network attempts.
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts.every(branch => branch === 'master')).toBe(true);
  }, HEAD_RACE_OUTER_MS);

  it('recovers after the in-flight add fails without deadlocking its reservation cleanup', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'commit', '--allow-empty', '-m', 'advance before failed HEAD race');
    const upstreamHead = git(upstream, 'rev-parse', 'HEAD');
    const headReady = join(tempRoot, 'failed-head-null.ready');
    const headGo = join(tempRoot, 'failed-head-null.go');
    const fetchFailureLog = join(tempRoot, 'failed-head-race-fetch-failures.log');
    const fetchLog = join(tempRoot, 'failed-head-race-fetches.log');
    const failedTarget = join(tempRoot, 'repo-wt-head-race-failure');
    const failedMetadata = join(repo, '.git', 'worktrees', 'repo-wt-head-race-failure');
    const initializingHead = join(failedMetadata, 'HEAD');
    useGitShim({
      WT_TEST_NULL_HEAD_TARGET: failedTarget,
      WT_TEST_NULL_HEAD_METADATA: failedMetadata,
      WT_TEST_NULL_HEAD_READY: headReady,
      WT_TEST_NULL_HEAD_GO: headGo,
      WT_TEST_NULL_HEAD_MAX_ITERS: '60000',
      // After the null HEAD has been observed and the test releases the hold,
      // fail the add (the old symbolic-ref exit 23 did the same inside git).
      WT_TEST_NULL_HEAD_FAIL: '1',
      WT_TEST_NULL_HEAD_FAIL_CODE: '23',
      WT_TEST_FETCH_FAILURE_LOG: fetchFailureLog,
      WT_TEST_FETCH_LOG: fetchLog,
    });

    const readinessDeadline = performance.now() + HEAD_RACE_OUTER_MS - CLEANUP_MARGIN_MS;
    const first = createRepoWorktree(repo, { slug: 'head-race-failure' });
    void first.catch(() => {});
    let second: ReturnType<typeof createRepoWorktree> | undefined;
    try {
      await waitForReadiness('head-race-failure: first add null-HEAD ready marker', () => existsSync(headReady), readinessDeadline);
      expect(readFileSync(initializingHead, 'utf8')).toBe(`${'0'.repeat(40)}\n`);
      writeFileSync(fetchLog, '');
      second = createRepoWorktree(repo, { slug: 'after-head-race-failure', strictFetch: true });
      void second.catch(() => {});
      await waitForReadiness('head-race-failure: strict fetch failure log', () => existsSync(fetchFailureLog), readinessDeadline);
      expect(readFileSync(initializingHead, 'utf8')).toBe(`${'0'.repeat(40)}\n`);
    } catch (error) {
      writeFileSync(headGo, 'release');
      await Promise.allSettled(second ? [first, second] : [first]);
      throw error;
    }
    // Releasing the hold makes the outer shim fail the add, so no worktree is
    // registered. Its botmux reservation cleanup then needs the repository
    // lock held by the recovering fetch; that fetch must observe the
    // disappearance and proceed without deadlocking.
    writeFileSync(headGo, 'release');
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(firstResult.status).toBe('rejected');
    if (secondResult.status === 'rejected') throw secondResult.reason;
    expect(secondResult.status).toBe('fulfilled');
    if (secondResult.status === 'fulfilled') {
      expect(git(secondResult.value.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
    }
    expect(readFileSync(fetchLog, 'utf8').trim().split('\n')).toEqual(['master', 'master']);
    expect(git(repo, 'branch', '--list', 'wt/head-race-failure')).toBe('');
    expect(readdirSync(join(repo, '.git')).filter(name => name.endsWith('.lock'))).toEqual([]);
  }, HEAD_RACE_OUTER_MS);

  it('recovers four distinct null worktree HEADs within one monotonic deadline', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    const ids = ['repo-wt-cap', 'repo-wt-cap-2', 'repo-wt-cap-3', 'repo-wt-cap-4'];
    const branchFor = (index: number) => `wt/cap${index === 0 ? '' : `-${index + 1}`}`;
    ids.forEach((_, index) => git(repo, 'branch', branchFor(index), 'HEAD'));
    git(upstream, 'commit', '--allow-empty', '-m', 'advance before four HEAD race');
    const upstreamHead = git(upstream, 'rev-parse', 'HEAD');
    const holdDir = join(tempRoot, 'cap-head-holds');
    const badHeadLog = join(tempRoot, 'cap-bad-heads.log');
    const fetchLog = join(tempRoot, 'cap-fetches.log');
    mkdirSync(holdDir);
    useGitShim({
      WT_TEST_REPO: repo,
      WT_TEST_HOLD_CAP_HEADS_DIR: holdDir,
      WT_TEST_FETCH_BAD_HEAD_LOG: badHeadLog,
      WT_TEST_FETCH_LOG: fetchLog,
    });

    // Four ordinary real Git adds are all outstanding with null per-worktree
    // HEADs. They do not take botmux's repository lock, exactly like external
    // Git clients sharing the repository with a strict botmux fetch.
    const readinessDeadline = performance.now() + FOUR_HEAD_OUTER_MS - CLEANUP_MARGIN_MS;
    const adds = ids.map((id, index) => new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['worktree', 'add', join(tempRoot, id), branchFor(index)], {
        cwd: repo,
        env: process.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', code => code === 0
        ? resolve()
        : reject(new Error(`held worktree add ${id} exited ${code}: ${stderr}`)));
    }));
    let creation: ReturnType<typeof createRepoWorktree> | undefined;
    const failedIds = () => existsSync(badHeadLog)
      ? readFileSync(badHeadLog, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    try {
      await waitForReadiness('four-head: all four cap adds published null HEAD', () =>
        ids.filter(id => existsSync(join(holdDir, `${id}.ready`))).length === 4, readinessDeadline);
      for (const id of ids) {
        expect(readFileSync(join(repo, '.git', 'worktrees', id, 'HEAD'), 'utf8')).toBe(`${'0'.repeat(40)}\n`);
      }

      creation = createRepoWorktree(repo, { slug: 'four-head-recovery', strictFetch: true });
      void creation.catch(() => {});
      // The fetch shim releases exactly the ref Git just reported, in whatever
      // order Git enumerates the four registrations. Do not round-trip each
      // release through this test process: under a loaded Bun shard that made
      // the injected null HEADs outlive the production deadline (5.2–5.4s CI
      // failures), testing runner latency rather than bounded Git recovery.
      const created = await creation;
      expect(git(created.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
      for (const id of failedIds()) expect(ids).toContain(id);
      expect(new Set(failedIds())).toEqual(new Set(ids));
      expect(failedIds()).toHaveLength(4);
      expect(readFileSync(fetchLog, 'utf8').trim().split('\n')).toHaveLength(5);
      expect(readdirSync(join(repo, '.git')).filter(name => name.endsWith('.lock'))).toEqual([]);
    } finally {
      for (const id of ids) writeFileSync(join(holdDir, `${id}.go`), 'release');
      await Promise.allSettled(adds);
      if (creation) await Promise.allSettled([creation]);
    }
  }, FOUR_HEAD_OUTER_MS);

  it('preserves a non-null bad worktree HEAD fetch error without retrying it', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'commit', '--allow-empty', '-m', 'advance with corrupt worktree HEAD');
    const brokenPath = join(tempRoot, 'broken-checkout');
    const brokenAdmin = join(repo, '.git', 'worktrees', 'broken-checkout');
    const badOid = '1'.repeat(40);
    mkdirSync(brokenPath);
    mkdirSync(brokenAdmin, { recursive: true });
    writeFileSync(join(brokenPath, '.git'), `gitdir: ${brokenAdmin}\n`);
    writeFileSync(join(brokenAdmin, 'gitdir'), `${join(brokenPath, '.git')}\n`);
    writeFileSync(join(brokenAdmin, 'commondir'), '../..\n');
    writeFileSync(join(brokenAdmin, 'HEAD'), `${badOid}\n`);
    const fetchLog = join(tempRoot, 'corrupt-head-fetches.log');
    useGitShim({ WT_TEST_FETCH_LOG: fetchLog });

    const error = await createRepoWorktree(repo, { slug: 'must-not-recover', strictFetch: true }).catch(e => e);

    expect(error).toBeInstanceOf(GitWorktreeCommandError);
    if (error instanceof GitWorktreeCommandError) {
      expect(error.args).toEqual(['fetch', 'origin', 'master']);
      expect(error.stderr).toContain('fatal: bad object worktrees/broken-checkout/HEAD');
    }
    expect(readFileSync(fetchLog, 'utf8').trim().split('\n')).toEqual(['master']);
    expect(readFileSync(join(brokenAdmin, 'HEAD'), 'utf8')).toBe(`${badOid}\n`);
  });

  it('keeps a permanently null worktree HEAD bounded and preserves its fetch error', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'commit', '--allow-empty', '-m', 'advance with stuck null HEAD');
    const brokenPath = join(tempRoot, 'stuck-checkout');
    const brokenAdmin = join(repo, '.git', 'worktrees', 'stuck-checkout');
    const nullOid = '0'.repeat(40);
    mkdirSync(brokenPath);
    mkdirSync(brokenAdmin, { recursive: true });
    writeFileSync(join(brokenPath, '.git'), `gitdir: ${brokenAdmin}\n`);
    writeFileSync(join(brokenAdmin, 'gitdir'), `${join(brokenPath, '.git')}\n`);
    writeFileSync(join(brokenAdmin, 'commondir'), '../..\n');
    writeFileSync(join(brokenAdmin, 'locked'), 'initializing\n');
    writeFileSync(join(brokenAdmin, 'HEAD'), `${nullOid}\n`);
    const fetchLog = join(tempRoot, 'stuck-null-head-fetches.log');
    useGitShim({ WT_TEST_FETCH_LOG: fetchLog });

    const error = await createRepoWorktree(repo, { slug: 'must-stay-bounded', strictFetch: true }).catch(e => e);

    expect(error).toBeInstanceOf(GitWorktreeCommandError);
    if (error instanceof GitWorktreeCommandError) {
      expect(error.args).toEqual(['fetch', 'origin', 'master']);
      expect(error.stderr).toContain('fatal: bad object worktrees/stuck-checkout/HEAD');
    }
    expect(readFileSync(fetchLog, 'utf8').trim().split('\n')).toEqual(['master']);
    expect(readFileSync(join(brokenAdmin, 'HEAD'), 'utf8')).toBe(`${nullOid}\n`);
  }, 15_000);

  it('recovers when an initializing HEAD is replaced by a resolvable ref in place without removal', async () => {
    // Pins the "null OID -> non-null, resolvable HEAD" recovery branch. The
    // replacement must rewrite the SAME admin HEAD in place (git's symbolic-ref
    // replacement) while the registration stays on disk. Releasing via delete-then
    // re-add makes recovery often take the ENOENT branch instead, so a mutation
    // that breaks only the resolvable-HEAD branch can survive nondeterministically.
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'commit', '--allow-empty', '-m', 'advance before in-place HEAD transition');
    const upstreamHead = git(upstream, 'rev-parse', 'HEAD');
    const id = 'inplace-transition';
    const transitionPath = join(tempRoot, id);
    const transitionAdmin = join(repo, '.git', 'worktrees', id);
    const nullOid = '0'.repeat(40);
    mkdirSync(transitionPath, { recursive: true });
    mkdirSync(transitionAdmin, { recursive: true });
    writeFileSync(join(transitionPath, '.git'), `gitdir: ${transitionAdmin}\n`);
    writeFileSync(join(transitionAdmin, 'gitdir'), `${join(transitionPath, '.git')}\n`);
    writeFileSync(join(transitionAdmin, 'commondir'), '../..\n');
    writeFileSync(join(transitionAdmin, 'HEAD'), `${nullOid}\n`);

    const badHeadLog = join(tempRoot, 'transition-bad-heads.log');
    const fetchLog = join(tempRoot, 'transition-fetches.log');
    useGitShim({
      WT_TEST_FETCH_BAD_HEAD_LOG: badHeadLog,
      WT_TEST_FETCH_LOG: fetchLog,
    });

    const readinessDeadline = performance.now() + HEAD_RACE_OUTER_MS - CLEANUP_MARGIN_MS;
    const creation = createRepoWorktree(repo, { slug: 'head-transition-recover', strictFetch: true });
    // The first strict fetch has observed the null HEAD and failed. Rewrite the
    // SAME HEAD in place to a ref that already resolves locally, mirroring git's
    // symbolic-ref replacement; never unlink the admin entry or its target pointer.
    await waitForReadiness('transition: null HEAD observed by fetch', () => existsSync(badHeadLog), readinessDeadline);
    writeFileSync(join(transitionAdmin, 'HEAD'), 'ref: refs/heads/master\n');

    const result = await creation;

    expect(readFileSync(join(transitionAdmin, 'HEAD'), 'utf8')).toBe('ref: refs/heads/master\n');
    expect(readFileSync(fetchLog, 'utf8').trim().split('\n')).toEqual(['master', 'master']);
    expect(git(result.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
  }, HEAD_RACE_OUTER_MS);

  it('retries a fetch that observes the transient null HEAD of a concurrent worktree add', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'commit', '--allow-empty', '-m', 'advance');
    const upstreamHead = git(upstream, 'rev-parse', 'HEAD');
    const firstTarget = join(tempRoot, 'repo-wt-null-head-first');
    const nullHeadReady = join(tempRoot, 'null-head.ready');
    const nullHeadFetchFailed = join(tempRoot, 'null-head-fetch.failed');
    const fetchResultLog = join(tempRoot, 'fetch-results.log');
    const fetchStderrLog = join(tempRoot, 'fetch-stderr.log');
    const fetchEnvLog = join(tempRoot, 'fetch-env.log');
    useGitShim({
      WT_TEST_NULL_HEAD_TARGET: firstTarget,
      WT_TEST_NULL_HEAD_METADATA: join(repo, '.git', 'worktrees', 'repo-wt-null-head-first'),
      WT_TEST_NULL_HEAD_READY: nullHeadReady,
      WT_TEST_NULL_HEAD_FETCH_FAILED: nullHeadFetchFailed,
      WT_TEST_FETCH_RESULT_LOG: fetchResultLog,
      WT_TEST_FETCH_STDERR_LOG: fetchStderrLog,
      WT_TEST_FETCH_ENV_LOG: fetchEnvLog,
      // Simulate a translated caller locale. The retry classification must not
      // depend on the host having English git diagnostics.
      LC_ALL: 'zh_CN.UTF-8',
      LANGUAGE: 'zh_CN',
    });

    const first = createRepoWorktree(repo, { slug: 'null-head-first', strictFetch: true });
    await vi.waitFor(() => expect(existsSync(nullHeadReady)).toBe(true), { timeout: 30_000, interval: 10 });
    const second = createRepoWorktree(repo, { slug: 'null-head-second', strictFetch: true });
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(firstResult.status).toBe('fulfilled');
    expect(secondResult.status).toBe('fulfilled');
    expect(existsSync(nullHeadFetchFailed)).toBe(true);
    expect(readFileSync(fetchStderrLog, 'utf8')).toContain('fatal: bad object worktrees/repo-wt-null-head-first/HEAD');
    expect(readFileSync(fetchStderrLog, 'utf8')).toContain('did not send all necessary objects');
    const fetchResults = readFileSync(fetchResultLog, 'utf8').trim().split('\n');
    expect(fetchResults[0]).toBe('0');
    expect(fetchResults.length).toBeGreaterThanOrEqual(3);
    expect(fetchResults.at(-1)).toBe('0');
    // Failure notification and HEAD cleanup belong to different shim processes;
    // any number of bounded transient retries is valid under load.
    expect(fetchResults.slice(1, -1).every(status => status === '1')).toBe(true);
    // Every classified fetch must run in the forced C locale even though the
    // caller requested zh_CN, so the English error signatures stay stable.
    const fetchEnvs = readFileSync(fetchEnvLog, 'utf8').trim().split('\n');
    expect(fetchEnvs.length).toBeGreaterThanOrEqual(fetchResults.length);
    expect(fetchEnvs.every(line => line === 'LC_ALL=C LANGUAGE=C')).toBe(true);
    for (const result of [firstResult, secondResult]) {
      expect(git((result as PromiseFulfilledResult<{ path: string }>).value.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
    }
  }, 45_000);

  it('retains a registered failed checkout and gives its retry a fresh slot', async () => {
    const { repo } = makeUpstreamAndClone();
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
    const target = join(tempRoot, 'repo-wt-hook-fails');

    await expect(createRepoWorktree(repo, { slug: 'hook fails' })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
    expect(git(target, 'branch', '--show-current')).toBe('wt/hook-fails');
    expect(existsSync(target)).toBe(true);

    rmSync(hook);
    const retry = await createRepoWorktree(repo, { slug: 'hook fails' });
    // The retained checkout is never mistaken for something safe to delete;
    // a later independent creation takes the next unique branch and path.
    expect(retry.branch).toBe('wt/hook-fails-2');
    expect(retry.path).toBe(join(tempRoot, 'repo-wt-hook-fails-2'));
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
    // The creation token must not turn into a persistent lock after salvage.
    await removeCleanWorktree(repo, target);
    expect(existsSync(target)).toBe(false);
  });

  it('retains a checkout registered by an add killed by the creation timeout', async () => {
    const { repo } = makeUpstreamAndClone();
    vi.stubEnv('BOTMUX_WORKTREE_CREATE_TIMEOUT_MS', '400');
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const target = join(tempRoot, 'repo-wt-slow');

    await expect(createRepoWorktree(repo, { slug: 'slow' })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
    expect(git(target, 'branch', '--show-current')).toBe('wt/slow');
    expect(existsSync(target)).toBe(true);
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

  it('retries worktree add when a concurrent sibling briefly leaves an empty commondir metadata file (#5853)', async () => {
    const { repo } = makeUpstreamAndClone();
    const target = join(tempRoot, 'repo-wt-commondir-race');
    const raceMetadata = join(repo, '.git', 'worktrees', 'repo-wt-sibling-race');
    const raceDone = join(tempRoot, 'commondir-race.done');
    const addResultLog = join(tempRoot, 'add-results.log');
    const addStderrLog = join(tempRoot, 'add-stderr.log');
    const addEnvLog = join(tempRoot, 'add-env.log');
    useGitShim({
      LC_ALL: 'zh_CN.UTF-8',
      LANGUAGE: 'zh_CN:zh',
      WT_TEST_COMMONDIR_RACE_TARGET: target,
      WT_TEST_COMMONDIR_RACE_METADATA: raceMetadata,
      WT_TEST_COMMONDIR_RACE_DONE: raceDone,
      WT_TEST_ADD_RESULT_LOG: addResultLog,
      WT_TEST_ADD_STDERR_LOG: addStderrLog,
      WT_TEST_ADD_ENV_LOG: addEnvLog,
    });

    const created = await createRepoWorktree(repo, { slug: 'commondir race' });
    expect(created.branch).toBe('wt/commondir-race');
    expect(created.path).toBe(target);
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
    expect(git(target, 'branch', '--show-current')).toBe('wt/commondir-race');

    const results = readFileSync(addResultLog, 'utf8').trim().split('\n');
    expect(results).toEqual(['128', '0']);
    expect(readFileSync(addStderrLog, 'utf8')).toMatch(/fatal: failed to read .*worktrees\/repo-wt-sibling-race\/commondir:/);
    const envs = readFileSync(addEnvLog, 'utf8').trim().split('\n');
    expect(envs).toEqual([
      'LC_ALL= LC_MESSAGES=C LANGUAGE=C LC_CTYPE=zh_CN.UTF-8',
      'LC_ALL= LC_MESSAGES=C LANGUAGE=C LC_CTYPE=zh_CN.UTF-8',
    ]);
  }, 30_000);

  it('fails after bounded retries when sibling worktree commondir corruption persists (#5853)', async () => {
    const { repo } = makeUpstreamAndClone();
    const target = join(tempRoot, 'repo-wt-commondir-broken');
    const raceMetadata = join(repo, '.git', 'worktrees', 'repo-wt-sibling-broken');
    const raceDone = join(tempRoot, 'commondir-broken.done');
    const addResultLog = join(tempRoot, 'broken-results.log');
    const listCountLog = join(tempRoot, 'broken-list-count.log');
    useGitShim({
      WT_TEST_COMMONDIR_RACE_TARGET: target,
      WT_TEST_COMMONDIR_RACE_METADATA: raceMetadata,
      WT_TEST_COMMONDIR_RACE_DONE: raceDone,
      WT_TEST_COMMONDIR_RACE_PERSIST: '1',
      WT_TEST_ADD_RESULT_LOG: addResultLog,
      WT_TEST_LIST_COUNT: listCountLog,
      WT_TEST_FAIL_LIST_CALL: '0',
    });

    await expect(createRepoWorktree(repo, { slug: 'commondir broken' })).rejects.toThrow(/commondir/);
    const results = readFileSync(addResultLog, 'utf8').trim().split('\n');
    expect(results).toEqual(['128']);
    // Bounded retries on `worktree list --porcelain` ran during both the safety
    // probe and failure cleanup without re-running `worktree add` on an unknown
    // registry state.
    expect(Number(readFileSync(listCountLog, 'utf8').trim())).toBeGreaterThanOrEqual(8);
  }, 30_000);

  it('preserves every non-message locale category inside the checkout hook when forcing C messages (#5878)', async () => {
    const { repo } = makeUpstreamAndClone();
    const hookLog = join(tempRoot, 'hook-locale.log');
    // A real post-checkout hook records the effective locale environment it
    // inherits. LC_ALL is the caller's unified locale; forcing LC_MESSAGES=C
    // must not revert COLLATE/NUMERIC/TIME/MONETARY to LANG.
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-checkout'),
      [
        '#!/bin/sh',
        '{',
        '  echo "LC_ALL=${LC_ALL-<unset>}"',
        '  echo "LC_CTYPE=${LC_CTYPE-<unset>}"',
        '  echo "LC_COLLATE=${LC_COLLATE-<unset>}"',
        '  echo "LC_NUMERIC=${LC_NUMERIC-<unset>}"',
        '  echo "LC_TIME=${LC_TIME-<unset>}"',
        '  echo "LC_MONETARY=${LC_MONETARY-<unset>}"',
        '  echo "LC_MESSAGES=${LC_MESSAGES-<unset>}"',
        `} > "${hookLog}"`,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    vi.stubEnv('LC_ALL', 'zh_CN.UTF-8');
    vi.stubEnv('LANG', 'C.UTF-8');

    const created = await createRepoWorktree(repo, { slug: 'locale preserve' });
    expect(created.branch).toBe('wt/locale-preserve');

    const seen = Object.fromEntries(
      readFileSync(hookLog, 'utf8').trim().split('\n').map(line => {
        const eq = line.indexOf('=');
        return [line.slice(0, eq), line.slice(eq + 1)];
      }),
    );
    // LC_ALL is removed so LC_MESSAGES=C wins; each category it used to cover
    // is materialized to its effective value instead of falling back to LANG.
    expect(seen.LC_ALL).toBe('<unset>');
    expect(seen.LC_MESSAGES).toBe('C');
    for (const category of ['LC_CTYPE', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME', 'LC_MONETARY']) {
      expect(seen[category]).toBe('zh_CN.UTF-8');
    }
  }, 30_000);

  it('cuts the registry probe to the remaining deadline and starts no add afterwards (#5878)', async () => {
    const { repo } = makeUpstreamAndClone();
    vi.stubEnv('BOTMUX_WORKTREE_CREATE_TIMEOUT_MS', '1000');
    const target = join(tempRoot, 'repo-wt-deadline');
    const raceMetadata = join(repo, '.git', 'worktrees', 'repo-wt-sibling-deadline');
    const raceDone = join(tempRoot, 'deadline.done');
    const addAttemptLog = join(tempRoot, 'deadline-add-attempts.log');
    const listDelayMarker = join(tempRoot, 'list-delay.armed');
    // Touched only after the shim's delayed sleep finishes. If the probe inherits
    // the deadline it is killed mid-sleep, so this marker must never appear.
    const listDoneMarker = join(tempRoot, 'list-delay.done');
    useGitShim({
      WT_TEST_COMMONDIR_RACE_TARGET: target,
      WT_TEST_COMMONDIR_RACE_METADATA: raceMetadata,
      WT_TEST_COMMONDIR_RACE_DONE: raceDone,
      WT_TEST_ADD_ATTEMPT_LOG: addAttemptLog,
      // Longer than the 1000ms creation budget; gated on DONE + a one-shot
      // marker so only the post-failure probe is delayed.
      WT_TEST_LIST_DELAY_SECS: '1.5',
      WT_TEST_LIST_DELAY_MARKER: listDelayMarker,
      WT_TEST_LIST_DONE_MARKER: listDoneMarker,
    });

    // The probe inherits the remaining deadline and is cut off before the
    // delayed list returns; the original metadata error is rethrown and no
    // second `worktree add` is launched past the deadline.
    await expect(createRepoWorktree(repo, { slug: 'deadline' })).rejects.toThrow(/commondir/);
    const attempts = readFileSync(addAttemptLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(attempts).toEqual(['1']);
    // Pins deadline propagation into the probe itself: without it the delayed
    // list would run to completion and create this marker (the post-probe
    // deadline check alone would still suppress the second add).
    expect(existsSync(listDoneMarker)).toBe(false);
  }, 30_000);

  it('lets a burst of queued creations share one base fetch, while a later creation fetches again', async () => {
    const { repo } = makeUpstreamAndClone();
    const fetchLog = join(tempRoot, 'fetches.log');
    const commonDirLog = join(tempRoot, 'common-dir.log');
    const holdReady = join(tempRoot, 'fetch-hold.ready');
    const holdGo = join(tempRoot, 'fetch-hold.go');
    useGitShim({
      WT_TEST_FETCH_LOG: fetchLog,
      WT_TEST_COMMON_DIR_LOG: commonDirLog,
      WT_TEST_FETCH_HOLD_READY: holdReady,
      WT_TEST_FETCH_HOLD_GO: holdGo,
    });
    const fetches = () => (existsSync(fetchLog) ? readFileSync(fetchLog, 'utf-8').trim().split('\n') : []);
    const commonDirCalls = () => (existsSync(commonDirLog)
      ? readFileSync(commonDirLog, 'utf-8').trim().split('\n').filter(Boolean).length
      : 0);

    const first = createRepoWorktree(repo, { slug: 'burst' });
    const rest: Array<ReturnType<typeof createRepoWorktree>> = [];
    try {
      await vi.waitFor(() => expect(existsSync(holdReady)).toBe(true), { timeout: 30_000, interval: 10 });
      rest.push(...Array.from({ length: 5 }, () => createRepoWorktree(repo, { slug: 'burst' })));
      // Every creation records requestedAt immediately before its
      // `rev-parse --git-common-dir` call. Wait for all six (the holder plus the
      // five queued ones) before releasing the first fetch; a fixed delay cannot
      // prove the queued requests reached that timestamp under load.
      await vi.waitFor(() => expect(commonDirCalls()).toBeGreaterThanOrEqual(6), { timeout: 30_000, interval: 5 });
      // The stamp comparison is deliberately strict. Cross a millisecond
      // boundary after the final request so the second fetch cannot share its
      // timestamp and conservatively trigger another fetch.
      const allRequestedAt = Date.now();
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(allRequestedAt), { timeout: 5_000, interval: 1 });
      writeFileSync(holdGo, '');
      await Promise.all([first, ...rest]);
      // The first fetch started before any of the others asked, so the second
      // lock holder fetches once; its start timestamp then postdates every
      // remaining request's requestedAt, so they all skip it. Exactly two.
      const burst = fetches().length;
      expect(burst).toBe(2);

      await createRepoWorktree(repo, { slug: 'later' });
      expect(fetches()).toHaveLength(burst + 1);
    } finally {
      // Never leave the real git process trapped in its barrier after a failed
      // readiness wait or assertion.
      if (!existsSync(holdGo)) writeFileSync(holdGo, '');
      await Promise.allSettled([first, ...rest]);
    }
  }, 60_000);

  it('keeps a branch someone creates while botmux fetches it, even when the checkout then fails', async () => {
    const { repo } = makeUpstreamAndClone();
    const userCommit = git(repo, 'commit-tree', '-m', 'user work', 'HEAD^{tree}', '-p', 'HEAD');
    useGitShim({ WT_TEST_BRANCH_ON_FETCH: 'feature-x', WT_TEST_BRANCH_AT: userCommit });
    failCheckout(repo);

    await expect(createRepoWorktree(repo, { branch: 'feature-x' })).rejects.toThrow();
    expect(git(repo, 'rev-parse', 'refs/heads/feature-x')).toBe(userCommit);
    expect(registeredWorktrees(repo)).toContain(realpathSync(join(tempRoot, 'repo-feature-x')));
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
    expect(registeredWorktrees(repo)).toContain(realpathSync(join(tempRoot, 'repo-wt-moved')));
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

  it('retains a failed registered checkout reached through a symlinked directory', async () => {
    const { repo } = makeUpstreamAndClone();
    mkdirSync(join(tempRoot, 'real'));
    symlinkSync(join(tempRoot, 'real'), join(tempRoot, 'link'));
    failCheckout(repo);
    const target = join(tempRoot, 'link', 'wt-d');

    await expect(createRepoWorktree(repo, { branch: 'feat-d', worktreePath: target })).rejects.toThrow();
    expect(registeredWorktrees(repo)).toContain(realpathSync(join(tempRoot, 'real', 'wt-d')));
    expect(existsSync(join(tempRoot, 'real', 'wt-d'))).toBe(true);
    expect(git(join(tempRoot, 'real', 'wt-d'), 'branch', '--show-current')).toBe('feat-d');
  });

  it('keeps a complete reuse checkout when its compatibility probe is inconclusive', async () => {
    const { repo } = makeUpstreamAndClone();
    failCheckout(repo, 'printf "work produced by hook\\n" > hook-work.txt\n');
    const target = join(tempRoot, 'reuse-probe-error');
    const probeFailure = join(tempRoot, 'show-current-failed');
    useGitShim({ WT_TEST_FAIL_SHOW_CURRENT_ONCE: probeFailure });

    await expect(createRepoWorktree(repo, {
      branch: 'wt/reuse-probe-error', worktreePath: target, reuseExisting: true,
    })).rejects.toThrow();

    expect(existsSync(probeFailure)).toBe(true);
    expect(readFileSync(join(target, 'hook-work.txt'), 'utf8')).toBe('work produced by hook\n');
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
  });

  const vanishedLock = "fatal: failed to read '.git/worktrees/repo-wt-burst-3/locked': No such file or directory";

  // The first list resolves the main checkout from a linked one. The second
  // reserves a new path, taking offline registrations into account.
  it.each(['1', '2'])('retries a vanished sibling locked file on list call %s (#5963)', async call => {
    const { repo } = makeUpstreamAndClone();
    const linked = join(tempRoot, 'linked');
    git(repo, 'worktree', 'add', '-b', 'linked', linked);
    const offline = join(tempRoot, 'repo-wt-1');
    git(repo, 'worktree', 'add', '-b', 'user-offline', offline);
    git(repo, 'worktree', 'lock', '--reason', 'offline drive', offline);
    rmSync(offline, { recursive: true, force: true });
    const listCount = join(tempRoot, 'list-count');
    useGitShim({ WT_TEST_LIST_COUNT: listCount, WT_TEST_FAIL_LIST_CALL: call, WT_TEST_LIST_ERROR: vanishedLock });

    const created = await createRepoWorktree(linked, {});
    expect(Number(readFileSync(listCount, 'utf8'))).toBeGreaterThanOrEqual(3);
    expect(created.path).toBe(join(tempRoot, 'repo-wt-2'));
    expect(registeredWorktrees(repo)).toContain(offline);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('locked offline drive');
    expect(existsSync(offline)).toBe(false);
  });

  it('retries the branch lookup when a sibling locked file disappears during reuse (#5963)', async () => {
    const { repo } = makeUpstreamAndClone();
    const original = join(tempRoot, 'original');
    git(repo, 'worktree', 'add', '-b', 'existing', original);
    const target = join(tempRoot, 'new-target');
    const attempted = join(tempRoot, 'attempted');
    useGitShim({
      // A late recovery after a failed add also returns the old checkout.
      // Record any add to prove reuse succeeded during planning.
      WT_TEST_FIRST_TARGET: target,
      WT_TEST_FIRST_ADD_READY: attempted,
      WT_TEST_FIRST_ADD_GO: original,
      WT_TEST_LIST_COUNT: join(tempRoot, 'list-count'),
      WT_TEST_FAIL_LIST_CALL: '3',
      WT_TEST_LIST_ERROR: vanishedLock,
    });

    const reused = await createRepoWorktree(repo, { branch: 'existing', worktreePath: target, reuseExisting: true });
    expect(reused).toMatchObject({ path: original, branch: 'existing', reused: true });
    expect(existsSync(attempted)).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it('does not retry a permission error reading a sibling locked file (#5963)', async () => {
    const { repo } = makeUpstreamAndClone();
    const listCount = join(tempRoot, 'list-count');
    useGitShim({
      WT_TEST_LIST_COUNT: listCount,
      WT_TEST_FAIL_LIST_CALL: '2',
      WT_TEST_LIST_ERROR: "fatal: failed to read '.git/worktrees/repo-wt-burst-3/locked': Permission denied",
    });

    await expect(createRepoWorktree(repo, {})).rejects.toThrow(/Permission denied/);
    expect(Number(readFileSync(listCount, 'utf8'))).toBe(2);
    expect(git(repo, 'branch', '--list', 'wt/1')).toBe('');
  });

  it('keeps a pre-existing registration when its planning snapshot cannot be read', async () => {
    const { repo } = makeUpstreamAndClone();
    const offline = join(tempRoot, 'repo-wt-1');
    git(repo, 'worktree', 'add', '-b', 'user-offline', offline);
    git(repo, 'worktree', 'lock', '--reason', 'offline user volume', offline);
    rmSync(offline, { recursive: true, force: true });
    const listCount = join(tempRoot, 'list-count');
    // Call 1 resolves the main worktree; call 2 is the new planning snapshot.
    useGitShim({ WT_TEST_LIST_COUNT: listCount, WT_TEST_FAIL_LIST_CALL: '2' });

    await expect(createRepoWorktree(repo, {})).rejects.toThrow();

    expect(registeredWorktrees(repo)).toContain(offline);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('locked offline user volume');
    expect(existsSync(offline)).toBe(false);
    expect(git(repo, 'branch', '--list', 'wt/1')).toBe('');
  });

  it.each(['foreign-user', 'wt/mine'])('never removes a foreign checkout (%s) occupying the empty reservation before our add', async foreignBranch => {
    const { repo } = makeUpstreamAndClone();
    const target = join(tempRoot, 'external-target');
    useGitShim({
      WT_TEST_REPO: repo,
      WT_TEST_FOREIGN_BRANCH: foreignBranch,
      WT_TEST_FOREIGN_TARGET: target,
      WT_TEST_FOREIGN_DONE: join(tempRoot, 'foreign-added'),
    });

    await expect(createRepoWorktree(repo, { branch: 'wt/mine', worktreePath: target })).rejects.toThrow();

    expect(readFileSync(join(target, 'user-work.txt'), 'utf8')).toBe('foreign user work\n');
    expect(git(target, 'branch', '--show-current')).toBe(foreignBranch);
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
  });

  it.each(['wt/shared-inflight', 'wt/reuse-other-branch'])('does not let reuse (%s) return a same-target ordinary add before it settles', async reuseBranch => {
    const { repo } = makeUpstreamAndClone();
    const target = join(tempRoot, 'shared-inflight');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    const hookStarted = join(tempRoot, 'ordinary-hook-started');
    const releaseHook = join(tempRoot, 'release-ordinary-hook');
    writeFileSync(hook, [
      '#!/bin/sh',
      `touch "${hookStarted}"`,
      `while [ ! -e "${releaseHook}" ]; do sleep 0.02; done`,
      'exit 7',
    ].join('\n') + '\n', { mode: 0o755 });

    const ordinary = createRepoWorktree(repo, { branch: 'wt/shared-inflight', worktreePath: target });
    let ordinarySettled = false;
    void ordinary.then(
      () => { ordinarySettled = true; },
      () => { ordinarySettled = true; },
    );
    try {
      await vi.waitFor(() => expect(existsSync(hookStarted)).toBe(true), { timeout: 5_000, interval: 20 });
    } catch (error) {
      writeFileSync(releaseHook, 'release');
      await ordinary.catch(() => {});
      throw error;
    }

    const reuse = createRepoWorktree(repo, {
      branch: reuseBranch, worktreePath: target, reuseExisting: true,
    });
    let reuseSettled = false;
    void reuse.then(
      () => { reuseSettled = true; },
      () => { reuseSettled = true; },
    );
    await new Promise(resolve => setTimeout(resolve, 100));
    const reuseReturnedBeforeOrdinarySettled = reuseSettled && !ordinarySettled;

    // The retry after the ordinary failure gets a clean, successful checkout.
    rmSync(hook);
    writeFileSync(releaseHook, 'release');
    const [ordinaryResult, reuseResult] = await Promise.allSettled([ordinary, reuse]);

    expect(reuseReturnedBeforeOrdinarySettled).toBe(false);
    expect(ordinaryResult.status).toBe('rejected');
    expect(reuseResult.status).toBe(reuseBranch === 'wt/shared-inflight' ? 'fulfilled' : 'rejected');
    expect(existsSync(join(target, '.git'))).toBe(true);
    // A different branch must refuse the retained target, never replace it.
    expect(git(target, 'branch', '--show-current')).toBe('wt/shared-inflight');
  }, 10_000);

  it('does not adopt a branch update landing between branch creation and its OID record', async () => {
    const { repo } = makeUpstreamAndClone();
    const userCommit = git(repo, 'commit-tree', '-m', 'user update during reservation', 'HEAD^{tree}', '-p', 'HEAD');
    useGitShim({
      WT_TEST_MOVE_BRANCH_AFTER_CREATE: 'wt/oid-race',
      WT_TEST_BRANCH_AT: userCommit,
      WT_TEST_FAIL_ADD_TARGET: join(tempRoot, 'repo-wt-oid-race'),
    });

    await expect(createRepoWorktree(repo, { slug: 'oid-race' })).rejects.toThrow();

    expect(git(repo, 'rev-parse', 'refs/heads/wt/oid-race')).toBe(userCommit);
  });

  it('serializes a failed branch cleanup with a later explicit-branch reservation', async () => {
    const { repo } = makeUpstreamAndClone();
    const firstTarget = join(tempRoot, 'first-cleanup');
    const secondTarget = join(tempRoot, 'second-reservation');
    const firstAddReady = join(tempRoot, 'first-add-ready');
    const firstAddGo = join(tempRoot, 'first-add-go');
    const secondAddReady = join(tempRoot, 'second-add-ready');
    useGitShim({
      WT_TEST_CLEANUP_BRANCH: 'wt/shared-cleanup',
      WT_TEST_CLEANUP_READY: join(tempRoot, 'cleanup-ready'),
      WT_TEST_CLEANUP_DONE: join(tempRoot, 'cleanup-done'),
      WT_TEST_FIRST_TARGET: firstTarget,
      WT_TEST_FIRST_ADD_READY: firstAddReady,
      WT_TEST_FIRST_ADD_GO: firstAddGo,
      WT_TEST_FAIL_ADD_TARGET: firstTarget,
      WT_TEST_SECOND_TARGET: secondTarget,
      WT_TEST_SECOND_ADD_READY: secondAddReady,
    });

    const first = createRepoWorktree(repo, { branch: 'wt/shared-cleanup', worktreePath: firstTarget });
    try {
      await vi.waitFor(() => expect(existsSync(firstAddReady)).toBe(true), { timeout: 5_000, interval: 20 });
    } catch (error) {
      writeFileSync(firstAddGo, 'release');
      await first.catch(() => {});
      throw error;
    }
    const second = createRepoWorktree(repo, { branch: 'wt/shared-cleanup', worktreePath: secondTarget });
    // Without the branch lock, B reaches its add while A is still unregistered.
    // With it, B cannot pass planning until A's failure cleanup has settled.
    for (let i = 0; i < 50 && !existsSync(secondAddReady); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    writeFileSync(firstAddGo, 'release');
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(firstResult.status).toBe('rejected');
    expect(secondResult.status).toBe('fulfilled');
    expect(git(secondTarget, 'branch', '--show-current')).toBe('wt/shared-cleanup');
  }, 10_000);

  it('does not let a future wall-clock fetch stamp skip a strict fetch', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    await createRepoWorktree(repo, { slug: 'before-rollback' });
    const stamps = readdirSync(join(repo, '.git')).filter(name => name.startsWith('botmux-worktree-fetch-'));
    expect(stamps).toHaveLength(1);
    // This is the persisted state left by a successful fetch before the host
    // clock is corrected backwards; no runner clock or timers are mocked.
    writeFileSync(join(repo, '.git', stamps[0]!), String(Date.now() + 120_000));
    git(upstream, 'commit', '--allow-empty', '-m', 'advance after clock rollback');
    const upstreamHead = git(upstream, 'rev-parse', 'HEAD');

    const created = await createRepoWorktree(repo, { slug: 'after-rollback', strictFetch: true });

    expect(git(created.path, 'rev-parse', 'HEAD')).toBe(upstreamHead);
  });

  it('runs independent reuseExisting checkouts concurrently instead of holding the repo lock', async () => {
    const { repo } = makeUpstreamAndClone();
    const barrier = join(tempRoot, 'reuse-barrier');
    const serialized = join(tempRoot, 'reuse-serialized');
    mkdirSync(barrier);
    vi.stubEnv('WT_TEST_REUSE_SERIALIZED', serialized);
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), [
      '#!/bin/sh',
      `touch "${barrier}/$$"`,
      'i=0',
      `while [ "$(ls "${barrier}" | wc -l)" -lt 6 ]; do`,
      '  i=$((i+1)); if [ "$i" -gt 50 ]; then touch "$WT_TEST_REUSE_SERIALIZED"; break; fi',
      '  sleep 0.1',
      'done',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });

    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => createRepoWorktree(repo, {
      branch: `wt/reuse-parallel-${i}`,
      worktreePath: join(tempRoot, `reuse-parallel-${i}`),
      reuseExisting: true,
    })));

    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    expect(existsSync(serialized)).toBe(false);
  }, 40_000);

  it('never issues a path-based remove for a failed registered checkout', async () => {
    const { repo } = makeUpstreamAndClone();
    failCheckout(repo);
    const target = join(tempRoot, 'repo-wt-registered-failure');
    const removeLog = join(tempRoot, 'production-remove.log');
    useGitShim({ WT_TEST_REMOVE_LOG: removeLog });

    await expect(createRepoWorktree(repo, { slug: 'registered-failure' })).rejects.toThrow();

    expect(existsSync(removeLog)).toBe(false);
    expect(registeredWorktrees(repo)).toContain(realpathSync(target));
    expect(git(target, 'branch', '--show-current')).toBe('wt/registered-failure');
    expect(existsSync(target)).toBe(true);
  });

  it('coordinates different branches that collide on an implicit target', async () => {
    const { repo } = makeUpstreamAndClone();
    const target = join(tempRoot, 'repo-wt-collide');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    const started = join(tempRoot, 'implicit-hook-started');
    const release = join(tempRoot, 'release-implicit-hook');
    writeFileSync(hook, `#!/bin/sh\ntouch "${started}"\nwhile [ ! -e "${release}" ]; do sleep 0.02; done\nexit 7\n`, { mode: 0o755 });

    const first = createRepoWorktree(repo, { branch: 'wt/collide' });
    let firstSettled = false;
    void first.then(() => { firstSettled = true; }, () => { firstSettled = true; });
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5_000, interval: 20 });
    } catch (error) {
      writeFileSync(release, 'release');
      await first.catch(() => {});
      throw error;
    }
    const second = createRepoWorktree(repo, { branch: 'wt-collide', reuseExisting: true });
    let secondSettled = false;
    void second.then(() => { secondSettled = true; }, () => { secondSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    const secondReturnedEarly = secondSettled && !firstSettled;

    rmSync(hook);
    writeFileSync(release, 'release');
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(secondReturnedEarly).toBe(false);
    expect(firstResult.status).toBe('rejected');
    // The first registered checkout is retained; a different branch rejects
    // its target after waiting rather than deleting it and taking over.
    expect(secondResult.status).toBe('rejected');
    expect(git(target, 'branch', '--show-current')).toBe('wt/collide');
  }, 10_000);

  it('removes tracking configuration with a failed new branch and can recreate it cleanly', async () => {
    const { upstream, repo } = makeUpstreamAndClone();
    git(upstream, 'switch', '-c', 'feature-config');
    git(upstream, 'commit', '--allow-empty', '-m', 'remote feature');
    git(upstream, 'switch', 'master');
    const target = join(tempRoot, 'repo-feature-config');
    useGitShim({ WT_TEST_FAIL_ADD_TARGET: target });

    await expect(createRepoWorktree(repo, { branch: 'feature-config' })).rejects.toThrow();

    expect(git(repo, 'branch', '--list', 'feature-config')).toBe('');
    expect(() => git(repo, 'config', '--get-regexp', '^branch\\.feature-config\\.')).toThrow();

    vi.stubEnv('WT_TEST_FAIL_ADD_TARGET', '');
    const retry = await createRepoWorktree(repo, { branch: 'feature-config' });
    expect(git(retry.path, 'branch', '--show-current')).toBe('feature-config');
    expect(git(retry.path, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')).toBe('origin/feature-config');
  });
});
