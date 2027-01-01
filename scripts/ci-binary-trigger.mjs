#!/usr/bin/env node
/**
 * Classify changed paths for CI gates (split-engine partition: Bun runs all
 * Bun-compatible unit tests; Vitest runs ONLY `test/vitest-only-allowlist.json`):
 *   1. `run_binaries=true|false`: whether the heavy standalone-binary CI jobs
 *      (`bun-binary`, `bun-binary-musl`, `bun-binary-darwin`) must run.
 *   2. `docs_only=true|false`: whether a pull request touches ONLY pure
 *      documentation/static media assets and may use the docs-only fast-path.
 *   3. `bun_mode=full|targeted|skip`: how `bun-test-shards` and `bun-test` run.
 *      - `full`: all 12 Bun shards covering 100% of non-allowlist unit tests +
 *        full timing artifact verification. ALWAYS used on `push` to master,
 *        diff errors, binary/Bun-triggering PRs, and ANY PR where Vitest falls
 *        back to `full` (because Vitest now runs allowlist-only, so Bun must
 *        cover the full non-allowlist suite with zero gap).
 *      - `targeted`: localized PRs eligible for reverse-dependency targeting.
 *        `bun-test (1/12)` runs `test:bun:self-check` plus every non-allowlist
 *        reverse-dependency affected test, non-allowlist PR-changed unit test,
 *        `VITEST_CORE_CANARY_TESTS`, and `BUN_RUNTIME_CANARY_TESTS` (including
 *        `test/vitest-only-allowlist.test.ts`); the remaining shards exit fast.
 *      - `skip`: pure docs PRs (`docs_only=true`), where doc consistency tests
 *        run in `test (1/2)`.
 *   4. `vitest_mode=full|targeted|targeted-empty|skip`: how `test (1/2)` runs.
 *      - `full`: runs the full checked-in `test/vitest-only-allowlist.json`
 *        slice (`BOTMUX_VITEST_ALLOWLIST_ONLY=1`). ALWAYS used on `push` to
 *        master, diff errors, missing outputs, core/infra/unknown-dir changes,
 *        large diffs (> `VITEST_MAX_TARGETED_CHANGED_FILES`), untrackable or
 *        deleted `src/` / allowlist files, unreadable allowlist, or high
 *        reverse-dependency fan-out (> `VITEST_MAX_TARGETED_TESTS`).
 *      - `targeted`: localized PRs whose reverse-dependency affected tests /
 *        PR-changed unit tests intersect `test/vitest-only-allowlist.json`.
 *        Vitest runs ONLY that allowlist subset while `bun-test` covers all
 *        remaining non-allowlist affected tests + canaries.
 *      - `targeted-empty`: localized PRs where 0 allowlist files are affected
 *        (100% of affected tests + canaries run in `bun-test`). Vitest skips
 *        install/build/tests and fast-passes in ~5s.
 *      - `skip`: pure docs PRs (`docs_only=true`), preserving the existing
 *        docs-only fast-path in `test (1/2)`.
 *   5. `vitest_partition=allowlist`: marker proving the base classifier uses
 *      split-engine partitioning (so an older base classifier without this
 *      marker automatically fails safe to full Bun + full Vitest allowlist).
 *
 * Output:
 *   When `GITHUB_OUTPUT` is set, appends:
 *     run_binaries=true|false
 *     docs_only=true|false
 *     bun_mode=full|targeted|skip
 *     vitest_mode=full|targeted|targeted-empty|skip
 *     vitest_partition=allowlist
 *   When `BUN_TARGET_FILES_OUT` is set and `bun_mode=targeted`, writes one
 *   repo-relative test path per line to that file for `run-bun-tests.mjs --files-from`.
 *   When `VITEST_TARGET_FILES_OUT` is set and `vitest_mode=targeted`, writes one
 *   repo-relative allowlist test path per line to that file for
 *   `run-vitest-targeted.mjs --files-from`.
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix } from 'node:path';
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
      '.github/actions/build-darwin-binaries/',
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
      'scripts/release-native-macos-desktop.sh',
      'scripts/prepare-macos-desktop-binaries.sh',
      'scripts/botmux-launcher.sh',
      'scripts/postinstall-bin.mjs',
      'scripts/install-path-entry.mjs',
      'scripts/inject-optional-binaries.mjs',
      'scripts/verify-binary.mjs',
      'scripts/tsc.mjs',
      'scripts/clean-dist.mjs',
      'scripts/zcode-provider-helper.mjs',
    ]),
    prefixes: Object.freeze([
      'src/desktop/native/',
    ]),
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
      // Leaf modules reached directly by the compiled standalone-entry session-ready arm
      // (PR #4399): changes to either must still exercise the standalone binary jobs.
      'src/services/session-ready-command.ts',
      'src/core/session-scoped-signal.ts',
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
    description: 'Bun.Terminal / herdr-core / @napi-rs/canvas / darwin FFI / sqlite / qrcode vendor loaders, baked metadata, and embedded assets',
    exact: Object.freeze([
      'src/utils/pty.ts',
      'src/adapters/backend/hc-backend.ts',
      'src/cli/terminal-smoke.ts',
      'src/cli/hc-smoke.ts',
      'src/cli/screenshot-smoke.ts',
      'src/utils/screenshot-renderer.ts',
      'src/utils/darwin-libproc.ts',
      'src/services/group-name-avatar.ts',
      'src/services/sqlite-compat.ts',
      'src/services/topic-search/readonly-sqlite.ts',
      'src/services/feedback-snapshot.ts',
      'src/dashboard/bot-onboarding.ts',
      'src/setup/hc-prebuilt.ts',
      'src/setup/hc-prebuilt-manifest.ts',
      'src/setup/hc-embedded-asset.ts',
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
 * `test (1/2)` still executes all of these (and `build` still executes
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
 * so all full Bun shards execute on the PR.
 */
