import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { collectBunTestFiles } from '../scripts/bun-test-shards.mjs';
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

/**
 * Mirror vitest.config.ts `unit` project include/exclude (`test/**\/*.{test,spec}.ts`
 * minus `test/e2e-browser/**`, `**\/*.e2e.ts`, `node_modules/**`).
 */
function collectVitestUnitProjectFiles(dir = 'test'): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (rel === 'test/e2e-browser' || entry.name === 'node_modules') continue;
      found.push(...collectVitestUnitProjectFiles(rel));
    } else if (/\.(?:test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith('.e2e.ts')) {
      found.push(rel);
    }
  }
  return found.sort();
}

describe('checked-in Vitest-only allowlist', () => {
  it('exactly matches the files selected by the real Bun deferral logic', () => {
    const testFiles = collectBunTestFiles();
    // Fail closed if collection itself breaks; an empty scan must never look green.
    expect(testFiles.length).toBeGreaterThan(500);
    const deferredFiles = scanVitestOnlyTestFiles(testFiles);
    expect(deferredFiles.length).toBeGreaterThan(0);
    const allowlist = JSON.parse(readFileSync(ALLOWLIST_URL, 'utf8')) as string[];

    const violations = validateVitestOnlyAllowlist({ allowlist, testFiles, deferredFiles });
    expect(formatVitestOnlyAllowlistViolations(violations)).toEqual([]);
  }, 30_000);

  it('proves 100% disjoint partition coverage: unitTests = bunRunnable ∪ vitestAllowlist (0 gaps, 0 duplicates)', () => {
    const allUnitTests = collectBunTestFiles();
    const deferredSet = new Set(scanVitestOnlyTestFiles(allUnitTests).map(entry => entry.file));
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

    // 4. Vitest unit-project glob agrees with collectBunTestFiles() for every non-fixture directory.
    //    Files under test/fixtures/ (e.g. child-process probes gated by skipIf) are helper fixtures
    //    driven by top-level tests inside bunRunnable, never standalone unit suites.
    const vitestUnitGlob = collectVitestUnitProjectFiles();
    const allUnitSet = new Set(allUnitTests);
    const vitestOnlyNonFixture = vitestUnitGlob.filter(
      file => !allUnitSet.has(file) && !file.startsWith('test/fixtures/') && !file.startsWith('test/helpers/') && !file.startsWith('test/__snapshots__/'),
    );
    expect(vitestOnlyNonFixture).toEqual([]);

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
