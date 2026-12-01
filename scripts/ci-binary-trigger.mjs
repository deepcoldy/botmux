#!/usr/bin/env node
/**
 * Classify changed paths for CI gates:
 *   1. `run_binaries=true|false`: whether the heavy standalone-binary CI jobs
 *      (`bun-binary`, `bun-binary-musl`, `bun-binary-darwin`) must run.
 *   2. `docs_only=true|false`: whether a pull request touches ONLY pure
 *      documentation/static media assets and may use the docs-only fast-path.
 *   3. `bun_mode=full|targeted|skip`: how `bun-test-shards` and `bun-test` run.
 *      - `full`: all 2 Bun shards + full timing artifact verification. ALWAYS
 *        used on `push` to master, diff errors, binary-triggering PRs, and PRs
 *        touching Bun runtime/sandbox/test-runner sensitive paths.
 *      - `targeted`: routine code PRs where Vitest still runs 100% of the unit
 *        suite (`test (1..3/3)`). `bun-test (1/2)` runs `test:bun:self-check`
 *        plus every PR-changed unit test file and the Bun runtime canary suite
 *        (`BUN_RUNTIME_CANARY_TESTS`); `bun-test (2/2)` exits immediately.
 *      - `skip`: pure docs PRs (`docs_only=true`), where doc consistency tests
 *        run in `test (1/3)`.
 *
 * Output:
 *   When `GITHUB_OUTPUT` is set, appends:
 *     run_binaries=true|false
 *     docs_only=true|false
 *     bun_mode=full|targeted|skip
 *   When `BUN_TARGET_FILES_OUT` is set and `bun_mode=targeted`, writes one
 *   repo-relative test path per line to that file for `run-bun-tests.mjs --files-from`.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BINARY_TRIGGER_RULES = Object.freeze([
  Object.freeze({
    id: 'dependencies-and-build-config',
    description: 'Dependencies, lockfile (canvas skia tarball pins), and TS build config',
    exact: Object.freeze(['package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json']),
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

/**
 * Unit tests that read real repository documentation files (`README*.md`,
 * `docs-site/docs/{en,zh}/slash-commands.md`). Even on a docs-only PR,
 * `test (1/3)` still executes all of these (and `build` still executes
 * `scripts/audit-public-domains.mjs`) so doc regressions never slip through.
 */
export const DOCS_CONSISTENCY_TESTS = Object.freeze([
  'test/slash-commands-doc-sync.test.ts',
  'test/update-badges.test.ts',
]);

/**
 * Paths that directly affect Bun runtime semantics, Bun test execution, or
 * sandbox/filesystem/fetch primitives where Node (Vitest) and Bun diverge.
 * Changing any of these (or any BINARY_TRIGGER_RULES path) forces `bun_mode=full`
 * so both full Bun shards execute on the PR.
 */
export const BUN_FULL_TRIGGER_RULES = Object.freeze([
  Object.freeze({
    id: 'bun-runner-and-shards',
    description: 'Bun test runner, shim, sharding, process reaper, and CI bwrap setup',
    exact: Object.freeze([
      'scripts/run-bun-tests.mjs',
      'scripts/bun-test-shards.mjs',
      'scripts/bun-test-batch.mjs',
      'scripts/merge-bun-test-timings.mjs',
      'scripts/duration-shards.mjs',
      'scripts/test-concurrency.mjs',
      'scripts/test-process-reaper.mjs',
      'scripts/ci-enable-bwrap.sh',
      'test/bun-test-shim.ts',
      'test/bun-shard-timings.json',
    ]),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([
      /^test\/bun-.*\.(?:test|spec)\.ts$/,
    ]),
  }),
  Object.freeze({
    id: 'bun-runtime-divergence-surfaces',
    description: 'Sandbox/bwrap, atomic-write, child-env, open-files, and Lark fetch layers sensitive to Bun semantics',
    exact: Object.freeze([
      'src/adapters/backend/sandbox.ts',
      'src/core/linux-isolation.ts',
      'src/core/system-bwrap.ts',
      'src/sandbox-network-runner.ts',
      'src/utils/atomic-write.ts',
      'src/utils/child-env.ts',
      'src/utils/process-open-files.ts',
      'src/im/lark/client.ts',
    ]),
    prefixes: Object.freeze([
      'src/core/sandbox-',
    ]),
    patterns: Object.freeze([]),
  }),
]);

