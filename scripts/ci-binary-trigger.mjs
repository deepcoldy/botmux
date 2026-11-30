#!/usr/bin/env node
/**
 * Decide whether the heavy standalone-binary CI jobs (`bun-binary`,
 * `bun-binary-musl`, `bun-binary-darwin`) must run for the current event.
 *
 * Policy:
 *   • Non-PR events (`push` to master, manual dispatch, unknown): ALWAYS `true`,
 *     so every master merge runs full glibc 2.28 / Alpine musl / macOS darwin
 *     compilation, signing, and smoke verification with zero gate weakening.
 *   • `pull_request`: inspect the PR's changed file paths and return `true`
 *     only when a path touches packaging, native addons, embedded assets,
 *     standalone binary entrypoints, supervisor/reaper/self-spawn layers, or
 *     CI/release build configuration. Routine business PRs skip the 3 heavy
 *     runners (especially the scarce macos-15 pool and Docker builds).
 *   • Fail-closed: any git error, shallow-history gap, or missing diff context
 *     returns `true` so a broken checkout never silently skips binary gates.
 *
 * Output:
 *   When `GITHUB_OUTPUT` is set, appends `run_binaries=true|false`.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const BINARY_TRIGGER_RULES = Object.freeze([
  Object.freeze({
    id: 'dependencies-and-build-config',
    description: 'Dependencies, lockfile (canvas skia tarball pins), and TS build config',
    exact: Object.freeze(['package.json', 'bun.lock', 'tsconfig.json']),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([]),
  }),
  Object.freeze({
    id: 'ci-and-release-workflows',
    description: 'CI/Release workflows, Bun setup action, and macOS signing/packaging assets',
    exact: Object.freeze([
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
    ]),
    prefixes: Object.freeze([
      '.github/actions/setup-bun/',
      'build/',
    ]),
    patterns: Object.freeze([]),
  }),
  Object.freeze({
    id: 'packaging-and-smoke-scripts',
    description: 'Binary build, native/asset embedding, codesign, smoke, and CI retry scripts',
    exact: Object.freeze([
      'scripts/bun-native-embed-plugin.mjs',
      'scripts/resolve-canvas-native.mjs',
      'scripts/audit-embedded-assets.mjs',
      'scripts/check-bun-version.mjs',
      'scripts/ci-net-retry.mjs',
      'scripts/ci-binary-trigger.mjs',
      'scripts/sign-macos-cli-binaries.sh',
      'scripts/botmux-launcher.sh',
      'scripts/postinstall-bin.mjs',
      'scripts/install-path-entry.mjs',
      'scripts/inject-optional-binaries.mjs',
      'scripts/verify-binary.mjs',
      'scripts/tsc.mjs',
      'scripts/clean-dist.mjs',
      'scripts/zcode-provider-helper.mjs',
    ]),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([
      /^scripts\/build-.*\.(?:mjs|sh)$/,
      /^scripts\/smoke-.*\.(?:mjs|sh|ts)$/,
      /^scripts\/generate-.*\.mjs$/,
    ]),
  }),
  Object.freeze({
    id: 'standalone-entrypoints',
    description: 'Compiled single-file binary entrypoint, worker IPC preload, and fleet entry modules',
    exact: Object.freeze([
      'src/standalone-entry.ts',
      'src/worker-ipc-preload.ts',
      'src/index-core-only.ts',
      'src/index-daemon.ts',
      'src/index-dashboard.ts',
      'src/index-supervisor.ts',
      'src/index-plugin-supervisor.ts',
      'src/index-topic-indexer.ts',
      'src/index-topic-search-query.ts',
      'src/services/statusline-command.ts',
    ]),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([]),
  }),
  Object.freeze({
    id: 'standalone-runtime-and-musl',
    description: 'Self-spawn, fleet/plugin supervisors, BusyBox musl reaper, wrapper self-destruct guard',
    exact: Object.freeze([
      'src/core/self-spawn.ts',
      'src/core/fleet-supervisor.ts',
      'src/core/fleet-runtime.ts',
      'src/core/fleet-process-identity.ts',
      'src/core/fleet-scope.ts',
      'src/core/legacy-pm2-reaper.ts',
      'src/core/botmux-wrapper.ts',
      'src/core/binary-install-shape.ts',
      'src/core/plugins/install.ts',
      'src/core/plugins/paths.ts',
      'src/core/plugins/service-manager.ts',
      'src/core/plugins/supervisor-client.ts',
      'src/core/plugins/supervisor-store.ts',
      'src/core/plugins/prerequisites.ts',
    ]),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([]),
  }),
  Object.freeze({
    id: 'native-loaders-and-embedded-assets',
    description: 'node-pty / @napi-rs/canvas / darwin FFI / sqlite / qrcode vendor loaders, baked metadata, and embedded assets',
    exact: Object.freeze([
      'src/utils/pty.ts',
      'src/adapters/backend/pty-backend.ts',
      'src/cli/pty-smoke.ts',
      'src/cli/screenshot-smoke.ts',
      'src/utils/screenshot-renderer.ts',
      'src/utils/darwin-libproc.ts',
      'src/services/group-name-avatar.ts',
      'src/services/sqlite-compat.ts',
      'src/services/topic-search/readonly-sqlite.ts',
      'src/services/feedback-snapshot.ts',
      'src/dashboard/bot-onboarding.ts',
      'src/types/node-pty-utils.d.ts',
      'src/types/qrcode-terminal-vendor.d.ts',
      'src/utils/install-info.ts',
      'src/utils/runtime-build-id.ts',
      'src/dashboard/web/favicon.png',
      'src/setup/app-icon-data.ts',
      'src/setup/lark-scopes.json',
      'src/utils/lark-scope-catalog.ts',
      'src/core/bytedcli-operation-catalog.json',
      'src/core/bytedcli-operation-catalog.ts',
      'src/services/work-calendars/cn.json',
      'src/services/work-calendars/catalog.ts',
      'src/adapters/cli/pi-initial-prompt-extension.mjs',
      'src/adapters/cli/pi-initial-prompt-extension-data.ts',
      'src/adapters/cli/pi-turn-boundary-extension.mjs',
      'src/adapters/cli/pi-turn-boundary-extension-data.ts',
      'src/services/zcode-provider-helper-data.ts',
    ]),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([
      /\.node$/i,
    ]),
  }),
]);

export const BINARY_TRIGGER_EXACT_PATHS = Object.freeze(
  BINARY_TRIGGER_RULES.flatMap((rule) => rule.exact),
);

/** Normalize a repo-relative path to POSIX form without leading `./`. */
export function normalizeRepoPath(rawPath) {
  return String(rawPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Return the matching rule id if `filePath` must trigger binary jobs, else null. */
export function matchBinaryTriggerPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return null;
  for (const rule of BINARY_TRIGGER_RULES) {
    if (rule.exact.includes(normalized)) return rule.id;
    if (rule.prefixes.some((prefix) => normalized.startsWith(prefix))) return rule.id;
    if (rule.patterns.some((pattern) => pattern.test(normalized))) return rule.id;
  }
  return null;
}

/** Classify a list of changed repo-relative paths. */
export function classifyChangedFiles(files) {
  const unique = [...new Set(files.map(normalizeRepoPath).filter(Boolean))].sort();
  const matched = [];
  for (const file of unique) {
    const rule = matchBinaryTriggerPath(file);
    if (rule) matched.push({ file, rule });
  }
  return {
    runBinaries: matched.length > 0,
    changedCount: unique.length,
    matched,
  };
}

const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;

function isValidSha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value.trim());
}

