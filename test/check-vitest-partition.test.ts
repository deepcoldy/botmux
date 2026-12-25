import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { diffDeferredAllowlist } from '../scripts/bun-test-shards.mjs';
import { loadVitestOnlyAllowlist } from '../scripts/duration-shards.mjs';
import {
  REGISTERED_CHILD_PROCESS_FIXTURES,
  checkAllowlistRatchet,
  checkPartitionCompleteness,
  collectVitestUnitTestFiles,
  reconcileTestUniverse,
  scanDeferredFilesWithBun,
} from '../scripts/check-vitest-partition.mjs';

const ROOT = resolve(import.meta.dirname, '..');

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'check-vitest-partition-'));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return root;
}

describe('check-vitest-partition checker', () => {
  it('passes on the real repository partition with the registered fixture', () => {
    const result = checkPartitionCompleteness();
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    // Every Vitest-glob file is either in the Bun collector universe or is the
    // single explicitly registered child-process fixture.
    expect(result.counts.vitestGlob).toBe(
      result.counts.bunCollected + result.counts.registeredFixtures,
    );
    // The migration is complete: zero is now the expected steady state; the
    // exact deferred-set comparison remains the scanner-drift guard.
    expect(result.counts.allowlist).toBe(loadVitestOnlyAllowlist().length);
    expect(result.counts.allowlist).toBe(0);
    expect(REGISTERED_CHILD_PROCESS_FIXTURES.map((entry) => entry.file)).toContain(
      'test/fixtures/bridge-marker-upsert-lock-race.test.ts',
    );
  });

  it('ratchets the Vitest-only population: equal or smaller passes and growth fails', () => {
    expect(checkAllowlistRatchet(['test/a.test.ts', 'test/b.test.ts'], 2)).toEqual([]);
    expect(checkAllowlistRatchet(['test/a.test.ts'], 2)).toEqual([]);
    const violations = checkAllowlistRatchet(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'], 2);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('3 files exceeds the 2-file cap');
    expect(violations[0]).toContain('migrate tests to Bun');
    expect(checkAllowlistRatchet([], 0)).toEqual([]);
    expect(checkAllowlistRatchet(['test/a.test.ts'], 0)).toHaveLength(1);
    expect(() => checkAllowlistRatchet([], -1)).toThrow('non-negative integer');
  });

  it('enforces the ratchet through the full checker rather than only its pure helper', () => {
    const result = checkPartitionCompleteness({
      allowlist: ['test/synthetic-vitest-only.test.ts'],
      maxAllowlistFiles: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some(violation => violation.includes('Vitest-only allowlist ratchet'))).toBe(true);
  });

  it('flags a standalone failing test added under test/helpers that neither leg collects (review finding 1)', () => {
    const violations = reconcileTestUniverse({
      vitestFiles: ['test/a.test.ts', 'test/helpers/review-omission.test.ts'],
      bunFiles: ['test/a.test.ts'],
      allowlist: [],
      registeredFixtures: [],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('test/helpers/review-omission.test.ts');
    expect(violations[0]).toContain('neither CI leg');
  });

  it('flags a new unregistered file under test/fixtures or test/__snapshots__', () => {
    const fixtureViolations = reconcileTestUniverse({
      vitestFiles: ['test/fixtures/unknown-probe.test.ts'],
      bunFiles: [],
      allowlist: [],
      registeredFixtures: [],
    });
    expect(fixtureViolations.some((v) => v.includes('test/fixtures/unknown-probe.test.ts'))).toBe(true);

    const snapshotViolations = reconcileTestUniverse({
      vitestFiles: ['test/__snapshots__/snapshot-probe.test.ts'],
      bunFiles: [],
      allowlist: [],
      registeredFixtures: [],
    });
    expect(snapshotViolations.some((v) => v.includes('test/__snapshots__/snapshot-probe.test.ts'))).toBe(true);
  });

  it('accepts the explicitly registered child-process fixture', () => {
    const registered = REGISTERED_CHILD_PROCESS_FIXTURES[0]!;
    const violations = reconcileTestUniverse({
      vitestFiles: ['test/bridge-reply-marker-once.test.ts', registered.file],
      bunFiles: ['test/bridge-reply-marker-once.test.ts'],
      allowlist: [],
    });
    expect(violations).toEqual([]);
  });

  it('flags allowlist entries that are missing from the Vitest glob', () => {
    const violations = reconcileTestUniverse({
      vitestFiles: ['test/a.test.ts'],
      bunFiles: ['test/a.test.ts'],
      allowlist: ['test/gone.test.ts'],
    });
    expect(violations.some((v) => v.includes('test/gone.test.ts'))).toBe(true);
  });

  it('fails wiring checks when the guard, trigger references, or CI step are absent (review finding 2)', () => {
    const root = makeRoot({ 'test/a.test.ts': 'export {};\n' });
    const result = checkPartitionCompleteness({ root, allowlist: [] });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('vitest-only-allowlist.test.ts is missing'))).toBe(true);
    expect(result.violations.some((v) => v.includes('scripts/ci-binary-trigger.mjs is missing'))).toBe(true);
    expect(result.violations.some((v) => v.includes('.github/workflows/ci.yml is missing'))).toBe(true);
  });

  it('collects the Vitest unit glob including helpers tests but excluding e2e paths', () => {
    const root = makeRoot({
      'test/helpers/helper-probe.test.ts': 'export {};\n',
      'test/unit.test.ts': 'export {};\n',
      'test/e2e-browser/browser-probe.test.ts': 'export {};\n',
      'test/flows.e2e.ts': 'export {};\n',
    });
    const files = collectVitestUnitTestFiles(root);
    expect(files).toContain('test/helpers/helper-probe.test.ts');
    expect(files).toContain('test/unit.test.ts');
    expect(files).not.toContain('test/e2e-browser/browser-probe.test.ts');
    expect(files).not.toContain('test/flows.e2e.ts');
  });
});

describe('deferred-set vs allowlist equality gate (R3 guard-eligibility hole)', () => {
  it('reports no drift when the real deferred set equals the allowlist', () => {
    const allowlist = ['test/a.test.ts', 'test/b.test.ts'];
    const diff = diffDeferredAllowlist(allowlist, allowlist);
    expect(diff).toEqual({ extraDeferred: [], missingDeferred: [], duplicateAllowlist: [] });
  });

  it('flags the guard itself turning deferred plus a new deferred probe missing from the allowlist (review finding 3)', () => {
    const guard = 'test/vitest-only-allowlist.test.ts';
    const probe = 'test/zz-r3-deferred.test.ts';
    const allowlist = ['test/a.test.ts', 'test/b.test.ts'];
    const diff = diffDeferredAllowlist(['test/a.test.ts', 'test/b.test.ts', guard, probe], allowlist);
    expect(diff.extraDeferred).toEqual([guard, probe]);
    expect(diff.missingDeferred).toEqual([]);
  });

  it('flags allowlisted entries the selector no longer defers (stale entries) and duplicates', () => {
    const diff = diffDeferredAllowlist(['test/a.test.ts'], ['test/a.test.ts', 'test/stale.test.ts', 'test/a.test.ts']);
    expect(diff.missingDeferred).toEqual(['test/stale.test.ts']);
    expect(diff.duplicateAllowlist).toEqual(['test/a.test.ts']);
    expect(diff.extraDeferred).toEqual([]);
  });

  it('runs the real selector subprocess and distinguishes deferred fixtures from runnable suites', () => {
    const allowlistedSample = loadVitestOnlyAllowlist().slice(0, 1);
    const fixtureRoot = makeRoot({
      'deferred-probe.ts': "vi.doMock('./dep.js', () => ({}));\n",
    });
    const deferredFixture = join(fixtureRoot, 'deferred-probe.ts');
    const deferredSample = scanDeferredFilesWithBun(ROOT, [
      'test/vitest-only-allowlist.test.ts',
      deferredFixture,
      ...allowlistedSample,
      'test/check-vitest-partition.test.ts',
    ]);
    // Keep a positive real-subprocess fixture after the checked-in allowlist
    // reaches zero; any future allowlisted file must still be detected too.
    expect(new Set(deferredSample)).toEqual(new Set([deferredFixture, ...allowlistedSample]));
    expect(deferredSample).not.toContain('test/vitest-only-allowlist.test.ts');
    expect(deferredSample).not.toContain('test/check-vitest-partition.test.ts');
  }, 60_000);
});
