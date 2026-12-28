import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_BUNDLE_JSON_DEPTH } from '../src/cli/trace-redaction.js';
import {
  TRACE_BUNDLE_FORMAT,
  computeBundleEnvelopeSha256,
  computeTracesSha256,
  runTraceCommand,
  type TraceBundleV1,
  type TraceCommandRunOptions,
} from '../src/cli/trace-command.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-trace-budgets-'): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureRun(
  args: readonly string[],
  opts?: Omit<TraceCommandRunOptions, 'stdout' | 'stderr'>,
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return runTraceCommand(args, {
    ...opts,
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  }).then(code => ({ code, stdout, stderr }));
}

function writeRawTrace(
  root: string,
  day: string,
  folder: string,
  meta: Record<string, unknown>,
  eventsRaw?: string,
): string {
  const traceDir = join(root, day, folder);
  mkdirSync(traceDir, { recursive: true });
  writeFileSync(join(traceDir, 'meta.json'), JSON.stringify({ schemaVersion: 1, ...meta }, null, 2));
  if (eventsRaw !== undefined) {
    writeFileSync(join(traceDir, 'events.jsonl'), eventsRaw);
  }
  return traceDir;
}

function makeExportedRecord(
  traceId: string,
  createdAt: string,
  metrics: Record<string, unknown> = { toolCallCount: 1, errorCount: 0 },
) {
  return {
    traceId,
    sessionId: traceId,
    mode: 'general' as const,
    scope: 'chat' as const,
    status: 'closed',
    chatRef: 'c_1234567890ab',
    createdAt,
    updatedAt: createdAt,
    closedAt: createdAt,
    turnCount: 1,
    loadedSkills: ['triage'],
    meta: {},
    events: [],
    metrics,
  };
}

function writeSignedBundle(
  root: string,
  filename: string,
  traces: Array<Record<string, unknown>>,
  contributor = 'alice',
): string {
  const base = {
    schemaVersion: 1 as const,
    format: TRACE_BUNDLE_FORMAT,
    exportedAt: '2026-12-20T00:00:00.000Z',
    contributor,
    redacted: true,
    traceCount: traces.length,
    traces,
  };
  const payload = {
    ...base,
    sha256: computeTracesSha256(traces as unknown as TraceBundleV1['traces']),
    envelopeSha256: computeBundleEnvelopeSha256(base),
  };
  const outPath = join(root, filename);
  writeFileSync(outPath, JSON.stringify(payload));
  return outPath;
}