function isSafeGitRefSegment(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0
    && !trimmed.startsWith('-')
    && !/[\0\r\n\s~^:?*[\]\\]/.test(trimmed)
    && !trimmed.includes('..')
    && !trimmed.includes('@{');
}

function defaultRunGit(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error && error.stderr
      ? String(error.stderr).trim()
      : '';
    const message = stderr || (error instanceof Error ? error.message : String(error));
    return { ok: false, stdout: '', error: message };
  }
}

function parseNullSeparatedPaths(stdout) {
  return String(stdout ?? '').split('\0').filter((entry) => entry.length > 0);
}

/**
 * Resolve the list of repo-relative paths changed by a pull request.
 *
 * Strategy order:
 *   1. GitHub Actions synthetic PR merge commit (`refs/pull/<N>/merge`):
 *      requires only `fetch-depth: 2` (downloads 3 commits instead of full
 *      560+ MiB history). Verified strictly via `HEAD != headSha`,
 *      `HEAD^2 == headSha`, and no third parent. `git diff HEAD^1 HEAD` yields
 *      the exact PR diff even when master advanced since branch creation.
 *   2. `origin/<baseRef>...HEAD` when the remote base ref and merge-base exist.
 *   3. `<baseSha>...HEAD` when the base commit and merge-base exist locally.
 *
 * Uses `--no-renames` so renaming a guarded file emits both old and new paths,
 * and `-z` so non-ASCII / spaced paths are never C-quoted.
 */
