#!/usr/bin/env node
/**
 * Standalone Vitest/Bun partition completeness gate (PR #4367 R2 fix for the
 * review findings where a new test under test/helpers|fixtures|__snapshots__
 * or the deletion of the allowlist guard could silently run on neither leg).
 *
 * Unlike test/vitest-only-allowlist.test.ts (a suite file that itself lives in
 * the Bun partition and can be deleted/renamed), this checker is a dependency-free
 * Node script invoked by a dedicated step of the required `build` job on every
 * PR and master push. It verifies the FILE-SET invariants that the two CI legs
 * rely on:
 *
 *   1. Every file Vitest's `unit` project would collect (recursive `test/`
 *      `*.test.ts` / `*.spec.ts`, minus e2e-browser, `*.e2e.ts` and
 *      node_modules) is accounted for by exactly one legitimate channel: the
 *      Bun collector universe (whose content-deferred subset equals
 *      test/vitest-only-allowlist.json and is enforced by the guard suite),
 *      the checked-in allowlist (Vitest leg), or the explicit
 *      REGISTERED_CHILD_PROCESS_FIXTURES registry (fixture files spawned by a
 *      top-level test, never standalone suites).
 *   2. The partition guard suite still exists and is wired into the canary lists.
 *   3. ci.yml actually invokes this checker.
 *   4. The allowlist stays at or below VITEST_ONLY_ALLOWLIST_MAX_FILES; shrinking
 *      is encouraged, while growth beyond the ratchet fails the required build.
 *
 * The content-level invariant "allowlist == files the Bun selector defers" is
 * enforced by test/vitest-only-allowlist.test.ts on the Bun leg; this script
 * intentionally needs no TypeScript loader or installed dependencies.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

import { collectBunTestFiles, diffDeferredAllowlist } from './bun-test-shards.mjs';
import { loadVitestOnlyAllowlist } from './duration-shards.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const PARTITION_GUARD_REL = 'test/vitest-only-allowlist.test.ts';
export const ALLOWLIST_REL = 'test/vitest-only-allowlist.json';
export const CI_WORKFLOW_REL = '.github/workflows/ci.yml';
export const TRIGGER_SCRIPT_REL = 'scripts/ci-binary-trigger.mjs';
export const CHECKER_REL = 'scripts/check-vitest-partition.mjs';

/**
 * Hard ratchet for the Vitest-only partition. Reducing the list is always
 * allowed; growing past the post-Wave-1 snapshot fails the required build gate.
 * An intentional future exception must lower migration debt first or explicitly
 * change this reviewed boundary together with its justification.
 */
export const VITEST_ONLY_ALLOWLIST_MAX_FILES = 468;

/**
 * @param {readonly string[]} allowlist
 * @param {number} [maxFiles]
 * @returns {string[]} human-readable ratchet violations
 */
export function checkAllowlistRatchet(allowlist, maxFiles = VITEST_ONLY_ALLOWLIST_MAX_FILES) {
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) {
    throw new Error(`Vitest-only allowlist ratchet must be a non-negative integer, got ${maxFiles}`);
  }
  return allowlist.length > maxFiles
    ? [`Vitest-only allowlist ratchet: ${allowlist.length} files exceeds the ${maxFiles}-file cap; migrate tests to Bun instead of growing the Vitest-only partition`]
    : [];
}

/**
 * Child-process fixtures that match the Vitest unit glob but are not standalone
 * suites: they are spawned (often with a deliberately failing/marker scenario)
 * by a top-level test in the Bun partition. A new `*.test.ts` added under
 * test/helpers, test/fixtures or test/__snapshots__ MUST be registered here with
 * its driver; otherwise the checker fails instead of letting the file fall
 * through both CI legs.
 */
export const REGISTERED_CHILD_PROCESS_FIXTURES = Object.freeze([
  Object.freeze({
    file: 'test/fixtures/bridge-marker-upsert-lock-race.test.ts',
    driver: 'test/bridge-reply-marker-once.test.ts',
    note: 'spawned as a child-process marker upsert/lock race probe by bridge-reply-marker-once',
  }),
]);

