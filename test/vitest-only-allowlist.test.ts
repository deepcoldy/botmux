import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { collectBunTestFiles } from '../scripts/bun-test-shards.mjs';
import { isDeferredFromBunLeg } from './helpers/bun-leg-selectors.js';
import {
  formatVitestOnlyAllowlistViolations,
  scanVitestOnlyTestFiles,
  validateVitestOnlyAllowlist,
} from './helpers/vitest-only-allowlist.js';

const ALLOWLIST_URL = new URL('./vitest-only-allowlist.json', import.meta.url);
const GUARD_URL = new URL('./vitest-only-allowlist.test.ts', import.meta.url);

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