/**
 * Fast (~5s total), high-signal Bun runtime canary tests that always run even
 * when `bun_mode=targeted` (combined with every PR-changed unit test file).
 * Covers Bun's test shim parity, SQLite bindings, bwrap/sandbox compiled-form
 * shim, atomic-write, child-env isolation, and Bun fetch taxonomy.
 */
export const BUN_RUNTIME_CANARY_TESTS = Object.freeze([
  'test/atomic-write.test.ts',
  'test/bun-ci-shards.test.ts',
  'test/bun-shim-parity.test.ts',
  'test/check-bun-version.test.ts',
  'test/child-env.test.ts',
  'test/grant-state-sqlite.test.ts',
  'test/loopback-fetch.test.ts',
  'test/sandbox-shim-compiled-form.test.ts',
  'test/session-observe-fetch.test.ts',
  'test/session-store-sqlite-bun-import.test.ts',
  'test/sqlite-compat-warning.test.ts',
]);

const DOCS_ONLY_PATTERNS = Object.freeze([
  // Top-level repository documentation files
  /^README(?:\.[A-Za-z0-9_-]+)?\.md$/i,
  /^CHANGELOG(?:\.[A-Za-z0-9_-]+)?\.md$/i,
  /^CONTRIBUTING(?:\.[A-Za-z0-9_-]+)?\.md$/i,
  /^SECURITY(?:\.[A-Za-z0-9_-]+)?\.md$/i,
  /^LICENSE(?:-[A-Za-z0-9_]+)?(?:\.(?:md|txt))?$/i,
  /^(?:CLAUDE|AGENTS|CONTEXT)\.md$/,
  /^cover\.svg$/i,
  // Pure Markdown/text notes and static media under docs/ (excludes .py/.json/.html/etc.)
  /^docs\/.+\.(?:md|mdx|txt|png|jpe?g|gif|webp|svg|ico|mp4|webm|avif)$/i,
  // Pure Markdown/MDX docs and static media under docs-site/ (excludes rspress.config.ts, package.json, lockfile, deploy.sh, scripts/**, index.html)
  /^docs-site\/.+\.(?:md|mdx)$/i,
  /^docs-site\/(?:docs|static)\/.+\.(?:png|jpe?g|gif|webp|svg|ico|mp4|webm|avif)$/i,
  // Root promo GIFs/images
  /^gif\/.+\.(?:png|jpe?g|gif|webp|svg|mp4|webm|avif)$/i,
]);

const DOCS_FORBIDDEN_EXTENSION = /\.(?:[cm]?[jt]sx?|json|ya?ml|lock|sh|py|html?|css|toml|node|env|example)$/i;

/** Normalize a repo-relative path to POSIX form without leading `./`. */
function normalizeRepoPath(rawPath) {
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

/** Strict allowlist predicate for pure documentation / static doc media files. */
export function isDocsOnlyPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return false;
  }
  if (DOCS_FORBIDDEN_EXTENSION.test(normalized)) {
    return false;
  }
  return DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** Classify a list of changed repo-relative paths for binary trigger rules. */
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

/** Return the matching rule id if `filePath` must trigger full Bun shards, else null. */
export function matchBunFullTriggerPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return null;
  const binaryRule = matchBinaryTriggerPath(normalized);
  if (binaryRule) return `binary:${binaryRule}`;
  for (const rule of BUN_FULL_TRIGGER_RULES) {
    if (rule.exact.includes(normalized)) return rule.id;
    if (rule.prefixes.some((prefix) => normalized.startsWith(prefix))) return rule.id;
    if (rule.patterns.some((pattern) => pattern.test(normalized))) return rule.id;
  }
  return null;
}