export const BUN_FULL_TRIGGER_RULES = Object.freeze([
  Object.freeze({
    id: 'bun-runner-and-shards',
    description: 'Bun test runner, shim, sharding, process reaper, and CI bwrap setup',
    exact: Object.freeze([
      'scripts/run-bun-tests.mjs',
      'scripts/bun-test-shards.mjs',
      'scripts/bun-test-batch.mjs',
      'scripts/bun-test-lanes.mjs',
      'scripts/merge-bun-test-timings.mjs',
      'scripts/duration-shards.mjs',
      'scripts/test-concurrency.mjs',
      'scripts/test-process-reaper.mjs',
      'scripts/ci-enable-bwrap.sh',
      'test/bun-test-shim.ts',
      'test/bun-shard-timings.json',
      'test/vitest-only-allowlist.json',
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
  'test/vitest-only-allowlist.test.ts',
]);

/**
 * Maximum number of changed files allowed for `vitest_mode=targeted`.
 * Larger diffs always fail-closed to both full Vitest shards.
 */
export const VITEST_MAX_TARGETED_CHANGED_FILES = 20;

/**
 * Maximum total targeted Vitest files allowed before automatically falling back
 * to `vitest_mode=full` (high fan-out guard). Calibrated against the real
 * reverse-dependency graph for representative dashboard pages; the count grows
 * as dashboard/history tests are added, so this is raised with headroom rather
 * than letting a single new reachable test flip a leaf-page change to full.
 */
export const VITEST_MAX_TARGETED_TESTS = 140;

/**
 * Conservative full-suite trigger rules for Vitest (`test (1..2/2)`).
 * Any file matching `BINARY_TRIGGER_RULES`, `BUN_FULL_TRIGGER_RULES`, or any
 * rule below unconditionally forces `vitest_mode=full`.
 */
export const VITEST_FULL_TRIGGER_RULES = Object.freeze([
  Object.freeze({
    id: 'vitest-and-build-infra',
    description: 'Vitest/TS configs, scripts, workflows, shared test setup/helpers/fixtures, and shard/allowlist metadata',
    exact: Object.freeze([
      'test/shard-timings.json',
    ]),
    prefixes: Object.freeze([
      'scripts/',
      '.github/',
      'test/helpers/',
      'test/fixtures/',
      'test/legacy-oracle/',
    ]),
    patterns: Object.freeze([
      /^vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/,
      /^tsconfig(?:\.[^/]+)?\.json$/,
      /^test\/vitest-only-allowlist\.json$/,
      /^(?!.*\.(?:test|spec)\.[cm]?[jt]s$)test\/(?:setup[^/]*|.*-setup|.*-global-setup|bun-test-[^/]+)\.[cm]?[jt]s$/,
      /\.fixture\.[cm]?[jt]s$/,
    ]),
  }),
  Object.freeze({
    id: 'shared-core-and-entrypoints',
    description: 'Shared core layers, backend adapters, root runtime entrypoints, and high-fan-out base directories',
    exact: Object.freeze([
      'src/types.ts',
      'src/config.ts',
      'src/global-config.ts',
      'src/bot-registry.ts',
      'src/daemon.ts',
      'src/worker.ts',
      'src/cli.ts',
      'src/dashboard.ts',
      'src/standalone-entry.ts',
    ]),
    prefixes: Object.freeze([
      'src/types/',
      'src/config/',
      'src/utils/',
      'src/core/',
      'src/adapters/backend/',
    ]),
    patterns: Object.freeze([
      /^src\/index[^/]*\.[cm]?[jt]s$/,
    ]),
  }),
]);

/**
 * Strict allowlist of localized `src/` directories eligible to enter reverse-
 * dependency analysis for `vitest_mode=targeted`. Any `src/` file outside these
 * directories (or any non-trackable file type) fails closed to `vitest_mode=full`.
 */
export const VITEST_TARGETED_SOURCE_PREFIXES = Object.freeze([
  'src/dashboard/',
  'src/im/',
  'src/adapters/cli/',
  'src/services/',
  'src/cli/',
  'src/setup/',
  'src/desktop/',
  'src/features/',
  'src/vc-agent/',
]);

/**
 * Fast (~13s total), high-signal repo-wide invariant tests that always run even
 * when `vitest_mode=targeted`, merged with reverse-dependency affected tests and
 * PR-changed unit tests.
 */
export const VITEST_CORE_CANARY_TESTS = Object.freeze([
  'test/child-env.test.ts',
  'test/ci-binary-trigger.test.ts',
  'test/ci-unit-shards.test.ts',
  'test/index-dashboard-entry.test.ts',
  'test/slash-commands-doc-sync.test.ts',
  'test/test-hygiene.test.ts',
  'test/update-badges.test.ts',
  'test/vitest-config-fences.test.ts',
  'test/vitest-only-allowlist.test.ts',
]);

export const VITEST_ONLY_ALLOWLIST_REL_PATH = 'test/vitest-only-allowlist.json';
export const VITEST_PARTITION_MODE = 'allowlist';

const VITEST_TRACKABLE_SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|css|html)$/i;
const GRAPH_WALK_SKIP_DIRS = Object.freeze(new Set(['node_modules', 'dist', 'dist-bin', '.git']));
const TEST_GRAPH_SKIP_DIRS = Object.freeze(new Set(['node_modules', 'e2e-browser', 'midscene', '__snapshots__']));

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

/** Return the matching rule id if `filePath` must trigger full Vitest shards, else null. */
export function matchVitestFullTriggerPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return null;
  const bunRule = matchBunFullTriggerPath(normalized);
  if (bunRule) return bunRule.startsWith('binary:') ? bunRule : `bun:${bunRule}`;
  for (const rule of VITEST_FULL_TRIGGER_RULES) {
    if (rule.exact.includes(normalized)) return rule.id;
    if (rule.prefixes.some((prefix) => normalized.startsWith(prefix))) return rule.id;
    if (rule.patterns.some((pattern) => pattern.test(normalized))) return rule.id;
  }
  return null;
}

/**
 * Strict allowlist for files permitted in a `vitest_mode=targeted` diff:
 *   - pure documentation/static doc media (`isDocsOnlyPath`),
 *   - Vitest unit test files (`isUnitTestFilePath`), or
 *   - statically trackable source files under `VITEST_TARGETED_SOURCE_PREFIXES`.
 * Everything else (unknown directories, root files, non-code assets, e2e tests)
 * returns false and fails closed to `vitest_mode=full`.
 */
export function isVitestTargetedAllowedPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return false;
  }
  if (isDocsOnlyPath(normalized) || isUnitTestFilePath(normalized)) {
    return true;
  }
  return VITEST_TARGETED_SOURCE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    && VITEST_TRACKABLE_SOURCE_EXTENSION.test(normalized);
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'instanceof', 'typeof', 'void',
  'delete', 'await', 'yield', 'else', 'do', 'new', 'export', 'default',
]);

function isIdentStartCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPartCode(code) {
  return isIdentStartCode(code) || (code >= 48 && code <= 57);
}

function isAsciiLetterCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Linear-time comment stripper that preserves string literals, template literals
 * (including nested `${...}` expressions), and regex literals so quotes inside
 * regexes (e.g. `/'/g`) never corrupt downstream import/mock scanning.
 */