function buildDeepObject(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < depth; i += 1) {
    current = { nested: current };
  }
  return current;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('protection tail-scan byte budget and linear chunked line assembly', () => {
  it('fails closed when protection tail scan exceeds maxProtectionScanBytes and allows exact capacity', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const line1 = JSON.stringify({ type: 'turn', note: 'sensitive-head-payload', pad: 'a'.repeat(300) }) + '\n';
    const line2 = JSON.stringify({ type: 'turn', note: 'benign-tail-1', pad: 'b'.repeat(300) }) + '\n';
    const line3 = JSON.stringify({ type: 'turn', note: 'benign-tail-2', pad: 'c'.repeat(300) }) + '\n';
    const fullContent = line1 + line2 + line3;
    const exactBytes = Buffer.byteLength(fullContent, 'utf8');
    const headBudget = Buffer.byteLength(line1, 'utf8');

    writeRawTrace(
      traceDir,
      '2026-12-20',
      'tail-cap',
      {
        sessionId: 'tail-cap-1',
        chatId: 'oc_tail1',
        traceMode: 'general',
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T01:01:00.000Z',
        turnCount: 3,
        loadedSkills: [{ name: 'secret-tail-skill' }],
      },
      fullContent,
    );

    // 1 byte below exact size -> tail scan exceeds maxProtectionScanBytes and fails closed even with --no-redact.
    const overOut = join(root, 'over.json');
    const overExp = await captureRun(
      ['export', '--dir', traceDir, '--out', overOut, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: headBudget, maxProtectionScanBytes: exactBytes - 1 } },
    );
    expect(overExp.code).toBe(0);
    expect(JSON.parse(overExp.stdout[0]!)).toMatchObject({ traceCount: 0, skippedProtected: 1 });
    expect(readFileSync(overOut, 'utf8')).not.toContain('sensitive-head-payload');

    // stats also marks the trace protected and suppresses loadedSkills when tail scan exceeds budget.
    const overStats = await captureRun(
      ['stats', '--dir', traceDir, '--json'],
      { limits: { maxEventsScanBytes: headBudget, maxProtectionScanBytes: exactBytes - 1 } },
    );
    expect(overStats.code).toBe(0);
    expect(JSON.parse(overStats.stdout[0]!)).toMatchObject({
      totalTraces: 1,
      protectedTraceCount: 1,
      topSkills: [],
    });

    // Exact capacity -> tail scan reaches EOF cleanly, trace exports with scanLimitReached=true.
    const exactOut = join(root, 'exact.json');
    const exactExp = await captureRun(
      ['export', '--dir', traceDir, '--out', exactOut, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: headBudget, maxProtectionScanBytes: exactBytes } },
    );
    expect(exactExp.code).toBe(0);
    expect(JSON.parse(exactExp.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });
    const exactBundle = JSON.parse(readFileSync(exactOut, 'utf8')) as TraceBundleV1;
    expect(exactBundle.traces[0]!.scanLimitReached).toBe(true);

    // Effective limit clamps to Math.max(maxEventsScanBytes, maxProtectionScanBytes):
    // when maxProtectionScanBytes < maxEventsScanBytes, a file within maxEventsScanBytes still exports,
    // while a file exceeding maxEventsScanBytes immediately fails closed without scanning an unbounded tail.
    const clampPassOut = join(root, 'clamp-pass.json');
    const clampPass = await captureRun(
      ['export', '--dir', traceDir, '--out', clampPassOut, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: exactBytes, maxProtectionScanBytes: 64 } },
    );
    expect(clampPass.code).toBe(0);
    expect(JSON.parse(clampPass.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });

    const clampFailOut = join(root, 'clamp-fail.json');
    const clampFail = await captureRun(
      ['export', '--dir', traceDir, '--out', clampFailOut, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: headBudget, maxProtectionScanBytes: 64 } },
    );
    expect(clampFail.code).toBe(0);
    expect(JSON.parse(clampFail.stdout[0]!)).toMatchObject({ traceCount: 0, skippedProtected: 1 });
  });

  it('handles multi-chunk long lines (~1.5 MiB) and chunk-split CRLF linearly across main and tail scans', async () => {
    const root = makeTempDir();

    // 1. Long benign line (~1.5 MiB) in main scan + CRLF split right on a 64 KiB boundary.
    const mainDir = join(root, 'main-long');
    const chunkBytes = 64 * 1024;
    const crlfPrefix = '{"type":"tool_call","pad":"';
    const crlfSuffix = '"}\r\n';
    const crlfPadLen = chunkBytes - Buffer.byteLength(crlfPrefix + '"}', 'utf8') - 1; // '\r' at index 65535, '\n' at 65536
    const crlfSplitLine = `${crlfPrefix}${'k'.repeat(crlfPadLen)}${crlfSuffix}`;
    expect(crlfSplitLine.charCodeAt(chunkBytes - 1)).toBe(13);
    expect(crlfSplitLine.charCodeAt(chunkBytes)).toBe(10);
    const bigBenignLine = JSON.stringify({ type: 'turn', pad: 'p'.repeat(1_500_000) }) + '\n';
    const normalAfter = JSON.stringify({ type: 'tool_call', seq: 2 }) + '\n';
    writeRawTrace(
      mainDir,
      '2026-12-20',
      'long-main',
      {
        sessionId: 'long-main-1',
        chatId: 'oc_lm1',
        traceMode: 'general',
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T01:01:00.000Z',
        turnCount: 1,
      },
      crlfSplitLine + bigBenignLine + normalAfter,
    );

    const t0 = performance.now();
    const mainOut = join(root, 'main-long.json');
    const mainExp = await captureRun(['export', '--dir', mainDir, '--out', mainOut, '--no-redact', '--json']);
    const mainMs = performance.now() - t0;
    expect(mainExp.code).toBe(0);
    expect(mainMs).toBeLessThan(5000);
    expect(JSON.parse(mainExp.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });
    const mainRec = (JSON.parse(readFileSync(mainOut, 'utf8')) as TraceBundleV1).traces[0]!;
    expect(mainRec.eventsTruncated).toBe(true);
    expect(mainRec.metricsPartial).toBe(true);
    expect(mainRec.metrics.toolCallCount).toBe(2);

    // 2. Long benign line (~1.5 MiB) in tail scan (past maxEventsScanBytes) still exports cleanly;
    //    long protected line (~1.5 MiB) in tail scan is accurately detected and skipped.
    const headLine = JSON.stringify({ type: 'tool_call', seq: 1 }) + '\n';
    const headLen = Buffer.byteLength(headLine, 'utf8');

    const tailBenignDir = join(root, 'tail-benign');
    writeRawTrace(
      tailBenignDir,
      '2026-12-20',
      'tb',
      {
        sessionId: 'tail-benign-1',
        chatId: 'oc_tb1',
        traceMode: 'general',
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T01:01:00.000Z',
        turnCount: 1,
      },
      headLine + bigBenignLine,
    );
    const tbOut = join(root, 'tb.json');
    const tbExp = await captureRun(
      ['export', '--dir', tailBenignDir, '--out', tbOut, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: headLen, maxProtectionScanBytes: 4 * 1024 * 1024 } },
    );
    expect(tbExp.code).toBe(0);
    expect(JSON.parse(tbExp.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });

    const tailProtDir = join(root, 'tail-prot');
    const bigProtectedLine = JSON.stringify({
      type: 'turn_redacted',
      reason: 'protected_results',
      pad: 'q'.repeat(1_500_000),
    }) + '\n';
    writeRawTrace(
      tailProtDir,
      '2026-12-20',
      'tp',
      {
        sessionId: 'tail-prot-1',
        chatId: 'oc_tp1',
        traceMode: 'general',
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T01:01:00.000Z',
        turnCount: 1,
      },
      headLine + bigProtectedLine,
    );
    const tpOut = join(root, 'tp.json');
    const tpExp = await captureRun(
      ['export', '--dir', tailProtDir, '--out', tpOut, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: headLen, maxProtectionScanBytes: 4 * 1024 * 1024 } },
    );
    expect(tpExp.code).toBe(0);
    expect(JSON.parse(tpExp.stdout[0]!)).toMatchObject({ traceCount: 0, skippedProtected: 1 });
  });
});

