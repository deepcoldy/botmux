/**
 * Incremental baseline index tests for usage-ledger.
 *
 * Verifies that baseline resolution indexes daily JSONL files incrementally
 * per ledgerDir (eliminating full-directory rescans for new or restarted
 * sessions) while preserving exact crash-recovery semantics across external
 * appends, truncations, deletions, inode replacements, in-place rewrites,
 * cross-directory isolation and bounded LRU eviction.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageRecovery: vi.fn(() => null),
}));

import {
  recordSessionUsage,
  anchorSessionUsage,
  __resetUsageLedgerMemoryForTest,
  __getUsageLedgerIndexStatsForTest,
} from '../src/services/usage-ledger.js';
import type { SessionTokenUsage } from '../src/core/cost-calculator.js';

function cumulative(
  input: number,
  output: number,
  cacheRead = 0,
  cacheCreate = 0,
  model = 'claude-sonnet-4',
): SessionTokenUsage {
  return {
    in: input + cacheRead + cacheCreate,
    out: output,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreateTokens: cacheCreate,
    model,
    turns: 1,
  };
}

function makeLedgerRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const input = (overrides.totalInputTokens as number | undefined) ?? 100;
  const output = (overrides.totalOutputTokens as number | undefined) ?? 10;
  const cacheRead = (overrides.totalCacheReadTokens as number | undefined) ?? 0;
  const cacheCreate = (overrides.totalCacheCreateTokens as number | undefined) ?? 0;
  return {
    v: 2,
    inputTokenSemantics: 'uncached',
    recordId: `rec-${Math.random().toString(16).slice(2, 18)}`,
    ts: '2026-06-10T10:00:00.000Z',
    epoch: 0,
    larkAppId: 'cli_app',
    sessionId: 'sess-1',
    cliId: 'claude-code',
    cliSessionId: 'cli-sess-1',
    model: 'claude-sonnet-4',
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreateTokens: cacheCreate,
    totalInputTokens: input,
    totalOutputTokens: output,
    totalCacheReadTokens: cacheRead,
    totalCacheCreateTokens: cacheCreate,
    ...overrides,
  };
}

function writeDailyRows(dir: string, date: string, rows: Record<string, unknown>[]): string {
  const filePath = join(dir, `usage-${date}.jsonl`);
  writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

const tempDirs: string[] = [];

function createTempDir(prefix = 'usage-ledger-cache-'): string {
  const created = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(created);
  return created;
}

beforeEach(() => {
  __resetUsageLedgerMemoryForTest();
});

afterEach(() => {
  __resetUsageLedgerMemoryForTest();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('usage-ledger incremental baseline index', () => {
  it('scans historical daily files once and serves subsequent brand-new sessions with zero additional file reads', () => {
    const dir = createTempDir();
    // Seed 8 historical daily files with multiple existing sessions.
    for (let day = 1; day <= 8; day++) {
      const date = `2026-06-${String(day).padStart(2, '0')}`;
      writeDailyRows(dir, date, [
        makeLedgerRow({ sessionId: `hist-${day}-a`, totalInputTokens: day * 100, totalOutputTokens: day * 10 }),
        makeLedgerRow({ sessionId: `hist-${day}-b`, totalInputTokens: day * 200, totalOutputTokens: day * 20 }),
      ]);
    }

    // First new session builds the directory index (reads all 8 historical files once).
    const first = recordSessionUsage({
      larkAppId: 'cli_app',
      sessionId: 'brand-new-0',
      cliId: 'claude-code',
      cliSessionId: 'cli-new-0',
      usage: cumulative(50, 5),
      now: new Date('2026-06-10T12:00:00Z'),
      ledgerDir: dir,
    });
    expect(first).toMatchObject({ sessionId: 'brand-new-0', inputTokens: 50, outputTokens: 5 });

    const afterWarmup = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterWarmup.fileReadCount).toBe(8);
    expect(afterWarmup.cachedDirFiles).toBe(9); // 8 historical + newly appended 2026-06-10
    expect(afterWarmup.cachedSessions).toBe(17); // 16 historical + brand-new-0

    // 20 more brand-new sessions (mixing recordSessionUsage and anchorSessionUsage)
    // must hit the index in O(1) without re-reading any daily JSONL file.
    for (let i = 1; i <= 15; i++) {
      const rec = recordSessionUsage({
        larkAppId: 'cli_app',
        sessionId: `brand-new-${i}`,
        cliId: 'claude-code',
        cliSessionId: `cli-new-${i}`,
        usage: cumulative(10 * i, i),
        now: new Date('2026-06-10T12:05:00Z'),
        ledgerDir: dir,
      });
      expect(rec).toMatchObject({ sessionId: `brand-new-${i}`, inputTokens: 10 * i, outputTokens: i });
    }
    for (let i = 16; i <= 20; i++) {
      anchorSessionUsage({
        larkAppId: 'cli_app',
        sessionId: `brand-new-${i}`,
        cliId: 'claude-code',
        cliSessionId: `cli-new-${i}`,
        usage: cumulative(100, 10),
        now: new Date('2026-06-10T12:06:00Z'),
        ledgerDir: dir,
      });
    }

    const afterNewSessions = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterNewSessions.fileReadCount).toBe(afterWarmup.fileReadCount);
    expect(afterNewSessions.bytesRead).toBe(afterWarmup.bytesRead);
    expect(afterNewSessions.fullRebuildCount).toBe(0);
    expect(afterNewSessions.cachedSessions).toBe(32); // 16 historical + 16 recorded new sessions
  });

  it('recovers multiple restarted sessions across multiple daily files in a single directory pass', () => {
    const dir = createTempDir();
    writeDailyRows(dir, '2026-06-07', [
      makeLedgerRow({ sessionId: 's-1', totalInputTokens: 100, totalOutputTokens: 10 }),
      makeLedgerRow({ sessionId: 's-2', totalInputTokens: 200, totalOutputTokens: 20 }),
    ]);
    writeDailyRows(dir, '2026-06-08', [
      makeLedgerRow({ sessionId: 's-1', totalInputTokens: 150, totalOutputTokens: 15 }),
      makeLedgerRow({ sessionId: 's-3', totalInputTokens: 300, totalOutputTokens: 30 }),
    ]);
    writeDailyRows(dir, '2026-06-09', [
      makeLedgerRow({ sessionId: 's-4', totalInputTokens: 400, totalOutputTokens: 40 }),
    ]);

    // No state.json: simulate daemon restart recovering all 4 historical sessions.
    const r1 = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 's-1', cliId: 'claude-code',
      usage: cumulative(180, 18), now: new Date('2026-06-10T01:00:00Z'), ledgerDir: dir,
    });
    const r2 = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 's-2', cliId: 'claude-code',
      usage: cumulative(250, 25), now: new Date('2026-06-10T01:01:00Z'), ledgerDir: dir,
    });
    const r3 = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 's-3', cliId: 'claude-code',
      usage: cumulative(340, 34), now: new Date('2026-06-10T01:02:00Z'), ledgerDir: dir,
    });
    const r4 = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 's-4', cliId: 'claude-code',
      usage: cumulative(460, 46), now: new Date('2026-06-10T01:03:00Z'), ledgerDir: dir,
    });

    expect(r1).toMatchObject({ inputTokens: 30, outputTokens: 3 });
    expect(r2).toMatchObject({ inputTokens: 50, outputTokens: 5 });
    expect(r3).toMatchObject({ inputTokens: 40, outputTokens: 4 });
    expect(r4).toMatchObject({ inputTokens: 60, outputTokens: 6 });

    // All 4 sessions recovered with only the 3 initial historical file reads.
    const stats = __getUsageLedgerIndexStatsForTest(dir);
    expect(stats.fileReadCount).toBe(3);
  });

  it('incrementally reads only externally appended bytes and newly added daily files', () => {
    const dir = createTempDir();
    const day10Path = writeDailyRows(dir, '2026-06-10', [
      makeLedgerRow({ sessionId: 'seed-1', totalInputTokens: 100, totalOutputTokens: 10 }),
      makeLedgerRow({ sessionId: 'seed-2', totalInputTokens: 200, totalOutputTokens: 20 }),
    ]);
    writeDailyRows(dir, '2026-06-09', [
      makeLedgerRow({ sessionId: 'seed-old', totalInputTokens: 50, totalOutputTokens: 5 }),
    ]);

    // Warm index.
    recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'warmup', cliId: 'claude-code',
      usage: cumulative(10, 1), now: new Date('2026-06-10T11:00:00Z'), ledgerDir: dir,
    });
    const afterWarmup = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterWarmup.fileReadCount).toBe(2);

    // External process appends a single line to usage-2026-06-10.jsonl.
    const extLine = JSON.stringify(makeLedgerRow({
      sessionId: 'ext-appended',
      totalInputTokens: 320,
      totalOutputTokens: 32,
      ts: '2026-06-10T11:05:00.000Z',
    })) + '\n';
    const extLineBytes = Buffer.byteLength(extLine, 'utf8');
    appendFileSync(day10Path, extLine);

    const extRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'ext-appended', cliId: 'claude-code',
      usage: cumulative(400, 40), now: new Date('2026-06-10T11:06:00Z'), ledgerDir: dir,
    });
    expect(extRec).toMatchObject({ inputTokens: 80, outputTokens: 8 });

    const afterExtAppend = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterExtAppend.fileReadCount).toBe(afterWarmup.fileReadCount + 1);
    expect(afterExtAppend.incrementalReadCount).toBe(1);
    expect(afterExtAppend.fullRebuildCount).toBe(0);
    expect(afterExtAppend.bytesRead - afterWarmup.bytesRead).toBe(extLineBytes);

    // External process creates a brand-new daily file usage-2026-06-11.jsonl.
    writeDailyRows(dir, '2026-06-11', [
      makeLedgerRow({ sessionId: 'ext-new-day', totalInputTokens: 500, totalOutputTokens: 50 }),
    ]);
    const newDayRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'ext-new-day', cliId: 'claude-code',
      usage: cumulative(550, 55), now: new Date('2026-06-11T01:00:00Z'), ledgerDir: dir,
    });
    expect(newDayRec).toMatchObject({ inputTokens: 50, outputTokens: 5 });

    const afterNewDay = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterNewDay.fileReadCount).toBe(afterExtAppend.fileReadCount + 1);
    expect(afterNewDay.fullRebuildCount).toBe(0);
  });

  it('does not skip an intervening external append when a local append lands before the next query', () => {
    const dir = createTempDir();
    const day10Path = writeDailyRows(dir, '2026-06-10', [
      makeLedgerRow({ sessionId: 'seed', totalInputTokens: 100, totalOutputTokens: 10 }),
    ]);

    // Warm index and cache 'local-sess' in sessionBaselineMemory.
    recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'local-sess', cliId: 'claude-code',
      usage: cumulative(20, 2), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dir,
    });

    // External process appends a line for 'interleaved-ext' to the same daily file.
    appendFileSync(day10Path, JSON.stringify(makeLedgerRow({
      sessionId: 'interleaved-ext',
      totalInputTokens: 700,
      totalOutputTokens: 70,
    })) + '\n');

    // Local process writes another record for 'local-sess' (which skips resolveBaseline
    // ledger scan via sessionBaselineMemory). Fast-path size check must detect the
    // intervening external bytes and leave the cursor before them.
    const localNext = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'local-sess', cliId: 'claude-code',
      usage: cumulative(35, 3), now: new Date('2026-06-10T12:01:00Z'), ledgerDir: dir,
    });
    expect(localNext).toMatchObject({ inputTokens: 15, outputTokens: 1 });

    // Querying 'interleaved-ext' must still discover the externally appended 700/70 baseline.
    const extNext = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'interleaved-ext', cliId: 'claude-code',
      usage: cumulative(750, 75), now: new Date('2026-06-10T12:02:00Z'), ledgerDir: dir,
    });
    expect(extNext).toMatchObject({ inputTokens: 50, outputTokens: 5 });
  });

  it('safely rebuilds only the affected file on truncation and falls back to surviving historical files', () => {
    const dir = createTempDir();
    writeDailyRows(dir, '2026-06-09', [
      makeLedgerRow({ sessionId: 'sess-multi', totalInputTokens: 100, totalOutputTokens: 10 }),
    ]);
    const day10Path = writeDailyRows(dir, '2026-06-10', [
      makeLedgerRow({ sessionId: 'sess-multi', totalInputTokens: 400, totalOutputTokens: 40 }),
      makeLedgerRow({ sessionId: 'sess-only-day10', totalInputTokens: 250, totalOutputTokens: 25 }),
    ]);

    // Warm index via an unrelated new session.
    anchorSessionUsage({
      larkAppId: 'cli_app', sessionId: 'probe', cliId: 'claude-code',
      usage: cumulative(1, 1), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dir,
    });
    const beforeTrunc = __getUsageLedgerIndexStatsForTest(dir);
    expect(beforeTrunc.fileReadCount).toBe(2);

    // Truncate usage-2026-06-10.jsonl completely.
    truncateSync(day10Path, 0);

    // sess-multi must fall back to usage-2026-06-09.jsonl (100/10), NOT stale 400/40.
    const multiRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'sess-multi', cliId: 'claude-code',
      usage: cumulative(160, 16), now: new Date('2026-06-11T01:00:00Z'), ledgerDir: dir,
    });
    expect(multiRec).toMatchObject({ inputTokens: 60, outputTokens: 6 });

    // sess-only-day10 no longer has any ledger baseline -> full 260/26 billed.
    const goneRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'sess-only-day10', cliId: 'claude-code',
      usage: cumulative(260, 26), now: new Date('2026-06-11T01:01:00Z'), ledgerDir: dir,
    });
    expect(goneRec).toMatchObject({ inputTokens: 260, outputTokens: 26 });

    // Only the 1 truncated file was re-read; usage-2026-06-09.jsonl was reused from memory.
    const afterTrunc = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterTrunc.fileReadCount).toBe(beforeTrunc.fileReadCount + 1);
    expect(afterTrunc.fullRebuildCount).toBe(1);
  });

  it('evicts stale baselines when a daily file is deleted without re-reading surviving files', () => {
    const dir = createTempDir();
    writeDailyRows(dir, '2026-06-09', [
      makeLedgerRow({ sessionId: 'sess-shared', totalInputTokens: 120, totalOutputTokens: 12 }),
    ]);
    const day10Path = writeDailyRows(dir, '2026-06-10', [
      makeLedgerRow({ sessionId: 'sess-shared', totalInputTokens: 500, totalOutputTokens: 50 }),
      makeLedgerRow({ sessionId: 'sess-deleted', totalInputTokens: 300, totalOutputTokens: 30 }),
    ]);

    anchorSessionUsage({
      larkAppId: 'cli_app', sessionId: 'probe', cliId: 'claude-code',
      usage: cumulative(1, 1), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dir,
    });
    const beforeDelete = __getUsageLedgerIndexStatsForTest(dir);
    expect(beforeDelete.fileReadCount).toBe(2);

    rmSync(day10Path);

    const sharedRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'sess-shared', cliId: 'claude-code',
      usage: cumulative(170, 17), now: new Date('2026-06-11T01:00:00Z'), ledgerDir: dir,
    });
    expect(sharedRec).toMatchObject({ inputTokens: 50, outputTokens: 5 });

    const deletedRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'sess-deleted', cliId: 'claude-code',
      usage: cumulative(80, 8), now: new Date('2026-06-11T01:01:00Z'), ledgerDir: dir,
    });
    expect(deletedRec).toMatchObject({ inputTokens: 80, outputTokens: 8 });

    // Zero extra disk reads: surviving file stayed cached in memory.
    const afterDelete = __getUsageLedgerIndexStatsForTest(dir);
    expect(afterDelete.fileReadCount).toBe(beforeDelete.fileReadCount);
  });

  it('rebuilds safely on inode replacement (atomic rename) and on same-inode larger prefix overwrite', () => {
    const dir = createTempDir();
    const day10Path = writeDailyRows(dir, '2026-06-10', [
      makeLedgerRow({ sessionId: 'sess-inode', totalInputTokens: 100, totalOutputTokens: 10 }),
      makeLedgerRow({ sessionId: 'sess-rewrite', totalInputTokens: 100, totalOutputTokens: 10 }),
    ]);

    anchorSessionUsage({
      larkAppId: 'cli_app', sessionId: 'probe', cliId: 'claude-code',
      usage: cumulative(1, 1), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dir,
    });
    const origIno = statSync(day10Path).ino;

    // 1. Atomic replacement via rename (different inode, updated totals for sess-inode).
    const replacement = join(dir, 'replacement.tmp');
    writeFileSync(replacement, [
      makeLedgerRow({ sessionId: 'sess-inode', totalInputTokens: 250, totalOutputTokens: 25 }),
      makeLedgerRow({ sessionId: 'sess-rewrite', totalInputTokens: 100, totalOutputTokens: 10 }),
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    renameSync(replacement, day10Path);
    expect(statSync(day10Path).ino).not.toBe(origIno);

    const afterInode = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'sess-inode', cliId: 'claude-code',
      usage: cumulative(300, 30), now: new Date('2026-06-11T01:00:00Z'), ledgerDir: dir,
    });
    expect(afterInode).toMatchObject({ inputTokens: 50, outputTokens: 5 });

    // 2. Same-inode in-place overwrite with larger content modifying the prefix
    //    (boundary check must detect prefix mutation and trigger full rebuild).
    const beforeRewriteIno = statSync(day10Path).ino;
    writeFileSync(day10Path, [
      makeLedgerRow({ sessionId: 'sess-inode', totalInputTokens: 250, totalOutputTokens: 25 }),
      makeLedgerRow({
        sessionId: 'sess-rewrite',
        totalInputTokens: 420,
        totalOutputTokens: 42,
        title: 'rewritten-in-place-with-longer-content-to-exceed-prior-size',
      }),
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(statSync(day10Path).ino).toBe(beforeRewriteIno);

    const afterRewrite = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'sess-rewrite', cliId: 'claude-code',
      usage: cumulative(500, 50), now: new Date('2026-06-11T01:01:00Z'), ledgerDir: dir,
    });
    expect(afterRewrite).toMatchObject({ inputTokens: 80, outputTokens: 8 });
    expect(__getUsageLedgerIndexStatsForTest(dir).fullRebuildCount).toBeGreaterThanOrEqual(2);
  });

  it('isolates baselines across different ledgerDirs and enforces bounded LRU directory eviction', () => {
    const dirA = createTempDir('usage-ledger-A-');
    const dirB = createTempDir('usage-ledger-B-');
    writeDailyRows(dirA, '2026-06-10', [
      makeLedgerRow({ sessionId: 'same-id', totalInputTokens: 100, totalOutputTokens: 10 }),
    ]);
    writeDailyRows(dirB, '2026-06-10', [
      makeLedgerRow({ sessionId: 'same-id', totalInputTokens: 900, totalOutputTokens: 90 }),
    ]);

    const recA = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'same-id', cliId: 'claude-code',
      usage: cumulative(150, 15), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dirA,
    });
    const recB = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'same-id', cliId: 'claude-code',
      usage: cumulative(980, 98), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dirB,
    });
    expect(recA).toMatchObject({ inputTokens: 50, outputTokens: 5 });
    expect(recB).toMatchObject({ inputTokens: 80, outputTokens: 8 });

    // Create 36 distinct ledger directories (> 32 LRU cap) and verify bounded memory.
    const extraDirs: string[] = [];
    for (let i = 0; i < 36; i++) {
      const d = createTempDir(`usage-ledger-lru-${i}-`);
      extraDirs.push(d);
      writeDailyRows(d, '2026-06-10', [
        makeLedgerRow({ sessionId: `lru-sess-${i}`, totalInputTokens: (i + 1) * 10, totalOutputTokens: i + 1 }),
      ]);
      anchorSessionUsage({
        larkAppId: 'cli_app', sessionId: `probe-${i}`, cliId: 'claude-code',
        usage: cumulative(1, 1), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: d,
      });
    }

    const stats = __getUsageLedgerIndexStatsForTest();
    expect(stats.dirCount).toBeLessThanOrEqual(32);

    // Re-querying the oldest (evicted) directory still recovers its exact baseline from disk.
    const evictedRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'lru-sess-0', cliId: 'claude-code',
      usage: cumulative(25, 4), now: new Date('2026-06-10T12:05:00Z'), ledgerDir: extraDirs[0],
    });
    expect(evictedRec).toMatchObject({ inputTokens: 15, outputTokens: 3 });
  });

  it('matches full-scan crash-recovery semantics for mixed v1/v2 records, backdated appends, and unterminated tails', () => {
    const dir = createTempDir();

    // 1. Mixed v1 legacy (no inputTokenSemantics) + v2 uncached across two daily files.
    //    Write newer v2 file first, then warm index, then backdate older v1 file.
    writeDailyRows(dir, '2026-06-10', [
      makeLedgerRow({
        sessionId: 'mixed-v1-v2',
        cliId: 'codex',
        totalInputTokens: 60,
        totalOutputTokens: 0,
        totalCacheReadTokens: 100,
        totalCacheCreateTokens: 0,
        inputTokenSemantics: 'uncached',
      }),
    ]);
    anchorSessionUsage({
      larkAppId: 'cli_app', sessionId: 'warmup', cliId: 'claude-code',
      usage: cumulative(1, 1), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: dir,
    });
    // Add older v1 record (omitting inputTokenSemantics: raw 150 includes 100 cacheRead -> 50 uncached).
    const legacyRow: Record<string, unknown> = makeLedgerRow({
      sessionId: 'mixed-v1-v2',
      cliId: 'codex',
      totalInputTokens: 150,
      totalOutputTokens: 0,
      totalCacheReadTokens: 100,
      totalCacheCreateTokens: 0,
    });
    delete legacyRow.inputTokenSemantics;
    writeDailyRows(dir, '2026-06-09', [legacyRow]);

    // Under codex (legacy includes_cache -> 50+100=150 < 60+100=160), v2 60/100 wins -> delta 15!
    const codexRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'mixed-v1-v2', cliId: 'codex',
      usage: cumulative(75, 0, 100), now: new Date('2026-06-10T12:01:00Z'), ledgerDir: dir,
    });
    expect(codexRec).toMatchObject({ inputTokens: 15, cacheReadTokens: 0 });

    // Verify exact parity with a cold full-scan restart on a fresh copy of the same records.
    const coldDir = createTempDir();
    writeDailyRows(coldDir, '2026-06-10', [
      makeLedgerRow({
        sessionId: 'mixed-v1-v2',
        cliId: 'codex',
        totalInputTokens: 60,
        totalOutputTokens: 0,
        totalCacheReadTokens: 100,
        totalCacheCreateTokens: 0,
        inputTokenSemantics: 'uncached',
      }),
    ]);
    writeDailyRows(coldDir, '2026-06-09', [legacyRow]);
    __resetUsageLedgerMemoryForTest();
    const coldRec = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'mixed-v1-v2', cliId: 'codex',
      usage: cumulative(75, 0, 100), now: new Date('2026-06-10T12:01:00Z'), ledgerDir: coldDir,
    });
    expect(coldRec?.inputTokens).toBe(codexRec?.inputTokens);
    expect(coldRec?.recordId).toBe(codexRec?.recordId);

    // 2. Unterminated trailing valid JSON row (no '\n') must still be observed,
    //    and completing it later with '\n' + another line must commit cleanly.
    const tailDir = createTempDir();
    const tailFile = join(tailDir, 'usage-2026-06-10.jsonl');
    writeFileSync(tailFile, JSON.stringify(makeLedgerRow({
      sessionId: 'tail-sess-1',
      totalInputTokens: 200,
      totalOutputTokens: 20,
    }))); // deliberately no trailing '\n'

    const tailRec1 = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'tail-sess-1', cliId: 'claude-code',
      usage: cumulative(230, 23), now: new Date('2026-06-11T01:00:00Z'), ledgerDir: tailDir,
    });
    expect(tailRec1).toMatchObject({ inputTokens: 30, outputTokens: 3 });

    // Now terminate the partial row and append a second session row.
    appendFileSync(tailFile, '\n' + JSON.stringify(makeLedgerRow({
      sessionId: 'tail-sess-2',
      totalInputTokens: 500,
      totalOutputTokens: 50,
    })) + '\n');
    const tailRec2 = recordSessionUsage({
      larkAppId: 'cli_app', sessionId: 'tail-sess-2', cliId: 'claude-code',
      usage: cumulative(540, 54), now: new Date('2026-06-11T01:01:00Z'), ledgerDir: tailDir,
    });
    expect(tailRec2).toMatchObject({ inputTokens: 40, outputTokens: 4 });

    // 3. Codex multi-bot larkAppId isolation on the same sessionId.
    const botDir = createTempDir();
    writeDailyRows(botDir, '2026-06-10', [
      makeLedgerRow({
        sessionId: 'shared-codex',
        cliId: 'codex',
        larkAppId: 'app-one',
        cliSessionId: 'native-1',
        totalInputTokens: 300,
        totalOutputTokens: 30,
      }),
    ]);
    // Warm index with app-one.
    const appOneRec = recordSessionUsage({
      larkAppId: 'app-one', sessionId: 'shared-codex', cliId: 'codex', cliSessionId: 'native-1',
      usage: cumulative(340, 34), now: new Date('2026-06-10T12:00:00Z'), ledgerDir: botDir,
    });
    expect(appOneRec).toMatchObject({ inputTokens: 40, outputTokens: 4 });

    // app-two must not inherit app-one's Codex baseline.
    const appTwoRec = recordSessionUsage({
      larkAppId: 'app-two', sessionId: 'shared-codex', cliId: 'codex', cliSessionId: 'native-1',
      usage: cumulative(120, 12), now: new Date('2026-06-10T12:01:00Z'), ledgerDir: botDir,
    });
    expect(appTwoRec).toMatchObject({ inputTokens: 120, outputTokens: 12 });
  });
});