/** True when `filePath` is a unit test file eligible for `run-bun-tests.mjs`. */
export function isUnitTestFilePath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized.startsWith('test/')) return false;
  if (normalized.startsWith('test/e2e-browser/')) return false;
  if (normalized.endsWith('.e2e.ts')) return false;
  return /\.(?:test|spec)\.ts$/.test(normalized);
}

/** Classify Bun execution mode and target file list for a pull request diff. */
export function classifyBunTestMode(files, { docsOnly = false } = {}) {
  const unique = [...new Set(files.map(normalizeRepoPath).filter(Boolean))].sort();
  if (docsOnly) {
    return {
      bunMode: 'skip',
      bunFullMatched: [],
      bunTargetFiles: [],
      changedUnitTests: [],
    };
  }
  const bunFullMatched = [];
  const changedUnitTests = [];
  for (const file of unique) {
    const rule = matchBunFullTriggerPath(file);
    if (rule) bunFullMatched.push({ file, rule });
    if (isUnitTestFilePath(file)) changedUnitTests.push(file);
  }
  if (unique.length === 0 || bunFullMatched.length > 0) {
    return {
      bunMode: 'full',
      bunFullMatched,
      bunTargetFiles: [],
      changedUnitTests,
    };
  }
  const bunTargetFiles = [...new Set([...BUN_RUNTIME_CANARY_TESTS, ...changedUnitTests])].sort();
  return {
    bunMode: 'targeted',
    bunFullMatched: [],
    bunTargetFiles,
    changedUnitTests,
  };
}