export function resolvePullRequestChangedFiles({
  cwd = process.cwd(),
  baseRef = '',
  baseSha = '',
  headSha = '',
  runGit = defaultRunGit,
} = {}) {
  const attempts = [];
  const revParse = (spec) => {
    const res = runGit(['rev-parse', '--verify', '--quiet', spec], cwd);
    return res.ok ? res.stdout.trim() : null;
  };

  // Strategy 1: verified synthetic PR merge commit (`fetch-depth: 2`).
  if (isValidSha(headSha)) {
    const normalizedHeadSha = headSha.trim().toLowerCase();
    const head = revParse('HEAD^{commit}');
    const parent1 = revParse('HEAD^1^{commit}');
    const parent2 = revParse('HEAD^2^{commit}');
    const parent3 = revParse('HEAD^3^{commit}');
    if (
      head && parent1 && parent2 && !parent3
      && head.toLowerCase() !== normalizedHeadSha
      && parent2.toLowerCase() === normalizedHeadSha
    ) {
      const diff = runGit(['-c', 'diff.relative=false', 'diff', '--name-only', '--no-renames', '-z', parent1, head, '--'], cwd);
      if (diff.ok) {
        return {
          ok: true,
          strategy: 'pr-merge-commit',
          files: parseNullSeparatedPaths(diff.stdout),
        };
      }
      attempts.push(`pr-merge-commit diff failed: ${diff.error}`);
    } else {
      attempts.push('pr-merge-commit unavailable (HEAD is not a verified 2-parent merge of PR head)');
    }
  } else {
    attempts.push('pr-merge-commit skipped (PR_HEAD_SHA missing or invalid)');
  }

  // Strategy 2: `origin/<baseRef>...HEAD` (requires merge-base in local history).
  if (isSafeGitRefSegment(baseRef)) {
    const originRef = `origin/${baseRef.trim()}`;
    const resolvedBase = revParse(`${originRef}^{commit}`);
    if (resolvedBase) {
      const mb = runGit(['merge-base', originRef, 'HEAD'], cwd);
      if (mb.ok && mb.stdout.trim()) {
        const diff = runGit(['-c', 'diff.relative=false', 'diff', '--name-only', '--no-renames', '-z', `${originRef}...HEAD`, '--'], cwd);
        if (diff.ok) {
          return {
            ok: true,
            strategy: 'origin-base-ref',
            files: parseNullSeparatedPaths(diff.stdout),
          };
        }
        attempts.push(`origin-base-ref diff failed: ${diff.error}`);
      } else {
        attempts.push(`origin-base-ref merge-base unavailable (${mb.error ?? 'shallow history'})`);
      }
    } else {
      attempts.push(`origin-base-ref ${originRef} not fetched`);
    }
  } else {
    attempts.push('origin-base-ref skipped (PR_BASE_REF missing or invalid)');
  }

  // Strategy 3: `<baseSha>...HEAD` (requires merge-base in local history).
  if (isValidSha(baseSha)) {
    const normalizedBaseSha = baseSha.trim();
    const resolvedBase = revParse(`${normalizedBaseSha}^{commit}`);
    if (resolvedBase) {
      const mb = runGit(['merge-base', normalizedBaseSha, 'HEAD'], cwd);
      if (mb.ok && mb.stdout.trim()) {
        const diff = runGit(['-c', 'diff.relative=false', 'diff', '--name-only', '--no-renames', '-z', `${normalizedBaseSha}...HEAD`, '--'], cwd);
        if (diff.ok) {
          return {
            ok: true,
            strategy: 'base-sha',
            files: parseNullSeparatedPaths(diff.stdout),
          };
        }
        attempts.push(`base-sha diff failed: ${diff.error}`);
      } else {
        attempts.push(`base-sha merge-base unavailable (${mb.error ?? 'shallow history'})`);
      }
    } else {
      attempts.push('base-sha commit not present locally');
    }
  } else {
    attempts.push('base-sha skipped (PR_BASE_SHA missing or invalid)');
  }

  return {
    ok: false,
    error: attempts.join('; '),
  };
}