/**
 * Mirror the `unit` project include/exclude in vitest.config.ts:
 * recursive `test/` `*.test.ts` / `*.spec.ts` files; exclude the
 * `test/e2e-browser` directory, `*.e2e.ts` files and `node_modules`.
 * Unlike collectBunTestFiles, the helpers/fixtures/__snapshots__ directory
 * names are NOT excluded here — a `*.test.ts` placed there is collected by
 * Vitest discovery and must be reconciled by the partition rules.
 *
 * @param {string} root repo root (or synthetic temp root in tests)
 * @returns {string[]} repo-relative posix paths, sorted
 */
export function collectVitestUnitTestFiles(root = REPO_ROOT) {
  const testDir = join(root, 'test');
  const found = [];
  const walk = (current, relDir) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        // vitest.config.ts excludes test/e2e-browser/** (top-level test dir).
        if (rel === 'test/e2e-browser') continue;
        walk(full, rel);
      } else if (/\.(?:test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith('.e2e.ts')) {
        found.push(rel.split(sep).join('/'));
      }
    }
  };
  walk(testDir, 'test');
  return found.sort();
}

/**
 * Pure reconciliation of the three file universes. Returns human-readable
 * violations (empty array means the partition covers every Vitest-collected
 * file exactly through a legitimate channel).
 *
 * @param {{vitestFiles: string[], bunFiles: string[], allowlist: string[], registeredFixtures?: readonly {file: string}[]}} args
 * @returns {string[]}
 */
export function reconcileTestUniverse({
  vitestFiles,
  bunFiles,
  allowlist,
  registeredFixtures = REGISTERED_CHILD_PROCESS_FIXTURES,
}) {
  const violations = [];
  const allowSet = new Set(allowlist);
  const bunSet = new Set(bunFiles);
  const registered = new Set(registeredFixtures.map((entry) => entry.file));

  for (const file of allowlist) {
    if (!vitestFiles.includes(file)) {
      violations.push(`allowlist entry is missing on disk or not collected by the Vitest unit glob: ${file}`);
    }
  }

  for (const file of vitestFiles) {
    if (allowSet.has(file) || bunSet.has(file) || registered.has(file)) continue;
    violations.push(
      `unit test file ${file} is collected by Vitest discovery but is absent from the Bun collector, `
      + 'the Vitest-only allowlist and the registered child-process fixtures; it would run on neither CI leg. '
      + 'Move it to a collected test directory, add it to test/vitest-only-allowlist.json (if it needs Vitest-only APIs), '
      + 'or register it in REGISTERED_CHILD_PROCESS_FIXTURES with its driving test.',
    );
  }

  for (const fixture of registeredFixtures) {
    if (!vitestFiles.includes(fixture.file)) {
      violations.push(`registered child-process fixture is missing or not a Vitest unit glob file: ${fixture.file}`);
    }
  }

  return violations;
}

/**
 * Wiring/existence checks that make the completeness invariant independent of
 * the guard suite file itself.
 * @param {string} root
 * @returns {string[]}
 */
export function checkWiring(root = REPO_ROOT) {
  const violations = [];

  if (!existsSync(join(root, PARTITION_GUARD_REL))) {
    violations.push(
      `partition guard ${PARTITION_GUARD_REL} is missing or renamed; the allowlist/deferred-set equality guard must exist`,
    );
  }

  const triggerPath = join(root, TRIGGER_SCRIPT_REL);
  if (!existsSync(triggerPath)) {
    violations.push(`${TRIGGER_SCRIPT_REL} is missing`);
  } else {
    const triggerSource = readFileSync(triggerPath, 'utf8');
    if (!triggerSource.includes(`'${PARTITION_GUARD_REL}'`)) {
      violations.push(
        `${TRIGGER_SCRIPT_REL} no longer references ${PARTITION_GUARD_REL} in the Bun/Vitest canary lists`,
      );
    }
  }

  const ciPath = join(root, CI_WORKFLOW_REL);
  if (!existsSync(ciPath)) {
    violations.push(`${CI_WORKFLOW_REL} is missing`);
  } else {
    const ciSource = readFileSync(ciPath, 'utf8');
    if (!ciSource.includes(CHECKER_REL)) {
      violations.push(`${CI_WORKFLOW_REL} does not invoke ${CHECKER_REL} in a required job`);
    }
  }

  return violations;
}