describe('readHubIndex line slicing, depth guard and index-only maxHubRecords enforcement', () => {
  it('enforces maxHubRecords on index.jsonl-only hubs and symlinked records hubs while allowing exact capacity and duplicates', async () => {
    const root = makeTempDir();
    const indexOnlyHub = join(root, 'index-only-hub');
    mkdirSync(indexOnlyHub, { recursive: true });

    const entry = (traceId: string) => JSON.stringify({
      ...makeExportedRecord(traceId, '2026-12-20T01:00:00.000Z'),
      contributor: 'alice',
    });

    // 4 unique entries with CRLF, blank line, duplicate, and no trailing newline.
    const indexBody = [
      entry('idx-001'),
      '',
      entry('idx-002'),
      entry('idx-001'),
      entry('idx-003'),
      entry('idx-004'),
    ].join('\r\n');
    writeFileSync(join(indexOnlyHub, 'index.jsonl'), indexBody);

    // Over maxHubRecords=3 -> rejected cleanly on index-only hub.
    const overStats = await captureRun(
      ['stats', '--dir', indexOnlyHub, '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(overStats.code).toBe(1);
    expect(JSON.parse(overStats.stdout[0]!).error).toContain('exceeds scan limit (3)');

    // Exact capacity maxHubRecords=4 (even with duplicate idx-001 and CRLF/blank lines) -> succeeds.
    const exactStats = await captureRun(
      ['stats', '--dir', indexOnlyHub, '--json'],
      { limits: { maxHubRecords: 4 } },
    );
    expect(exactStats.code).toBe(0);
    expect(JSON.parse(exactStats.stdout[0]!)).toMatchObject({
      ok: true,
      sourceKind: 'hub',
      totalTraces: 4,
    });

    // Hub where `records` is a symlink falls back to index.jsonl and must still enforce maxHubRecords.
    const symHub = join(root, 'sym-records-hub');
    const outsideTarget = join(root, 'outside-records');
    mkdirSync(symHub, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    symlinkSync(outsideTarget, join(symHub, 'records'));
    writeFileSync(join(symHub, 'index.jsonl'), indexBody);

    const symOver = await captureRun(
      ['stats', '--dir', symHub, '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(symOver.code).toBe(1);
    expect(JSON.parse(symOver.stdout[0]!).error).toContain('exceeds scan limit (3)');
  });

  it('rejects overly deep and forbidden-key JSON lines in index.jsonl and reconciles cleanly from records/', async () => {
    const root = makeTempDir();
    const indexOnlyHub = join(root, 'deep-index-only');
    mkdirSync(indexOnlyHub, { recursive: true });

    const validEntry = JSON.stringify({
      ...makeExportedRecord('valid-1', '2026-12-20T01:00:00.000Z'),
      contributor: 'alice',
    });
    const deepEntry = JSON.stringify({
      ...makeExportedRecord('deep-dos', '2026-12-20T02:00:00.000Z'),
      contributor: 'mallory',
      extra: buildDeepObject(MAX_BUNDLE_JSON_DEPTH + 10),
    });
    const protoEntry = `{"traceId":"proto-dos","sessionId":"proto-dos","mode":"general","scope":"chat","status":"closed","chatRef":"c_1","createdAt":"2026-12-20T03:00:00.000Z","updatedAt":"2026-12-20T03:00:00.000Z","turnCount":1,"loadedSkills":[],"metrics":{"toolCallCount":0,"errorCount":0},"__proto__":{"polluted":true}}`;
    writeFileSync(join(indexOnlyHub, 'index.jsonl'), `${deepEntry}\n${protoEntry}\n${validEntry}\n`);

    const st = await captureRun(['stats', '--dir', indexOnlyHub, '--json']);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.stdout[0]!)).toMatchObject({
      ok: true,
      sourceKind: 'hub',
      totalTraces: 1,
      byContributor: { alice: 1 },
    });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    // When records/ exists alongside a bloated/stale index.jsonl exceeding maxHubRecords,
    // import reconciles and heals index.jsonl from authoritative disk records (within limit).
    const hubDir = join(root, 'heal-hub');
    const b1 = writeSignedBundle(root, 'b1.json', [makeExportedRecord('disk-1', '2026-12-20T01:00:00.000Z')]);
    const b2 = writeSignedBundle(root, 'b2.json', [makeExportedRecord('disk-2', '2026-12-20T02:00:00.000Z')]);
    expect((await captureRun(['import', '--in', b1, '--dir', hubDir, '--verify', '--json'])).code).toBe(0);

    // Bloat index.jsonl with 5 stale entries while records/ only holds 1 real record.
    const bloatedLines = [
      ...Array.from({ length: 5 }, (_, i) => JSON.stringify({
        ...makeExportedRecord(`stale-${i}`, '2026-12-20T00:00:00.000Z'),
        contributor: 'ghost',
      })),
    ].join('\n') + '\n';
    writeFileSync(join(hubDir, 'index.jsonl'), bloatedLines);

    const healImp = await captureRun(
      ['import', '--in', b2, '--dir', hubDir, '--verify', '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(healImp.code).toBe(0);
    const healedIds = readFileSync(join(hubDir, 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).traceId);
    expect(healedIds).toEqual(['disk-1', 'disk-2']);
  });
});

describe('runImport quota-first ordering and validateBundle metric bounds', () => {
  it('checks maxHubRecords before serializing nextIndexBody or preparedRecords when both quotas would fail', async () => {
    const root = makeTempDir();
    const hubDir = join(root, 'quota-hub');
    const bundlePath = writeSignedBundle(root, 'three.json', [
      makeExportedRecord('q-001', '2026-12-20T01:00:00.000Z'),
      makeExportedRecord('q-002', '2026-12-20T02:00:00.000Z'),
      makeExportedRecord('q-003', '2026-12-20T03:00:00.000Z'),
    ]);

    // Both maxHubRecords (2 < 3) and maxIndexBytes (32 < serialized index) are exceeded;
    // maxHubRecords must fail first before serializing index or records, writing zero files.
    const res = await captureRun(
      ['import', '--in', bundlePath, '--dir', hubDir, '--verify', '--json'],
      { limits: { maxHubRecords: 2, maxIndexBytes: 32 } },
    );
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout[0]!).error).toContain('would exceed scan limit (2)');
    expect(existsSync(join(hubDir, 'index.jsonl'))).toBe(false);
    expect(readdirSync(join(hubDir, 'records'))).toEqual([]);
  });

  it('rejects negative, fractional, unsafe-integer and non-numeric bundle metrics while accepting valid non-negative safe integers', async () => {
    const root = makeTempDir();
    const hubDir = join(root, 'metrics-hub');

    const badMetricsCases: Array<[string, Record<string, unknown>]> = [
      ['negative toolCallCount', { toolCallCount: -1, errorCount: 0 }],
      ['fractional toolCallCount', { toolCallCount: 1.5, errorCount: 0 }],
      ['unsafe toolCallCount', { toolCallCount: Number.MAX_SAFE_INTEGER + 1, errorCount: 0 }],
      ['negative errorCount', { toolCallCount: 0, errorCount: -2 }],
      ['fractional errorCount', { toolCallCount: 0, errorCount: 0.25 }],
      ['unsafe errorCount', { toolCallCount: 0, errorCount: Number.MAX_SAFE_INTEGER + 1 }],
      ['negative durationMs', { toolCallCount: 0, errorCount: 0, durationMs: -10 }],
      ['fractional durationMs', { toolCallCount: 0, errorCount: 0, durationMs: 12.5 }],
      ['non-number durationMs', { toolCallCount: 0, errorCount: 0, durationMs: '100' }],
      ['negative inputTokens', { toolCallCount: 0, errorCount: 0, inputTokens: -5 }],
      ['fractional inputTokens', { toolCallCount: 0, errorCount: 0, inputTokens: 3.14 }],
      ['null inputTokens', { toolCallCount: 0, errorCount: 0, inputTokens: null }],
      ['negative outputTokens', { toolCallCount: 0, errorCount: 0, outputTokens: -1 }],
      ['fractional outputTokens', { toolCallCount: 0, errorCount: 0, outputTokens: 9.9 }],
      ['unsafe outputTokens', { toolCallCount: 0, errorCount: 0, outputTokens: Number.MAX_SAFE_INTEGER + 1 }],
    ];

    for (const [idx, [label, metrics]] of badMetricsCases.entries()) {
      const bundlePath = writeSignedBundle(root, `bad-metrics-${idx}.json`, [
        makeExportedRecord(`bad-m-${idx}`, '2026-12-20T01:00:00.000Z', metrics),
      ]);
      const res = await captureRun(['import', '--in', bundlePath, '--dir', hubDir, '--verify', '--json']);
      expect(res.code, label).toBe(1);
      expect(JSON.parse(res.stdout[0]!).error, label).toContain('invalid metrics');
    }

    // No rejected bundle created hub records or index.jsonl.
    expect(existsSync(join(hubDir, 'records'))).toBe(false);
    expect(existsSync(join(hubDir, 'index.jsonl'))).toBe(false);

    // Valid non-negative safe integers (including 0 and large safe integers) import and aggregate cleanly.
    const goodPath = writeSignedBundle(root, 'good-metrics.json', [
      makeExportedRecord('good-m-0', '2026-12-20T01:00:00.000Z', {
        toolCallCount: 0,
        errorCount: 0,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
      makeExportedRecord('good-m-1', '2026-12-20T02:00:00.000Z', {
        toolCallCount: 6,
        errorCount: 2,
        durationMs: 42_000,
        inputTokens: 1200,
        outputTokens: 350,
      }),
    ]);
    const okRes = await captureRun(['import', '--in', goodPath, '--dir', hubDir, '--verify', '--json']);
    expect(okRes.code).toBe(0);
    expect(JSON.parse(okRes.stdout[0]!)).toMatchObject({ ok: true, imported: 2, skipped: 0 });

    const statsRes = await captureRun(['stats', '--dir', hubDir, '--json']);
    expect(statsRes.code).toBe(0);
    expect(JSON.parse(statsRes.stdout[0]!)).toMatchObject({
      ok: true,
      totalTraces: 2,
      avgTools: 3,
      avgErrors: 1,
    });
  });
});

describe('export metrics stay importable (safe-integer invariant)', () => {
  it('saturates overflowing token and tool-count aggregates so the exported bundle imports', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const huge = Number.MAX_SAFE_INTEGER;
    const event = (i: number) => JSON.stringify({
      type: 'turn',
      at: `2026-12-20T01:00:0${i}.000Z`,
      usage: { inputTokens: huge, outputTokens: huge },
      bytedcliFilesCount: huge,
    }) + '\n';
    writeRawTrace(
      traceDir,
      '2026-12-20',
      'overflow',
      {
        sessionId: 'overflow-1',
        chatId: 'oc_overflow1',
        traceMode: 'general',
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T01:01:00.000Z',
        turnCount: 2,
      },
      event(1) + event(2),
    );

    const out = join(root, 'overflow.json');
    const exported = await captureRun(
      ['export', '--dir', traceDir, '--out', out, '--no-redact', '--json'],
    );
    expect(exported.code).toBe(0);
    const bundle = JSON.parse(readFileSync(out, 'utf8')) as TraceBundleV1;
    const metrics = bundle.traces[0]!.metrics;
    expect(metrics.inputTokens).toBe(huge);
    expect(metrics.outputTokens).toBe(huge);
    expect(metrics.toolCallCount).toBe(huge);
    for (const value of [metrics.inputTokens, metrics.outputTokens, metrics.toolCallCount, metrics.errorCount]) {
      expect(Number.isSafeInteger(value)).toBe(true);
    }
    expect(bundle.traces[0]!.metricsPartial).toBe(true);

    const hubDir = join(root, 'hub');
    const imported = await captureRun(
      ['import', '--in', out, '--dir', hubDir, '--verify', '--json'],
    );
    expect(imported.code).toBe(0);
    expect(JSON.parse(imported.stdout[0]!)).toMatchObject({ ok: true, imported: 1, skipped: 0 });

    const stats = await captureRun(['stats', '--dir', hubDir, '--json']);
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.stdout[0]!)).toMatchObject({ ok: true, totalTraces: 1 });
  });
});
