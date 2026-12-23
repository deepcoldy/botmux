import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { collectBunTestFiles } from '../scripts/bun-test-shards.mjs';
import {
  checkPartitionCompleteness,
  collectVitestUnitTestFiles,
} from '../scripts/check-vitest-partition.mjs';
import {
  BUN_FULL_TRIGGER_RULES,
  BUN_RUNTIME_CANARY_TESTS,
  VITEST_CORE_CANARY_TESTS,
  matchBunFullTriggerPath,
} from '../scripts/ci-binary-trigger.mjs';
import { loadVitestOnlyAllowlist, planShards } from '../scripts/duration-shards.mjs';
import { isDeferredFromBunLeg } from './helpers/bun-leg-selectors.js';
import {
  formatVitestOnlyAllowlistViolations,
  scanVitestOnlyTestFiles,
  validateVitestOnlyAllowlist,
} from './helpers/vitest-only-allowlist.js';

const ALLOWLIST_URL = new URL('./vitest-only-allowlist.json', import.meta.url);
const GUARD_URL = new URL('./vitest-only-allowlist.test.ts', import.meta.url);
const ROOT = resolve(import.meta.dirname, '..');

// The real selector performs an AST pass and a scanner pass over every unit
// test. Compute this immutable repo snapshot once at module evaluation instead
// of charging the same full-repo scan to two independent 30s test budgets.
// This guard also owns a process boundary (BUN_ISOLATED_FILES), so concurrent
// batch siblings cannot multiply that scan's CPU cost.
const testFiles = collectBunTestFiles();
const deferredFiles = scanVitestOnlyTestFiles(testFiles);

describe('checked-in Vitest-only allowlist', () => {
  it('exactly matches the files selected by the real Bun deferral logic', () => {
    // Fail closed if test-file collection itself breaks; an empty test universe
    // must never look green (an empty deferred set is now the valid goal).
    expect(testFiles.length).toBeGreaterThan(500);
    const allowlist = JSON.parse(readFileSync(ALLOWLIST_URL, 'utf8')) as string[];
    // Empty is the completed migration state, not a collection failure; the
    // independent file-count floor above and selector behavior suites remain
    // responsible for rejecting a scanner that silently discovers nothing.
    expect(deferredFiles).toHaveLength(allowlist.length);

    const violations = validateVitestOnlyAllowlist({ allowlist, testFiles, deferredFiles });
    expect(formatVitestOnlyAllowlistViolations(violations)).toEqual([]);
  }, 30_000);

  it('proves 100% disjoint partition coverage: unitTests = bunRunnable ∪ vitestAllowlist (0 gaps, 0 duplicates)', () => {
    const allUnitTests = testFiles;
    const deferredSet = new Set(deferredFiles.map(entry => entry.file));
    const bunRunnable = allUnitTests.filter(file => !deferredSet.has(file));
    const vitestAllowlist = loadVitestOnlyAllowlist();

    const bunSet = new Set(bunRunnable);
    const allowSet = new Set(vitestAllowlist);

    // 1. Disjointness: zero duplicate execution between Bun and Vitest legs.
    const overlap = vitestAllowlist.filter(file => bunSet.has(file));
    expect(overlap).toEqual([]);

    // 2. Completeness: zero omitted files (allUnitTests \ (bun ∪ vitestAllowlist) = ∅).
    const union = new Set([...bunRunnable, ...vitestAllowlist]);
    const omitted = allUnitTests.filter(file => !union.has(file));
    expect(omitted).toEqual([]);
    expect(bunRunnable.length + vitestAllowlist.length).toBe(allUnitTests.length);

    // 3. Vitest shard planner over the allowlist covers 100% of allowlist files.
    const planned = planShards(vitestAllowlist, { files: {} }, 1)[0]!.files;
    expect(new Set(planned)).toEqual(allowSet);

    // 4. The FULL Vitest unit glob — including files under test/helpers,
    //    test/fixtures and test/__snapshots__, which collectBunTestFiles()
    //    excludes by directory name — must be reconciled by the production
    //    partition checker: every glob file is in the Bun collector, the
    //    allowlist, or the explicit registered child-process fixture registry.
    //    The same checker runs as an independent required `build` CI step, so
    //    deleting this guard suite cannot silently reopen the coverage gap.
    const vitestUnitGlob = collectVitestUnitTestFiles(ROOT);
    expect(vitestUnitGlob).toContain('test/fixtures/bridge-marker-upsert-lock-race.test.ts');
    const partitionCheck = checkPartitionCompleteness({ root: ROOT });
    expect(partitionCheck.violations).toEqual([]);
    expect(partitionCheck.ok).toBe(true);

    // 5. Anti-escape CI wiring:
    //    - This allowlist guard runs as a canary on EVERY targeted Bun PR so a newly added
    //      deferred test outside the allowlist can never silently bypass both legs.
    //    - Editing test/vitest-only-allowlist.json forces full Bun shards so any migrated
    //      file removed from the allowlist is verified on Bun immediately.
    expect(BUN_RUNTIME_CANARY_TESTS).toContain('test/vitest-only-allowlist.test.ts');
    expect(VITEST_CORE_CANARY_TESTS).toContain('test/vitest-only-allowlist.test.ts');
    expect(matchBunFullTriggerPath('test/vitest-only-allowlist.json')).toBeTruthy();
    expect(BUN_FULL_TRIGGER_RULES.some(rule => rule.exact.includes('test/vitest-only-allowlist.json'))).toBe(true);
  }, 30_000);

  it('is runnable by both Vitest and bun test', () => {
    expect(isDeferredFromBunLeg(readFileSync(GUARD_URL, 'utf8'))).toBe(false);
  });
});

describe('Vitest-only allowlist guard failures', () => {
  it('rejects a new deferred file and reports its path and matched API', () => {
    const file = 'test/new-module.test.ts';
    const reasons = ['vi.hoisted', 'importOriginal'];
    const violations = validateVitestOnlyAllowlist({
      allowlist: [],
      testFiles: [file],
      deferredFiles: [{ file, reasons }],
    });

    expect(violations).toEqual([{ kind: 'new-deferred', file, reasons }]);
    const [message] = formatVitestOnlyAllowlistViolations(violations);
    expect(message).toContain(file);
    expect(message).toContain('vi.hoisted');
    expect(message).toContain('importOriginal');
  });

  it('rejects entries whose test was deleted or migrated off the deferred set', () => {
    const deleted = 'test/deleted.test.ts';
    const migrated = 'test/migrated.test.ts';
    expect(validateVitestOnlyAllowlist({
      allowlist: [deleted, migrated],
      testFiles: [migrated],
      deferredFiles: [],
    })).toEqual([
      { kind: 'stale-missing', file: deleted },
      { kind: 'stale-migrated', file: migrated },
    ]);
  });

  it('rejects unsorted and duplicate entries even when their set is current', () => {
    const a = 'test/a.test.ts';
    const b = 'test/b.test.ts';
    expect(validateVitestOnlyAllowlist({
      allowlist: [b, a, a],
      testFiles: [a, b],
      deferredFiles: [{ file: a, reasons: ['existing'] }, { file: b, reasons: ['existing'] }],
    })).toEqual([
      { kind: 'out-of-order', file: a, previous: b },
      { kind: 'duplicate', file: a },
    ]);
  });
});
