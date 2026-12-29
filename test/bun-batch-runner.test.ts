import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allocateBunBatchDurations, BUN_BATCH_ONLY_FAILURE_MESSAGE, bunBatchWallLimit, chunkBunTestFilesByDuration,
  parseBunBatchJunit, parseBunBatchSummary, resolveBunTestBatchSize, runBunGroup,
} from '../scripts/bun-test-batch.mjs';
import {
  bunSuiteHash, classifyBunTestFile, partitionBunTestFiles,
  selectBunTargetFiles, writeBunTimingReport,
} from '../scripts/bun-test-shards.mjs';
import { mergeBunShardReports } from '../scripts/merge-bun-test-timings.mjs';

const files = ['test/a.test.ts', 'test/b.test.ts'];

function junit(entries: Array<{ file: string; tests?: number; skipped?: number; time?: number; nested?: boolean }>) {
  return `<?xml version="1.0"?><testsuites>${entries.map(entry => {
    const attributes = `file="${entry.file}" tests="${entry.tests ?? 1}" skipped="${entry.skipped ?? 0}" failures="0" time="${entry.time ?? 0.1}"`;
    return entry.nested
      ? `<testsuite ${attributes}><testsuite ${attributes} line="2" tests="1" failures="0" time="0.01"/></testsuite>`
      : `<testsuite ${attributes}/>`;
  }).join('')}</testsuites>`;
}