/** Classify whether a non-empty list of changed paths touches ONLY pure docs. */
export function classifyDocsOnlyFiles(files) {
  const unique = [...new Set(files.map(normalizeRepoPath).filter(Boolean))].sort();
  const nonDocFiles = unique.filter((file) => !isDocsOnlyPath(file));
  return {
    docsOnly: unique.length > 0 && nonDocFiles.length === 0,
    changedCount: unique.length,
    nonDocFiles,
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

/**
 * Unified top-level CI gate decision: resolves PR diff at most once and computes
 * `runBinaries`, `docsOnly`, and `bunMode`. Non-PR events and diff errors always
 * fall back to full CI (`runBinaries: true, docsOnly: false, bunMode: 'full'`).
 */
export function decideCiGates({
  eventName = '',
  cwd = process.cwd(),
  baseRef = '',
  baseSha = '',
  headSha = '',
  runGit = defaultRunGit,
} = {}) {
  const normalizedEvent = String(eventName ?? '').trim();
  if (normalizedEvent !== 'pull_request') {
    const label = normalizedEvent || 'unknown';
    return {
      runBinaries: true,
      docsOnly: false,
      bunMode: 'full',
      failClosed: false,
      strategy: 'non-pr-event',
      reason: `event "${label}" always runs full CI and all binary jobs`,
      docsReason: `event "${label}" always runs full suite`,
      bunReason: `event "${label}" always runs full Bun shards`,
      changedCount: 0,
      matched: [],
      nonDocFiles: [],
      bunFullMatched: [],
      bunTargetFiles: [],
      changedUnitTests: [],
    };
  }

  const resolved = resolvePullRequestChangedFiles({ cwd, baseRef, baseSha, headSha, runGit });
  if (!resolved.ok) {
    return {
      runBinaries: true,
      docsOnly: false,
      bunMode: 'full',
      failClosed: true,
      strategy: 'fail-closed',
      reason: `unable to compute PR diff (${resolved.error}); failing safe to run full CI and all binary jobs`,
      docsReason: `unable to compute PR diff (${resolved.error}); failing open to full suite`,
      bunReason: `unable to compute PR diff (${resolved.error}); failing safe to full Bun shards`,
      changedCount: 0,
      matched: [],
      nonDocFiles: [],
      bunFullMatched: [],
      bunTargetFiles: [],
      changedUnitTests: [],
    };
  }

  const binary = classifyChangedFiles(resolved.files);
  const docs = classifyDocsOnlyFiles(resolved.files);
  const bun = classifyBunTestMode(resolved.files, { docsOnly: docs.docsOnly });
  const bunReason = bun.bunMode === 'skip'
    ? 'docs-only PR skips Bun shards (doc consistency tests run in test 1/3)'
    : bun.bunMode === 'full'
      ? bun.bunFullMatched.length > 0
        ? `${bun.bunFullMatched.length} of ${binary.changedCount} changed file(s) matched full-Bun trigger rules`
        : '0 changed files in diff; failing safe to full Bun shards'
      : `routine PR uses targeted Bun leg (${bun.changedUnitTests.length} changed unit test(s) + ${BUN_RUNTIME_CANARY_TESTS.length} runtime canaries = ${bun.bunTargetFiles.length} file(s); Vitest still runs 100% full suite)`;
  return {
    runBinaries: binary.runBinaries,
    docsOnly: docs.docsOnly,
    bunMode: bun.bunMode,
    failClosed: false,
    strategy: resolved.strategy,
    reason: binary.runBinaries
      ? `${binary.matched.length} of ${binary.changedCount} changed file(s) matched binary trigger rules`
      : `0 of ${binary.changedCount} changed file(s) touched binary packaging/native/embedded paths`,
    docsReason: docs.docsOnly
      ? `all ${docs.changedCount} changed file(s) matched strict docs-only allowlist`
      : docs.changedCount === 0
        ? '0 changed files in diff; failing open to full suite'
        : `${docs.nonDocFiles.length} of ${docs.changedCount} changed file(s) outside docs-only allowlist`,
    bunReason,
    changedCount: binary.changedCount,
    matched: binary.matched,
    nonDocFiles: docs.nonDocFiles,
    bunFullMatched: bun.bunFullMatched,
    bunTargetFiles: bun.bunTargetFiles,
    changedUnitTests: bun.changedUnitTests,
  };
}

function main(env = process.env) {
  const decision = decideCiGates({
    eventName: env.GITHUB_EVENT_NAME || '',
    cwd: process.cwd(),
    baseRef: env.PR_BASE_REF || env.GITHUB_BASE_REF || '',
    baseSha: env.PR_BASE_SHA || '',
    headSha: env.PR_HEAD_SHA || '',
  });

  const runBinaries = decision.runBinaries ? 'true' : 'false';
  const docsOnly = decision.docsOnly ? 'true' : 'false';
  const bunMode = decision.bunMode;
  console.log(`[ci-gate] run_binaries=${runBinaries} docs_only=${docsOnly} bun_mode=${bunMode} (strategy=${decision.strategy})`);
  console.log(`[ci-gate] binaries: ${decision.reason}`);
  console.log(`[ci-gate] docs: ${decision.docsReason}`);
  console.log(`[ci-gate] bun: ${decision.bunReason}`);
  if (decision.failClosed) {
    console.log(`::warning::ci-gate failed safe and enabled full CI + all binary jobs: ${decision.reason}`);
  }
  if (decision.matched.length > 0) {
    console.log('[ci-gate] binary-matched files:');
    for (const entry of decision.matched) {
      console.log(`  - ${entry.file} [${entry.rule}]`);
    }
  }
  if (decision.bunFullMatched.length > 0) {
    console.log('[ci-gate] full-bun-matched files:');
    for (const entry of decision.bunFullMatched) {
      console.log(`  - ${entry.file} [${entry.rule}]`);
    }
  }
  if (decision.docsOnly) {
    console.log(`[ci-gate] docs-only fast-path active; doc consistency tests: ${DOCS_CONSISTENCY_TESTS.join(', ')}`);
  }
  if (bunMode === 'targeted' && env.BUN_TARGET_FILES_OUT) {
    mkdirSync(dirname(env.BUN_TARGET_FILES_OUT), { recursive: true });
    writeFileSync(env.BUN_TARGET_FILES_OUT, `${decision.bunTargetFiles.join('\n')}\n`, 'utf8');
    console.log(`[ci-gate] wrote ${decision.bunTargetFiles.length} targeted Bun test path(s) to ${env.BUN_TARGET_FILES_OUT}`);
  }

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `run_binaries=${runBinaries}\ndocs_only=${docsOnly}\nbun_mode=${bunMode}\n`, 'utf8');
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
