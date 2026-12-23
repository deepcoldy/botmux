import { readFileSync } from 'node:fs';

import { getBunLegDeferralReasons } from './bun-leg-selectors.js';

export interface DeferredTestFile {
  file: string;
  reasons: readonly string[];
}

export type VitestOnlyAllowlistViolation =
  | { kind: 'new-deferred'; file: string; reasons: readonly string[] }
  | { kind: 'stale-missing'; file: string }
  | { kind: 'stale-migrated'; file: string }
  | { kind: 'duplicate'; file: string }
  | { kind: 'out-of-order'; file: string; previous: string };

/** Scan with the exact selector used by scripts/run-bun-tests.mjs. */
export function scanVitestOnlyTestFiles(testFiles: readonly string[]): DeferredTestFile[] {
  const deferred: DeferredTestFile[] = [];
  for (const file of testFiles) {
    const reasons = getBunLegDeferralReasons(readFileSync(file, 'utf8'));
    if (reasons.length > 0) deferred.push({ file, reasons });
  }
  return deferred;
}

/**
 * The checked-in list is a closed snapshot: new deferred files are rejected,
 * while deleted or migrated entries must be removed. Keeping this function pure
 * lets negative tests exercise each failure without mutating the real suite.
 */
export function validateVitestOnlyAllowlist(input: {
  allowlist: readonly string[];
  testFiles: readonly string[];
  deferredFiles: readonly DeferredTestFile[];
}): VitestOnlyAllowlistViolation[] {
  const { allowlist, testFiles, deferredFiles } = input;
  const violations: VitestOnlyAllowlistViolation[] = [];
  const allowed = new Set(allowlist);
  const known = new Set(testFiles);
  const current = new Map(deferredFiles.map(entry => [entry.file, entry]));

  for (const entry of [...deferredFiles].sort((a, b) => a.file.localeCompare(b.file))) {
    if (!allowed.has(entry.file)) {
      violations.push({ kind: 'new-deferred', file: entry.file, reasons: entry.reasons });
    }
  }
  for (const file of allowlist) {
    if (!known.has(file)) violations.push({ kind: 'stale-missing', file });
    else if (!current.has(file)) violations.push({ kind: 'stale-migrated', file });
  }
  for (let index = 1; index < allowlist.length; index += 1) {
    const previous = allowlist[index - 1]!;
    const file = allowlist[index]!;
    if (file === previous) violations.push({ kind: 'duplicate', file });
    else if (file < previous) violations.push({ kind: 'out-of-order', file, previous });
  }
  return violations;
}

export function formatVitestOnlyAllowlistViolations(
  violations: readonly VitestOnlyAllowlistViolation[],
): string[] {
  return violations.map(violation => {
    switch (violation.kind) {
      case 'new-deferred':
        return `NEW Vitest-only test: ${violation.file} (matched: ${violation.reasons.join(', ')}). `
          + 'Do not add it to test/vitest-only-allowlist.json. Use explicit dependency injection instead; '
          + 'do not use vi.hoisted, importOriginal, vi.resetModules, importActual, vi.doMock, vi.doUnmock, '
          + 'or a vi.mock factory with an original-module argument.';
      case 'stale-missing':
        return `STALE allowlist entry: ${violation.file} no longer exists as a unit test. `
          + 'Remove it from test/vitest-only-allowlist.json.';
      case 'stale-migrated':
        return `MIGRATED allowlist entry: ${violation.file} no longer matches the Bun deferral selector. `
          + 'Remove it from test/vitest-only-allowlist.json so the list only shrinks.';
      case 'duplicate':
        return `DUPLICATE allowlist entry: ${violation.file}. Keep one entry and preserve alphabetical order.`;
      case 'out-of-order':
        return `OUT-OF-ORDER allowlist entries: ${violation.previous} precedes ${violation.file}. `
          + 'Sort test/vitest-only-allowlist.json alphabetically.';
    }
  });
}
