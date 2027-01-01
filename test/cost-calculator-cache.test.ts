/**
 * Cache/incremental-read tests for cost-calculator's transcript reader.
 *
 * These use REAL files (no fs mocks): the cache layer is keyed on stat()
 * results, which the mocked-fs tests in cost-calculator.test.ts bypass.
 *
 * Run:  pnpm vitest run test/cost-calculator-cache.test.ts
 */
// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('node:fs', () => {
  // `require` inside the factory, not the vitest-only `importOriginal` argument
  // (bun passes none) and not a top-level import (vitest hoists this call above
  // the imports, so a top-level namespace would be read before initialisation).
  const original = require('node:fs') as typeof import('node:fs');
  return {
    ...original,
    fstatSync: vi.fn(original.fstatSync),
    openSync: vi.fn(original.openSync),
    readFileSync: vi.fn(original.readFileSync),
    readSync: vi.fn(original.readSync),
    statSync: vi.fn(original.statSync),
  };
});

import { closeSync, constants, fstatSync, mkdtempSync, openSync, writeFileSync, appendFileSync, rmSync, readFileSync, readSync, renameSync, statSync, truncateSync, utimesSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/services/codex-transcript.js', () => ({
  findCodexRolloutBySessionId: vi.fn(),
  findCodexSessionIdByBotmuxSessionId: vi.fn(),
}));

import {
  CODEX_USAGE_MAX_BACKSCAN_BYTES,
  CODEX_USAGE_TRANSCRIPT_TAIL_BYTES,
  MAX_USAGE_TRANSCRIPT_BYTES,
  getSessionUsageSnapshot,
  getSessionTokenUsage,
  readSessionTokenUsageFile,
  __resetSessionUsageCachesForTest,
} from '../src/core/cost-calculator.js';
import { logger } from '../src/utils/logger.js';
import { estimateCostUsd, resolveCardPricingConfig } from '../src/services/model-pricing.js';
import { findCodexRolloutBySessionId } from '../src/services/codex-transcript.js';
import * as transcriptResolver from '../src/services/transcript-resolver.js';
import {
  __resetUsageLedgerMemoryForTest,
  anchorUsageForDaemonSession,
  recordUsageForDaemonSession,
  setUsageLedgerPricingResolver,
} from '../src/services/usage-ledger.js';
import type { DaemonSession } from '../src/core/types.js';

const TEST_FRONTIER_BYTES = 64;

function claudeLine(id: string | null, input: number, output: number): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      ...(id ? { id } : {}),
      model: 'claude-sonnet-4-20250514',
      usage: { input_tokens: input, output_tokens: output },
    },
  });
}

function claudeMessageLine(
  id: string,
  opts: {
    stopReason?: string | null;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheCreate?: number;
    model?: string;
  } = {},
): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      id,
      model: opts.model ?? 'claude-sonnet-4-20250514',
      stop_reason: opts.stopReason === undefined ? 'end_turn' : opts.stopReason,
      usage: {
        input_tokens: opts.input ?? 0,
        output_tokens: opts.output ?? 0,
        cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: opts.cacheCreate ?? 0,
      },
    },
  });
}

function codexCountLine(
  input: number,
  output: number,
  cacheRead = 0,
  context?: { used: number; window: number },
): string {
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cacheRead },
        ...(context
          ? {
              last_token_usage: { total_tokens: context.used, input_tokens: context.used - output, output_tokens: output },
              model_context_window: context.window,
            }
          : {}),
      },
    },
  });
}

function codexModelLine(model: string): string {
  return JSON.stringify({ type: 'turn_context', payload: { model } });
}

function codexContextLine(used: number, window: number): string {
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { total_tokens: used, input_tokens: used - 1, output_tokens: 1 },
        model_context_window: window,
      },
    },
  });
}

function writeSparsePrefix(path: string, size: number, lastByte: string): void {
  writeFileSync(path, '');
  truncateSync(path, size - 1);
  appendFileSync(path, lastByte);
}

function codexSnapshotAtTailSize(path: string, line: string, finalSize: number): { baseOffset: number; finalSize: number } {
  const baseOffset = finalSize - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
  const lineBytes = Buffer.byteLength(line);
  expect(lineBytes).toBeLessThan(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
  truncateSync(path, baseOffset - 1);
  appendFileSync(path, '\n');
  appendFileSync(path, line);
  appendFileSync(path, Buffer.alloc(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES - lineBytes, 0x20));
  return { baseOffset, finalSize };
}

function codexSnapshotInsideTail(path: string, line: string, leadBytes: number, finalSize: number): { lineOffset: number; finalSize: number } {
  const baseOffset = finalSize - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
  const lineOffset = baseOffset + leadBytes;
  const lineBytes = Buffer.byteLength(line);
  expect(lineBytes + leadBytes).toBeLessThan(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
  truncateSync(path, lineOffset - 1);
  appendFileSync(path, '\n');
  appendFileSync(path, line);
  appendFileSync(path, Buffer.alloc(finalSize - lineOffset - lineBytes, 0x20));
  return { lineOffset, finalSize };
}

function codexSnapshotAtTail(path: string, line: string): { baseOffset: number; finalSize: number } {
  return codexSnapshotAtTailSize(path, line, MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1);
}

function writeOversizedCodexSnapshot(path: string, line: string): { baseOffset: number; finalSize: number } {
  writeFileSync(path, '');
  return codexSnapshotAtTail(path, line);
}

function appendLargeCodexDelta(path: string, line: string): void {
  appendFileSync(path, Buffer.alloc(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 128, 0x20));
  appendFileSync(path, `\n${line}\n`);
}

function expectBoundedTailRead(baseOffset: number): void {
  const calls = vi.mocked(readSync).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const positions = calls.map((call) => Number(call[4])).filter(Number.isFinite);
  expect(Math.min(...positions)).toBe(baseOffset - 1);
  expect(calls.some((call) => Number(call[3]) === 1 && Number(call[4]) === baseOffset - 1)).toBe(true);
  const requestedBytes = calls.reduce((sum, call) => sum + Number(call[3]), 0);
  expect(requestedBytes).toBeLessThanOrEqual(
    CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1,
  );
}

function expectLargeDeltaBoundedTailRead(baseOffset: number): void {
  const calls = vi.mocked(readSync).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.some((call) => Number(call[3]) === 1 && Number(call[4]) === baseOffset - 1)).toBe(true);
  const requestedBytes = calls.reduce((sum, call) => sum + Number(call[3]), 0);
  expect(requestedBytes).toBeLessThanOrEqual(
    1 + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES,
  );
}

function expectCodexFullRead(size: number): void {
  const calls = vi.mocked(readSync).mock.calls;
  expect(calls.some((call: readonly unknown[]) => Number(call[4]) === 0 && Number(call[3]) > 1)).toBe(true);
  expect(requestedBytes()).toBe(size);
}

function requestedBytes(): number {
  return vi.mocked(readSync).mock.calls.reduce((sum, call) => sum + Number(call[3]), 0);
}

function fileSize(path: string): number {
  return statSync(path).size;
}

function readBytesAt(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = readSync(fd, buf, 0, length, offset);
    return Buffer.from(buf.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

function writeBytesAt(path: string, offset: number, content: string): void {
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, Buffer.from(content), 0, Buffer.byteLength(content), offset);
  } finally {
    closeSync(fd);
  }
}

// Give the cached bytes a distinct mtime even if both writes happen in
// one filesystem clock tick. Advancing the throttle clock cannot do this.
function pinSnapshotTime(path: string) {
  utimesSync(path, 1_000, 1_000);
  return statSync(path);
}

let dir: string;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-cache-'));
  __resetSessionUsageCachesForTest();
  __resetUsageLedgerMemoryForTest();
  now = 1_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.mocked(fstatSync).mockClear();
  vi.mocked(openSync).mockClear();
  vi.mocked(readFileSync).mockClear();
  vi.mocked(readSync).mockClear();
  vi.mocked(statSync).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(findCodexRolloutBySessionId).mockReset();
});