describe('conservative Bun batch classification', () => {
  it('allows pure unit tests and always isolates integration filenames and manual entries', () => {
    expect(classifyBunTestFile('test/pure.test.ts', "import { expect, it } from 'vitest'; it('works', () => expect(1).toBe(1));").batchable).toBe(true);
    expect(classifyBunTestFile('test/pure.integration.test.ts', 'it("works", () => {});').batchable).toBe(false);
    expect(classifyBunTestFile('test/special.test.ts', 'it("works", () => {});', new Set(['test/special.test.ts'])).batchable).toBe(false);
  });

  it.each([
    'test/execution-capacity-birth-fixture-hygiene.test.ts',
    'test/guard-adequacy-224a.test.ts',
    'test/qoder-runner.test.ts',
    'test/atomcode-runner.test.ts',
    'test/vitest-only-allowlist.test.ts',
  ])('keeps explicitly isolated files out of shared batches: %s', file => {
    expect(classifyBunTestFile(file, 'it("owns its process", () => {});')).toMatchObject({
      batchable: false, reasons: ['BUN_ISOLATED_FILES'],
    });
  });

  it('pins worker-atomcode-program-status integration suite in BUN_ISOLATED_FILES', () => {
    const result = classifyBunTestFile(
      'test/worker-atomcode-program-status.integration.test.ts',
      'it("owns its process", () => {});',
    );
    expect(result.batchable).toBe(false);
    expect(result.reasons).toContain('BUN_ISOLATED_FILES');
  });

  it.each([
    'vi.mock("module", () => ({}));',
    'mock.module("module", () => ({}));',
    'vi.doMock("module");',
    'mock(() => 1);',
    'vi.spyOn(service, "run");',
    'process.chdir("/tmp");',
    'process.env.FEATURE = "on";',
    'process.env[FEATURE] = "on";',
    'delete process.env.FEATURE;',
    'delete process.env[FEATURE];',
    'globalThis[GLOBAL_KEY] = "polluted";',
    'globalThis.fetch = async () => new Response();',
    'fetch = async () => new Response();',
    'setTimeout = (() => 0) as typeof setTimeout;',
    'Date.now = () => 0;',
    'vi.setSystemTime(new Date(0));',
    'vi.useFakeTimers();',
    'vi.stubGlobal("fetch", async () => new Response());',
    'process.on("exit", () => {});',
    'Object.assign(globalThis, { fetch: async () => new Response() });',
    'v.mock("aliased-namespace", () => ({}));',
    "import { runWorkerHarness } from './helpers/worker-function-harness.js';",
    "import { makeHarness } from '../helpers/worker-function-harness';",
  ])('isolates process or module state mutation: %s', source => {
    expect(classifyBunTestFile('test/stateful.test.ts', source).batchable).toBe(false);
  });

  it('keeps non-harness pure imports batchable', () => {
    const source = "import { helper } from './helpers/other-helper.js';\nit('pure', () => expect(1).toBe(1));";
    expect(classifyBunTestFile('test/pure.test.ts', source).batchable).toBe(true);
  });

  it.each([
    'clearPlatformBinding();',
    'removePlatformBinding();',
    'unbindPlatformAtomic({ mode: "all" });',
    'writePlatformBinding(binding);',
    'upsertPlatformBinding(binding);',
    'setPrimaryPlatformBinding("https://p.example.com");',
    'setPlatformTeams([]);',
    'bindingStore.upsertPlatformBinding(binding);',
  ])('isolates the process-global platform binding mutation: %s', source => {
    const result = classifyBunTestFile('test/binding-writer.test.ts', source);
    expect(result.batchable).toBe(false);
    expect(result.reasons).toEqual(expect.arrayContaining([
      expect.stringMatching(/^stateful call .*(clearPlatformBinding|removePlatformBinding|unbindPlatformAtomic|writePlatformBinding|upsertPlatformBinding|setPrimaryPlatformBinding|setPlatformTeams)\(\)$/),
    ]));
  });

  it('keeps platform binding READS batchable (positive control for the mutator rule)', () => {
    const source = [
      "import { readPlatformBinding, readPlatformBindingRevision } from '../src/platform/binding.js';",
      "it('reads only', () => { readPlatformBinding(); expect(readPlatformBindingRevision()).toBe(0); });",
    ].join('\n');
    expect(classifyBunTestFile('test/binding-reader.test.ts', source)).toEqual(expect.objectContaining({ batchable: true, reasons: [] }));
  });

  it('does not classify comments, strings, local functions, or reads as mutations', () => {
    const source = `
      // vi.mock("comment-only");
      const example = 'mock.module("string-only")';
      const value = process.env.HOME;
      function mock() { return value; }
      it('documents examples', () => expect([example, mock()]).toBeTruthy());
    `;
    // The explicit bare mock() rule is conservative even for a local function.
    expect(classifyBunTestFile('test/local-mock.test.ts', source).batchable).toBe(false);
    const pureSource = source.replace('function mock()', 'function build()').replace('[example, mock()]', '[example, build()]');
    expect(classifyBunTestFile('test/documentation.test.ts', pureSource).batchable).toBe(true);
  });

  it.each([
    'config.session.dataDir = tempDir;',
    '(config.session as any).dataDir = tempDir;',
    "config['session']['dataDir'] = tempDir;",
    'hostConfig.session.dataDir = tempDir;',
    'const { session } = config; session.dataDir = tempDir;',
  ])('isolates process-global session dataDir writes: %s', source => {
    const result = classifyBunTestFile('test/data-dir-writer.test.ts', source);
    expect(result.batchable).toBe(false);
    expect(result.reasons).toContain('config.session.dataDir write maps to process-global SESSION_DATA_DIR');
  });

  it('keeps non-session dataDir fixture fields batchable (positive control)', () => {
    const source = [
      "const state = { dataDir: '/tmp/fixture' };",
      'state.dataDir = tempDir;',
      "const read = config.session.dataDir;",
      'it("reads", () => expect(read).toBeTruthy());',
    ].join('\n');
    expect(classifyBunTestFile('test/data-dir-reader.test.ts', source).batchable).toBe(true);
  });

  it('isolates the adopt-only guard writer that tripped the shared Bun data-dir fence', () => {
    // CI run 52083044599 shard 3/12: this file's beforeAll pointed
    // config.session.dataDir at a mkdtemp sibling of the fence root; a later
    // file's import-time guard rejected the whole shared batch. Pin the real
    // file (not a synthetic copy) so a future reword of its setup cannot slip.
    const file = 'test/existing-app-server-adopt-guard.test.ts';
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    const result = classifyBunTestFile(file, source);
    expect(result.batchable).toBe(false);
    expect(result.reasons).toContain('config.session.dataDir write maps to process-global SESSION_DATA_DIR');
  });

  it('partitions the exact --files-from selection without adding absent files', () => {
    const selection = selectBunTargetFiles(files, ['./test/b.test.ts', 'test/a.test.ts', 'test/missing.test.ts']);
    const sources: Record<string, string> = {
      'test/a.test.ts': 'it("pure", () => {});',
      'test/b.test.ts': 'vi.mock("stateful");',
    };
    const plan = partitionBunTestFiles(selection.selected, file => sources[file]!);
    expect(plan.batchable).toEqual(['test/a.test.ts']);
    expect(plan.isolated).toEqual(['test/b.test.ts']);
    expect(selection.skipped).toEqual(['test/missing.test.ts']);
  });
});