/**
 * Run the REAL Bun deferral selector (`test/helpers/bun-leg-selectors.ts`, the
 * same source-text scan scripts/run-bun-tests.mjs uses) over the Bun-collected
 * files via a short-lived `bun -e` subprocess. This catches the R3 attack where
 * the guard suite itself becomes deferred (e.g. gains a `vi.hoisted` call) and
 * therefore stops running on either CI leg even though its path still exists.
 *
 * @param {string} root repo root
 * @param {readonly string[]} files repo-relative posix paths to scan
 * @returns {string[]} deferred repo-relative paths
 */
export function scanDeferredFilesWithBun(root = REPO_ROOT, files) {
  const scanProbe = [
    "const { isDeferredFromBunLeg } = await import('./test/helpers/bun-leg-selectors.ts');",
    "const { readFileSync } = await import('node:fs');",
    'const out = [];',
    "for (const file of JSON.parse(readFileSync(0, 'utf8') || '[]')) {",
    "  if (isDeferredFromBunLeg(readFileSync(file, 'utf8'))) out.push(file);",
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const result = spawnSync('bun', ['-e', scanProbe], {
    cwd: root,
    encoding: 'utf8',
    input: JSON.stringify(files),
    timeout: 120_000,
  });
  if (result.error) {
    throw new Error(`content-deferral scan failed to launch bun: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`content-deferral scan exited ${result.status}: ${(result.stderr || result.stdout || '').slice(0, 500)}`);
  }
  try {
    const parsed = JSON.parse(result.stdout || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch (error) {
    throw new Error(`content-deferral scan returned unparseable output: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Run all partition completeness checks against a repo root.
 * @param {{root?: string, allowlist?: string[], scanContentDeferral?: boolean, maxAllowlistFiles?: number}} [options]
 */
export function checkPartitionCompleteness({ root = REPO_ROOT, allowlist, scanContentDeferral = false, maxAllowlistFiles = VITEST_ONLY_ALLOWLIST_MAX_FILES } = {}) {
  const vitestFiles = collectVitestUnitTestFiles(root);
  const bunFiles = collectBunTestFiles(join(root, 'test'))
    .map((file) => relative(root, file).split(sep).join('/'));
  const resolvedAllowlist = allowlist ?? loadVitestOnlyAllowlist(join(root, ALLOWLIST_REL));

  const violations = [
    ...checkAllowlistRatchet(resolvedAllowlist, maxAllowlistFiles),
    ...reconcileTestUniverse({ vitestFiles, bunFiles, allowlist: resolvedAllowlist }),
    ...checkWiring(root),
  ];

  let contentDiff = null;
  if (scanContentDeferral) {
    const deferred = scanDeferredFilesWithBun(root, bunFiles);
    contentDiff = diffDeferredAllowlist(deferred, resolvedAllowlist);
    for (const file of contentDiff.extraDeferred) {
      violations.push(`content-deferral drift: ${file} is deferred by the real Bun selector but missing from the allowlist (the guard may have lost Bun eligibility)`);
    }
    for (const file of contentDiff.missingDeferred) {
      violations.push(`content-deferral drift: ${file} is allowlisted but no longer deferred by the Bun selector (stale entry)`);
    }
    for (const file of contentDiff.duplicateAllowlist) {
      violations.push(`content-deferral drift: duplicate allowlist entry ${file}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    counts: {
      vitestGlob: vitestFiles.length,
      bunCollected: bunFiles.length,
      allowlist: resolvedAllowlist.length,
      registeredFixtures: REGISTERED_CHILD_PROCESS_FIXTURES.length,
    },
    contentDiff,
  };
}

function main() {
  let result;
  try {
    result = checkPartitionCompleteness({ root: REPO_ROOT, scanContentDeferral: true });
  } catch (error) {
    console.error(`[vitest-partition] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (!result.ok) {
    for (const violation of result.violations) {
      console.error(`[vitest-partition] FAIL: ${violation}`);
    }
    console.error(`[vitest-partition] ${result.violations.length} partition completeness violation(s).`);
    process.exit(1);
  }
  const { vitestGlob, bunCollected, allowlist, registeredFixtures } = result.counts;
  console.log(
    `[vitest-partition] OK: ${vitestGlob} Vitest-unit files = ${bunCollected} Bun-collected + `
    + `${registeredFixtures} registered child-process fixture(s); ${allowlist}/${VITEST_ONLY_ALLOWLIST_MAX_FILES} allowlisted Vitest-only files (ratchet cap); `
    + 'guard and CI wiring present.',
  );
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main();
}