afterEach(() => {
  __resetUsageLedgerMemoryForTest();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('readSessionTokenUsageFile caching', () => {
  it('cold reads avoid readFileSync whole-file fallback for large transcripts', () => {
    const p = join(dir, 'large.jsonl');
    const hugeId = 'msg_' + 'x'.repeat(70_000);
    writeFileSync(p, `${claudeLine(hugeId, 123, 45)}\n`);

    const usage = readSessionTokenUsageFile(p, 'claude');

    expect(usage).toMatchObject({ inputTokens: 123, outputTokens: 45, turns: 1 });
    expect(readFileSync).not.toHaveBeenCalled();
  });

  it('returns the cached result object while the file is unchanged', () => {
    const p = join(dir, 's.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n`);

    const first = readSessionTokenUsageFile(p, 'claude');
    const second = readSessionTokenUsageFile(p, 'claude');

    expect(first).toMatchObject({ in: 100, out: 10, turns: 1 });
    // Identity equality ⇒ the second call hit the cache, no reparse.
    expect(second).toBe(first);
  });

  it('folds appended lines incrementally without rereading old bytes', () => {
    const p = join(dir, 's.jsonl');
    const original = `${claudeLine('msg_a', 100, 10)}\n`;
    writeFileSync(p, original);
    readSessionTokenUsageFile(p, 'claude');

    // Rewrite the already-parsed prefix in place, byte length preserved
    // (100→999). An incremental reader must never see this; a full reparse
    // would. Then append a new line so the file grows.
    const tampered = original.replace('"input_tokens":100', '"input_tokens":999');
    expect(tampered.length).toBe(original.length);
    writeFileSync(p, tampered + `${claudeLine('msg_b', 200, 20)}\n`);

    now += 20_000; // get past the reparse throttle
    const second = readSessionTokenUsageFile(p, 'claude');

    expect(second).toMatchObject({ inputTokens: 300, outputTokens: 30, turns: 2 });
  });

  it('does not add a frontier fingerprint store probe to non-Codex incremental cache writes', () => {
    const p = join(dir, 'claude-no-fingerprint-probe.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n`);
    readSessionTokenUsageFile(p, 'claude');

    vi.mocked(readSync).mockClear();
    const appended = `${claudeLine('msg_b', 200, 20)}\n`;
    appendFileSync(p, appended);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'claude', { fresh: true })).toMatchObject({
      inputTokens: 300,
      outputTokens: 30,
      turns: 2,
    });
    const requestedBytes = vi.mocked(readSync).mock.calls.reduce((sum, call) => sum + Number(call[3]), 0);
    expect(requestedBytes).toBe(Buffer.byteLength(appended));
  });

  it('throttles reparsing of a file that keeps changing', () => {
    const p = join(dir, 's.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n`);
    const first = readSessionTokenUsageFile(p, 'claude');

    appendFileSync(p, `${claudeLine('msg_b', 200, 20)}\n`);
    now += 5_000; // still inside the throttle window
    expect(readSessionTokenUsageFile(p, 'claude')).toBe(first);

    now += 11_000; // past the throttle window
    expect(readSessionTokenUsageFile(p, 'claude')).toMatchObject({ turns: 2, inputTokens: 300 });
  });

  it('reparses from scratch when the file shrinks (rotation/truncation)', () => {
    const p = join(dir, 's.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n${claudeLine('msg_b', 200, 20)}\n`);
    expect(readSessionTokenUsageFile(p, 'claude')).toMatchObject({ turns: 2 });

    now += 20_000;
    writeFileSync(p, `${claudeLine('msg_c', 7, 3)}\n`);
    expect(readSessionTokenUsageFile(p, 'claude')).toMatchObject({ turns: 1, inputTokens: 7, outputTokens: 3 });
  });

  it('counts an unterminated tail line once, not twice after it is terminated', () => {
    const p = join(dir, 's.jsonl');
    // msg_b is complete JSON but has no trailing newline yet — and no id, so
    // a double fold would visibly double count it.
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n${claudeLine(null, 200, 20)}`);
    const first = readSessionTokenUsageFile(p, 'claude');
    expect(first).toMatchObject({ turns: 2, inputTokens: 300, outputTokens: 30 });

    now += 20_000;
    appendFileSync(p, `\n${claudeLine('msg_c', 1, 1)}\n`);
    const second = readSessionTokenUsageFile(p, 'claude');
    expect(second).toMatchObject({ turns: 3, inputTokens: 301, outputTokens: 31 });
  });

  it('handles a large unterminated tail line without rereading the whole transcript', () => {
    const p = join(dir, 'tail.jsonl');
    const hugeId = 'msg_' + 'y'.repeat(70_000);
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n${claudeLine(hugeId, 200, 20)}`);

    const first = readSessionTokenUsageFile(p, 'claude');
    expect(first).toMatchObject({ turns: 2, inputTokens: 300, outputTokens: 30 });

    now += 20_000;
    appendFileSync(p, `\n${claudeLine('msg_c', 1, 1)}\n`);
    const second = readSessionTokenUsageFile(p, 'claude');
    expect(second).toMatchObject({ turns: 3, inputTokens: 301, outputTokens: 31 });
  });

  it('fresh:true bypasses the reparse throttle but keeps incremental folding', () => {
    const p = join(dir, 's.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n`);
    const first = readSessionTokenUsageFile(p, 'claude');
    expect(first).toMatchObject({ turns: 1 });

    appendFileSync(p, `${claudeLine('msg_b', 200, 20)}\n`);
    now += 5_000; // inside the throttle window
    // Default read serves the stale cache; a fresh read must not.
    expect(readSessionTokenUsageFile(p, 'claude')).toBe(first);
    expect(readSessionTokenUsageFile(p, 'claude', { fresh: true })).toMatchObject({
      turns: 2,
      inputTokens: 300,
    });
  });

  it('replaces a placeholder group when its settlement arrives in a later incremental batch', () => {
    const p = join(dir, 'proxy-batch.jsonl');
    const placeholder = claudeMessageLine('msg_proxy', {
      stopReason: null, input: 498_000, output: 0,
    });
    writeFileSync(p, `${placeholder}\n`);
    const first = readSessionTokenUsageFile(p, 'claude', { fresh: true });
    expect(first).toMatchObject({
      inputTokens: 498_000, outputTokens: 0, cacheReadTokens: 0, turns: 1,
    });

    const settlement = claudeMessageLine('msg_proxy', {
      stopReason: 'end_turn', input: 2_355, output: 12_000, cacheRead: 659_332,
    });
    appendFileSync(p, `${settlement}\n`);
    const second = readSessionTokenUsageFile(p, 'claude', { fresh: true });
    expect(second).toMatchObject({
      inputTokens: 2_355,
      outputTokens: 12_000,
      cacheReadTokens: 659_332,
      cacheCreateTokens: 0,
      in: 661_687,
      turns: 1,
    });

    // Incremental folded state must be byte-for-byte equivalent to a cold full
    // parse of the same final content (no placeholder residue, no double count).
    const cold = join(dir, 'proxy-batch-cold.jsonl');
    writeFileSync(cold, `${placeholder}\n${settlement}\n`);
    const coldUsage = readSessionTokenUsageFile(cold, 'claude', { fresh: true });
    expect(second).toEqual(coldUsage);
  });

  it('keeps a terminal settlement across a later null row appended incrementally', () => {
    const p = join(dir, 'proxy-late-null.jsonl');
    const settlement = claudeMessageLine('msg_proxy', {
      stopReason: 'end_turn', input: 2_355, output: 12_000, cacheRead: 659_332,
    });
    writeFileSync(p, `${settlement}\n`);
    readSessionTokenUsageFile(p, 'claude', { fresh: true });

    appendFileSync(p, `${claudeMessageLine('msg_proxy', { stopReason: null, input: 498_000, output: 0 })}\n`);
    const second = readSessionTokenUsageFile(p, 'claude', { fresh: true });
    expect(second).toMatchObject({
      inputTokens: 2_355,
      outputTokens: 12_000,
      cacheReadTokens: 659_332,
      turns: 1,
    });
  });

  it('reconciles an unterminated placeholder tail with its later settlement', () => {
    const p = join(dir, 'proxy-tail.jsonl');
    const placeholder = claudeMessageLine('msg_proxy', {
      stopReason: null, input: 498_000, output: 0,
    });
    // No trailing newline: the placeholder is only folded into the preview.
    writeFileSync(p, placeholder);
    expect(readSessionTokenUsageFile(p, 'claude', { fresh: true })).toMatchObject({
      inputTokens: 498_000, turns: 1,
    });

    const settlement = claudeMessageLine('msg_proxy', {
      stopReason: 'end_turn', input: 2_355, output: 12_000, cacheRead: 659_332,
    });
    appendFileSync(p, `\n${settlement}\n`);
    const second = readSessionTokenUsageFile(p, 'claude', { fresh: true });
    expect(second).toMatchObject({
      inputTokens: 2_355,
      cacheReadTokens: 659_332,
      in: 661_687,
      turns: 1,
    });

    const cold = join(dir, 'proxy-tail-cold.jsonl');
    writeFileSync(cold, `${placeholder}\n${settlement}\n`);
    expect(second).toEqual(readSessionTokenUsageFile(cold, 'claude', { fresh: true }));
  });

  it('does not let a placeholder group corrupt a later distinct message across batches', () => {
    const p = join(dir, 'proxy-mixed.jsonl');
    writeFileSync(p, `${claudeMessageLine('msg_proxy', { stopReason: null, input: 498_000 })}\n`);
    readSessionTokenUsageFile(p, 'claude', { fresh: true });

    appendFileSync(p, [
      claudeMessageLine('msg_proxy', {
        stopReason: 'end_turn', input: 2_355, output: 12_000, cacheRead: 659_332,
      }),
      claudeLine('msg_next', 100, 50),
    ].join('\n') + '\n');
    const second = readSessionTokenUsageFile(p, 'claude', { fresh: true });
    expect(second).toMatchObject({
      inputTokens: 2_455,
      outputTokens: 12_050,
      cacheReadTokens: 659_332,
      in: 661_787,
      turns: 2,
    });

    const cold = join(dir, 'proxy-mixed-cold.jsonl');
    writeFileSync(cold, [
      claudeMessageLine('msg_proxy', { stopReason: null, input: 498_000 }),
      claudeMessageLine('msg_proxy', {
        stopReason: 'end_turn', input: 2_355, output: 12_000, cacheRead: 659_332,
      }),
      claudeLine('msg_next', 100, 50),
    ].join('\n') + '\n');
    expect(second).toEqual(readSessionTokenUsageFile(cold, 'claude', { fresh: true }));
  });

  it('keeps codex cumulative semantics across incremental reads', () => {
    const p = join(dir, 'rollout.jsonl');
    writeFileSync(p, `${codexCountLine(100, 20, 40)}\n`);
    expect(readSessionTokenUsageFile(p, 'codex')).toMatchObject({
      in: 100,
      inputTokens: 60,
      cacheReadTokens: 40,
      out: 20,
    });

    now += 20_000;
    appendFileSync(p, `${codexCountLine(150, 30, 60)}\n`);
    // Latest cumulative snapshot wins — not 100+150.
    expect(readSessionTokenUsageFile(p, 'codex')).toMatchObject({
      in: 150,
      inputTokens: 90,
      cacheReadTokens: 60,
      out: 30,
    });
  });

  it('replays a changed small Codex transcript in a single bounded pass', () => {
    const p = join(dir, 'codex-normal-size-incremental.jsonl');
    const initialLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    writeFileSync(p, initialLine);
    appendFileSync(p, `${'x'.repeat(2 * 1024 * 1024)}\n`);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 100,
      out: 10,
    });

    vi.mocked(readSync).mockClear();
    const appended = `${codexCountLine(150, 20, 50, { used: 70, window: 1_000 })}\n`;
    appendFileSync(p, appended);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({
      context: { usedTokens: 70, windowTokens: 1_000, percentUsed: 7 },
      tokens: {
        in: 150,
        out: 20,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        cacheCreateTokens: 0,
        model: '',
        turns: 0,
        modelAttributionIncomplete: true,
      },
      turnTokens: null,
    });
    expectCodexFullRead(fileSize(p));
  });

  it('cold reads an oversized Codex transcript from a bounded tail window', () => {
    const p = join(dir, 'oversized-codex.jsonl');
    writeFileSync(p, '');
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 1);
    appendFileSync(p, [
      '',
      codexModelLine('gpt-5.5-codex'),
      codexCountLine(3_739_570, 23_299, 3_563_008, { used: 160_240, window: 258_400 }),
      '',
    ].join('\n'));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({
      context: { usedTokens: 160_240, windowTokens: 258_400, percentUsed: 62 },
      tokens: {
        in: 3_739_570,
        out: 23_299,
        inputTokens: 176_562,
        outputTokens: 23_299,
        cacheReadTokens: 3_563_008,
        cacheCreateTokens: 0,
        model: 'gpt-5.5-codex',
        turns: 0,
      },
      turnTokens: null,
    });
    expect(readFileSync).not.toHaveBeenCalled();
    expectBoundedTailRead(fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
  });

  it('ignores non-metric Codex lines while tracking metric source records', () => {
    const p = join(dir, 'codex-lazy-source-hash.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'notice', message: 'ignored' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'other', info: { total_token_usage: { input_tokens: 1 } } } }),
      codexCountLine(100, 10, 20, { used: 30, window: 1_000 }),
      '',
    ].join('\n'));

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 100,
      out: 10,
      inputTokens: 80,
      cacheReadTokens: 20,
    });
    const ignoredOnly = join(dir, 'codex-ignored-only.jsonl');
    writeFileSync(ignoredOnly, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'notice', message: 'ignored' } }),
      JSON.stringify({ type: 'session_meta', payload: { cwd: dir } }),
      '',
    ].join('\n'));

    expect(readSessionTokenUsageFile(ignoredOnly, 'codex', { fresh: true })).toBeNull();
  });

  it('keeps the first Codex tail record when the bounded start is on a line boundary', () => {
    const p = join(dir, 'codex-tail-line-boundary.jsonl');
    const firstTailLine = `${codexCountLine(400, 50, 25, { used: 120, window: 1_000 })}\n`;
    const paddingBytes = CODEX_USAGE_TRANSCRIPT_TAIL_BYTES - Buffer.byteLength(firstTailLine);
    expect(paddingBytes).toBeGreaterThan(0);
    writeSparsePrefix(p, MAX_USAGE_TRANSCRIPT_BYTES + 1, '\n');
    appendFileSync(p, firstTailLine);
    appendFileSync(p, Buffer.alloc(paddingBytes, 0x20));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 120, windowTokens: 1_000, percentUsed: 12 },
      tokens: { in: 400, out: 50, inputTokens: 375, cacheReadTokens: 25 },
      turnTokens: null,
    });
  });

  it('drops the first Codex tail record when the bounded start is inside a line', () => {
    const p = join(dir, 'codex-tail-mid-line.jsonl');
    const residualLine = `${codexCountLine(999_999, 999, 0, { used: 999, window: 1_000 })}\n`;
    const paddingBytes = CODEX_USAGE_TRANSCRIPT_TAIL_BYTES - Buffer.byteLength(residualLine);
    expect(paddingBytes).toBeGreaterThan(0);
    writeSparsePrefix(p, MAX_USAGE_TRANSCRIPT_BYTES + 1, 'x');
    appendFileSync(p, residualLine);
    appendFileSync(p, Buffer.alloc(paddingBytes, 0x20));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
  });

  it('does not turn an unterminated initial residual tail into a Codex snapshot after only a newline append', () => {
    const p = join(dir, 'codex-tail-unterminated-residual.jsonl');
    const residualJson = codexCountLine(999_999, 999, 0, { used: 999, window: 1_000 });
    const paddingBytes = CODEX_USAGE_TRANSCRIPT_TAIL_BYTES - Buffer.byteLength(residualJson);
    expect(paddingBytes).toBeGreaterThan(0);
    writeSparsePrefix(p, MAX_USAGE_TRANSCRIPT_BYTES + 1, 'x');
    appendFileSync(p, residualJson);
    appendFileSync(p, Buffer.alloc(paddingBytes, 0x20));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });

    vi.mocked(readSync).mockClear();
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
    expect(vi.mocked(readSync)).not.toHaveBeenCalled();

    appendFileSync(p, '\n');
    now += 20_000;
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
  });

  it('recovers usage by widening the back-scan when a large Codex tail has no snapshot', () => {
    const p = join(dir, 'codex-large-delta-no-snapshot.jsonl');
    writeOversizedCodexSnapshot(p, `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    // A single >4MiB non-snapshot burst (e.g. one huge tool output) pushes the
    // only token_count snapshot out of the first tail window. Rather than
    // collapsing the usage card to null, the reader widens the back-scan until
    // it recovers the true latest usage from the earlier snapshot.
    appendLargeCodexDelta(p, JSON.stringify({ type: 'event_msg', payload: { type: 'notice' } }));
    now += 20_000;
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30, windowTokens: 1_000, percentUsed: 3 },
      tokens: { in: 100, out: 10 },
    });
  });

  it('widens the back-scan to recover a snapshot past the fast-path tail window', () => {
    // Snapshot sits ~10MiB from EOF (outside the 4MiB fast-path window) behind a
    // big non-snapshot burst. The fast path misses, so the reader does one
    // bounded widen to the back-scan budget and recovers it.
    const p = join(dir, 'codex-backscan-multi-window.jsonl');
    const snapshot = `${codexCountLine(321, 32, 100, { used: 210, window: 1_000 })}\n`;
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 12 * 1024 * 1024;
    const snapshotOffset = finalSize - 10 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, snapshotOffset - 1);
    appendFileSync(p, '\n');
    appendFileSync(p, snapshot);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    expect(fileSize(p)).toBe(finalSize);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 210, windowTokens: 1_000, percentUsed: 21 },
      tokens: { in: 321, out: 32, inputTokens: 221, cacheReadTokens: 100 },
    });
  });

  it.each(['codex', 'traex'] as const)('recovers the model on a cold %s read when only usage fits in the tail', cliId => {
    const p = join(dir, 'codex-cold-model-widen.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('old-model')}\n${codexModelLine('current-model')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, `\n${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
    vi.mocked(readSync).mockClear();

    const snapshot = getSessionUsageSnapshot({ cliId, sessionId: 'bot', fresh: true });
    expect(snapshot.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200, model: 'current-model' });
    expect(snapshot.context).toMatchObject({ usedTokens: 240 });
    expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
    vi.mocked(readSync).mockClear();
    expect(getSessionUsageSnapshot({ cliId, sessionId: 'bot', fresh: true }).tokens?.model).toBe('current-model');
    expect(requestedBytes()).toBe(0);
  });

  it('keeps the complete tail usage when the model back-scan read fails on a cold oversized read', () => {
    // P2 regression: the model-only widen is best-effort enrichment. When its
    // extra scan hits a read error (e.g. EIO), the 4MiB tail already holds both
    // billing metrics; the failed enrichment must not discard the tail result
    // and turn the whole read into null (which would skip the ledger record).
    const p = join(dir, 'codex-cold-model-widen-read-error.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('old-model')}\n${codexModelLine('current-model')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, `\n${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      // Fault only data reads of the widened (32MiB) pass, whose start offsets
      // are below the tail base. The 1-byte boundary probes use length 1 and
      // the tail pass starts at tailBase, so both stay on the real fs.
      if (length > 1 && typeof position === 'number' && position < tailBase) {
        const error = new Error('simulated EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const snapshot = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(snapshot.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200 });
      // Model enrichment failed closed: no model is guessed from the older lines.
      expect(snapshot.tokens?.model).toBeFalsy();
      expect(snapshot.context).toMatchObject({ usedTokens: 240, windowTokens: 1_000 });
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('fails closed when the back-scan read errors while the tail lacks a billing metric', () => {
    // The tail-preservation fallback applies only when both billing metrics
    // (cumulative + context) are already complete in the tail. A cumulative-only
    // tail still needs the widen for context; if that scan errors, the historical
    // fail-closed null must remain instead of shipping a partial aggregate.
    const p = join(dir, 'codex-cold-widen-read-error-partial-tail.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1;
    const baseOffset = finalSize - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    writeFileSync(p, '');
    truncateSync(p, baseOffset - 1);
    appendFileSync(p, '\n');
    appendFileSync(p, `${codexCountLine(500, 60, 200)}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (length > 1 && typeof position === 'number' && position < tailBase) {
        const error = new Error('simulated EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const snapshot = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(snapshot.tokens).toBeNull();
      expect(snapshot.context).toBeNull();
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('retries the bounded model back-scan on an unchanged re-read after a one-shot EIO', () => {
    // Cache-semantics sequence 1: the EIO fallback returns complete usage with an
    // empty model and must not be cached as a complete result. After the fault
    // clears, an unchanged fresh re-read must re-run the bounded widen and
    // recover the model; the recovered entry then caches normally again.
    const p = join(dir, 'codex-eio-seq-unchanged.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('old-model')}\n${codexModelLine('current-model')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, `\n${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const first = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(first.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200 });
      expect(first.tokens?.model).toBeFalsy();
      expect(eioRemaining).toBe(0);

      // Fault gone; the file is unchanged. The degraded cache entry must not
      // short-circuit the read (the buggy code issues 0 readSync here).
      vi.mocked(readSync).mockClear();
      const second = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(second.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200, model: 'current-model' });
      expect(second.context).toMatchObject({ usedTokens: 240 });
      expect(requestedBytes()).toBeGreaterThan(0);
      // Allow a line-boundary probe for each of the two windows.
      expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);

      // Recovery is complete: the next unchanged read is served from cache.
      vi.mocked(readSync).mockClear();
      const third = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(third.tokens?.model).toBe('current-model');
      expect(requestedBytes()).toBe(0);
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('recovers the model after a small append following a one-shot EIO', () => {
    // The new totals fit in the tail, but the model still requires a widen.
    const p = join(dir, 'codex-eio-seq-append.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('old-model')}\n${codexModelLine('current-model')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, `\n${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const first = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(first.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200 });
      expect(first.tokens?.model).toBeFalsy();
      expect(eioRemaining).toBe(0);

      appendFileSync(p, `\n${codexCountLine(600, 70, 250, { used: 300, window: 1_000 })}\n`);
      now += 20_000;

      const second = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(second.tokens).toMatchObject({ in: 600, out: 70, cacheReadTokens: 250, model: 'current-model' });
      expect(second.context).toMatchObject({ usedTokens: 300, windowTokens: 1_000 });
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('clears the preventive incomplete flag once a one-shot EIO back-scan recovers the model', () => {
    // The EIO fallback caches a model-less tail whose incomplete flag means
    // "model not recovered yet", not confirmed mixed-model history. A later
    // successful widen must be authoritative and restore the cost.
    const p = join(dir, 'codex-eio-recovery-cost.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, `\n${codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const first = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(first.tokens?.model).toBeFalsy();
      expect(first.tokens?.modelAttributionIncomplete).toBe(true);

      const second = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(second.tokens?.model).toBe('gpt-5');
      expect(second.tokens?.modelAttributionIncomplete).toBeUndefined();
      expect(estimateCostUsd(second.tokens as any, resolveCardPricingConfig())).toBe(1.25);
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('preserves confirmed mixed-model history across an EIO degradation and a successful widen retry', () => {
    // A confirmed mixed history must survive the preventive EIO degradation:
    // the successful retry recovers the current model but must not re-price
    // the cumulative total while the older model history is outside the window.
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-oversized-eio-confirmed-latch.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      codexCountLine(2_000_000, 0, 0, { used: 2_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 48 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const degraded = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(degraded.tokens?.model).toBeFalsy();
      expect(degraded.tokens?.modelRecoveryIncomplete).toBe(true);

      const recovered = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(recovered.tokens?.model).toBe('gpt-5-mini');
      expect(recovered.tokens?.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(recovered.tokens as any, resolveCardPricingConfig())).toBeNull();
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('rederives derived attribution when the oversized widen covers the earliest source lines', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-oversized-derived-window-covered.jsonl');
    const startSize = MAX_USAGE_TRANSCRIPT_BYTES - 2 * MiB;
    // Place the zero-delta model-switch events near the end of a just-under
    // 64MiB file, so the full scan establishes a finalize-derived mismatch.
    writeFileSync(p, '');
    truncateSync(p, startSize - 6 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0)}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0)}\n`);
    appendFileSync(p, Buffer.alloc(startSize - fileSize(p), 0x20));
    const before = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(before.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(before, resolveCardPricingConfig())).toBeNull();

    // Append ignorable data, switch back to the usage model and add a larger
    // cumulative snapshot. The 32MiB widen still covers every source line.
    appendFileSync(p, Buffer.alloc(5 * MiB, 0x20));
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(2_000_000, 0, 0)}\n`);

    const after = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(after.model).toBe('gpt-5');
    expect(after.inputTokens).toBe(2_000_000);
    expect(after.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(after, resolveCardPricingConfig())).toBe(2.5);
  });

  it('keeps the confirmed latch across a small append before a later oversized EIO recovery', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-tracked-confirmed-latch-eio.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      codexCountLine(2_000_000, 0, 0, { used: 2_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    // A small non-usage append must preserve the confirmed mixed history.
    appendFileSync(p, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message' } }) + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 40 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      readSessionTokenUsageFile(p, 'codex', { fresh: true });
      const recovered = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(recovered.model).toBe('gpt-5-mini');
      expect(recovered.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(recovered, resolveCardPricingConfig())).toBeNull();
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('preserves derived attribution across EIO degradation when sources stay outside the widen', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-oversized-eio-derived-latch.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      // Zero-delta duplicate: finalize-derived mismatch only, no raw latch.
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 40 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const degraded = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(degraded.modelAttributionIncomplete).toBe(true);
      const recovered = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(recovered.model).toBe('gpt-5-mini');
      expect(recovered.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(recovered, resolveCardPricingConfig())).toBeNull();
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('persists raw evidence from an unterminated preview line across EIO recovery', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-unterminated-preview-eio.jsonl');
    // Last count is valid JSON but has no trailing newline; it is folded only
    // into previewAgg, not the durable state.
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0),
      codexModelLine('gpt-5-mini'),
      codexCountLine(2_000_000, 0, 0),
    ].join('\n'));
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    appendFileSync(p, '\n');
    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 40 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
        eioRemaining -= 1;
        const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const degraded = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(degraded.modelRecoveryIncomplete).toBe(true);
      const recovered = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(recovered.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(recovered, resolveCardPricingConfig())).toBeNull();
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('preserves derived metadata across two EIO cycles with growth between them', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-oversized-double-eio-derived.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    const grow = (usage: number) => {
      const prefixEnd = fileSize(p);
      truncateSync(p, prefixEnd + 40 * MiB);
      appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
      const afterModel = fileSize(p);
      truncateSync(p, afterModel + 24 * MiB);
      appendFileSync(p, `\n${codexCountLine(usage, 0, 0, { used: usage, window: 1_000_000 })}\n`);
    };
    grow(3_000_000);

    const tailBase = () => fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let failNext = true;
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (failNext && length > 1 && typeof position === 'number' && position < tailBase()) {
        failNext = false;
        const error = new Error('simulated EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      readSessionTokenUsageFile(p, 'codex', { fresh: true });
      expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

      grow(4_000_000);
      failNext = true;
      readSessionTokenUsageFile(p, 'codex', { fresh: true });
      failNext = false;
      const recovered = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(recovered.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(recovered, resolveCardPricingConfig())).toBeNull();
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('keeps confirmed attribution when a residual-only giant record is terminated and appended', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-residual-continuity.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      codexCountLine(2_000_000, 0, 0, { used: 2_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    const giant = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'x' } });
    appendFileSync(p, giant + ' '.repeat(72 * MiB));
    readSessionTokenUsageFile(p, 'codex', { fresh: true });

    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    appendFileSync(p, `${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);
    const after = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(after.model).toBe('gpt-5-mini');
    expect(after.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(after, resolveCardPricingConfig())).toBeNull();
  });

  it('keeps the native checkpoint stable for a pending record with trailing whitespace after termination', () => {
    const p = join(dir, 'codex-pending-checkpoint-stable.jsonl');
    // Valid JSON followed by spaces and no newline: fold raw text, not trimmed.
    writeFileSync(p, codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }) + '   ');
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
    const query = { cliId: 'codex' as const, sessionId: 'bot' };
    const pendingCheckpoint = getSessionTokenUsage(query, true)?.nativeCheckpoint;
    expect(pendingCheckpoint).toBeTruthy();

    appendFileSync(p, '\n');
    now += 20_000;
    const terminatedCheckpoint = getSessionTokenUsage(query, true)?.nativeCheckpoint;
    expect(terminatedCheckpoint).toBe(pendingCheckpoint);
  });

  it('does not let a non-metric pending fragment stand in for the attribution source', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-pending-notice-imposter.jsonl');
    // Near-oversized file with derived-only A/B history, read once to establish
    // the cache before the gap.
    writeFileSync(p, '');
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES - 4 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 })}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 })}\n`);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);
    // ~6MiB gap so the old A/B sources fall outside the final 4MiB tail.
    appendFileSync(p, Buffer.alloc(6 * MiB, 0x20));
    // Unterminated non-metric notice fragment.
    const notice = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'pending' } });
    appendFileSync(p, notice);
    const pending = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(pending.modelAttributionIncomplete).toBe(true);

    // Terminate the notice, switch back to A and add a complete usage snapshot
    // inside the tail. The fast path is complete, so no 32MiB widen runs and
    // coverage must not be claimed from the notice's line start.
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);
    const after = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(after.model).toBe('gpt-5');
    expect(after.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(after, resolveCardPricingConfig())).toBeNull();
  });

  it('recovers source-less pending derived after termination when widen covers its line start', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-pending-derived-cover.jsonl');
    // Events sit near the end of a just-under-64MiB file; the final B zero-delta
    // record is unterminated, so it is foldable only into previewAgg.
    const base = MAX_USAGE_TRANSCRIPT_BYTES - 8 * MiB;
    writeFileSync(p, '');
    truncateSync(p, base);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0)}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);
    appendFileSync(p, codexCountLine(1_000_000, 0, 0)); // no trailing newline
    const pending = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(pending.modelAttributionIncomplete).toBe(true);

    // Terminate the pending line, append ignorable data, switch back to A and
    // add a larger cumulative snapshot; the 32MiB widen covers every source.
    appendFileSync(p, '\n');
    appendFileSync(p, Buffer.alloc(12 * MiB, 0x20));
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(2_000_000, 0, 0)}\n`);

    const recovered = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(recovered.model).toBe('gpt-5');
    expect(recovered.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(recovered, resolveCardPricingConfig())).toBe(2.5);

    // Non-metric appends and fresh reads must not re-latch the stale derived.
    for (let i = 0; i < 2; i++) {
      appendFileSync(p, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message' } }) + '\n');
      const again = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
      expect(again.modelAttributionIncomplete).toBeUndefined();
      expect(estimateCostUsd(again, resolveCardPricingConfig())).toBe(2.5);
    }
  });

  it('does not treat an offset-0 preview cache as rewrite-proof continuity', () => {
    const p = join(dir, 'codex-zero-offset-generation-rewrite.jsonl');
    // A lone unterminated model-less usage yields a preview-only cache with
    // durable offset 0; it must not make a later same-inode rewrite look like
    // an append-only continuation (size >= 0 is always true).
    writeFileSync(p, codexCountLine(1_000_000, 0, 0));
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    // Rewrite same path as an oversized clean single-model file.
    const MiB = 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 4 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0)}\n`);
    const rewritten = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(rewritten.model).toBe('gpt-5');
    expect(rewritten.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(rewritten, resolveCardPricingConfig())).toBe(1.25);
  });

  it('does not inherit attribution from a same-inode truncate rewrite smaller than the cached frontier', () => {
    const MiB = 1024 * 1024;
    const p = join(dir, 'codex-oversized-truncate-rewrite.jsonl');
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      codexCountLine(2_000_000, 0, 0, { used: 2_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 48 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })?.modelAttributionIncomplete).toBe(true);

    // Same path/inode, truncated and rewritten as a shorter oversized
    // single-model transcript. The cached frontier (~old EOF) no longer applies.
    writeFileSync(p, '');
    const newSize = MAX_USAGE_TRANSCRIPT_BYTES + 2 * MiB;
    truncateSync(p, newSize - 4096);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 })}\n`);

    const rewritten = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(rewritten.model).toBe('gpt-5');
    expect(rewritten.modelAttributionIncomplete).toBeUndefined();
    expect(estimateCostUsd(rewritten, resolveCardPricingConfig())).toBe(1.25);
  });

  describe('same-inode Codex attribution (#6209)', () => {
    const a = codexModelLine('gpt-5-mini');
    const b = codexModelLine('gpt-5');
    const count = (n: number) => codexCountLine(n, 0, 0, { used: n, window: 1_000_000 });
    const read = (p: string) => readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    function writeOversized(p: string, tail: string): void {
      writeFileSync(p, '');
      truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 1);
      appendFileSync(p, '\n' + tail);
    }

    it.each(['model', 'long model', 'intervening context'] as const)(
      'rechecks the earlier %s even if the final usage and all offsets are unchanged', part => {
        const p = join(dir, 'rewrite-model.jsonl');
        const firstModel = a.padEnd(part === 'long model' ? 70 * 1024 : a.length);
        const tail = [count(500_000), b, count(1_000_000), ''].join('\n');
        writeOversized(p, [firstModel, '{}'.padEnd(200), tail].join('\n'));
        utimesSync(p, 1000, 1000);
        const before = statSync(p);
        expect(read(p).modelAttributionIncomplete).toBe(true);

        const prefix = part === 'intervening context'
          ? [firstModel, b.padEnd(200)]
          : [b.padEnd(firstModel.length), '{}'.padEnd(200)];
        writeOversized(p, [...prefix, tail].join('\n'));
        expect(statSync(p)).toMatchObject({ ino: before.ino, size: before.size });
        const rewritten = read(p);
        expect(rewritten.modelAttributionIncomplete).toBeUndefined();
        expect(estimateCostUsd(rewritten, resolveCardPricingConfig())).toBe(1.25);
      },
    );

    it.each(['codex', 'traex'] as const)('drops %s attribution on a growing rewrite', cliId => {
      const p = join(dir, 'rewritten-usage.jsonl');
      writeFileSync(p, [b, count(400), a, count(cliId === 'codex' ? 800 : 400), ''].join('\n'));
      vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
      const query = { cliId, sessionId: 'bot', fresh: true };
      const first = getSessionTokenUsage(query, true)!;
      expect(first.modelAttributionIncomplete).toBe(true);
      expect(first.nativeCheckpoint).toBeTruthy();
      const before = statSync(p);

      writeOversized(p, [b, count(1_000_000), ''].join('\n'));
      expect(statSync(p).ino).toBe(before.ino);
      const rewritten = getSessionTokenUsage(query, true)!;
      expect(rewritten.nativeCheckpoint).toBeTruthy();
      expect(rewritten.nativeCheckpoint).not.toBe(first.nativeCheckpoint);
      expect(rewritten.modelAttributionIncomplete).toBeUndefined();
      expect(estimateCostUsd(rewritten, resolveCardPricingConfig())).toBe(1.25);
    });

    it('detects a newly mixed model before an unchanged last turn', () => {
      const p = join(dir, 'new-mix.jsonl');
      const tail = [count(500_000), b, count(1_000_000), ''].join('\n');
      writeFileSync(p, b.padEnd(a.length) + '\n' + tail);
      utimesSync(p, 1000, 1000);
      expect(read(p).modelAttributionIncomplete).toBeUndefined();
      writeFileSync(p, a + '\n' + tail);
      expect(read(p).modelAttributionIncomplete).toBe(true);
    });

    it.each(['codex', 'traex'] as const)('rechecks a clean %s prefix on a growing rewrite (#6843)', cliId => {
      const p = join(dir, `${cliId}-new-prefix.jsonl`);
      const earlier = [a, count(500_000)].join('\n');
      const tail = [b, count(1_000_000), ''].join('\n');
      const original = '{}'.padEnd(earlier.length) + '\n' + tail;
      writeFileSync(p, original);
      vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
      const query = { cliId, sessionId: 'bot', fresh: true };
      const first = getSessionTokenUsage(query)!;
      expect(estimateCostUsd(first, resolveCardPricingConfig())).toBe(1.25);
      const before = statSync(p);

      // Keep the old model and cumulative count at exactly the same offsets.
      // The new first turn is entirely before the old tracked replay window.
      // Exercise both a short file and the previous 4 MiB cutoff.
      const rewritten = earlier + '\n' + tail + '{}';
      const targetSize = cliId === 'traex' ? 4 * 1024 * 1024 : rewritten.length + 1;
      writeFileSync(p, rewritten.padEnd(targetSize - 1) + '\n');
      expect(statSync(p).ino).toBe(before.ino);
      expect(fileSize(p)).toBe(targetSize);
      expect(fileSize(p)).toBeGreaterThan(before.size);
      vi.mocked(readSync).mockClear();
      const changed = getSessionTokenUsage(query)!;
      expect(requestedBytes()).toBeLessThanOrEqual(fileSize(p));
      expect(changed).toMatchObject({ in: 1_000_000, modelAttributionIncomplete: true });
      expect(estimateCostUsd(changed, resolveCardPricingConfig())).toBeNull();

      writeFileSync(p, original + '{}\n{}\n');
      expect(estimateCostUsd(getSessionTokenUsage(query)!, resolveCardPricingConfig())).toBe(1.25);
    });

    it.each(['codex', 'traex'] as const)('detects a %s model inserted before a tracked interval beyond 4 MiB (#6861)', cliId => {
      const p = join(dir, `${cliId}-medium-rewrite.jsonl`);
      const before = cliId === 'traex' ? '{}\n'.repeat(91) : '';
      const size = 4 * 1024 * 1024;
      const suffix = [b, count(1_000_000), ''].join('\n');
      const prefix = (contents: string) => before + contents.padEnd(size - before.length) + '\n';
      writeFileSync(p, prefix('{}') + suffix);
      vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
      const query = { cliId, sessionId: 'bot', fresh: true };
      const price = resolveCardPricingConfig();
      expect(estimateCostUsd(getSessionTokenUsage(query)!, price)).toBe(1.25);
      const original = statSync(p);

      writeFileSync(p, prefix(a + '\n' + count(500_000)) + suffix + '{}\n');
      expect(statSync(p).ino).toBe(original.ino);
      expect(fileSize(p)).toBe(original.size + 3);
      vi.mocked(readSync).mockClear();
      const warm = getSessionTokenUsage(query)!;
      const bytes = requestedBytes();
      __resetSessionUsageCachesForTest();
      const cold = getSessionTokenUsage(query)!;
      expect(cold.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(cold, price)).toBeNull();
      expect(warm.modelAttributionIncomplete).toBe(cold.modelAttributionIncomplete);
      expect(estimateCostUsd(warm, price)).toBeNull();
      expect(bytes).toBeLessThanOrEqual(fileSize(p));
    });

    it('also detects an inserted model inside the oversized tail without widening (#6861)', () => {
      const p = join(dir, 'oversized-prefix-rewrite.jsonl');
      const inserted = [a, count(500_000), ''].join('\n');
      const tail = [b, count(1_000_000), ''].join('\n');
      writeOversized(p, '{}'.padEnd(inserted.length - 1) + '\n' + tail);
      const price = resolveCardPricingConfig();
      expect(estimateCostUsd(read(p), price)).toBe(1.25);

      writeBytesAt(p, fileSize(p) - tail.length - inserted.length, inserted);
      appendFileSync(p, '{}\n');
      vi.mocked(readSync).mockClear();
      const warm = read(p);
      expectBoundedTailRead(fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
      __resetSessionUsageCachesForTest();
      expect(read(p).modelAttributionIncomplete).toBe(true);
      expect(warm.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(warm, price)).toBeNull();
    });

    it('verifies a clean prefix on a growing rewrite at an explicit usage boundary', () => {
      const p = join(dir, 'verify-content.jsonl');
      const tail = [count(500_000), b, count(1_000_000), ''].join('\n');
      vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
      const query = { cliId: 'codex' as const, sessionId: 'bot', fresh: true, verifyContent: true };
      writeFileSync(p, b.padEnd(a.length) + '\n' + tail);
      expect(getSessionTokenUsage(query)?.modelAttributionIncomplete).toBeUndefined();
      writeFileSync(p, a + '\n' + tail + '{}\n');
      expect(getSessionTokenUsage(query)?.modelAttributionIncomplete).toBe(true);
    });

    it('checks the first source even when all original records exceed the native checkpoint cap', () => {
      const p = join(dir, 'large-sources.jsonl');
      const records = [a, count(500_000), b, count(1_000_000)].map(line => line.padEnd(70 * 1024));
      writeFileSync(p, records.join('\n') + '\n');
      expect(read(p).modelAttributionIncomplete).toBe(true);
      truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 1);
      appendFileSync(p, ['', b, count(1_200_000), ''].join('\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
      const frontier = fileSize(p);
      writeFileSync(p, '');
      truncateSync(p, frontier);
      appendFileSync(p, ['', b, count(1_500_000), ''].join('\n'));
      expect(read(p).modelAttributionIncomplete).toBeUndefined();
    });

    it('does not price a mixed rewrite starting at the very edge of the tail', () => {
      const p = join(dir, 'rewrite-edge.jsonl');
      writeFileSync(p, [a, count(500_000), b, count(1_000_000), ''].join('\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
      const lines = [a, count(500_000), ''.padEnd(2048), b, count(1_000_000), ''].join('\n');
      writeOversizedCodexSnapshot(p, lines);
      vi.mocked(readSync).mockClear();
      expect(read(p).modelAttributionIncomplete).toBe(true);
      expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
    });

    function primeMixedHistory(p: string, gapMiB: number): void {
      expect(read(p).modelAttributionIncomplete).toBe(true);
      truncateSync(p, fileSize(p) + gapMiB * 1024 * 1024);
      appendFileSync(p, ['', b, count(2_000_000), ''].join('\n'));
      // Even a fresh read can reuse unchanged stat metadata. Give the cached
      // version a distinct mtime before the same-size edit on coarse clocks.
      utimesSync(p, 1_000, 1_000);
      expect(read(p).modelAttributionIncomplete).toBe(true);
    }

    it.each(['model', 'count'] as const)(
      'keeps a mixed history when a %s edit is beyond the back-scan', part => {
        const p = join(dir, 'outside-window.jsonl');
        const prefix = [a, count(500_000), ''].join('\n');
        writeOversized(p, prefix + [b, count(1_000_000), ''].join('\n'));
        const second = fileSize(p) - Buffer.byteLength(b + '\n' + count(1_000_000) + '\n');
        primeMixedHistory(p, 40);

        const size = fileSize(p);
        if (part === 'model') writeBytesAt(p, second, b.replace('gpt-5', 'gpt-4'));
        else writeBytesAt(p, second + Buffer.byteLength(b + '\n'), count(1_100_000));
        expect(fileSize(p)).toBe(size);
        for (const total of [2_000_000, 2_500_000]) {
          if (total > 2_000_000) appendFileSync(p, count(total) + '\n');
          vi.mocked(readSync).mockClear();
          const usage = read(p);
          expect(usage.inputTokens).toBe(total);
          expect(usage.modelAttributionIncomplete).toBe(true);
          expect(estimateCostUsd(usage, resolveCardPricingConfig())).toBeNull();
          expect(requestedBytes()).toBeGreaterThan(0);
          expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
        }
      },
    );

    it('rebuilds a changed attribution when the wider scan reaches it', () => {
      const p = join(dir, 'inside-widen.jsonl');
      writeOversized(p, [a, count(500_000), b, count(1_000_000), ''].join('\n'));
      primeMixedHistory(p, 6);

      writeBytesAt(p, MAX_USAGE_TRANSCRIPT_BYTES + 2, b.padEnd(a.length));
      vi.mocked(readSync).mockClear();
      const clean = read(p);
      expect(clean.modelAttributionIncomplete).toBeUndefined();
      expect(estimateCostUsd(clean, resolveCardPricingConfig())).toBe(2.5);
      expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
    });

    it('keeps the first model across a partial widen and a second refresh', () => {
      const p = join(dir, 'partial-widen.jsonl');
      writeOversized(p, [a, count(500_000), ''.padEnd(64 * 1024), b, count(1_000_000), ''].join('\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
      const final = '\n' + count(2_000_000) + '\n';
      truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 32 * 1024 + CODEX_USAGE_MAX_BACKSCAN_BYTES - final.length);
      appendFileSync(p, final);
      expect(read(p).modelAttributionIncomplete).toBe(true);
      appendFileSync(p, '{}\n');
      const again = read(p);
      expect(again.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(again, resolveCardPricingConfig())).toBeNull();
    });

    it.each(['\r\n', ' \t\n'])('accepts %j after a pending record outside the back-scan', ending => {
      const p = join(dir, 'pending-whitespace.jsonl');
      writeOversized(p, [a, count(500_000), b, count(1_000_000)].join('\r\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
      appendFileSync(p, ending);
      truncateSync(p, fileSize(p) + CODEX_USAGE_MAX_BACKSCAN_BYTES + 1);
      appendFileSync(p, ['', b, count(1_500_000), ''].join('\r\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
    });

    it.each([0, MAX_USAGE_TRANSCRIPT_BYTES + 2])(
      'retains independent mixed evidence after a rewrite at offset %i', offset => {
        const p = join(dir, 'second-mix.jsonl');
        writeFileSync(p, [a, count(500_000), b, count(1_000_000), ''].join('\n'));
        expect(read(p).modelAttributionIncomplete).toBe(true);
        truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 1);
        appendFileSync(p, ['', a, count(1_200_000), b, count(1_500_000), ''].join('\n'));
        expect(read(p).modelAttributionIncomplete).toBe(true);
        writeBytesAt(p, offset, b.padEnd(a.length));
        truncateSync(p, fileSize(p) + CODEX_USAGE_MAX_BACKSCAN_BYTES + 1);
        appendFileSync(p, ['', b, count(2_000_000), ''].join('\n'));
        expect(read(p).modelAttributionIncomplete).toBe(true);
      },
    );

    it('recovers a new model before the old replay start on a small growing rewrite', () => {
      const p = join(dir, 'new-prefix.jsonl');
      const tail = [count(500_000), b, count(1_000_000), ''].join('\n');
      writeFileSync(p, ['{}'.padEnd(180), a, tail].join('\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
      writeFileSync(p, [b.padEnd(180), '{}'.padEnd(a.length), tail + '{}\n'].join('\n'));
      expect(estimateCostUsd(read(p), resolveCardPricingConfig())).toBe(1.25);
    });

    function expectFailedRead(p: string, failedOffset: number): void {
      const mock = vi.mocked(readSync);
      const original = mock.getMockImplementation()!;
      const readOriginal = original as unknown as (
        fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
      ) => number;
      let injected = false;
      mock.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
        if (position === failedOffset && length > 1) {
          injected = true;
          throw new Error('probe EIO');
        }
        return readOriginal(fd, buffer, offset, length, position);
      }) as typeof readSync);
      try {
        const failed = read(p);
        expect(injected).toBe(true);
        expect(failed).toBeNull();
      } finally {
        mock.mockImplementation(original);
      }
    }

    it.each(['stat error', 'read error', 'mid-read append', 'two open races'] as const)(
      'rechecks mixed evidence beyond the tail after a %s (#6861)', failure => {
        const p = join(dir, 'tail-retry.jsonl');
        writeOversized(p, [a, count(500_000), b, count(1_000_000), ''].join('\n'));
        primeMixedHistory(p, 40);
        const append = () => appendFileSync(p, '{}\n');
        append();

        if (failure === 'stat error') {
          vi.mocked(statSync).mockImplementationOnce(() => { throw new Error('stat EIO'); });
          expect(read(p)).toBeNull();
        } else if (failure === 'read error') {
          // The tail starts with a one-byte boundary probe and then a data read.
          const reader = vi.mocked(readSync);
          reader.mockImplementationOnce(reader.getMockImplementation()!);
          reader.mockImplementationOnce(() => { throw new Error('tail EIO'); });
          expect(read(p)).toBeNull();
        } else if (failure === 'two open races') {
          const opener = vi.mocked(openSync);
          const open = opener.getMockImplementation()!;
          for (let i = 0; i < 2; i++) {
            opener.mockImplementationOnce((...args) => {
              append();
              return open(...args);
            });
          }
          expect(read(p)).toBeNull();
        } else {
          const readBytes = vi.mocked(readSync).getMockImplementation()!;
          vi.mocked(readSync).mockImplementationOnce((...args) => {
            const bytes = readBytes(...args);
            append();
            return bytes;
          });
        }

        const retry = read(p);
        expect(retry).toMatchObject({ inputTokens: 2_000_000, modelAttributionIncomplete: true });
        expect(estimateCostUsd(retry, resolveCardPricingConfig())).toBeNull();
      },
    );

    it('retries a failed attribution rebuild without losing the mixed history', () => {
      const p = join(dir, 'rebuild-error.jsonl');
      writeOversized(p, [a, count(500_000), b, count(1_000_000), ''].join('\n'));
      const last = fileSize(p) - Buffer.byteLength(count(1_000_000) + '\n');
      primeMixedHistory(p, 8);

      writeBytesAt(p, last, count(1_100_000));
      const rebuildStart = fileSize(p) - CODEX_USAGE_MAX_BACKSCAN_BYTES;
      expectFailedRead(p, rebuildStart);
      vi.mocked(readSync).mockClear();
      const retry = read(p);
      expect(vi.mocked(readSync).mock.calls.some(
        (call: readonly unknown[]) => call[4] === rebuildStart && Number(call[3]) > 1,
      )).toBe(true);
      expect(retry.modelAttributionIncomplete).toBe(true);
      expect(estimateCostUsd(retry, resolveCardPricingConfig())).toBeNull();
    });

    it('does not discard a mixed history on a failed probe', () => {
      const p = join(dir, 'probe-error.jsonl');
      writeFileSync(p, [a, count(500_000), b, count(1_000_000), ''].join('\n'));
      expect(read(p).modelAttributionIncomplete).toBe(true);
      truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 7);
      appendFileSync(p, ['', b, count(1_500_000), ''].join('\n'));
      expectFailedRead(p, 0);
      now += 14_999;
      expect(readSessionTokenUsageFile(p, 'codex')?.inputTokens).toBe(1_000_000);
      now += 1;
      expect(readSessionTokenUsageFile(p, 'codex')).toMatchObject({
        inputTokens: 1_500_000, modelAttributionIncomplete: true,
      });
    });
  });

  it('keeps serving the retained tail on throttled non-fresh reads while model recovery is pending', () => {
    // P2-2: under a persistent back-scan failure the pending marker must not
    // cancel the 15s reparse throttle for ordinary non-fresh dashboard reads.
    // Those keep the retained tail with zero readSync; only fresh reads or a
    // call past the bounded retry interval re-run the 32MiB widen.
    const p = join(dir, 'codex-eio-persistent-throttle.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('old-model')}\n${codexModelLine('current-model')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, `\n${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

    const tailBase = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    const backscanWarns = () => vi.mocked(logger.warn).mock.calls
      .filter(call => String(call[0]).includes('back-scan failed')).length;
    // Persistent fault: every widened-region data read fails for the whole test.
    fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (length > 1 && typeof position === 'number' && position < tailBase) {
        const error = new Error('persistent simulated EIO in back-scan region') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalReadSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
    try {
      const first = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
      expect(first.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200 });
      expect(first.tokens?.model).toBeFalsy();
      expect(first.tokens?.modelRecoveryIncomplete).toBe(true);
      expect(Object.keys(first.tokens ?? {})).not.toContain('modelRecoveryIncomplete');
      expect(JSON.stringify(first.tokens)).not.toContain('modelRecoveryIncomplete');
      expect(backscanWarns()).toBe(1);

      // Two ordinary non-fresh unchanged reads inside the throttle window:
      // served from the flagged cache, no transcript reads, no extra warn.
      vi.mocked(readSync).mockClear();
      const throttled1 = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot' });
      expect(throttled1.tokens).toMatchObject({ in: 500 });
      expect(requestedBytes()).toBe(0);
      const throttled2 = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot' });
      expect(throttled2.tokens).toMatchObject({ in: 500 });
      expect(requestedBytes()).toBe(0);
      expect(backscanWarns()).toBe(1);

      // Past the bounded retry interval, a non-fresh read retries the widen
      // (fails again under the persistent fault and re-flags the entry).
      now += 20_000;
      vi.mocked(readSync).mockClear();
      const retry = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot' });
      expect(retry.tokens).toMatchObject({ in: 500 });
      expect(requestedBytes()).toBeGreaterThan(0);
      expect(backscanWarns()).toBe(2);
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
    }
  });

  it('widens to recover the model when the cached read had one but the tail window does not', () => {
    // Model rides on turn_context lines. Warm read captured a model, so the
    // session is known to carry one; when a >4MiB burst pushes it (and the last
    // model line) out of the fast tail window, the widen must re-scan far enough
    // to recover the model — not ship "" to the ledger, and not inherit it
    // blindly (see the model-switch test for why inheritance is wrong).
    const p = join(dir, 'codex-model-widen-recover.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1;
    const baseOffset = finalSize - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    writeFileSync(p, '');
    truncateSync(p, baseOffset - 1);
    appendFileSync(p, '\n');
    appendFileSync(p, `${codexModelLine('gpt-5-codex')}\n`);
    appendFileSync(p, `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({ tokens: { in: 100, out: 10, model: 'gpt-5-codex' } });

    // >4MiB non-snapshot burst then a new token_count with NO model line.
    appendFileSync(p, Buffer.alloc(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 8192, 0x20));
    appendFileSync(p, `${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: { in: 500, out: 60, model: 'gpt-5-codex' },
    });
  });

  it('recovers the SWITCHED model (not the stale one) when a burst pushes it out of the tail window', () => {
    // Append-only model switch: old-model → new-model, then a >4MiB burst pushes
    // new-model out of the fast tail window, then EOF token_count with no model.
    // The widen must recover new-model (latest wins); inheriting the cached
    // old-model would mis-price the ledger — worse than "unknown".
    const p = join(dir, 'codex-model-switch.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1;
    const baseOffset = finalSize - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    writeFileSync(p, '');
    truncateSync(p, baseOffset - 1);
    appendFileSync(p, '\n');
    appendFileSync(p, `${codexModelLine('old-model')}\n`);
    appendFileSync(p, `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({ tokens: { in: 100, out: 10, model: 'old-model' } });

    appendFileSync(p, `${codexModelLine('new-model')}\n`);
    appendFileSync(p, Buffer.alloc(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 8192, 0x20));
    appendFileSync(p, `${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}\n`);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      tokens: { in: 500, out: 60, model: 'new-model' },
    });
  });

  it('bounds the back-scan and does not walk the whole file when no snapshot is within budget', () => {
    // The only snapshot is further from EOF than the back-scan budget. The read
    // must stop widening at CODEX_USAGE_MAX_BACKSCAN_BYTES (never scanning back
    // to the snapshot) and, with no cached value to fall back to, yield null.
    const p = join(dir, 'codex-backscan-budget-exceeded.jsonl');
    const snapshot = `${codexCountLine(777, 70, 50, { used: 300, window: 1_000 })}\n`;
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 8 * 1024 * 1024;
    const snapshotOffset = finalSize - CODEX_USAGE_MAX_BACKSCAN_BYTES - 4 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, snapshotOffset - 1);
    appendFileSync(p, '\n');
    appendFileSync(p, snapshot);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    expect(fileSize(p)).toBe(finalSize);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    vi.mocked(readSync).mockClear();
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
    // Never reads at or before the snapshot: the deepest read stays within the
    // bounded back-scan budget from EOF.
    const minReadPos = Math.min(
      ...vi.mocked(readSync).mock.calls.map((call) => Number(call[4])).filter(Number.isFinite),
    );
    expect(minReadPos).toBeGreaterThan(snapshotOffset);
    // Worst-case synchronous read is a single fast-path tail window plus ONE
    // bounded widen — NOT a 4/8/.../32 ladder (which would total 144MiB). Pin
    // the ceiling so a future change cannot silently reintroduce cumulative
    // re-scans. Chunk/probe overhead is tiny next to the multi-MiB windows.
    expect(requestedBytes()).toBeLessThanOrEqual(
      CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 64 * 1024,
    );
  });

  it('does not inherit warm Codex usage across a burst that exceeds the back-scan budget', () => {
    // Warm cache holds in=555. A later burst larger than the whole back-scan
    // budget leaves no snapshot reachable within budget. We must NOT resurrect
    // the stale value across what could be a rewritten generation — the bounded
    // rebuild yields null rather than a possibly-invalid inherited value. (This
    // is the fail-closed boundary; the common warm case is recovered by the
    // back-scan itself, exercised in the widening tests above.)
    const p = join(dir, 'codex-backscan-budget-no-inherit.jsonl');
    writeOversizedCodexSnapshot(p, `${codexCountLine(555, 55, 30, { used: 400, window: 1_000 })}\n`);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({ tokens: { in: 555, out: 55 } });

    appendFileSync(p, Buffer.alloc(CODEX_USAGE_MAX_BACKSCAN_BYTES + 8 * 1024 * 1024, 0x20));
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
  });

  it('recovers earlier cumulative tokens by widening the back-scan when a large Codex tail only has context', () => {
    const p = join(dir, 'codex-context-only-large-delta.jsonl');
    writeOversizedCodexSnapshot(p, `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    appendLargeCodexDelta(p, codexContextLine(240, 1_000));
    now += 20_000;

    // The tail window only carries the new context snapshot; the cumulative
    // metric lives on the earlier line, so the reader widens the back-scan and
    // keeps the true latest of BOTH instead of dropping cumulative tokens.
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: { in: 100, out: 10 },
    });
  });

  it('recovers earlier context by widening the back-scan when a large Codex tail only has cumulative tokens', () => {
    const p = join(dir, 'codex-cumulative-only-large-delta.jsonl');
    writeOversizedCodexSnapshot(p, `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30, windowTokens: 1_000, percentUsed: 3 },
      tokens: { in: 100, out: 10 },
    });

    appendLargeCodexDelta(p, codexCountLine(500, 60, 200));
    now += 20_000;

    // The tail window only carries the new cumulative snapshot; the context
    // metric lives on the earlier line, so the reader widens the back-scan and
    // recovers the true latest of BOTH metrics instead of dropping context.
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30, windowTokens: 1_000, percentUsed: 3 },
      tokens: { in: 500, out: 60, inputTokens: 300, cacheReadTokens: 200 },
    });
  });

  it('does not inherit Codex metrics from an offset-zero cache after the file becomes oversized', () => {
    const p = join(dir, 'codex-offset-zero-to-oversized.jsonl');
    writeFileSync(p, codexCountLine(100, 10, 20, { used: 30, window: 1_000 }));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    writeOversizedCodexSnapshot(p, `${codexContextLine(240, 1_000)}\n`);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: null,
      turnTokens: null,
    });
  });

  it('re-bootstraps oversized Codex transcripts when the unread cache delta exceeds the tail budget', () => {
    const p = join(dir, 'codex-cache-large-delta.jsonl');
    const initialLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const { baseOffset: firstUsage } = writeOversizedCodexSnapshot(p, initialLine);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    vi.mocked(readSync).mockClear();
    appendLargeCodexDelta(p, `${codexModelLine('current-model')}\n${codexCountLine(500, 60, 200, { used: 240, window: 1_000 })}`);
    const baseOffset = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: { in: 500, out: 60, inputTokens: 300, cacheReadTokens: 200 },
    });
    // Rechecking the old model-less usage (including its newline and
    // preceding boundary) comes out of the same 4 MiB budget.
    const probeBytes = Buffer.byteLength(initialLine) + 1;
    expect(vi.mocked(readSync).mock.calls.some(call =>
      Number(call[4]) === firstUsage - 1 && Number(call[3]) === probeBytes)).toBe(true);
    expectLargeDeltaBoundedTailRead(baseOffset + probeBytes);
  });

  it('keeps a small append bounded after an oversized Codex cold tail bootstrap', () => {
    const p = join(dir, 'codex-small-append-after-tail.jsonl');
    const initialLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    writeSparsePrefix(p, MAX_USAGE_TRANSCRIPT_BYTES + 1, '\n');
    appendFileSync(p, initialLine);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    vi.mocked(readSync).mockClear();
    const appended = `${codexCountLine(150, 20, 50, { used: 70, window: 1_000 })}\n`;
    appendFileSync(p, appended);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 70, windowTokens: 1_000, percentUsed: 7 },
      tokens: { in: 150, out: 20, inputTokens: 100, cacheReadTokens: 50 },
    });
    // Missing model: both cold and warm reads need the one bounded widen.
    expect(requestedBytes()).toBe(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
  });

  it.each(['codex', 'traex'] as const)(
    'keeps the governing %s model across multi-turn appends in one tail window',
    (cliId) => {
      const p = join(dir, `${cliId}-multiturn-replay-model.jsonl`);
      const turn1Model = `${codexModelLine('gpt-5-codex')}\n`;
      const turn1Usage = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
      writeSparsePrefix(p, MAX_USAGE_TRANSCRIPT_BYTES + 1, '\n');
      appendFileSync(p, turn1Model + turn1Usage);
      vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);

      expect(getSessionUsageSnapshot({ cliId, sessionId: 'bot', fresh: true }).tokens).toMatchObject({
        in: 100,
        out: 10,
        model: 'gpt-5-codex',
      });

      // Turn 2 writes turn_context before its first token_count; an intermediate
      // read moves modelSource past turn1Usage.
      const turn2Model = `${codexModelLine('gpt-5-codex')}\n`;
      appendFileSync(p, turn2Model);
      now += 20_000;
      const midTurn2 = getSessionUsageSnapshot({ cliId, sessionId: 'bot', fresh: true });
      expect(midTurn2.tokens?.model).toBe('gpt-5-codex');
      expect(midTurn2.tokens?.modelAttributionIncomplete).toBeUndefined();

      // The governing model precedes the old usage, even after another turn_context.
      vi.mocked(readSync).mockClear();
      appendFileSync(p, `${codexCountLine(200, 20, 40, { used: 60, window: 1_000 })}\n`);
      now += 20_000;
      const endTurn2 = getSessionUsageSnapshot({ cliId, sessionId: 'bot', fresh: true });
      expect(endTurn2.tokens).toMatchObject({ in: 200, out: 20, model: 'gpt-5-codex' });
      expect(endTurn2.tokens?.modelAttributionIncomplete).toBeUndefined();
      expectBoundedTailRead(fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);

      // Complete metrics still fit in one tail window after another turn.
      vi.mocked(readSync).mockClear();
      appendFileSync(p, `${codexModelLine('gpt-5-codex')}\n${codexCountLine(300, 30, 60, { used: 90, window: 1_000 })}\n`);
      now += 20_000;
      const endTurn3 = getSessionUsageSnapshot({ cliId, sessionId: 'bot', fresh: true });
      expect(endTurn3.tokens).toMatchObject({ in: 300, out: 30, model: 'gpt-5-codex' });
      expect(endTurn3.tokens?.modelAttributionIncomplete).toBeUndefined();
      expectBoundedTailRead(fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
    },
  );

  it('keeps the governing model for an older context-bearing Codex token_count beyond 4 MiB', () => {
    const p = join(dir, 'codex-older-context-model-source.jsonl');
    const turn1Model = `${codexModelLine('gpt-5-codex')}\n`;
    const turn1UsageWithContext = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const turn2Model = `${codexModelLine('gpt-5-codex')}\n`;
    // Cumulative-only token_count (no last_token_usage), so latestContextUsageSource
    // stays pinned on turn1UsageWithContext while codexUsageModelSource moves to turn2Model.
    const turn2UsageNoContext = `${codexCountLine(200, 20, 40)}\n`;
    const prefix = '{}'.padEnd(4 * 1024 * 1024) + '\n';
    writeFileSync(p, prefix + turn1Model + turn1UsageWithContext + turn2Model + turn2UsageNoContext);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    const first = getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    });
    expect(first.context).toMatchObject({ usedTokens: 30 });
    expect(first.tokens).toMatchObject({ in: 200, out: 20, model: 'gpt-5-codex' });
    expect(first.tokens?.modelAttributionIncomplete).toBeUndefined();

    vi.mocked(readSync).mockClear();
    appendFileSync(p, `${codexCountLine(250, 25, 50)}\n`);
    now += 20_000;

    const second = getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    });
    expect(second.context).toMatchObject({ usedTokens: 30 });
    expect(second.tokens).toMatchObject({ in: 250, out: 25, model: 'gpt-5-codex' });
    expect(second.tokens?.modelAttributionIncomplete).toBeUndefined();
    expectCodexFullRead(fileSize(p));
  });

  it('widens an oversized Codex tail read when a token_count precedes the first model line in the tail', () => {
    const p = join(dir, 'codex-oversized-usage-before-tail-model.jsonl');
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
    writeFileSync(p, '');
    truncateSync(p, finalSize - 6 * 1024 * 1024);
    appendFileSync(p, `\n${codexModelLine('gpt-5-codex')}\n`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    appendFileSync(p, [
      '',
      codexCountLine(500, 60, 200, { used: 240, window: 1_000 }),
      codexModelLine('gpt-5-codex'),
      '',
    ].join('\n'));
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path: p } as any);
    vi.mocked(readSync).mockClear();

    const snapshot = getSessionUsageSnapshot({ cliId: 'codex', sessionId: 'bot', fresh: true });
    expect(snapshot.tokens).toMatchObject({ in: 500, out: 60, cacheReadTokens: 200, model: 'gpt-5-codex' });
    expect(snapshot.tokens?.modelAttributionIncomplete).toBeUndefined();
    expect(snapshot.context).toMatchObject({ usedTokens: 240 });
    expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
  });

  it('keeps a confirmed mixed-model attribution across an oversized append that switches to bounded widen', () => {
    const p = join(dir, 'codex-oversized-mixed-latch.jsonl');
    const MiB = 1024 * 1024;
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      codexCountLine(2_000_000, 0, 0, { used: 2_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');

    const first = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(first.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(first, resolveCardPricingConfig())).toBeNull();

    // Grow past MAX_USAGE_TRANSCRIPT_BYTES with sparse holes. The governing
    // mini model line for the final snapshot sits inside the 32MiB back-scan
    // window but outside the 4MiB tail; the tail sees the count before the model.
    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 40 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);

    vi.mocked(readSync).mockClear();
    const second = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(second.inputTokens).toBe(3_000_000);
    expect(second.model).toBe('gpt-5-mini');
    // The bounded tail/widen window cannot reach the earlier gpt-5 history;
    // the warm-cache determination must survive instead of being re-priced.
    expect(second.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(second, resolveCardPricingConfig())).toBeNull();
    expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
  });

  it('keeps finalize-derived mixed-model attribution across an oversized append with no positive delta after the switch', () => {
    const p = join(dir, 'codex-oversized-derived-latch.jsonl');
    const MiB = 1024 * 1024;
    writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }),
      codexModelLine('gpt-5'),
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
      codexModelLine('gpt-5-mini'),
      // Duplicate cumulative snapshot: zero delta, so the aggregate flag is
      // only set during finalize (codexUsageModel !== latest model).
      codexCountLine(1_000_000, 0, 0, { used: 1_000_000, window: 1_000_000 }),
    ].join('\n') + '\n');

    const first = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(first.modelAttributionIncomplete).toBe(true);

    const prefixEnd = fileSize(p);
    truncateSync(p, prefixEnd + 40 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5-mini')}\n`);
    const afterModel = fileSize(p);
    truncateSync(p, afterModel + 24 * MiB);
    appendFileSync(p, `\n${codexCountLine(3_000_000, 0, 0, { used: 3_000_000, window: 1_000_000 })}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);

    const second = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(second.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(second, resolveCardPricingConfig())).toBeNull();
  });

  it('widens an oversized tail when the latest context measurement was folded before any model line in the window', () => {
    const p = join(dir, 'codex-oversized-context-before-model.jsonl');
    const MiB = 1024 * 1024;
    // Model A + its usage sit inside the 32MiB back-scan but outside the 4MiB
    // tail; the tail itself holds a context-only record, then model B and a
    // cumulative-only snapshot.
    writeFileSync(p, JSON.stringify({ type: 'session_meta', payload: { id: 'sid' } }) + '\n');
    truncateSync(p, 44 * MiB);
    appendFileSync(p, `\n${codexModelLine('gpt-5')}\n`);
    appendFileSync(p, `${codexCountLine(100, 0, 0, { used: 100, window: 1_000_000 })}\n`);
    truncateSync(p, 44 * MiB + 20 * MiB);
    appendFileSync(p, `\n${codexContextLine(100, 1_000_000)}\n`);
    appendFileSync(p, `${codexModelLine('gpt-5-mini')}\n`);
    appendFileSync(p, `${codexCountLine(200, 0, 0)}\n`);

    vi.mocked(readSync).mockClear();
    const snapshot = readSessionTokenUsageFile(p, 'codex', { fresh: true })!;
    expect(snapshot.inputTokens).toBe(200);
    expect(snapshot.modelAttributionIncomplete).toBe(true);
    expect(estimateCostUsd(snapshot, resolveCardPricingConfig())).toBeNull();
    expect(requestedBytes()).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
  });

  it('rebuilds Codex usage when a same-size transcript is rename-replaced', () => {
    const p = join(dir, 'codex-rename-replace.jsonl');
    const firstLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const { finalSize } = writeOversizedCodexSnapshot(p, firstLine);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    const replacement = join(dir, 'codex-rename-replace-new.jsonl');
    writeOversizedCodexSnapshot(replacement, `${codexCountLine(999, 90, 300, { used: 400, window: 1_000 })}\n`);
    truncateSync(replacement, finalSize);
    renameSync(replacement, p);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 90,
      inputTokens: 699,
      cacheReadTokens: 300,
    });
  });

  it('does not use unchanged cache when ctime changes after same-size rewrite with restored mtime', () => {
    const p = join(dir, 'codex-ctime-same-size-rewrite.jsonl');
    const oldLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const newLine = oldLine.replace('"input_tokens":100', '"input_tokens":999');
    expect(Buffer.byteLength(newLine)).toBe(Buffer.byteLength(oldLine));
    writeFileSync(p, oldLine);
    const firstStat = pinSnapshotTime(p);

    // utimes cannot set ctime. Model the earlier ctime on both the path
    // and the open file, and keep the actual reads and rewrite on disk.
    const stat = vi.mocked(statSync).getMockImplementation()!;
    const fstat = vi.mocked(fstatSync).getMockImplementation()!;
    const initialCtimeMs = firstStat.mtimeMs;
    const initialTime = <T extends { ino: number | bigint } | undefined>(entry: T): T => {
      if (entry?.ino === firstStat.ino) Object.assign(entry, { ctimeMs: initialCtimeMs });
      return entry;
    };
    try {
      vi.mocked(statSync).mockImplementation((name, options) => initialTime(stat(name, options)));
      vi.mocked(fstatSync).mockImplementation(fd => initialTime(fstat(fd)));
      expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });
    } finally {
      vi.mocked(statSync).mockImplementation(stat);
      vi.mocked(fstatSync).mockImplementation(fstat);
    }

    writeFileSync(p, newLine);
    const secondStat = pinSnapshotTime(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.size).toBe(firstStat.size);
    expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
    expect(secondStat.ctimeMs).not.toBe(initialCtimeMs);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 10,
      inputTokens: 979,
      cacheReadTokens: 20,
    });
  });

  it('does not inherit old cumulative tokens when a replacement Codex generation only has context', () => {
    const p = join(dir, 'codex-replace-context-only.jsonl');
    const { finalSize } = writeOversizedCodexSnapshot(
      p,
      `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`,
    );
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    const replacement = join(dir, 'codex-replace-context-only-new.jsonl');
    writeOversizedCodexSnapshot(replacement, `${codexContextLine(240, 1_000)}\n`);
    truncateSync(replacement, finalSize);
    renameSync(replacement, p);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: null,
      turnTokens: null,
    });
  });

  it('does not inherit old context when a replacement Codex generation only has cumulative tokens', () => {
    const p = join(dir, 'codex-replace-cumulative-only.jsonl');
    const { finalSize } = writeOversizedCodexSnapshot(
      p,
      `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`,
    );
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    const replacement = join(dir, 'codex-replace-cumulative-only-new.jsonl');
    writeOversizedCodexSnapshot(replacement, `${codexCountLine(500, 60, 200)}\n`);
    truncateSync(replacement, finalSize);
    renameSync(replacement, p);
    now += 20_000;

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({
      context: null,
      tokens: {
        in: 500,
        out: 60,
        inputTokens: 300,
        outputTokens: 60,
        cacheReadTokens: 200,
        cacheCreateTokens: 0,
        model: '',
        turns: 0,
        modelAttributionIncomplete: true,
      },
      turnTokens: null,
    });
  });

  it('does not merge cached cumulative tokens when the path is replaced between generation validation and scan', () => {
    const p = join(dir, 'codex-toctou-replace-before-scan.jsonl');
    writeOversizedCodexSnapshot(
      p,
      `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`,
    );
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    appendLargeCodexDelta(p, JSON.stringify({ type: 'event_msg', payload: { type: 'notice' } }));
    const replacement = join(dir, 'codex-toctou-replace-before-scan-new.jsonl');
    writeFileSync(replacement, '');
    codexSnapshotAtTailSize(replacement, `${codexContextLine(240, 1_000)}\n`, fileSize(p));

    now += 20_000;
    const realReadSync = vi.mocked(readSync).getMockImplementation()!;
    let replaced = false;
    vi.mocked(readSync).mockImplementation((fd, buffer, offset, length, position) => {
      const bytesRead = (realReadSync as typeof readSync)(fd, buffer, offset, length, position);
      if (!replaced && length > 1) {
        renameSync(replacement, p);
        replaced = true;
      }
      return bytesRead;
    });

    const snapshot = getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    });
    expect(snapshot.tokens).toBeNull();
    expect(snapshot.turnTokens).toBeNull();
    if (snapshot.context) {
      expect(snapshot.context).toEqual({ usedTokens: 240, windowTokens: 1_000, percentUsed: 24 });
    }
    expect(replaced).toBe(true);
  });

  it('does not inherit a cached Codex metric when its source line terminator is overwritten', () => {
    const p = join(dir, 'codex-source-terminator-overwrite.jsonl');
    const line = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const { baseOffset } = writeOversizedCodexSnapshot(p, line);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30 },
      tokens: { in: 100, out: 10 },
    });

    writeBytesAt(p, baseOffset + Buffer.byteLength(line) - 1, 'x');
    appendLargeCodexDelta(p, codexContextLine(240, 1_000));
    now += 20_000;

    const snapshot = getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    });
    expect(snapshot).toMatchObject({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: null,
      turnTokens: null,
    });
  });

  it('rebuilds Codex usage when the same inode is rewritten to the same size', () => {
    const p = join(dir, 'codex-same-inode-same-size.jsonl');
    const firstLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const { finalSize } = writeOversizedCodexSnapshot(p, firstLine);
    const firstStat = pinSnapshotTime(p);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    codexSnapshotAtTail(p, `${codexCountLine(777, 70, 300, { used: 400, window: 1_000 })}\n`);
    truncateSync(p, finalSize);
    const secondStat = statSync(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.size).toBe(firstStat.size);
    now += 20_000;

    vi.mocked(readSync).mockClear();
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 777,
      out: 70,
      inputTokens: 477,
      cacheReadTokens: 300,
    });
    expect(requestedBytes()).toBeGreaterThan(0);
  });

  it('rebuilds Codex usage when only the front of the cached source record changes and its frontier stays unchanged', () => {
    const p = join(dir, 'codex-source-front-rewrite-same-size.jsonl');
    const oldLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const newLine = oldLine.replace('"input_tokens":100', '"input_tokens":999');
    expect(Buffer.from(newLine).subarray(-TEST_FRONTIER_BYTES).equals(
      Buffer.from(oldLine).subarray(-TEST_FRONTIER_BYTES),
    )).toBe(true);
    const { finalSize } = writeOversizedCodexSnapshot(p, oldLine);
    const firstStat = pinSnapshotTime(p);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    codexSnapshotAtTail(p, newLine);
    truncateSync(p, finalSize);
    const secondStat = statSync(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.size).toBe(firstStat.size);
    now += 20_000;

    vi.mocked(readSync).mockClear();
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 10,
      inputTokens: 979,
      cacheReadTokens: 20,
    });
    expect(requestedBytes()).toBeGreaterThan(0);
  });

  it('replays the scanned Codex interval when a later metric is written between an unchanged source and frontier', () => {
    const p = join(dir, 'codex-middle-rewrite-between-source-and-frontier.jsonl');
    const oldModelLine = codexModelLine('old-model');
    const oldTokenLine = codexCountLine(100, 10, 20, { used: 30, window: 1_000 });
    const newTokenLine = codexCountLine(999, 11, 30, { used: 240, window: 1_000 });
    const newModelLine = codexModelLine('new-model');
    const oldTokenOffset = Buffer.byteLength(`${oldModelLine}\n`, 'utf8');
    const newTokenOffset = Buffer.byteLength(`${oldModelLine}\n${oldTokenLine}\n`, 'utf8');
    const newModelOffset = newTokenOffset + Buffer.byteLength(`${newTokenLine}\n`, 'utf8');
    const inertLineFor = (line: string) => {
      const prefix = '{"x":"';
      const suffix = '"}';
      const targetBytes = Buffer.byteLength(line, 'utf8');
      const fixedBytes = Buffer.byteLength(prefix + suffix, 'utf8');
      expect(targetBytes).toBeGreaterThan(fixedBytes);
      return prefix + 'x'.repeat(targetBytes - fixedBytes) + suffix;
    };
    const inertTokenLine = inertLineFor(newTokenLine);
    const inertModelLine = inertLineFor(newModelLine);
    expect(Buffer.byteLength(inertTokenLine)).toBe(Buffer.byteLength(newTokenLine));
    expect(Buffer.byteLength(inertModelLine)).toBe(Buffer.byteLength(newModelLine));
    writeFileSync(p, [
      oldModelLine,
      oldTokenLine,
      inertTokenLine,
      inertModelLine,
      JSON.stringify({ type: 'event_msg', payload: { type: 'notice', padding: 'stable-tail'.repeat(32) } }),
      '',
    ].join('\n'));
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    const firstStat = pinSnapshotTime(p);
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 30, windowTokens: 1_000, percentUsed: 3 },
      tokens: {
        in: 100,
        out: 10,
        model: 'old-model',
      },
      turnTokens: null,
    });
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 100,
      out: 10,
      model: 'old-model',
    });

    const oldSource = readBytesAt(p, oldTokenOffset, Buffer.byteLength(oldTokenLine));
    const oldFrontier = readBytesAt(
      p,
      fileSize(p) - TEST_FRONTIER_BYTES,
      TEST_FRONTIER_BYTES,
    );
    writeBytesAt(p, newTokenOffset, newTokenLine);
    writeBytesAt(p, newModelOffset, newModelLine);
    const secondStat = statSync(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.size).toBe(firstStat.size);
    expect(secondStat.ctimeMs).toBeGreaterThanOrEqual(firstStat.ctimeMs);
    expect(readBytesAt(p, oldTokenOffset, Buffer.byteLength(oldTokenLine))).toEqual(oldSource);
    expect(readBytesAt(
      p,
      fileSize(p) - TEST_FRONTIER_BYTES,
      TEST_FRONTIER_BYTES,
    )).toEqual(oldFrontier);
    now += 20_000;

    vi.mocked(readSync).mockClear();
    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 240, windowTokens: 1_000, percentUsed: 24 },
      tokens: {
        in: 999,
        out: 11,
        inputTokens: 969,
        cacheReadTokens: 30,
        model: 'new-model',
      },
      turnTokens: null,
    });
    expectCodexFullRead(fileSize(p));
    vi.mocked(readSync).mockClear();
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 11,
      inputTokens: 969,
      cacheReadTokens: 30,
      model: 'new-model',
    });
  });

  it('does not return stale Codex usage when a front-rewritten source record grows slightly but keeps its frontier', () => {
    const p = join(dir, 'codex-source-front-rewrite-grow.jsonl');
    const oldLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const newLine = oldLine.replace('"input_tokens":100', '"input_tokens":999');
    expect(Buffer.byteLength(newLine)).toBe(Buffer.byteLength(oldLine));
    expect(Buffer.from(newLine).subarray(-TEST_FRONTIER_BYTES).equals(
      Buffer.from(oldLine).subarray(-TEST_FRONTIER_BYTES),
    )).toBe(true);
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1;
    const leadBytes = 512;
    writeFileSync(p, '');
    const { lineOffset } = codexSnapshotInsideTail(p, oldLine, leadBytes, finalSize);
    const firstStat = statSync(p);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    const frontierOffset = lineOffset + Buffer.byteLength(oldLine) - TEST_FRONTIER_BYTES;
    const oldFrontier = readBytesAt(p, frontierOffset, TEST_FRONTIER_BYTES);
    writeBytesAt(p, lineOffset, newLine);
    appendFileSync(p, Buffer.alloc(128, 0x20));
    expect(readBytesAt(p, frontierOffset, TEST_FRONTIER_BYTES)).toEqual(oldFrontier);
    const secondStat = statSync(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 10,
      inputTokens: 979,
      cacheReadTokens: 20,
    });
  });

  it('rechecks the middle of a Codex transcript after a rewrite and a small append', () => {
    const p = join(dir, 'codex-middle-rewrite-small-append.jsonl');
    const oldTokenLine = codexCountLine(100, 10, 20, { used: 30, window: 1_000 });
    const newTokenLine = codexCountLine(999, 11, 30, { used: 240, window: 1_000 });
    const inertLine = '{"x":"' + 'x'.repeat(Buffer.byteLength(newTokenLine) - Buffer.byteLength('{"x":""}')) + '"}';
    expect(Buffer.byteLength(inertLine)).toBe(Buffer.byteLength(newTokenLine));
    writeFileSync(p, [
      oldTokenLine,
      inertLine,
      JSON.stringify({ type: 'event_msg', payload: { type: 'notice', padding: 'stable-tail'.repeat(32) } }),
      '',
    ].join('\n'));
    const firstStat = statSync(p);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    const oldFrontier = readBytesAt(
      p,
      fileSize(p) - TEST_FRONTIER_BYTES,
      TEST_FRONTIER_BYTES,
    );
    const newTokenOffset = Buffer.byteLength(`${oldTokenLine}\n`, 'utf8');
    writeBytesAt(p, newTokenOffset, newTokenLine);
    const appended = `${codexModelLine('new-model')}\n`;
    appendFileSync(p, appended);
    const secondStat = statSync(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.size).toBe(firstStat.size + Buffer.byteLength(appended));
    expect(readBytesAt(
      p,
      fileSize(p) - Buffer.byteLength(appended) - TEST_FRONTIER_BYTES,
      TEST_FRONTIER_BYTES,
    )).toEqual(oldFrontier);
    now += 20_000;

    vi.mocked(readSync).mockClear();
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 11,
      inputTokens: 969,
      cacheReadTokens: 30,
      model: 'new-model',
    });
    expectCodexFullRead(fileSize(p));
  });

  it('rebuilds a normal transcript in one pass when the old metric boundary is gone', () => {
    const p = join(dir, 'codex-normal-boundary-rejected.jsonl');
    const prefixLine = '{}'.padEnd(4 * 1024 * 1024);
    const oldTokenLine = codexCountLine(100, 10, 20, { used: 30, window: 1_000 });
    const newTokenLine = codexCountLine(999, 11, 30, { used: 240, window: 1_000 });
    const oldSourceOffset = Buffer.byteLength(`${prefixLine}\n`, 'utf8');
    writeFileSync(p, `${prefixLine}\n${oldTokenLine}\n`);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    vi.mocked(readSync).mockClear();
    writeBytesAt(p, oldSourceOffset - 1, ' ');
    appendFileSync(p, `\n${newTokenLine}\n`);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 11,
      inputTokens: 969,
      cacheReadTokens: 30,
    });
    expect(requestedBytes()).toBe(fileSize(p));
  });

  it('rechecks the oversized tail after a former metric boundary disappears', () => {
    const p = join(dir, 'codex-oversized-boundary-rejected.jsonl');
    const prefixLine = JSON.stringify({ type: 'event_msg', payload: { type: 'notice', padding: 'p'.repeat(1024) } });
    const oldTokenLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const newTokenLine = codexCountLine(999, 11, 30, { used: 240, window: 1_000 });
    const finalSize = MAX_USAGE_TRANSCRIPT_BYTES + CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + 1;
    const baseOffset = finalSize - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    const oldSourceOffset = baseOffset + Buffer.byteLength(`${prefixLine}\n`, 'utf8');
    writeFileSync(p, '');
    truncateSync(p, baseOffset - 1);
    appendFileSync(p, `\n${prefixLine}\n${oldTokenLine}`);
    appendFileSync(p, Buffer.alloc(finalSize - fileSize(p), 0x20));
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    vi.mocked(readSync).mockClear();
    writeBytesAt(p, oldSourceOffset - 1, ' ');
    appendFileSync(p, `\n${newTokenLine}\n`);
    const tailBaseOffset = fileSize(p) - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
    expect(fileSize(p) - oldSourceOffset).toBeLessThanOrEqual(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 999,
      out: 11,
      inputTokens: 969,
      cacheReadTokens: 30,
    });
    expect(vi.mocked(readSync).mock.calls.some((call) => Number(call[3]) === 1 && Number(call[4]) === tailBaseOffset - 1)).toBe(true);
    // No model exists in this fixture, so the rebuild also tries the bounded back-scan.
    expect(requestedBytes()).toBe(CODEX_USAGE_TRANSCRIPT_TAIL_BYTES + CODEX_USAGE_MAX_BACKSCAN_BYTES + 2);
  });

  it('rebuilds Codex usage when the same inode is rewritten and grows slightly', () => {
    const p = join(dir, 'codex-same-inode-grows.jsonl');
    const firstLine = `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`;
    const { finalSize } = writeOversizedCodexSnapshot(p, firstLine);
    const firstStat = statSync(p);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({ in: 100, out: 10 });

    codexSnapshotAtTailSize(p, `${codexCountLine(888, 80, 300, { used: 400, window: 1_000 })}\n`, finalSize + 128);
    const secondStat = statSync(p);
    expect(secondStat.ino).toBe(firstStat.ino);
    now += 20_000;

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 888,
      out: 80,
      inputTokens: 588,
      cacheReadTokens: 300,
    });
  });

  it('uses nonblocking regular-file checks for the Codex tail boundary probe and fails closed on non-regular fds', () => {
    const p = join(dir, 'codex-boundary-probe-fail-closed.jsonl');
    const firstTailLine = `${codexCountLine(400, 50, 25, { used: 120, window: 1_000 })}\n`;
    writeOversizedCodexSnapshot(p, firstTailLine);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 120, windowTokens: 1_000, percentUsed: 12 },
      tokens: { in: 400, out: 50, inputTokens: 375, cacheReadTokens: 25 },
      turnTokens: null,
    });

    __resetSessionUsageCachesForTest();
    vi.mocked(fstatSync).mockImplementationOnce(() => ({ isFile: () => false }) as any);

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
    expect(vi.mocked(openSync).mock.calls.some(([, flags]) => {
      return typeof flags === 'number' && (flags & constants.O_NONBLOCK) === constants.O_NONBLOCK;
    })).toBe(true);
  });

  it('fails closed when the final fd stability check cannot fstat the open transcript', () => {
    const p = join(dir, 'codex-final-fstat-fail.jsonl');
    writeOversizedCodexSnapshot(p, `${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(p);
    const realFstatSync = vi.mocked(fstatSync).getMockImplementation()!;
    let calls = 0;
    vi.mocked(fstatSync).mockImplementation((fd) => {
      calls++;
      if (calls === 2) throw new Error('fstat boom');
      return realFstatSync(fd);
    });

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-sid',
      fresh: true,
    })).toEqual({ context: null, tokens: null, turnTokens: null });
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('fails closed instead of falling back to a path scan when the initial Codex stat fails', () => {
    const p = join(dir, 'codex-initial-stat-fails.jsonl');
    writeFileSync(p, '');
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 128 * 1024);
    appendFileSync(p, `\n${codexCountLine(100, 10, 20, { used: 30, window: 1_000 })}\n`);

    const realStatSync = vi.mocked(statSync).getMockImplementation()!;
    vi.mocked(statSync).mockImplementation((pathLike, options) => {
      if (pathLike === p) throw new Error('stat boom');
      return realStatSync(pathLike, options as any);
    });

    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toBeNull();
    expect(openSync).not.toHaveBeenCalled();
    expect(readSync).not.toHaveBeenCalled();

    vi.mocked(statSync).mockImplementation(realStatSync);
    expect(readSessionTokenUsageFile(p, 'codex', { fresh: true })).toMatchObject({
      in: 100,
      out: 10,
      inputTokens: 80,
      cacheReadTokens: 20,
    });
  });

  it('skips oversized transcripts instead of scanning them from byte zero', () => {
    const p = join(dir, 'oversized.jsonl');
    writeFileSync(p, '');
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 1);

    expect(readSessionTokenUsageFile(p, 'coco')).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping token usage scan for oversized transcript'));
  });

  it('continues counting a warm Claude transcript past the cold scan cap without replaying old records', () => {
    const path = join(dir, 'claude-crosses-scan-cap.jsonl');
    const first = `${claudeLine('msg_first', 100, 10)}\n`;
    writeSparsePrefix(path, MAX_USAGE_TRANSCRIPT_BYTES - Buffer.byteLength(first), '\n');
    appendFileSync(path, first);
    expect(readSessionTokenUsageFile(path, 'claude')).toMatchObject({ inputTokens: 100, turns: 1 });

    const appended = `${first}${claudeLine('msg_next', 200, 20)}\n`;
    appendFileSync(path, appended);
    vi.mocked(readSync).mockClear();
    const usage = readSessionTokenUsageFile(path, 'claude', { fresh: true });
    expect(usage).toMatchObject({ inputTokens: 300, outputTokens: 30, turns: 2 });
    expect(vi.mocked(readSync).mock.calls.reduce((sum, call) => sum + Number(call[3]), 0))
      .toBe(Buffer.byteLength(appended));
    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true })).toBe(usage);

    __resetSessionUsageCachesForTest();
    vi.mocked(readSync).mockClear();
    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true })).toBeNull();
    expect(readSync).not.toHaveBeenCalled();
  });

  it('keeps the cached usage when the unread Claude append exceeds the scan cap', () => {
    const p = join(dir, 'grows-too-large.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n`);
    const first = readSessionTokenUsageFile(p, 'claude');
    expect(first).toMatchObject({ turns: 1, inputTokens: 100 });

    now += 20_000;
    truncateSync(p, statSync(p).size + MAX_USAGE_TRANSCRIPT_BYTES + 1);
    vi.mocked(readSync).mockClear();

    expect(readSessionTokenUsageFile(p, 'claude', { fresh: true })).toBe(first);
    expect(readSync).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping token usage scan for oversized transcript'));
  });

  it('rejects an oversized Claude transcript replaced between stat and open without returning the old totals', () => {
    const path = join(dir, 'claude-growing.jsonl');
    const replacement = join(dir, 'claude-replacement.jsonl');
    const first = `${claudeLine('msg_old', 100, 10)}\n`;
    writeSparsePrefix(path, MAX_USAGE_TRANSCRIPT_BYTES - Buffer.byteLength(first), '\n');
    appendFileSync(path, first);
    expect(readSessionTokenUsageFile(path, 'claude')).toMatchObject({ inputTokens: 100 });
    appendFileSync(path, `${claudeLine('msg_next', 200, 20)}\n`);

    writeSparsePrefix(replacement, MAX_USAGE_TRANSCRIPT_BYTES, '\n');
    appendFileSync(replacement, `${claudeLine('msg_new', 500, 50)}\n`);
    const realOpen = vi.mocked(openSync).getMockImplementation()!;
    vi.mocked(openSync).mockImplementationOnce((...args) => {
      renameSync(replacement, path);
      return realOpen(...args);
    });

    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true })).toBeNull();
    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true })).toBeNull();
  });

  it('records the final Claude ledger flush exactly once when the oversized transcript grows mid-read', () => {
    const path = join(dir, 'claude-growing-during-read.jsonl');
    const first = `${claudeLine('msg_first', 100, 10)}\n`;
    writeSparsePrefix(path, MAX_USAGE_TRANSCRIPT_BYTES - Buffer.byteLength(first), '\n');
    appendFileSync(path, first);
    expect(readSessionTokenUsageFile(path, 'claude')).toMatchObject({ inputTokens: 100 });
    appendFileSync(path, `${claudeLine('msg_second', 200, 20)}\n`);
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path, kind: 'claude' });
    const session = { session: { sessionId: 'final-flush', cliSessionId: 'final-flush', cliId: 'claude-code' } } as DaemonSession;
    const ledgerDir = join(dir, 'ledger');

    const realRead = vi.mocked(readSync).getMockImplementation()!;
    vi.mocked(readSync).mockImplementationOnce((...args) => {
      const bytes = realRead(...args);
      appendFileSync(path, `${claudeLine(null, 300, 30)}\n`);
      return bytes;
    });

    expect(recordUsageForDaemonSession(session, { ledgerDir })).toMatchObject({ inputTokens: 600, outputTokens: 60 });
    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true }))
      .toMatchObject({ inputTokens: 600, outputTokens: 60, turns: 3 });
    expect(recordUsageForDaemonSession(session, { ledgerDir })).toBeNull();
  });

  it('bounds repeated Claude append races and preserves the last verified totals', () => {
    const path = join(dir, 'claude-continuous-append.jsonl');
    const first = `${claudeLine('msg_first', 100, 10)}\n`;
    writeSparsePrefix(path, MAX_USAGE_TRANSCRIPT_BYTES - Buffer.byteLength(first), '\n');
    appendFileSync(path, first);
    const verified = readSessionTokenUsageFile(path, 'claude');
    expect(verified).toMatchObject({ turns: 1 });
    appendFileSync(path, `${claudeLine('msg_second', 200, 20)}\n`);

    const reader = vi.mocked(readSync);
    const realRead = reader.getMockImplementation()!;
    reader.mockClear();
    for (const id of ['msg_third', 'msg_fourth']) {
      reader.mockImplementationOnce((...args) => {
        const bytes = realRead(...args);
        appendFileSync(path, `${claudeLine(id, 10, 1)}\n`);
        return bytes;
      });
    }

    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true })).toBe(verified);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true }))
      .toMatchObject({ turns: 4, inputTokens: 320, outputTokens: 32 });
  });

  it('warns once per oversized transcript even as it keeps growing', () => {
    const p = join(dir, 'still-growing.jsonl');
    writeFileSync(p, '');
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 1);
    expect(readSessionTokenUsageFile(p, 'coco')).toBeNull();

    now += 20_000;
    truncateSync(p, MAX_USAGE_TRANSCRIPT_BYTES + 4096);
    expect(readSessionTokenUsageFile(p, 'coco', { fresh: true })).toBeNull();

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does not evict unrelated cached entries for a new non-Codex oversized transcript', () => {
    const firstPath = join(dir, 'cached-0.jsonl');
    writeFileSync(firstPath, `${claudeLine('msg_0', 1, 1)}\n`);
    const first = readSessionTokenUsageFile(firstPath, 'claude');
    expect(first).toMatchObject({ turns: 1, inputTokens: 1 });

    for (let i = 1; i < 512; i++) {
      const p = join(dir, `cached-${i}.jsonl`);
      writeFileSync(p, `${claudeLine(`msg_${i}`, i + 1, 1)}\n`);
      expect(readSessionTokenUsageFile(p, 'claude')).toMatchObject({ turns: 1 });
    }

    const oversized = join(dir, 'new-oversized-coco.jsonl');
    writeFileSync(oversized, '');
    truncateSync(oversized, MAX_USAGE_TRANSCRIPT_BYTES + 1);
    expect(readSessionTokenUsageFile(oversized, 'coco')).toBeNull();

    expect(readSessionTokenUsageFile(firstPath, 'claude')).toBe(first);
  });

  it('returns null and drops the cache entry when the file disappears', () => {
    const p = join(dir, 's.jsonl');
    writeFileSync(p, `${claudeLine('msg_a', 100, 10)}\n`);
    expect(readSessionTokenUsageFile(p, 'claude')).toMatchObject({ turns: 1 });

    now += 20_000;
    rmSync(p);
    expect(readSessionTokenUsageFile(p, 'claude')).toBeNull();
  });

  function claudeModelLine(
    id: string | null,
    model: string,
    input: number,
    output: number,
    cacheRead = 0,
    cacheCreate = 0,
  ): string {
    return JSON.stringify({
      type: 'assistant',
      message: {
        ...(id ? { id } : {}),
        model,
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreate,
        },
      },
    });
  }

  function readLedgerRecords(ledgerDir: string, date = '2026-09-01') {
    return readFileSync(join(ledgerDir, `usage-${date}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
  }

  it('attributes real Claude model in incremental reads and persisted usage-ledger lines after leading zero-usage <synthetic>', () => {
    const path = join(dir, 'claude-syn-ledger.jsonl');
    const ledgerDir = join(dir, 'ledger-syn');
    const t0 = new Date('2026-09-01T12:00:00Z');
    const t1 = new Date('2026-09-01T12:01:00Z');
    const t2 = new Date('2026-09-01T12:02:00Z');
    setUsageLedgerPricingResolver(() => ({ usdCny: 7.2 }));
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path, kind: 'claude' });
    const session = {
      larkAppId: 'app_synth',
      session: { sessionId: 'synth-led-1', cliSessionId: 'cli-synth-1', cliId: 'claude-code' },
    } as DaemonSession;

    writeFileSync(path, `${claudeModelLine('msg_syn', '<synthetic>', 0, 0)}\n`);
    expect(readSessionTokenUsageFile(path, 'claude', { fresh: true })).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      model: '',
      turns: 1,
    });
    expect(recordUsageForDaemonSession(session, { ledgerDir, now: t0 })).toBeNull();

    appendFileSync(path, `${claudeModelLine('msg_t1', 'claude-sonnet-4-20250514', 100, 50, 20, 10)}\n`);
    const rec1 = recordUsageForDaemonSession(session, { ledgerDir, now: t1 });
    expect(rec1).toMatchObject({
      model: 'claude-sonnet-4-20250514',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      cacheCreateTokens: 10,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      totalCacheReadTokens: 20,
      totalCacheCreateTokens: 10,
    });
    expect(rec1?.costCny).toBeGreaterThan(0);

    appendFileSync(path, `${claudeModelLine('msg_t2', 'claude-sonnet-4-20250514', 200, 80, 30, 5)}\n`);
    const rec2 = recordUsageForDaemonSession(session, { ledgerDir, now: t2 });
    expect(rec2).toMatchObject({
      model: 'claude-sonnet-4-20250514',
      inputTokens: 200,
      outputTokens: 80,
      cacheReadTokens: 30,
      cacheCreateTokens: 5,
      totalInputTokens: 300,
      totalOutputTokens: 130,
      totalCacheReadTokens: 50,
      totalCacheCreateTokens: 15,
    });
    expect(rec2?.costCny).toBeGreaterThan(0);

    const lines = readLedgerRecords(ledgerDir);
    expect(lines).toHaveLength(2);
    expect(lines.map(r => r.model)).toEqual(['claude-sonnet-4-20250514', 'claude-sonnet-4-20250514']);
    expect(lines[0].costCny).toBeCloseTo(rec1!.costCny!, 10);
    expect(lines[1].costCny).toBeCloseTo(rec2!.costCny!, 10);
  });

  it('attributes real model after anchoring on a zero-usage <synthetic> transcript', () => {
    const path = join(dir, 'claude-syn-anchor.jsonl');
    const ledgerDir = join(dir, 'ledger-anchor');
    const t0 = new Date('2026-09-01T12:00:00Z');
    const t1 = new Date('2026-09-01T12:01:00Z');
    setUsageLedgerPricingResolver(() => ({ usdCny: 7.2 }));
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path, kind: 'claude' });
    const session = {
      larkAppId: 'app_synth',
      session: { sessionId: 'synth-anchor-1', cliSessionId: 'cli-synth-anchor-1', cliId: 'claude-code' },
    } as DaemonSession;

    writeFileSync(path, `${claudeModelLine('msg_syn', '<synthetic>', 0, 0)}\n`);
    anchorUsageForDaemonSession(session, { ledgerDir, now: t0 });

    appendFileSync(path, `${claudeModelLine('msg_real', 'claude-sonnet-4-20250514', 400, 40, 20, 10)}\n`);
    const rec = recordUsageForDaemonSession(session, { ledgerDir, now: t1 });
    expect(rec).toMatchObject({
      model: 'claude-sonnet-4-20250514',
      inputTokens: 400,
      outputTokens: 40,
      cacheReadTokens: 20,
      cacheCreateTokens: 10,
    });
    expect(rec?.costCny).toBeGreaterThan(0);
    expect(readLedgerRecords(ledgerDir).map(r => r.model)).toEqual(['claude-sonnet-4-20250514']);
  });

  it('attributes real model after an unterminated zero-usage <synthetic> tail is terminated', () => {
    const path = join(dir, 'claude-syn-tail.jsonl');
    writeFileSync(path, claudeModelLine('msg_syn', '<synthetic>', 0, 0));

    expect(readSessionTokenUsageFile(path, 'claude')).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      model: '',
      turns: 1,
    });

    now += 20_000;
    appendFileSync(path, `\n${claudeModelLine('msg_real', 'claude-sonnet-4-20250514', 150, 25)}\n`);
    expect(readSessionTokenUsageFile(path, 'claude')).toEqual({
      in: 150,
      out: 25,
      inputTokens: 150,
      outputTokens: 25,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      model: 'claude-sonnet-4-20250514',
      turns: 2,
    });
  });

  it('tracks incremental multi-model ledger deltas cleanly after leading zero-usage <synthetic>', () => {
    const path = join(dir, 'claude-syn-multi-ledger.jsonl');
    const ledgerDir = join(dir, 'ledger-multi');
    const t1 = new Date('2026-09-01T12:01:00Z');
    const t2 = new Date('2026-09-01T12:02:00Z');
    const t3 = new Date('2026-09-01T12:03:00Z');
    setUsageLedgerPricingResolver(() => ({ usdCny: 7.2 }));
    vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path, kind: 'claude' });
    const session = {
      larkAppId: 'app_synth',
      session: { sessionId: 'synth-multi-1', cliSessionId: 'cli-synth-multi-1', cliId: 'claude-code' },
    } as DaemonSession;

    writeFileSync(path, `${claudeModelLine('msg_syn', '<synthetic>', 0, 0)}\n`);
    appendFileSync(path, `${claudeModelLine('msg_a', 'claude-sonnet-4-5', 1_000, 100)}\n`);
    const rec1 = recordUsageForDaemonSession(session, { ledgerDir, now: t1 });
    expect(rec1).toMatchObject({ model: 'claude-sonnet-4-5', inputTokens: 1_000, outputTokens: 100 });

    appendFileSync(path, `${claudeModelLine('msg_b1', 'claude-opus-4-1', 2_000, 200)}\n`);
    const rec2 = recordUsageForDaemonSession(session, { ledgerDir, now: t2 });
    expect(rec2).toMatchObject({
      model: '',
      inputTokens: 2_000,
      outputTokens: 200,
      modelTotals: [
        { model: 'claude-opus-4-1', inputTokens: 2_000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0 },
        { model: 'claude-sonnet-4-5', inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      ],
    });

    appendFileSync(path, `${claudeModelLine('msg_b2', 'claude-opus-4-1', 500, 50)}\n`);
    const rec3 = recordUsageForDaemonSession(session, { ledgerDir, now: t3 });
    expect(rec3).toMatchObject({
      model: 'claude-opus-4-1',
      inputTokens: 500,
      outputTokens: 50,
      modelTotals: [
        { model: 'claude-opus-4-1', inputTokens: 2_500, outputTokens: 250, cacheReadTokens: 0, cacheCreateTokens: 0 },
        { model: 'claude-sonnet-4-5', inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      ],
    });
    expect(rec3?.costCny).toBeGreaterThan(0);

    const lines = readLedgerRecords(ledgerDir);
    expect(lines).toHaveLength(3);
    expect(lines.some(r => r.model === '<synthetic>')).toBe(false);
    expect(lines.flatMap(r => r.modelTotals ?? []).some(m => m.model === '<synthetic>')).toBe(false);
  });

  for (const order of ['real-first', 'synthetic-first'] as const) {
    it(`does not label the ledger delta with the real model when positive-usage <synthetic> is mixed in (${order})`, () => {
      const path = join(dir, `claude-syn-positive-${order}.jsonl`);
      const ledgerDir = join(dir, `ledger-syn-positive-${order}`);
      const t0 = new Date('2026-09-01T12:00:00Z');
      const t1 = new Date('2026-09-01T12:01:00Z');
      const real = claudeModelLine('msg_real', 'claude-sonnet-4-20250514', 100, 20);
      const syn = claudeModelLine('msg_syn_pos', '<synthetic>', 50, 10);
      writeFileSync(path, `${(order === 'real-first' ? [real, syn] : [syn, real]).join('\n')}\n`);
      setUsageLedgerPricingResolver(() => ({ usdCny: 7.2 }));
      vi.spyOn(transcriptResolver, 'resolveSessionTranscriptPath').mockReturnValue({ path, kind: 'claude' });
      const session = {
        larkAppId: 'app_synth_pos',
        session: { sessionId: `synth-pos-${order}`, cliSessionId: `cli-synth-pos-${order}`, cliId: 'claude-code' },
      } as DaemonSession;

      // The card-facing snapshot keeps the known model for display, but marks
      // attribution incomplete because 50 tokens have no real model bucket.
      const snapshot = readSessionTokenUsageFile(path, 'claude', { fresh: true });
      expect(snapshot).toMatchObject({
        inputTokens: 150,
        model: 'claude-sonnet-4-20250514',
        modelAttributionIncomplete: true,
      });

      const rec1 = recordUsageForDaemonSession(session, { ledgerDir, now: t0 });
      expect(rec1).toMatchObject({ model: '', inputTokens: 150, outputTokens: 30 });
      expect(rec1?.costCny).toBeUndefined();
      expect(rec1?.modelTotals).toBeUndefined();

      // The incomplete determination is sticky for the aggregate, so a later
      // clean increment stays unlabeled and unpriced rather than claiming the
      // whole session's tokens for the real model.
      appendFileSync(path, `${claudeModelLine('msg_real_2', 'claude-sonnet-4-20250514', 30, 10)}\n`);
      const rec2 = recordUsageForDaemonSession(session, { ledgerDir, now: t1 });
      expect(rec2).toMatchObject({ model: '', inputTokens: 30, outputTokens: 10 });
      expect(rec2?.costCny).toBeUndefined();

      const lines = readLedgerRecords(ledgerDir);
      expect(lines).toHaveLength(2);
      expect(lines.map(r => r.model)).toEqual(['', '']);
      expect(lines.flatMap(r => r.modelTotals ?? []).some(m => m.model === '<synthetic>')).toBe(false);
    });
  }
});