export function stripJsComments(source) {
  const src = String(source ?? '');
  const n = src.length;
  // Fast path: if the file has no `//` or `/*`, nothing to strip.
  if (src.indexOf('//') === -1 && src.indexOf('/*') === -1) {
    return src;
  }
  const chunks = [];
  const templateBraceDepths = [];
  let i = 0;
  let expectRegex = true;

  const scanTemplateChunk = (startIdx) => {
    let idx = startIdx;
    while (idx < n) {
      const code = src.charCodeAt(idx);
      if (code === 92 /* \ */) {
        idx += 2;
        continue;
      }
      if (code === 96 /* ` */) {
        idx += 1;
        chunks.push(src.slice(startIdx, idx));
        expectRegex = false;
        return idx;
      }
      if (code === 36 /* $ */ && src.charCodeAt(idx + 1) === 123 /* { */) {
        idx += 2;
        chunks.push(src.slice(startIdx, idx));
        templateBraceDepths.push(0);
        expectRegex = true;
        return idx;
      }
      idx += 1;
    }
    chunks.push(src.slice(startIdx, n));
    return n;
  };

  while (i < n) {
    const code = src.charCodeAt(i);

    // String literal ('...' or "..."), bounded to a single line on unescaped newline.
    if (code === 39 /* ' */ || code === 34 /* " */) {
      const q = code;
      const start = i++;
      while (i < n) {
        const c = src.charCodeAt(i);
        if (c === 92 /* \ */) {
          i += 2;
          continue;
        }
        if (c === q) {
          i += 1;
          break;
        }
        if (c === 10 /* \n */ || c === 13 /* \r */) break;
        i += 1;
      }
      chunks.push(src.slice(start, i));
      expectRegex = false;
      continue;
    }

    // Template literal (`...`)
    if (code === 96 /* ` */) {
      chunks.push('`');
      i = scanTemplateChunk(i + 1);
      continue;
    }

    // Slash: line comment, block comment, regex literal, or division operator
    if (code === 47 /* / */) {
      const next = src.charCodeAt(i + 1);
      if (next === 47 /* / */) {
        i += 2;
        while (i < n && src.charCodeAt(i) !== 10 /* \n */) i += 1;
        chunks.push(' ');
        continue;
      }
      if (next === 42 /* * */) {
        i += 2;
        let hasNewline = false;
        while (i < n && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) {
          if (src.charCodeAt(i) === 10) hasNewline = true;
          i += 1;
        }
        if (i < n) i += 2;
        chunks.push(hasNewline ? '\n' : ' ');
        continue;
      }
      if (expectRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const rc = src.charCodeAt(j);
          if (rc === 92 /* \ */) {
            j += 2;
            continue;
          }
          if (rc === 10 || rc === 13) break;
          if (rc === 91 /* [ */) inClass = true;
          else if (rc === 93 /* ] */) inClass = false;
          else if (rc === 47 /* / */ && !inClass) {
            j += 1;
            while (j < n && isAsciiLetterCode(src.charCodeAt(j))) j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          chunks.push(src.slice(i, j));
          i = j;
          expectRegex = false;
          continue;
        }
      }
      chunks.push('/');
      i += 1;
      expectRegex = true;
      continue;
    }

    // Track template `${...}` brace nesting
    if (code === 123 /* { */) {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      }
      chunks.push('{');
      i += 1;
      expectRegex = true;
      continue;
    }
    if (code === 125 /* } */) {
      if (templateBraceDepths.length > 0) {
        const depth = templateBraceDepths[templateBraceDepths.length - 1];
        if (depth === 0) {
          templateBraceDepths.pop();
          chunks.push('}');
          i = scanTemplateChunk(i + 1);
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      }
      chunks.push('}');
      i += 1;
      expectRegex = true;
      continue;
    }

    // Identifier / keyword
    if (isIdentStartCode(code)) {
      const start = i++;
      while (i < n && isIdentPartCode(src.charCodeAt(i))) i += 1;
      const word = src.slice(start, i);
      chunks.push(word);
      expectRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }

    // Number literal
    if (code >= 48 && code <= 57) {
      const start = i++;
      while (i < n) {
        const c = src.charCodeAt(i);
        if ((c >= 48 && c <= 57) || isIdentStartCode(c) || c === 46 /* . */) i += 1;
        else break;
      }
      chunks.push(src.slice(start, i));
      expectRegex = false;
      continue;
    }

    // Whitespace preserves `expectRegex`
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12) {
      const start = i++;
      while (i < n) {
        const c = src.charCodeAt(i);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) i += 1;
        else break;
      }
      chunks.push(src.slice(start, i));
      continue;
    }

    // Punctuators / operators
    chunks.push(src[i]);
    i += 1;
    expectRegex = code !== 41 /* ) */ && code !== 93 /* ] */;
  }

  return chunks.join('');
}

