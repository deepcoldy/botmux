import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createEvalEngine,
  type EvalCase,
  type EvalGateThresholds,
  type EvalKnowledgeSnapshot,
  type EvalRunResult,
  type EvalRunSummary,
  type TeamTraceAnalytics,
} from '../eval/index.js';

// Compile-time check matching CONTRACT.md Section 4 verbatim.
type ContractCreateEvalEngine = (opts: {
  evalDir: string;
  thresholds?: Partial<EvalGateThresholds>;
}) => {
  distillCase(trace: unknown, opts?: { feedbackVerdict?: string; correctionText?: string }): EvalCase;
  listCases(): EvalCase[];
  saveCase(c: EvalCase): void;
  deleteCase(caseId: string): boolean;
  computeAnalytics(traces: unknown[], feedbackEvents?: Array<{ verdict: string }>): TeamTraceAnalytics;
  runBenchmark(input: {
    baselineLabel: string;
    candidateLabel: string;
    wikiId?: string;
    cases?: EvalCase[];
    baselineSnapshot: EvalKnowledgeSnapshot;
    candidateSnapshot: EvalKnowledgeSnapshot;
    noisyRate?: number;
  }): EvalRunResult;
  listRuns(): EvalRunSummary[];
  getRun(runId: string): EvalRunResult | null;
};
const _contractCheck: ContractCreateEvalEngine = createEvalEngine;
void _contractCheck;

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'botmux-eval-test-'));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  delete (Object.prototype as Record<string, unknown>).polluted;
});

function sampleCase(caseId: string, title = 'order-api timeout'): EvalCase {
  return {
    caseId,
    schemaVersion: 1,
    createdAt: '2026-12-18T10:00:00.000Z',
    sourceTraceId: `src_${caseId}`,
    mode: 'oncall',
    title,
    tags: ['oncall', 'order-api'],
    difficulty: 'easy',
    inputSignal: 'order-api 504',
    keyEvidence: ['cfg-419'],
    expectedCheckpoints: [{ id: 'cp1', description: 'root', requiredTerms: ['cfg-419'], weight: 1 }],
    referenceConclusion: 'rollback cfg-419',
    baselineMetrics: { turnCount: 2, toolCallCount: 2, errorCount: 0 },
    trustScore: 0.9,
  };
}

