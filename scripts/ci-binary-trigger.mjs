#!/usr/bin/env node
/**
 * Classify changed paths for CI gates:
 *   1. `run_binaries=true|false`: whether the heavy standalone-binary CI jobs
 *      (`bun-binary`, `bun-binary-musl`, `bun-binary-darwin`) must run.
 *   2. `docs_only=true|false`: whether a pull request touches ONLY pure
 *      documentation/static media assets and may use the docs-only fast-path.
 *
 * Policy:
 *   • Non-PR events (`push` to master, manual dispatch, unknown):
 *     ALWAYS `run_binaries=true` and `docs_only=false`, so every master merge
 *     runs the full build, full Vitest/Bun suites, and full glibc 2.28 / Alpine
 *     musl / macOS darwin binary verification with zero gate weakening.
 *   • `pull_request`:
 *     - `run_binaries`: `true` when any changed path touches packaging, native
 *       addons, embedded assets, standalone binary entrypoints, supervisor/
 *       reaper/self-spawn layers, or CI/release build configuration.
 *     - `docs_only`: `true` ONLY when there is at least one changed file AND
 *       every changed file matches the strict pure-documentation allowlist
 *       (never `.ts`/`.tsx`/`.js`/`.mjs`/`.cjs`/`.json`/`.yml`/`.yaml`/`.lock`/
 *       `src/**`/`test/**`/`scripts/**`/`packages/**`/`desktop/**`/
 *       `package.json`, etc.).
 *   • Fail-safe on diff errors: any git error, shallow-history gap, or missing
 *     diff context falls back to `run_binaries=true` and `docs_only=false` so a
 *     broken checkout never silently skips tests or binary gates.
 *
 * Output:
 *   When `GITHUB_OUTPUT` is set, appends:
 *     run_binaries=true|false
 *     docs_only=true|false
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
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
 * both `runBinaries` and `docsOnly`. Non-PR events and diff errors always fall
 * back to full CI (`runBinaries: true, docsOnly: false`).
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
      failClosed: false,
      strategy: 'non-pr-event',
      reason: `event "${label}" always runs full CI and all binary jobs`,
      docsReason: `event "${label}" always runs full suite`,
      changedCount: 0,
      matched: [],
      nonDocFiles: [],
    };
  }

  const resolved = resolvePullRequestChangedFiles({ cwd, baseRef, baseSha, headSha, runGit });
  if (!resolved.ok) {
    return {
      runBinaries: true,
      docsOnly: false,
      failClosed: true,
      strategy: 'fail-closed',
      reason: `unable to compute PR diff (${resolved.error}); failing safe to run full CI and all binary jobs`,
      docsReason: `unable to compute PR diff (${resolved.error}); failing open to full suite`,
      changedCount: 0,
      matched: [],
      nonDocFiles: [],
    };
  }

  const binary = classifyChangedFiles(resolved.files);
  const docs = classifyDocsOnlyFiles(resolved.files);
  return {
    runBinaries: binary.runBinaries,
    docsOnly: docs.docsOnly,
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
    changedCount: binary.changedCount,
    matched: binary.matched,
    nonDocFiles: docs.nonDocFiles,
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
  console.log(`[ci-gate] run_binaries=${runBinaries} docs_only=${docsOnly} (strategy=${decision.strategy})`);
  console.log(`[ci-gate] binaries: ${decision.reason}`);
  console.log(`[ci-gate] docs: ${decision.docsReason}`);
  if (decision.failClosed) {
    console.log(`::warning::ci-gate failed safe and enabled full CI + all binary jobs: ${decision.reason}`);
  }
  if (decision.matched.length > 0) {
    console.log('[ci-gate] binary-matched files:');
    for (const entry of decision.matched) {
      console.log(`  - ${entry.file} [${entry.rule}]`);
    }
  }
  if (decision.docsOnly) {
    console.log(`[ci-gate] docs-only fast-path active; doc consistency tests: ${DOCS_CONSISTENCY_TESTS.join(', ')}`);
  }

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `run_binaries=${runBinaries}\ndocs_only=${docsOnly}\n`, 'utf8');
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