describe('Bun batch execution evidence and timings', () => {
  it('validates batch sizes', () => {
    expect(resolveBunTestBatchSize(undefined)).toBe(50);
    expect(resolveBunTestBatchSize('1')).toBe(1);
    expect(resolveBunTestBatchSize('60')).toBe(60);
    for (const invalid of ['0', '-1', '1.5', 'abc', '201']) expect(() => resolveBunTestBatchSize(invalid)).toThrow();
  });

  it('caps batches by recorded duration without dropping files or splitting a heavy file', () => {
    const durations: Record<string, number> = { a: 6, b: 4, c: 8, d: 2, e: 1, heavy: 20 };
    const input = ['a', 'b', 'c', 'd', 'e', 'heavy'];
    const groups = chunkBunTestFilesByDuration(input, 50, file => durations[file]!, 10);
    expect(groups).toEqual([['a', 'b'], ['c', 'd'], ['e'], ['heavy']]);
    expect(groups.flat()).toEqual(input);
    for (const group of groups) {
      const seconds = group.reduce((sum, file) => sum + durations[file]!, 0);
      expect(seconds <= 10 || group.length === 1).toBe(true);
    }
    // The count cap still applies even when every file is tiny.
    expect(chunkBunTestFilesByDuration(input, 2, () => 0.1, 100)).toEqual([['a', 'b'], ['c', 'd'], ['e', 'heavy']]);
    expect(chunkBunTestFilesByDuration([], 50, () => 1)).toEqual([]);
    expect(() => chunkBunTestFilesByDuration(['a'], 50, () => 0)).toThrow(/invalid Bun batch duration/);
    expect(() => chunkBunTestFilesByDuration(['a'], 50, () => 1, 0)).toThrow(/duration target/);
  });

  it('requires collected tests per file while accepting legitimate conditional skips', () => {
    const xml = junit([{ file: files[0]!, time: 0.2, nested: true }, { file: files[1]!, time: 0.1 }]);
    expect(parseBunBatchJunit(xml, files)).toEqual({ [files[0]!]: 0.2, [files[1]!]: 0.1 });
    expect(parseBunBatchJunit(junit(files.map(file => ({ file, tests: 1, skipped: 1 }))), files)).toEqual({
      [files[0]!]: 0.1, [files[1]!]: 0.1,
    });
    expect(() => parseBunBatchJunit(junit([{ file: files[0]! }]), files)).toThrow(/omitted/);
    expect(() => parseBunBatchJunit(junit(files.map(file => ({ file, tests: 0 }))), files)).toThrow(/test\/skip counts/);
    expect(() => parseBunBatchJunit(junit(files.map(file => ({ file, tests: 1, skipped: 2 }))), files)).toThrow(/test\/skip counts/);
    expect(() => parseBunBatchJunit(junit([...files.map(file => ({ file })), { file: 'test/extra.test.ts' }]), files)).toThrow(/unexpected/);
  });

  it('bounds batch walls to two legacy file walls', () => {
    expect(bunBatchWallLimit(1, 100)).toBe(100);
    expect(bunBatchWallLimit(2, 100)).toBe(200);
    expect(bunBatchWallLimit(50, 100)).toBe(200);
  });

  it('checks the aggregate summary and preserves total wall time in per-file durations', () => {
    expect(() => parseBunBatchSummary('Ran 3 tests across 2 files.', 2)).not.toThrow();
    expect(() => parseBunBatchSummary('Ran 0 tests across 2 files.', 2)).toThrow(/zero/);
    expect(() => parseBunBatchSummary('Ran 3 tests across 1 file.', 2)).toThrow(/expected 2/);
    expect(() => parseBunBatchSummary('3 pass', 2)).toThrow(/no aggregate/);
    const durations = allocateBunBatchDurations(files, 6, { [files[0]!]: 2, [files[1]!]: 1 });
    expect(durations).toEqual({ [files[0]!]: 3.5, [files[1]!]: 2.5 });
    expect(Object.values(durations).reduce((sum, seconds) => sum + seconds, 0)).toBe(6);
  });

  it('writes merge-compatible per-file timing evidence after a successful batch', async () => {
    const outcome = await runBunGroup(files, {
      runBatch: async () => ({ ok: true, seconds: 2, fileSeconds: { [files[0]!]: 1.25, [files[1]!]: 0.75 } }),
      runOne: async () => { throw new Error('a green batch must not retry'); },
    });
    const dir = mkdtempSync(join(tmpdir(), 'bun-batch-timing-test-'));
    try {
      const output = join(dir, 'timings.json');
      writeBunTimingReport(output, {
        schemaVersion: 1, runtime: 'bun', revision: 'revision', runId: 'run', complete: true,
        shard: { index: 1, count: 1 }, suite: { count: files.length, hash: bunSuiteHash(files) },
        plannedCount: files.length,
        files: outcome.results.map(result => ({ file: result.file, seconds: result.seconds, ok: result.ok })),
      });
      const report = JSON.parse(readFileSync(output, 'utf8'));
      expect(report.files).toHaveLength(2);
      expect(mergeBunShardReports([report], 1).files).toEqual({ [files[0]!]: 1.25, [files[1]!]: 0.75 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Bun batch failure attribution', () => {
  it('uses per-file durations without isolated retries on the success path', async () => {
    let retries = 0;
    const outcome = await runBunGroup(files, {
      runBatch: async () => ({ ok: true, seconds: 3, fileSeconds: { [files[0]!]: 1, [files[1]!]: 2 } }),
      runOne: async (file: string) => { retries += 1; return { file, ok: true, seconds: 1 }; },
    });
    expect(retries).toBe(0);
    expect(outcome.results.map(result => [result.file, result.ok, result.seconds])).toEqual([
      [files[0], true, 1], [files[1], true, 2],
    ]);
  });

  it('retries a failed batch separately and attributes only real isolated failures', async () => {
    const retried: string[] = [];
    let announced = 0;
    const outcome = await runBunGroup(files, {
      runBatch: async () => ({ ok: false, seconds: 4, out: 'batch failed', signal: 'SIGKILL' }),
      onBatchFailure: () => { announced += 1; },
      runOne: async (file: string) => {
        retried.push(file);
        return { file, ok: file !== files[0], seconds: file === files[0] ? 1 : 2, out: file === files[0] ? 'real failure' : '' };
      },
    });
    expect(announced).toBe(1);
    expect(retried).toEqual(files);
    expect(outcome.batchOnlyFailure).toBe(false);
    expect(outcome.results.map(result => [result.file, result.ok, result.seconds])).toEqual([
      [files[0], false, 3], [files[1], true, 4],
    ]);
  });

  it('fails the whole batch when every isolated retry passes instead of producing false green', async () => {
    const provisional: Array<{ file: string; ok: boolean }> = [];
    const outcome = await runBunGroup(files, {
      runBatch: async () => ({ ok: false, seconds: 2, out: 'hidden interaction' }),
      runOne: async (file: string) => ({ file, ok: true, seconds: 1, out: 'isolated pass' }),
      onRetryResult: (result: { file: string; ok: boolean }) => { provisional.push({ file: result.file, ok: result.ok }); },
    });
    expect(outcome.batchOnlyFailure).toBe(true);
    expect(provisional).toEqual(files.map(file => ({ file, ok: true })));
    expect(outcome.results.every(result => !result.ok && result.failureKind === 'batch-only')).toBe(true);
    expect(outcome.results.map(result => result.seconds)).toEqual([2, 2]);
    expect(outcome.results[0]!.out).toBe(BUN_BATCH_ONLY_FAILURE_MESSAGE);
    expect(outcome.results[0]!.out).toContain('BUN_ISOLATED_FILES');
  });

  it('keeps a one-file group on the original isolated path', async () => {
    let batches = 0;
    const outcome = await runBunGroup([files[0]!], {
      runBatch: async () => { batches += 1; throw new Error('unreachable'); },
      runOne: async (file: string) => ({ file, ok: true, seconds: 0.5 }),
    });
    expect(batches).toBe(0);
    expect(outcome.results).toEqual([{ file: files[0], ok: true, seconds: 0.5 }]);
  });
});