describe('store security & createEvalEngine persistence', () => {
  it('returns empty results on non-existent evalDir without creating it', () => {
    const evalDir = join(tempRoot, 'missing-eval');
    const engine = createEvalEngine({ evalDir });

    expect(engine.listCases()).toEqual([]);
    expect(engine.listRuns()).toEqual([]);
    expect(engine.getRun('run_missing')).toBeNull();
    expect(engine.deleteCase('case_missing')).toBe(false);
    expect(existsSync(evalDir)).toBe(false);
  });

  it('persists cases and runs end-to-end and honors default vs explicit empty cases in runBenchmark', () => {
    const evalDir = join(tempRoot, 'eval');
    const engine = createEvalEngine({ evalDir });

    const c = engine.distillCase({
      traceId: 'trace-e2e-1',
      mode: 'oncall',
      status: 'closed',
      summary: { value: { signal: 'order-api 504', conclusion: '回滚 cfg-419' } },
      events: [],
      metrics: { toolCallCount: 3, errorCount: 0 },
    });
    engine.saveCase(c);
    expect(engine.listCases()).toHaveLength(1);
    expect(engine.listCases()[0]?.caseId).toBe(c.caseId);

    const runDefault = engine.runBenchmark({
      baselineLabel: 'empty',
      candidateLabel: 'v1',
      baselineSnapshot: { indexLines: 0, pages: [], skills: [] },
      candidateSnapshot: {
        indexLines: 2,
        pages: [{ path: 'p.md', title: 'order-api 504', summary: 'cfg-419', content: '回滚 cfg-419' }],
        skills: [],
      },
    });
    expect(runDefault.caseCount).toBe(1);

    // Explicit `cases: []` must NOT fall back to stored cases.
    const runEmpty = engine.runBenchmark({
      baselineLabel: 'empty',
      candidateLabel: 'v1',
      cases: [],
      baselineSnapshot: { indexLines: 0, pages: [], skills: [] },
      candidateSnapshot: { indexLines: 0, pages: [], skills: [] },
    });
    expect(runEmpty.caseCount).toBe(0);

    const summaries = engine.listRuns();
    expect(summaries).toHaveLength(2);
    expect('comparisons' in summaries[0]!).toBe(false);

    const fetched = engine.getRun(runDefault.runId);
    expect(fetched).toEqual(runDefault);

    expect(engine.deleteCase(c.caseId)).toBe(true);
    expect(engine.deleteCase(c.caseId)).toBe(false);
    expect(engine.listCases()).toEqual([]);
  });

  it('rejects path traversal, dots, slashes, control chars, and overlong IDs', () => {
    const engine = createEvalEngine({ evalDir: join(tempRoot, 'eval') });
    const badIds = [
      '../evil',
      '..',
      '.',
      'a/b',
      'a\\b',
      'case\x00id',
      'case\nid',
      'case id',
      '',
      'a'.repeat(129),
    ];

    for (const bad of badIds) {
      expect(() => engine.saveCase(sampleCase(bad))).toThrow();
      expect(() => engine.deleteCase(bad)).toThrow();
      expect(() => engine.getRun(bad)).toThrow();
    }

    expect(() => createEvalEngine({ evalDir: '' })).toThrow();
    expect(() => createEvalEngine({ evalDir: `${tempRoot}\x00bad` })).toThrow();
  });

  it('rejects symlinked evalDir, bucket dirs, record files, and hard links', () => {
    const outsideFile = join(tempRoot, 'secret.json');
    writeFileSync(outsideFile, JSON.stringify(sampleCase('evil')));

    // Symlinked evalDir itself.
    const realDir = join(tempRoot, 'real-eval');
    mkdirSync(realDir);
    const linkDir = join(tempRoot, 'link-eval');
    symlinkSync(realDir, linkDir);
    const linkEngine = createEvalEngine({ evalDir: linkDir });
    expect(() => linkEngine.listCases()).toThrow(/symlink/i);
    expect(() => linkEngine.saveCase(sampleCase('c1'))).toThrow(/symlink/i);

    // Symlinked cases bucket.
    const evalDir = join(tempRoot, 'eval');
    mkdirSync(evalDir);
    symlinkSync(realDir, join(evalDir, 'cases'));
    const engine = createEvalEngine({ evalDir });
    expect(() => engine.listCases()).toThrow(/symlink/i);
    expect(() => engine.saveCase(sampleCase('c1'))).toThrow(/symlink/i);

    // Symlinked file inside valid bucket.
    const evalDir2 = join(tempRoot, 'eval2');
    mkdirSync(join(evalDir2, 'cases'), { recursive: true });
    mkdirSync(join(evalDir2, 'runs'), { recursive: true });
    symlinkSync(outsideFile, join(evalDir2, 'cases', 'evil.json'));
    symlinkSync(outsideFile, join(evalDir2, 'runs', 'evil.json'));
    const engine2 = createEvalEngine({ evalDir: evalDir2 });
    expect(engine2.listCases()).toEqual([]); // skipped safely during listing
    expect(() => engine2.saveCase(sampleCase('evil'))).toThrow(/symlink/i);
    expect(() => engine2.deleteCase('evil')).toThrow(/symlink/i);
    expect(() => engine2.getRun('evil')).toThrow(/symlink/i);

    // Hard-linked file rejected on POSIX.
    if (process.platform !== 'win32') {
      const hardPath = join(evalDir2, 'runs', 'hard.json');
      linkSync(outsideFile, hardPath);
      expect(() => engine2.getRun('hard')).toThrow(/hard-linked/i);
    }
  });

  it('strips __proto__, constructor, and prototype keys on read and write', () => {
    const evalDir = join(tempRoot, 'eval-proto');
    mkdirSync(join(evalDir, 'cases'), { recursive: true });

    const maliciousJson = JSON.stringify(sampleCase('case_proto')).replace(
      '{',
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"x":1},',
    );
    writeFileSync(join(evalDir, 'cases', 'case_proto.json'), maliciousJson, 'utf8');

    const engine = createEvalEngine({ evalDir });
    const loaded = engine.listCases();
    expect(loaded).toHaveLength(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(loaded[0], '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(loaded[0], 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(loaded[0], 'prototype')).toBe(false);

    // Also strip when passed in-memory with defineProperty("__proto__") to saveCase.
    const dirty = sampleCase('case_proto_write') as unknown as Record<string, unknown>;
    Object.defineProperty(dirty, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    engine.saveCase(dirty as unknown as EvalCase);
    const reRead = engine.listCases().find((c) => c.caseId === 'case_proto_write');
    expect(reRead).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(reRead, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('deduplicates repeated/concurrent saves of the same caseId with no leftover tmp files', async () => {
    const evalDir = join(tempRoot, 'eval-concurrent');
    const engine = createEvalEngine({ evalDir });

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        Promise.resolve().then(() => engine.saveCase(sampleCase('case_dup', `title-${i}`))),
      ),
    );

    const cases = engine.listCases();
    expect(cases).toHaveLength(1);
    expect(cases[0]?.caseId).toBe('case_dup');
    expect(cases[0]?.title).toMatch(/^title-\d+$/);

    const files = readdirSync(join(evalDir, 'cases'));
    expect(files).toEqual(['case_dup.json']);
  });

  it('persists runBenchmarkAsync results and rejects records whose inner ID mismatches filename', async () => {
    const evalDir = join(tempRoot, 'eval-async');
    const engine = createEvalEngine({ evalDir });
    const run = await engine.runBenchmarkAsync({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [sampleCase('c1')],
      baselineSnapshot: { indexLines: 0, pages: [], skills: [] },
      candidateSnapshot: { indexLines: 1, pages: [], skills: [] },
      replayScorer: async ({ side }) => ({ score: side === 'baseline' ? 0.3 : 0.8 }),
    });
    expect(engine.getRun(run.runId)).toEqual(run);

    // Tampered filename vs inner runId/caseId.
    mkdirSync(join(evalDir, 'cases'), { recursive: true });
    writeFileSync(join(evalDir, 'cases', 'alias.json'), JSON.stringify(sampleCase('../evil')), 'utf8');
    expect(engine.listCases()).toEqual([]);

    const tamperedRun = { ...run, runId: '../evil' };
    writeFileSync(join(evalDir, 'runs', 'alias_run.json'), JSON.stringify(tamperedRun), 'utf8');
    expect(() => engine.getRun('alias_run')).toThrow(/Invalid EvalRunResult/);
  });
});
