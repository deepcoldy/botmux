import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  REGISTERED_CHILD_PROCESS_FIXTURES,
  checkPartitionCompleteness,
  collectVitestUnitTestFiles,
  reconcileTestUniverse,
} from '../scripts/check-vitest-partition.mjs';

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
    expect(result.counts.allowlist).toBeGreaterThan(500);
    expect(REGISTERED_CHILD_PROCESS_FIXTURES.map((entry) => entry.file)).toContain(
      'test/fixtures/bridge-marker-upsert-lock-race.test.ts',
    );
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