const FROM_SPEC_RE = /\bfrom\s*(['"])(\.\.?\/[^'"\r\n]+)\1/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n\r{}])\s*import\s*(['"])(\.\.?\/[^'"\r\n]+)\1/g;
const CALL_DEP_RE = /\b(import|require|vi\s*\.\s*(?:mock|doMock|unmock|doUnmock|importActual|importMock)|mock\s*\.\s*module)\s*(?:<[^>]*>\s*)?\(\s*(['"])(\.\.?\/[^'"\r\n]+)\2\s*(?:,|\))/g;
const NEW_URL_RE = /\bnew\s+URL\s*\(\s*(['"])(\.\.?\/[^'"\r\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const INLINE_REPO_FROM_RE = /\bfrom\s*(['"])(?:\.\/)?(src\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|css|html|json))\1/g;
const REPO_LITERAL_RE = /(['"])(?:\.\/)?((?:src|dist)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|css|html|json))\1/g;
const DIR_TEMPLATE_PREFIX_RE = /`(?:\.\.\/|\.\/)*(src\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/)\$\{/g;
const SPAWN_CONTEXT_RE = /\b(?:spawn(?:Sync|TsScript|SyncTsScript|NodeTsScript|TsEval|TsEvalWithRepoImports)?|execFile(?:Sync)?|fork)\s*\(/g;
const READ_FILE_CONTEXT_RE = /\breadFile(?:Sync)?\s*\(/g;

function lastMatchIndex(re, text) {
  re.lastIndex = 0;
  let last = -1;
  let m;
  while ((m = re.exec(text)) !== null) {
    last = m.index;
  }
  return last;
}

function hasReadFileCallContext(clean, matchIdx) {
  const before = clean.slice(Math.max(0, matchIdx - 140), matchIdx);
  const lastRead = lastMatchIndex(READ_FILE_CONTEXT_RE, before);
  if (lastRead < 0) return false;
  const lastSpawn = lastMatchIndex(SPAWN_CONTEXT_RE, before);
  return lastRead > lastSpawn;
}

function hasSpawnCallContext(clean, matchIdx, fileHasSpawn) {
  if (hasReadFileCallContext(clean, matchIdx)) return false;
  const before = clean.slice(Math.max(0, matchIdx - 140), matchIdx);
  if (lastMatchIndex(SPAWN_CONTEXT_RE, before) >= 0) return true;
  // Also catch top-level path constants like `const RUNNER = resolve('src/foo.ts')`
  // spawned later in the same test file, while still keeping `readFileSync(...)`
  // text-read harnesses (e.g. worker-function-harness) direct-only above.
  return fileHasSpawn && /\b(?:resolve|join|fileURLToPath)\s*\(/.test(before);
}

function isTypeOnlyFromClause(clean, fromIdx) {
  const start = Math.max(0, fromIdx - 4000);
  const slice = clean.slice(start, fromIdx);
  const kwRe = /(?:^|[;\n\r{}])\s*(?:import|export)\b/g;
  let lastKw = -1;
  let km;
  while ((km = kwRe.exec(slice)) !== null) {
    lastKw = km.index;
  }
  if (lastKw < 0) return false;
  const stmt = slice.slice(lastKw).replace(/^[;\n\r{}\s]+/, '').trimEnd();
  if (/^(?:import|export)\s+type\s+(?:\{|\*|[A-Za-z_$])/.test(stmt)) {
    return true;
  }
  const braceMatch = /^(?:import|export)\s*\{([^}]*)\}$/.exec(stmt);
  if (braceMatch) {
    const items = braceMatch[1].split(',').map((item) => item.trim()).filter(Boolean);
    if (items.length > 0 && items.every((item) => /^type\s+[A-Za-z_$]/.test(item))) {
      return true;
    }
  }
  return false;
}

/**
 * Extract static/dynamic runtime module dependencies and test asset references
 * from a JS/TS/TSX source string. Pure string scan (no AST / node_modules).
 */
export function extractModuleDependencies(source, { isTest = false } = {}) {
  const clean = stripJsComments(source);
  const runtimeRelativeSpecs = [];
  const urlRelativeSpecs = [];
  const runtimeRepoPaths = [];
  const directRepoPaths = [];
  const dirPrefixes = [];

  let m;
  FROM_SPEC_RE.lastIndex = 0;
  while ((m = FROM_SPEC_RE.exec(clean)) !== null) {
    if (!isTypeOnlyFromClause(clean, m.index)) {
      runtimeRelativeSpecs.push(m[2]);
    }
  }

  SIDE_EFFECT_IMPORT_RE.lastIndex = 0;
  while ((m = SIDE_EFFECT_IMPORT_RE.exec(clean)) !== null) {
    runtimeRelativeSpecs.push(m[2]);
  }

  CALL_DEP_RE.lastIndex = 0;
  while ((m = CALL_DEP_RE.exec(clean)) !== null) {
    if (m[1] === 'import') {
      const before = clean.slice(Math.max(0, m.index - 24), m.index);
      const isTypeofQuery = /\btypeof\s+$/.test(before);
      // `as typeof import('../src/...')` is a type-assertion cast. In TEST
      // files it usually names the source module behind a computed runtime
      // import of a compiled artifact (e.g. test/companion-cli-dist.test.ts
      // loads dist/cli/<x>.js via pathToFileURL(join(DIST, ...)) and casts
      // to the src type; the computed join path itself is not a literal edge).
      // Keep it as a conservative runtime hint so an upstream src change
      // reaches the compiled-artifact test (R3 review #4266). Pure
      // type-position typeof queries (`type T = typeof import(...)`, type
      // annotations) stay excluded for every file.
      const isAsTypeCast = /\bas\s+typeof\s+$/.test(before);
      if (isTypeofQuery && !(isTest && isAsTypeCast)) continue;
      // TypeScript inline import type: `import('./foo.js').Bar`
      let after = CALL_DEP_RE.lastIndex;
      while (after < clean.length && (clean[after] === ' ' || clean[after] === '\t')) after += 1;
      if (clean[after] === '.') continue;
    }
    runtimeRelativeSpecs.push(m[3]);
  }

  if (isTest) {
    SPAWN_CONTEXT_RE.lastIndex = 0;
    const fileHasSpawn = SPAWN_CONTEXT_RE.test(clean);

    INLINE_REPO_FROM_RE.lastIndex = 0;
    while ((m = INLINE_REPO_FROM_RE.exec(clean)) !== null) {
      runtimeRepoPaths.push(m[2]);
    }

    NEW_URL_RE.lastIndex = 0;
    while ((m = NEW_URL_RE.exec(clean)) !== null) {
      urlRelativeSpecs.push({
        spec: m[2],
        spawnContext: hasSpawnCallContext(clean, m.index, fileHasSpawn),
        // A URL directly handed to readFileSync is a source-text read, not a
        // runtime module edge; every other test URL reference is conservative
        // runtime (spawn/import/eval entry), see buildReverseDependencyGraph.
        readContext: hasReadFileCallContext(clean, m.index),
      });
    }

    REPO_LITERAL_RE.lastIndex = 0;
    while ((m = REPO_LITERAL_RE.exec(clean)) !== null) {
      const lit = m[2];
      if (lit.startsWith('dist/')) {
        // Built artifacts are executed by spawned harnesses; map them to the
        // corresponding src path and keep them as runtime edges.
        runtimeRepoPaths.push(`src/${lit.slice('dist/'.length)}`);
      } else if (hasReadFileCallContext(clean, m.index)) {
        // Pure source-text reads (readFileSync(...)) do not execute the module;
        // keep the direct-only asset-reader optimization so text-harness tests
        // are not pulled into every transitive change.
        directRepoPaths.push(lit);
      } else {
        // Conservative default for test references to repo source paths: they
        // may be spawn/eval/snippet entry references (execFileAsync,
        // runRepoSnippet, resolve() constants, ...) whose callee is not
        // enumerable here. Link as a runtime edge so the transitive BFS from
        // an upstream dependency change reaches the test (R2 review #4266:
        // src/im/wecom/protocol/identity-challenge.ts ->
        // src/cli/wecom/identify.ts -> test/wecom-identify-entry.test.ts).
        runtimeRepoPaths.push(lit);
      }
    }

    DIR_TEMPLATE_PREFIX_RE.lastIndex = 0;
    while ((m = DIR_TEMPLATE_PREFIX_RE.exec(clean)) !== null) {
      dirPrefixes.push(m[1]);
    }
  }

  return {
    runtimeRelativeSpecs,
    urlRelativeSpecs,
    runtimeRepoPaths,
    directRepoPaths,
    dirPrefixes,
  };
}

const EXT_SUBSTITUTIONS = Object.freeze({
  '.js': Object.freeze(['.ts', '.tsx', '.js', '.jsx', '.d.ts']),
  '.jsx': Object.freeze(['.tsx', '.jsx']),
  '.mjs': Object.freeze(['.mts', '.mjs']),
  '.cjs': Object.freeze(['.cts', '.cjs']),
});

const EXTENSIONLESS_CANDIDATES = Object.freeze([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs',
]);

/** Resolve a relative specifier from `fromFile` against the known repo `fileSet`. */
export function resolveModuleTarget(fromFile, rawSpec, fileSet) {
  const spec = String(rawSpec ?? '').replace(/[?#].*$/, '');
  if (!spec) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  if (!base || base === '.' || base.startsWith('/') || base === '..' || base.startsWith('../')) {
    return null;
  }
  if (fileSet.has(base)) return base;

  for (const [ext, replacements] of Object.entries(EXT_SUBSTITUTIONS)) {
    if (base.endsWith(ext)) {
      const stem = base.slice(0, -ext.length);
      for (const replacement of replacements) {
        const direct = `${stem}${replacement}`;
        if (fileSet.has(direct)) return direct;
      }
      for (const replacement of replacements) {
        const idx = `${stem}/index${replacement}`;
        if (fileSet.has(idx)) return idx;
      }
    }
  }

  for (const suffix of EXTENSIONLESS_CANDIDATES) {
    const candidate = `${base}${suffix}`;
    if (fileSet.has(candidate)) return candidate;
  }

  return null;
}

function walkRepoSourceTree(cwd, relDir, skipDirs, out) {
  const absDir = join(cwd, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const relPath = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      walkRepoSourceTree(cwd, relPath, skipDirs, out);
    } else if (entry.isFile() && VITEST_TRACKABLE_SOURCE_EXTENSION.test(entry.name)) {
      out.push(relPath);
    }
  }
}

function addToMapSet(map, key, value) {
  if (!key || !value || key === value) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

/**
 * Build the repository reverse dependency graph over `src/` and `test/` using
 * only Node built-ins.
 */
export function buildReverseDependencyGraph(cwd = process.cwd()) {
  const files = [];
  walkRepoSourceTree(cwd, 'src', GRAPH_WALK_SKIP_DIRS, files);
  walkRepoSourceTree(cwd, 'test', TEST_GRAPH_SKIP_DIRS, files);
  const fileSet = new Set(files);
  const revRuntime = new Map();
  const directAssetReaders = new Map();
  const dirPrefixTests = [];

  for (const relPath of files) {
    if (relPath.endsWith('.css') || relPath.endsWith('.html')) continue;
    const source = readFileSync(join(cwd, relPath), 'utf8');
    const isTest = relPath.startsWith('test/');
    const deps = extractModuleDependencies(source, { isTest });

    for (const spec of deps.runtimeRelativeSpecs) {
      const target = resolveModuleTarget(relPath, spec, fileSet);
      if (target) addToMapSet(revRuntime, target, relPath);
    }

    if (isTest) {
      for (const { spec, readContext } of deps.urlRelativeSpecs) {
        const target = resolveModuleTarget(relPath, spec, fileSet);
        if (!target) continue;
        if (readContext) {
          // readFileSync(new URL(...)): source-text read, direct-only reader.
          addToMapSet(directAssetReaders, target, relPath);
        } else {
          // Any other test URL reference to a repo module is a conservative
          // runtime edge (the URL may locate a spawned/imported entry).
          addToMapSet(revRuntime, target, relPath);
        }
      }

      for (const repoPath of deps.runtimeRepoPaths) {
        const target = fileSet.has(repoPath)
          ? repoPath
          : resolveModuleTarget('__repo_root__.ts', `./${repoPath}`, fileSet);
        if (target) addToMapSet(revRuntime, target, relPath);
      }

      for (const repoPath of deps.directRepoPaths) {
        const target = fileSet.has(repoPath)
          ? repoPath
          : resolveModuleTarget('__repo_root__.ts', `./${repoPath}`, fileSet);
        if (target) addToMapSet(directAssetReaders, target, relPath);
      }

      for (const prefix of deps.dirPrefixes) {
        dirPrefixTests.push({ prefix, file: relPath });
      }
    }
  }

  return {
    fileCount: files.length,
    fileSet,
    revRuntime,
    directAssetReaders,
    dirPrefixTests,
  };
}

/**
 * Given a list of changed `src/` repo-relative files, return all directly or
 * transitively dependent unit test files plus any changed `src/` files that had
 * zero statically traceable test dependents.
 */
export function resolveAffectedUnitTests(changedSrcFiles, { cwd = process.cwd(), graph } = {}) {
  const activeGraph = graph ?? buildReverseDependencyGraph(cwd);
  const allAffected = new Set();
  const untraceableSrcFiles = [];

  for (const rawSrc of changedSrcFiles) {
    const srcFile = normalizeRepoPath(rawSrc);
    if (!srcFile || !activeGraph.fileSet.has(srcFile)) {
      untraceableSrcFiles.push(srcFile || String(rawSrc));
      continue;
    }

    const visited = new Set([srcFile]);
    const queue = [srcFile];
    const perFileTests = new Set();

    const directReaders = activeGraph.directAssetReaders.get(srcFile);
    if (directReaders) {
      for (const reader of directReaders) {
        if (!visited.has(reader)) {
          visited.add(reader);
          queue.push(reader);
        }
      }
    }
    for (const entry of activeGraph.dirPrefixTests) {
      if (srcFile.startsWith(entry.prefix) && !visited.has(entry.file)) {
        visited.add(entry.file);
        queue.push(entry.file);
      }
    }

    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (isUnitTestFilePath(current)) {
        perFileTests.add(current);
      }
      const importers = activeGraph.revRuntime.get(current);
      if (!importers) continue;
      for (const importer of importers) {
        if (!visited.has(importer)) {
          visited.add(importer);
          queue.push(importer);
        }
      }
    }

    if (perFileTests.size === 0) {
      untraceableSrcFiles.push(srcFile);
    } else {
      for (const testFile of perFileTests) {
        allAffected.add(testFile);
      }
    }
  }

  return {
    affectedTests: [...allAffected].sort(),
    untraceableSrcFiles: [...new Set(untraceableSrcFiles)].sort(),
    scannedFileCount: activeGraph.fileCount,
  };
}

/**
 * Load and validate `test/vitest-only-allowlist.json` relative to `cwd` using
 * only Node built-ins (required because CI executes this file from `$RUNNER_TEMP`).
 * Fails closed (`ok: false`) if missing, unreadable, malformed, or containing
 * invalid paths so CI never silently drops coverage.
 */
export function loadVitestOnlyAllowlistSet(cwd = process.cwd(), explicitAllowlist = undefined) {
  let rawEntries;
  if (explicitAllowlist !== undefined) {
    if (!Array.isArray(explicitAllowlist) && !(explicitAllowlist instanceof Set)) {
      return { ok: false, files: [], set: new Set(), error: 'vitestAllowlist option must be an Array or Set' };
    }
    rawEntries = [...explicitAllowlist];
  } else {
    const allowlistPath = join(cwd, VITEST_ONLY_ALLOWLIST_REL_PATH);
    try {
      const parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'));
      if (!Array.isArray(parsed)) {
        return { ok: false, files: [], set: new Set(), error: `${VITEST_ONLY_ALLOWLIST_REL_PATH} is not a JSON array` };
      }
      rawEntries = parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, files: [], set: new Set(), error: `cannot read ${VITEST_ONLY_ALLOWLIST_REL_PATH} (${message})` };
    }
  }

  const seen = new Set();
  const files = [];
  for (const entry of rawEntries) {
    if (typeof entry !== 'string') {
      return { ok: false, files: [], set: new Set(), error: `non-string entry in ${VITEST_ONLY_ALLOWLIST_REL_PATH}` };
    }
    const normalized = normalizeRepoPath(entry);
    if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..') || !isUnitTestFilePath(normalized)) {
      return { ok: false, files: [], set: new Set(), error: `invalid unit test path in ${VITEST_ONLY_ALLOWLIST_REL_PATH}: ${entry}` };
    }
    if (seen.has(normalized)) {
      return { ok: false, files: [], set: new Set(), error: `duplicate entry in ${VITEST_ONLY_ALLOWLIST_REL_PATH}: ${normalized}` };
    }
    seen.add(normalized);
    files.push(normalized);
  }
  files.sort();
  return { ok: true, files, set: seen, error: null };
}

/**
 * Classify Vitest execution mode (`full | targeted | targeted-empty | skip`) and
 * split targeted unit tests between Vitest (`test/vitest-only-allowlist.json`
 * subset) and Bun (all remaining non-allowlist affected tests + canaries).
 * Fails closed to `full` on any rule match, disallowed directory, oversized diff,
 * missing/deleted `src/` or allowlist file, unreadable allowlist, graph scan
 * failure, untraceable `src/` file, or high reverse-dependency fan-out.
 */
export function classifyVitestTestMode(files, {
  cwd = process.cwd(),
  docsOnly = false,
  canaries = VITEST_CORE_CANARY_TESTS,
  maxChangedFiles = VITEST_MAX_TARGETED_CHANGED_FILES,
  maxTargetTests = VITEST_MAX_TARGETED_TESTS,
  graph,
  vitestAllowlist,
} = {}) {
  const unique = [...new Set(files.map(normalizeRepoPath).filter(Boolean))].sort();
  if (docsOnly) {
    return {
      vitestMode: 'skip',
      vitestReason: 'docs-only PR preserves docs-only fast-path (doc consistency tests run in test 1/2)',
      vitestFallbackReason: null,
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests: [],
      changedSrcFiles: [],
    };
  }

  const changedUnitTests = unique.filter(isUnitTestFilePath);
  const changedSrcFiles = unique.filter((file) => file.startsWith('src/'));

  if (unique.length === 0) {
    return {
      vitestMode: 'full',
      vitestReason: '0 changed files in diff; failing safe to full Vitest allowlist',
      vitestFallbackReason: 'empty-diff',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  const vitestFullMatched = [];
  const vitestDisallowedFiles = [];
  for (const file of unique) {
    const rule = matchVitestFullTriggerPath(file);
    if (rule) {
      vitestFullMatched.push({ file, rule });
    } else if (!isVitestTargetedAllowedPath(file)) {
      vitestDisallowedFiles.push(file);
    }
  }

  if (vitestFullMatched.length > 0) {
    return {
      vitestMode: 'full',
      vitestReason: `${vitestFullMatched.length} of ${unique.length} changed file(s) matched full-Vitest trigger rules`,
      vitestFallbackReason: 'full-trigger-rule',
      vitestFullMatched,
      vitestDisallowedFiles,
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  if (vitestDisallowedFiles.length > 0) {
    return {
      vitestMode: 'full',
      vitestReason: `${vitestDisallowedFiles.length} of ${unique.length} changed file(s) outside targeted Vitest allowlist (${vitestDisallowedFiles.slice(0, 5).join(', ')}); failing safe to full Vitest allowlist`,
      vitestFallbackReason: 'outside-allowlist',
      vitestFullMatched: [],
      vitestDisallowedFiles,
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  if (unique.length > maxChangedFiles) {
    return {
      vitestMode: 'full',
      vitestReason: `${unique.length} changed file(s) exceeds targeted limit (${maxChangedFiles}); failing safe to full Vitest allowlist`,
      vitestFallbackReason: 'too-many-changed-files',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  const allowlistLoaded = loadVitestOnlyAllowlistSet(cwd, vitestAllowlist);
  if (!allowlistLoaded.ok) {
    return {
      vitestMode: 'full',
      vitestReason: `${allowlistLoaded.error}; failing safe to full Bun + Vitest allowlist`,
      vitestFallbackReason: 'allowlist-unreadable',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }
  const allowlistSet = allowlistLoaded.set;

  // Deleted or missing `src/` files cannot be traced reliably on disk (removed exports / stale references).
  const missingSrcFiles = changedSrcFiles.filter((file) => !existsSync(join(cwd, file)));
  if (missingSrcFiles.length > 0) {
    return {
      vitestMode: 'full',
      vitestReason: `${missingSrcFiles.length} changed src file(s) missing or deleted on disk (${missingSrcFiles.slice(0, 5).join(', ')}); failing safe to full Vitest allowlist`,
      vitestFallbackReason: 'missing-or-deleted-src',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  // Deleting an allowlisted test without updating test/vitest-only-allowlist.json must fail closed to full.
  const deletedAllowlistTests = changedUnitTests.filter((file) => allowlistSet.has(file) && !existsSync(join(cwd, file)));
  if (deletedAllowlistTests.length > 0) {
    return {
      vitestMode: 'full',
      vitestReason: `allowlisted Vitest file(s) deleted (${deletedAllowlistTests.slice(0, 5).join(', ')}); failing safe to full Bun + Vitest allowlist`,
      vitestFallbackReason: 'deleted-allowlist-test',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  // Deleting a core canary test must fail safe to full suite.
  const deletedCanaries = canaries.filter((file) => unique.includes(file) && !existsSync(join(cwd, file)));
  if (deletedCanaries.length > 0) {
    return {
      vitestMode: 'full',
      vitestReason: `core Vitest canary file(s) deleted (${deletedCanaries.join(', ')}); failing safe to full Vitest allowlist`,
      vitestFallbackReason: 'deleted-canary',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  let vitestAffectedTests = [];
  if (changedSrcFiles.length > 0) {
    try {
      const trace = resolveAffectedUnitTests(changedSrcFiles, { cwd, graph });
      if (trace.untraceableSrcFiles.length > 0) {
        return {
          vitestMode: 'full',
          vitestReason: `${trace.untraceableSrcFiles.length} changed src file(s) have no statically traceable unit test dependents (${trace.untraceableSrcFiles.slice(0, 5).join(', ')}); failing safe to full Vitest allowlist`,
          vitestFallbackReason: 'untraceable-src',
          vitestFullMatched: [],
          vitestDisallowedFiles: [],
          vitestAffectedTests: trace.affectedTests,
          vitestTargetFiles: [],
          bunPartitionTests: [],
          changedUnitTests,
          changedSrcFiles,
        };
      }
      vitestAffectedTests = trace.affectedTests;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        vitestMode: 'full',
        vitestReason: `reverse dependency graph resolution failed (${message}); failing safe to full Vitest allowlist`,
        vitestFallbackReason: 'graph-error',
        vitestFullMatched: [],
        vitestDisallowedFiles: [],
        vitestAffectedTests: [],
        vitestTargetFiles: [],
        bunPartitionTests: [],
        changedUnitTests,
        changedSrcFiles,
      };
    }
  }

  const existingChangedTests = changedUnitTests.filter((file) => existsSync(join(cwd, file)));
  const existingCanaries = canaries.filter((file) => existsSync(join(cwd, file)));
  const existingAffectedTests = vitestAffectedTests.filter((file) => existsSync(join(cwd, file)));

  const allTargetedTests = [
    ...new Set([
      ...existingAffectedTests,
      ...existingChangedTests,
      ...existingCanaries,
    ]),
  ].sort();

  if (allTargetedTests.length === 0) {
    return {
      vitestMode: 'full',
      vitestReason: '0 executable targeted unit test files resolved; failing safe to full Vitest allowlist',
      vitestFallbackReason: 'empty-targets',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: existingAffectedTests,
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  if (allTargetedTests.length > maxTargetTests) {
    return {
      vitestMode: 'full',
      vitestReason: `high fan-out: ${allTargetedTests.length} targeted unit test file(s) (${existingAffectedTests.length} reverse-dep + ${existingChangedTests.length} changed + ${existingCanaries.length} canaries) exceeds threshold (${maxTargetTests}); failing safe to full Bun + Vitest allowlist`,
      vitestFallbackReason: 'high-fan-out',
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: existingAffectedTests,
      vitestTargetFiles: [],
      bunPartitionTests: [],
      changedUnitTests,
      changedSrcFiles,
    };
  }

  const vitestTargetFiles = allTargetedTests.filter((file) => allowlistSet.has(file));
  const bunPartitionTests = allTargetedTests.filter((file) => !allowlistSet.has(file));

  if (vitestTargetFiles.length === 0) {
    return {
      vitestMode: 'targeted-empty',
      vitestReason: `localized PR affects 0 Vitest-only allowlist file(s) (all ${bunPartitionTests.length} targeted non-allowlist unit test(s) run in bun-test); Vitest fast-pass`,
      vitestFallbackReason: null,
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: existingAffectedTests,
      vitestTargetFiles: [],
      bunPartitionTests,
      changedUnitTests,
      changedSrcFiles,
    };
  }

  return {
    vitestMode: 'targeted',
    vitestReason: `localized PR runs ${vitestTargetFiles.length} affected allowlist file(s) on Vitest (${bunPartitionTests.length} non-allowlist targeted file(s) routed to bun-test; ${allTargetedTests.length} total unique targeted file(s))`,
    vitestFallbackReason: null,
    vitestFullMatched: [],
    vitestDisallowedFiles: [],
    vitestAffectedTests: existingAffectedTests,
    vitestTargetFiles,
    bunPartitionTests,
    changedUnitTests,
    changedSrcFiles,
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
 * `runBinaries`, `docsOnly`, `bunMode`, `vitestMode`, and `vitestPartition`.
 * Under split-engine partitioning (`vitestPartition: 'allowlist'`), Vitest runs
 * ONLY `test/vitest-only-allowlist.json` and Bun runs all remaining unit tests:
 *   - Whenever either leg requires `full`, BOTH legs run `full` (Bun runs 100%
 *     of non-allowlist tests; Vitest runs 100% of allowlist tests → 0 gaps).
 *   - On localized PRs, targeted tests are partitioned strictly by the allowlist
 *     so Bun executes all non-allowlist affected/changed tests + canaries and
 *     Vitest executes only the affected allowlist subset (or fast-passes via
 *     `targeted-empty` when 0 allowlist files are affected).
 * Non-PR events and diff errors always fall back to full CI (`runBinaries: true,
 * docsOnly: false, bunMode: 'full', vitestMode: 'full'`).
 */
export function decideCiGates({
  eventName = '',
  cwd = process.cwd(),
  baseRef = '',
  baseSha = '',
  headSha = '',
  runGit = defaultRunGit,
  vitestOptions = {},
} = {}) {
  const normalizedEvent = String(eventName ?? '').trim();
  if (normalizedEvent !== 'pull_request') {
    const label = normalizedEvent || 'unknown';
    return {
      runBinaries: true,
      docsOnly: false,
      bunMode: 'full',
      vitestMode: 'full',
      vitestPartition: VITEST_PARTITION_MODE,
      failClosed: false,
      strategy: 'non-pr-event',
      reason: `event "${label}" always runs full CI and all binary jobs`,
      docsReason: `event "${label}" always runs full suite`,
      bunReason: `event "${label}" always runs full Bun shards`,
      vitestReason: `event "${label}" always runs full Vitest allowlist`,
      vitestFallbackReason: 'non-pr-event',
      changedCount: 0,
      matched: [],
      nonDocFiles: [],
      bunFullMatched: [],
      bunTargetFiles: [],
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      changedUnitTests: [],
    };
  }

  const resolved = resolvePullRequestChangedFiles({ cwd, baseRef, baseSha, headSha, runGit });
  if (!resolved.ok) {
    return {
      runBinaries: true,
      docsOnly: false,
      bunMode: 'full',
      vitestMode: 'full',
      vitestPartition: VITEST_PARTITION_MODE,
      failClosed: true,
      strategy: 'fail-closed',
      reason: `unable to compute PR diff (${resolved.error}); failing safe to run full CI and all binary jobs`,
      docsReason: `unable to compute PR diff (${resolved.error}); failing open to full suite`,
      bunReason: `unable to compute PR diff (${resolved.error}); failing safe to full Bun shards`,
      vitestReason: `unable to compute PR diff (${resolved.error}); failing safe to full Vitest allowlist`,
      vitestFallbackReason: 'diff-failed',
      changedCount: 0,
      matched: [],
      nonDocFiles: [],
      bunFullMatched: [],
      bunTargetFiles: [],
      vitestFullMatched: [],
      vitestDisallowedFiles: [],
      vitestAffectedTests: [],
      vitestTargetFiles: [],
      changedUnitTests: [],
    };
  }

  const binary = classifyChangedFiles(resolved.files);
  const docs = classifyDocsOnlyFiles(resolved.files);
  const bun = classifyBunTestMode(resolved.files, { docsOnly: docs.docsOnly });
  const vitest = classifyVitestTestMode(resolved.files, {
    cwd,
    docsOnly: docs.docsOnly,
    ...vitestOptions,
  });

  let finalBunMode = bun.bunMode;
  let finalBunTargetFiles = bun.bunTargetFiles;
  let finalVitestMode = vitest.vitestMode;
  let finalVitestTargetFiles = vitest.vitestTargetFiles;
  let finalVitestReason = vitest.vitestReason;
  let finalVitestFallbackReason = vitest.vitestFallbackReason;
  let bunReason;

  if (docs.docsOnly) {
    bunReason = 'docs-only PR skips Bun shards (doc consistency tests run in test 1/2)';
  } else if (
    bun.bunMode === 'full'
    || vitest.vitestMode === 'full'
    || BUN_RUNTIME_CANARY_TESTS.some((file) => bun.changedUnitTests.includes(file) && !existsSync(join(cwd, file)))
  ) {
    // Split-engine zero-gap invariant: Vitest full runs ONLY allowlist files, so
    // any full-suite trigger on either leg (or deleting a Bun runtime canary)
    // MUST run full Bun shards and full Vitest allowlist.
    finalBunMode = 'full';
    finalBunTargetFiles = [];
    finalVitestMode = 'full';
    finalVitestTargetFiles = [];
    const deletedBunCanaries = BUN_RUNTIME_CANARY_TESTS.filter(
      (file) => bun.changedUnitTests.includes(file) && !existsSync(join(cwd, file)),
    );
    if (deletedBunCanaries.length > 0) {
      bunReason = `Bun runtime canary file(s) deleted (${deletedBunCanaries.join(', ')}); failing safe to full Bun shards`;
      if (vitest.vitestMode !== 'full') {
        finalVitestFallbackReason = 'deleted-bun-canary';
        finalVitestReason = `Bun runtime canary file(s) deleted (${deletedBunCanaries.join(', ')}); failing safe to full Vitest allowlist`;
      }
    } else if (bun.bunFullMatched.length > 0) {
      bunReason = `${bun.bunFullMatched.length} of ${binary.changedCount} changed file(s) matched full-Bun trigger rules`;
    } else if (binary.changedCount === 0) {
      bunReason = '0 changed files in diff; failing safe to full Bun shards';
    } else {
      bunReason = `promoted to full Bun shards because Vitest runs allowlist-only and fell back to full (${vitest.vitestFallbackReason ?? 'full'})`;
    }
    if (vitest.vitestMode !== 'full' && deletedBunCanaries.length === 0) {
      finalVitestFallbackReason = 'bun-full-trigger';
      finalVitestReason = 'promoted to full Vitest allowlist because full-Bun trigger matched';
    }
  } else {
    // Localized PR: partition targeted tests cleanly by vitest-only-allowlist.json
    // so Bun covers 100% of non-allowlist affected/changed tests + all canaries,
    // and Vitest runs only the affected allowlist subset (or fast-passes if empty).
    const allowlistLoaded = loadVitestOnlyAllowlistSet(cwd, vitestOptions?.vitestAllowlist);
    if (!allowlistLoaded.ok) {
      finalBunMode = 'full';
      finalBunTargetFiles = [];
      finalVitestMode = 'full';
      finalVitestTargetFiles = [];
      finalVitestFallbackReason = 'allowlist-unreadable';
      finalVitestReason = `${allowlistLoaded.error}; failing safe to full Bun + Vitest allowlist`;
      bunReason = `${allowlistLoaded.error}; failing safe to full Bun shards`;
    } else {
      const allowlistSet = allowlistLoaded.set;
      finalBunTargetFiles = [
        ...new Set([
          ...BUN_RUNTIME_CANARY_TESTS,
          ...(vitest.bunPartitionTests ?? []),
        ]),
      ].filter((file) => !allowlistSet.has(file)).sort();
      bunReason = `localized PR uses targeted Bun leg (${(vitest.bunPartitionTests ?? []).length} non-allowlist affected/core-canary + ${BUN_RUNTIME_CANARY_TESTS.length} runtime canaries = ${finalBunTargetFiles.length} unique file(s))`;
    }
  }

  return {
    runBinaries: binary.runBinaries,
    docsOnly: docs.docsOnly,
    bunMode: finalBunMode,
    vitestMode: finalVitestMode,
    vitestPartition: VITEST_PARTITION_MODE,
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
    vitestReason: finalVitestReason,
    vitestFallbackReason: finalVitestFallbackReason,
    changedCount: binary.changedCount,
    matched: binary.matched,
    nonDocFiles: docs.nonDocFiles,
    bunFullMatched: bun.bunFullMatched,
    bunTargetFiles: finalBunTargetFiles,
    vitestFullMatched: vitest.vitestFullMatched,
    vitestDisallowedFiles: vitest.vitestDisallowedFiles,
    vitestAffectedTests: vitest.vitestAffectedTests,
    vitestTargetFiles: finalVitestTargetFiles,
    changedUnitTests: bun.changedUnitTests,
  };
}

function main(env = process.env) {
  const decision = decideCiGates({
    // GITHUB_EVENT_NAME is a reserved Actions variable and cannot be overridden
    // by workflow `env:`. Reusable dispatch therefore supplies CI_EVENT_NAME;
    // direct PR/push runs and local invocation retain the standard fallback.
    eventName: env.CI_EVENT_NAME || env.GITHUB_EVENT_NAME || '',
    cwd: process.cwd(),
    baseRef: env.PR_BASE_REF || env.GITHUB_BASE_REF || '',
    baseSha: env.PR_BASE_SHA || '',
    headSha: env.PR_HEAD_SHA || '',
  });

  const runBinaries = decision.runBinaries ? 'true' : 'false';
  const docsOnly = decision.docsOnly ? 'true' : 'false';
  const bunMode = decision.bunMode;
  const vitestMode = decision.vitestMode;
  const vitestPartition = decision.vitestPartition;
  console.log(`[ci-gate] run_binaries=${runBinaries} docs_only=${docsOnly} bun_mode=${bunMode} vitest_mode=${vitestMode} vitest_partition=${vitestPartition} (strategy=${decision.strategy})`);
  console.log(`[ci-gate] binaries: ${decision.reason}`);
  console.log(`[ci-gate] docs: ${decision.docsReason}`);
  console.log(`[ci-gate] bun: ${decision.bunReason}`);
  console.log(`[ci-gate] vitest: ${decision.vitestReason}`);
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
  if (decision.vitestFullMatched.length > 0) {
    console.log('[ci-gate] full-vitest-matched files:');
    for (const entry of decision.vitestFullMatched) {
      console.log(`  - ${entry.file} [${entry.rule}]`);
    }
  }
  if (decision.vitestDisallowedFiles.length > 0) {
    console.log('[ci-gate] vitest-outside-allowlist files:');
    for (const file of decision.vitestDisallowedFiles) {
      console.log(`  - ${file}`);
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
  if (vitestMode === 'targeted' && env.VITEST_TARGET_FILES_OUT) {
    mkdirSync(dirname(env.VITEST_TARGET_FILES_OUT), { recursive: true });
    writeFileSync(env.VITEST_TARGET_FILES_OUT, `${decision.vitestTargetFiles.join('\n')}\n`, 'utf8');
    console.log(`[ci-gate] wrote ${decision.vitestTargetFiles.length} targeted Vitest allowlist test path(s) to ${env.VITEST_TARGET_FILES_OUT}`);
  }

  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `run_binaries=${runBinaries}\ndocs_only=${docsOnly}\nbun_mode=${bunMode}\nvitest_mode=${vitestMode}\nvitest_partition=${vitestPartition}\n`,
      'utf8',
    );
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