/** Top-level gate decision: non-PR always runs; PR filters paths and fails closed on diff errors. */
export function decideBinaryRun({
  eventName = '',
  cwd = process.cwd(),
  baseRef = '',
  baseSha = '',
  headSha = '',
  runGit = defaultRunGit,
} = {}) {
  const normalizedEvent = String(eventName ?? '').trim();
  if (normalizedEvent !== 'pull_request') {
    return {
      runBinaries: true,
      failClosed: false,
      strategy: 'non-pr-event',
      reason: `event "${normalizedEvent || 'unknown'}" always runs all binary jobs`,
      changedCount: 0,
      matched: [],
    };
  }

  const resolved = resolvePullRequestChangedFiles({ cwd, baseRef, baseSha, headSha, runGit });
  if (!resolved.ok) {
    return {
      runBinaries: true,
      failClosed: true,
      strategy: 'fail-closed',
      reason: `unable to compute PR diff (${resolved.error}); failing closed to run all binary jobs`,
      changedCount: 0,
      matched: [],
    };
  }

  const classified = classifyChangedFiles(resolved.files);
  return {
    runBinaries: classified.runBinaries,
    failClosed: false,
    strategy: resolved.strategy,
    reason: classified.runBinaries
      ? `${classified.matched.length} of ${classified.changedCount} changed file(s) matched binary trigger rules`
      : `0 of ${classified.changedCount} changed file(s) touched binary packaging/native/embedded paths`,
    changedCount: classified.changedCount,
    matched: classified.matched,
  };
}

function main(env = process.env) {
  const decision = decideBinaryRun({
    eventName: env.GITHUB_EVENT_NAME || '',
    cwd: process.cwd(),
    baseRef: env.PR_BASE_REF || env.GITHUB_BASE_REF || '',
    baseSha: env.PR_BASE_SHA || '',
    headSha: env.PR_HEAD_SHA || '',
  });

  const value = decision.runBinaries ? 'true' : 'false';
  console.log(`[binary-gate] run_binaries=${value} (strategy=${decision.strategy}): ${decision.reason}`);
  if (decision.failClosed) {
    console.log(`::warning::binary-gate failed closed and enabled all binary jobs: ${decision.reason}`);
  }
  if (decision.matched.length > 0) {
    console.log('[binary-gate] matched files:');
    for (const entry of decision.matched) {
      console.log(`  - ${entry.file} [${entry.rule}]`);
    }
  }

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `run_binaries=${value}\n`, 'utf8');
  }
}

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  main();
}
