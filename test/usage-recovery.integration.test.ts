import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, appendFileSync, writeFileSync, readdirSync, readFileSync, rmSync, truncateSync, statSync, readSync, existsSync, copyFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

vi.mock('node:fs', () => {
  // Inject bounded read failures and journal write failures independently.
  const original = require('node:fs') as typeof import('node:fs');
  return { ...original, readSync: vi.fn(original.readSync), appendFileSync: vi.fn(original.appendFileSync) };
});

const paths = { rollout: '', segments: [] as string[] };
vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: () => ({ path: paths.rollout }),
  resolveSessionTranscriptPaths: () => paths.segments.length ? paths.segments : [paths.rollout],
  cachedTranscriptPathLookup: (_key: string, lookup: () => unknown) => lookup(),
  __resetTranscriptResolverCacheForTest: () => {},
  kimiEnvForBot: () => ({}),
}));
import { getSessionTokenUsage, getSessionUsageRecovery, MAX_USAGE_TRANSCRIPT_BYTES, CODEX_USAGE_TRANSCRIPT_TAIL_BYTES, __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { setUsageLedgerRecordSink, recordOwnershipForDaemonSession, recordSessionUsage, recordUsageForDaemonSession, reconcileUsageForDaemonSession, anchorUsageForDaemonSession, __resetUsageLedgerMemoryForTest } from '../src/services/usage-ledger.js';

function readLedgerRecords(ledgerDir: string): any[] {
  if (!existsSync(ledgerDir)) return [];
  return readdirSync(ledgerDir).filter(name => name.endsWith('.jsonl'))
    .flatMap(name => readFileSync(join(ledgerDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
}

function nativeCountLine(
  input: number,
  output: number,
  cacheRead: number,
  used: number,
  timestamp: string,
): string {
  return JSON.stringify({ type: 'event_msg', timestamp,
    payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cacheRead },
      last_token_usage: { total_tokens: used }, model_context_window: 1_000,
    } } });
}

function writeOversizedNativeRollout(path: string): number {
  const size = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
  writeFileSync(path, '');
  truncateSync(path, size - 6 * 1024 * 1024);
  appendFileSync(path, '\n' + JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } }) + '\n');
  appendFileSync(path, Buffer.alloc(size - statSync(path).size, 0x20));
  appendFileSync(path, `\n${nativeCountLine(500, 60, 200, 240, '2026-01-01T12:00:00Z')}\n`);
  return statSync(path).size - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
}

function injectBackscanEio(tailBase: number, count: number): { remaining: () => number; restore: () => void } {
  const mocked = vi.mocked(readSync);
  const original = mocked.getMockImplementation()!;
  let remaining = count;
  mocked.mockImplementation((fd, buffer, offset, length, position) => {
    if (remaining > 0 && Number(length) > 1 && typeof position === 'number' && position < tailBase) {
      remaining -= 1;
      const error = new Error('injected back-scan EIO') as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    }
    return original(fd, buffer, offset, length, position);
  });
  return {
    remaining: () => remaining,
    restore: () => { mocked.mockImplementation(original); },
  };
}

function readLedgerState(ledgerDir: string): any {
  return JSON.parse(readFileSync(join(ledgerDir, 'state-default.json'), 'utf8'));
}

describe('native rollout to restored ledger', () => {
  it('withholds a model-less positive delta while model recovery is incomplete, then records the recovered model', () => {
    // A transient failure is retried in the same ledger call. Force two read
    // errors to exercise the remaining positive-delta gate: no model-less
    // record may persist; the next call recovers and writes exactly once.
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-eio-ledger-'));
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    // Two failures exercise the positive-delta gate after the bounded same-call
    // retry; the following call must recover and write exactly once.
    let eioRemaining = 2;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const size = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
      writeFileSync(paths.rollout, '');
      truncateSync(paths.rollout, size - 6 * 1024 * 1024);
      appendFileSync(paths.rollout, '\n' + JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } }) + '\n');
      appendFileSync(paths.rollout, Buffer.alloc(size - statSync(paths.rollout).size, 0x20));
      appendFileSync(paths.rollout, '\n' + JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T12:00:00Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, output_tokens: 60, cached_input_tokens: 200 },
          last_token_usage: { total_tokens: 240 }, model_context_window: 1_000 } } }) + '\n');
      const tailBase = statSync(paths.rollout).size - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES;
      fsReadSync.mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
        if (eioRemaining > 0 && length > 1 && typeof position === 'number' && position < tailBase) {
          eioRemaining -= 1;
          const error = new Error('simulated one-shot EIO in back-scan region') as NodeJS.ErrnoException;
          error.code = 'EIO';
          throw error;
        }
        return originalReadSync(fd, buffer, offset, length, position);
      }) as typeof readSync);

      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'cold-model-eio-ledger', cliId: 'codex', cliSessionId: 'native' } } as any;

      const first = recordUsageForDaemonSession(ds, { ledgerDir });
      expect(first).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(0);
      expect(eioRemaining).toBe(0);

      // Fault cleared: the next fresh ledger call retries model recovery.
      const second = recordUsageForDaemonSession(ds, { ledgerDir });
      expect(second).toMatchObject({ model: 'native-model', inputTokens: 300, cacheReadTokens: 200, outputTokens: 60 });
      const records = readLedgerRecords(ledgerDir);
      expect(records).toHaveLength(1);
      expect(records[0].model).toBe('native-model');

      // Checkpoint dedup on the unchanged transcript adds no further record.
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(1);
    } finally {
      fsReadSync.mockImplementation(originalReadSync as typeof readSync);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('settles a transient model recovery failure inside one terminal ledger flush', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-close-retry-'));
    let fault: ReturnType<typeof injectBackscanEio> | undefined;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const tailBase = writeOversizedNativeRollout(paths.rollout);
      fault = injectBackscanEio(tailBase, 1);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'close-retry', cliId: 'codex', cliSessionId: 'native' } } as any;

      // worker-pool's close path calls this flush only once. The transient fault
      // must be retried and settled inside that call, not deferred to a later turn.
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 300, cacheReadTokens: 200, outputTokens: 60,
      });
      expect(fault.remaining()).toBe(0);
      const records = readLedgerRecords(ledgerDir);
      expect(records).toHaveLength(1);
      expect(records[0]).not.toHaveProperty('modelRecoveryIncomplete');
    } finally {
      fault?.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['anchor', anchorUsageForDaemonSession],
    ['reconcile', reconcileUsageForDaemonSession],
  ])('keeps the historical baseline through %s while model recovery is incomplete', (_name, initialize) => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), `recovery-${_name}-baseline-`));
    let fault: ReturnType<typeof injectBackscanEio> | undefined;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const tailBase = writeOversizedNativeRollout(paths.rollout);
      // Both the first read and its same-call retry fail, leaving a valid
      // token/checkpoint anchor with the model still unresolved.
      fault = injectBackscanEio(tailBase, 2);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: `baseline-${_name}`, cliId: 'codex', cliSessionId: 'native' } } as any;
      initialize(ds, { ledgerDir });
      expect(fault.remaining()).toBe(0);
      expect(readLedgerRecords(ledgerDir)).toHaveLength(0);
      // Simulate a daemon restart: only the durable baseline and the transcript
      // may supply the next recovery; no in-memory ledger/reader cursor remains.
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();

      appendFileSync(paths.rollout, `${nativeCountLine(600, 70, 250, 300, '2026-01-01T12:01:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 50, cacheReadTokens: 50, outputTokens: 10,
      });
      const records = readLedgerRecords(ledgerDir);
      expect(records).toHaveLength(1);
      expect(records[0]).not.toHaveProperty('modelRecoveryIncomplete');
      expect(records[0]).not.toHaveProperty('nativeOffset');
    } finally {
      fault?.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not backfill a post-anchor model switch into the earlier delta', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-anchor-model-switch-'));
    let fault: ReturnType<typeof injectBackscanEio> | undefined;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const tailBase = writeOversizedNativeRollout(paths.rollout);
      fault = injectBackscanEio(tailBase, 2);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'anchor-model-switch', cliId: 'codex', cliSessionId: 'native' } } as any;
      anchorUsageForDaemonSession(ds, { ledgerDir });
      expect(fault.remaining()).toBe(0);
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();

      appendFileSync(paths.rollout, `${nativeCountLine(550, 65, 225, 260, '2026-01-01T12:01:00Z')}\n`);
      appendFileSync(paths.rollout, `${JSON.stringify({ type: 'turn_context', payload: { model: 'switched-model' } })}\n`);
      appendFileSync(paths.rollout, `${nativeCountLine(600, 70, 250, 300, '2026-01-01T12:02:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'switched-model', inputTokens: 25, cacheReadTokens: 25, outputTokens: 5,
      });
      const records = readLedgerRecords(ledgerDir);
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ model: 'native-model', inputTokens: 25, cacheReadTokens: 25, outputTokens: 5 });
      expect(records[1]).toMatchObject({ model: 'switched-model', inputTokens: 25, cacheReadTokens: 25, outputTokens: 5 });
    } finally {
      fault?.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains the first degraded snapshot when the same-call retry returns null', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-retry-null-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const tailBase = writeOversizedNativeRollout(paths.rollout);
      const mocked = vi.mocked(readSync);
      const original = mocked.getMockImplementation()!;
      let stage = 0;
      mocked.mockImplementation((fd, buffer, offset, length, position) => {
        if (stage === 0 && Number(length) > 1 && typeof position === 'number' && position < tailBase) {
          stage++;
          throw new Error('back-scan EIO');
        }
        if (stage === 1 && Number(length) > 1 && typeof position === 'number' && position >= tailBase) {
          stage++;
          throw new Error('tail EIO on retry');
        }
        return original(fd, buffer, offset, length, position);
      });
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'retry-null', cliId: 'codex', cliSessionId: 'native' } } as any;
      anchorUsageForDaemonSession(ds, { ledgerDir });
      expect(stage).toBe(2);

      appendFileSync(paths.rollout, `${nativeCountLine(600, 70, 250, 300, '2026-01-01T12:01:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 50, cacheReadTokens: 50, outputTokens: 10,
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('persists model recovery on an unchanged checkpoint without advancing usage', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-unchanged-model-heal-'));
    let fault: ReturnType<typeof injectBackscanEio> | undefined;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      fault = injectBackscanEio(writeOversizedNativeRollout(paths.rollout), 2);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'unchanged-model-heal', cliId: 'codex', cliSessionId: 'native' } } as any;
      anchorUsageForDaemonSession(ds, { ledgerDir });
      expect(fault.remaining()).toBe(0);

      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(0);
      expect(readLedgerState(ledgerDir).sessions['unchanged-model-heal']).toMatchObject({
        model: 'native-model', nativeOffset: expect.any(Number), epoch: 1,
      });
    } finally {
      fault?.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('repairs byte provenance from an unchanged checkpoint after state loss', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-state-loss-offset-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      writeOversizedNativeRollout(paths.rollout);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'state-loss-offset', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      rmSync(join(ledgerDir, 'state-default.json'));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      expect(readLedgerState(ledgerDir).sessions['state-loss-offset'].nativeOffset).toEqual(expect.any(Number));

      appendFileSync(paths.rollout, `${nativeCountLine(600, 70, 250, 300, '2026-01-01T12:01:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 50, cacheReadTokens: 50, outputTokens: 10,
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('resumes a native offset from its source segment before crossing into the current rollout', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-segment-offset-'));
    try {
      const first = join(root, 'first.jsonl');
      const second = join(root, 'second.jsonl');
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } });
      writeFileSync(first, '');
      truncateSync(first, 40 * 1024 * 1024 - 1024);
      appendFileSync(first, `\n${context}\n${nativeCountLine(100, 10, 0, 20, '2026-01-01T10:00:00Z')}\n`);
      paths.rollout = first;
      paths.segments = [];
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'segment-offset', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 100, model: 'native-model' });

      const secondPadding = JSON.stringify({ type: 'event_msg', payload: { type: 'notice', message: 'x'.repeat(30 * 1024 * 1024) } });
      writeFileSync(second, `${secondPadding}\n${context}\n${nativeCountLine(150, 20, 0, 30, '2026-01-01T11:00:00Z')}\n`);
      paths.rollout = second;
      paths.segments = [first, second];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 50, model: 'native-model' });
    } finally {
      paths.segments = [];
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists a counter reset even while model recovery is incomplete', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-incomplete-reset-'));
    let fault: ReturnType<typeof injectBackscanEio> | undefined;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      writeOversizedNativeRollout(paths.rollout);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'incomplete-reset', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      appendFileSync(paths.rollout, `${nativeCountLine(100, 10, 0, 20, '2026-01-01T12:01:00Z')}\n`);
      fault = injectBackscanEio(statSync(paths.rollout).size - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES, 2);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      const resetRecords = readLedgerRecords(ledgerDir);
      expect(resetRecords).toHaveLength(2);
      expect(resetRecords[1]).toMatchObject({ kind: 'reset', epoch: 1, inputTokens: 0 });

      appendFileSync(paths.rollout, `${nativeCountLine(200, 20, 0, 40, '2026-01-01T12:02:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10, epoch: 1,
      });
    } finally {
      fault?.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not inherit the previous segment model into a model-less continuation', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-segment-model-less-'));
    try {
      const first = join(root, 'first.jsonl');
      const second = join(root, 'second.jsonl');
      writeFileSync(first, `${JSON.stringify({ type: 'turn_context', payload: { model: 'model-a' } })}\n${nativeCountLine(100, 10, 0, 20, '2026-01-01T10:00:00Z')}\n`);
      writeFileSync(second, `${nativeCountLine(150, 20, 0, 30, '2026-01-01T11:00:00Z')}\n`);
      paths.rollout = first;
      paths.segments = [];
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'segment-model-less', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      paths.rollout = second;
      paths.segments = [first, second];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 50, model: '' });
    } finally {
      paths.segments = [];
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rediscovers checkpoint provenance after state loss when growth preceded the first reconcile', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-state-loss-grow-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const size = MAX_USAGE_TRANSCRIPT_BYTES + 72 * 1024 * 1024;
      writeFileSync(paths.rollout, '');
      truncateSync(paths.rollout, size - 6 * 1024 * 1024);
      appendFileSync(paths.rollout, `\n${JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } })}\n`);
      appendFileSync(paths.rollout, Buffer.alloc(size - statSync(paths.rollout).size, 0x20));
      appendFileSync(paths.rollout, `\n${nativeCountLine(500, 60, 200, 240, '2026-01-01T12:00:00Z')}\n`);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'state-loss-grow', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      rmSync(join(ledgerDir, 'state-default.json'));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      appendFileSync(paths.rollout, `${nativeCountLine(600, 70, 250, 300, '2026-01-01T12:01:00Z')}\n`);
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 50, cacheReadTokens: 50, outputTokens: 10,
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('uses a second bounded window when no token checkpoint fits in the first', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-no-checkpoint-window-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } });
      writeFileSync(paths.rollout, `${context}\n${nativeCountLine(100, 10, 0, 20, '2026-01-01T10:00:00Z')}\n`);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'no-checkpoint-window', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      appendFileSync(paths.rollout, Buffer.alloc(72 * 1024 * 1024, 0x20));
      appendFileSync(paths.rollout, `\n${nativeCountLine(200, 20, 0, 40, '2026-01-01T11:00:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10,
      });
      appendFileSync(paths.rollout, `${nativeCountLine(300, 30, 0, 60, '2026-01-01T12:00:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10,
      });
      expect(readLedgerRecords(ledgerDir)).toHaveLength(3);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  it('resumes at durable JSONL boundaries across non-empty records without losing the model', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-nonempty-window-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } });
      writeFileSync(paths.rollout, `${context}\n${nativeCountLine(100, 10, 0, 20, '2026-01-01T10:00:00Z')}\n`);
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'nonempty-window', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      for (let index = 1; index <= 9; index++) {
        appendFileSync(paths.rollout, `${JSON.stringify({ type: 'event_msg', payload: { type: 'notice', message: String(index).repeat(8 * 1024 * 1024) } })}\n`);
      }
      appendFileSync(paths.rollout, `${nativeCountLine(200, 20, 0, 40, '2026-01-01T11:00:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10,
      });
      appendFileSync(paths.rollout, `${nativeCountLine(300, 30, 0, 60, '2026-01-01T12:00:00Z')}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10,
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  it('does not settle a capped prefix that is newer than the caller snapshot', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-capped-race-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } });
      const query = { cliId: 'codex' as const, sessionId: 'capped-race', cliSessionId: 'native', fresh: true };
      writeFileSync(paths.rollout, `${context}\n${nativeCountLine(100, 10, 0, 20, '2026-01-01T10:00:00Z')}\n`);
      const previous = getSessionTokenUsage(query, true)!;
      appendFileSync(paths.rollout, Buffer.alloc(40 * 1024 * 1024, 0x20));
      appendFileSync(paths.rollout, `\n${context}\n${nativeCountLine(150, 15, 0, 30, '2026-01-01T10:30:00Z')}\n`);
      const current = getSessionTokenUsage(query, true)!;

      // A newer token snapshot arrives after `current` was captured. The capped
      // prefix contains it, but it is newer than the caller's snapshot and must
      // not be committed as part of this recovery.
      appendFileSync(paths.rollout, Buffer.alloc(10 * 1024 * 1024, 0x20));
      appendFileSync(paths.rollout, `\n${nativeCountLine(200, 20, 0, 40, '2026-01-01T11:00:00Z')}\n`);
      appendFileSync(paths.rollout, Buffer.alloc(22 * 1024 * 1024, 0x20));
      expect(getSessionUsageRecovery(query, previous, current)).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  it('does not let a transient failure strand the baseline beyond the recovery budget', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-transient-window-'));
    let fault: ReturnType<typeof injectBackscanEio> | undefined;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const ds = { session: { sessionId: 'transient-window', cliId: 'codex', cliSessionId: 'native' } } as any;
      const ledgerDir = join(root, 'ledger');
      const ts = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } });
      writeFileSync(paths.rollout, `${context}\n${nativeCountLine(100, 10, 0, 20, ts(0))}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();

      // Establish a real recovery cursor near the end of an oversized rollout.
      for (let turn = 1; turn <= 9; turn++) {
        appendFileSync(paths.rollout, Buffer.alloc(8 * 1024 * 1024, 0x20));
        appendFileSync(paths.rollout, `\n${context}\n${nativeCountLine(100 + turn * 100, 10 + turn * 10, 0, 20 + turn * 10, ts(turn))}\n`);
        expect(recordUsageForDaemonSession(ds, { ledgerDir })).not.toBeNull();
      }
      const appendFortyMiBTurn = (turn: number) => {
        appendFileSync(paths.rollout, Buffer.alloc(34 * 1024 * 1024, 0x20));
        appendFileSync(paths.rollout, `\n${context}\n`);
        appendFileSync(paths.rollout, Buffer.alloc(6 * 1024 * 1024, 0x20));
        appendFileSync(paths.rollout, `\n${nativeCountLine(100 + turn * 100, 10 + turn * 10, 0, 20 + turn * 10, ts(turn))}\n`);
      };

      appendFortyMiBTurn(10);
      fault = injectBackscanEio(statSync(paths.rollout).size - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES, 2);
      // Both same-call attempts fail, so this interval is withheld without
      // advancing the baseline. The next 40MiB makes the old suffix exceed the
      // cap; recovery must settle a proven prefix instead of stalling forever.
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      expect(fault.remaining()).toBe(0);

      appendFortyMiBTurn(11);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10,
      });
      expect(readLedgerRecords(ledgerDir)).toHaveLength(11);
      appendFileSync(paths.rollout, `${nativeCountLine(1300, 130, 0, 130, ts(12))}\n`);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({
        model: 'native-model', inputTokens: 100, outputTokens: 10,
      });
      expect(readLedgerRecords(ledgerDir)).toHaveLength(13);
    } finally {
      fault?.restore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('writes the native model once after a cold oversized rollout read', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-cold-model-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const size = MAX_USAGE_TRANSCRIPT_BYTES + 8 * 1024 * 1024;
      writeFileSync(paths.rollout, '');
      truncateSync(paths.rollout, size - 6 * 1024 * 1024);
      appendFileSync(paths.rollout, '\n' + JSON.stringify({ type: 'turn_context', payload: { model: 'native-model' } }) + '\n');
      appendFileSync(paths.rollout, Buffer.alloc(size - statSync(paths.rollout).size, 0x20));
      appendFileSync(paths.rollout, '\n' + JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T12:00:00Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, output_tokens: 60, cached_input_tokens: 200 },
          last_token_usage: { total_tokens: 240 }, model_context_window: 1_000 } } }) + '\n');
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'cold-model', cliId: 'codex', cliSessionId: 'native' } } as any;
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ model: 'native-model', inputTokens: 300, cacheReadTokens: 200, outputTokens: 60 });
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      const records = readdirSync(ledgerDir).filter(name => name.endsWith('.jsonl'))
        .flatMap(name => readFileSync(join(ledgerDir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
      expect(records).toHaveLength(1);
      expect(records[0].model).toBe('native-model');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('recovers repeated-prefix continuation segments without double counting', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-segments-'));
    try {
      const context = (model: string) => JSON.stringify({ type: 'turn_context', payload: { model } }) + '\n';
      const point = (input: number, hour: string) => JSON.stringify({ type: 'event_msg', timestamp: `2026-01-01T${hour}:00:00Z`,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + '\n';
      const first = join(root, 'first.jsonl');
      paths.rollout = join(root, 'second.jsonl');
      paths.segments = [first, paths.rollout];
      writeFileSync(first, context('a') + point(100, '10') + point(150, '11'));
      writeFileSync(paths.rollout, context('a') + point(100, '10') + point(150, '11') + context('b') + point(200, '12'));
      const ledgerDir = join(root, 'ledger');
      const snapshot = (input: number) => ({ in: input, out: 0, inputTokens: input, outputTokens: 0,
        cacheReadTokens: 0, cacheCreateTokens: 0, model: 'a', turns: 0 });
      recordSessionUsage({ sessionId: 'segments', cliId: 'codex', ledgerDir, usage: snapshot(100) });
      const ds = { session: { sessionId: 'segments', cliId: 'codex', cliSessionId: 'segments-native' } } as any;
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 50, model: 'b' });
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
    } finally { paths.segments = []; rmSync(root, { recursive: true, force: true }); }
  });
  it('retains an unresolvable interval and accounts it once after the missing checkpoint returns', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-pending-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const ledgerDir = join(root, 'ledger');
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'model-a' } }) + '\n';
      const point = (input: number) => JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T12:00:00Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + '\n';
      const ds = { session: { sessionId: 'pending', cliId: 'codex', cliSessionId: 'native' } } as any;
      const query = { cliId: 'codex' as const, sessionId: 'pending', cliSessionId: 'native', fresh: true };
      writeFileSync(paths.rollout, context + point(100));
      recordSessionUsage({ sessionId: 'pending', cliId: 'codex', usage: getSessionTokenUsage(query)!, ledgerDir });
      writeFileSync(paths.rollout, context + point(200));
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      const state = JSON.parse(readFileSync(join(ledgerDir, 'state-default.json'), 'utf8'));
      expect(state.sessions.pending.inputTokens).toBe(100);
      writeFileSync(paths.rollout, context + point(100) + point(200));
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })?.inputTokens).toBe(100);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('starts a new epoch after a reset and records later growth after restart', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-reset-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const ledgerDir = join(root, 'ledger');
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'model-a' } }) + '\n';
      const point = (input: number) => JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T12:00:00Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + '\n';
      const ds = { session: { sessionId: 'reset', cliId: 'codex', cliSessionId: 'native-reset' } } as any;
      writeFileSync(paths.rollout, context + point(100));
      recordUsageForDaemonSession(ds, { ledgerDir });
      writeFileSync(paths.rollout, context + point(20));
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      writeFileSync(paths.rollout, context + point(20) + point(40));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 20, epoch: 1 });
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('recovers growth on both sides of a reset during downtime', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-unseen-reset-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const ledgerDir = join(root, 'ledger');
      const point = (input: number, hour: number) => JSON.stringify({
        type: 'event_msg', timestamp: `2026-01-01T${hour}:00:00Z`,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } },
      }) + '\n';
      // Corruption outside the recovered interval cannot permanently block it.
      const prefix = 'invalid old line\n' + JSON.stringify({type: 'turn_context', payload: {model: 'm'}}) + '\n'
        + point(100, 10);
      const ds = { session: { sessionId: 'unseen-reset', cliId: 'codex', cliSessionId: 'native-unseen-reset' } } as any;
      writeFileSync(paths.rollout, prefix);
      expect(recordUsageForDaemonSession(ds, { ledgerDir })?.inputTokens).toBe(100);
      writeFileSync(paths.rollout, prefix + point(150, 11) + point(20, 12) + point(100, 13));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({inputTokens: 80, epoch: 1});
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      writeFileSync(paths.rollout, prefix + point(150, 11) + point(20, 12) + point(100, 13) + point(120, 14));
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({inputTokens: 20, epoch: 1});
      const rows = readFileSync(join(ledgerDir, 'usage-2026-01-01.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(rows.filter(row => row.kind !== 'reset').map(r => [r.inputTokens, r.epoch])).toEqual([[50, 0], [80, 1], [20, 1]]);
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('deduplicates replayed native checkpoints across counter resets', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-reset-replay-'));
    try {
      const context = (model: string) => JSON.stringify({ type: 'turn_context', payload: { model } }) + '\n';
      const point = (input: number, hour: string) => JSON.stringify({ type: 'event_msg', timestamp: `2026-01-01T${hour}:00:00Z`,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + '\n';
      const first = join(root, 'first.jsonl');
      const second = join(root, 'second.jsonl');
      const sessionId = 'reset-replay';
      const query = { cliId: 'codex' as const, sessionId, cliSessionId: 'native-reset-replay', fresh: true };
      const ds = { session: { sessionId, cliId: 'codex', cliSessionId: 'native-reset-replay' } } as any;
      const ledgerDir = join(root, 'ledger');
      paths.rollout = first;
      paths.segments = [];
      writeFileSync(first, context('a') + point(100, '10'));
      recordSessionUsage({ sessionId, cliId: 'codex', usage: getSessionTokenUsage(query, true)!, ledgerDir,
        now: new Date('2026-01-01T09:00:00Z') });

      const oldHistory = context('a') + point(100, '10') + point(150, '11') + point(20, '12') + point(40, '13');
      writeFileSync(first, oldHistory);
      writeFileSync(second, oldHistory + context('b') + point(120, '14'));
      paths.rollout = second;
      paths.segments = [first, second];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();

      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 80, model: 'b', epoch: 1 });
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      const rows = readFileSync(join(ledgerDir, 'usage-2026-01-01.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(rows.filter(row => row.kind !== 'reset').slice(1).map(row => [row.inputTokens, row.model, row.epoch])).toEqual([
        [50, 'a', 0], [20, 'a', 1], [80, 'b', 1],
      ]);
      expect(rows.filter(row => row.kind === 'reset')).toHaveLength(1);
    } finally { paths.segments = []; rmSync(root, { recursive: true, force: true }); }
  });

  it('ignores a retired partial tail before the anchored healthy segment', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-retired-tail-before-anchor-'));
    try {
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'model-a' } }) + '\n';
      const point = (input: number, hour: string) => JSON.stringify({ type: 'event_msg', timestamp: `2026-01-01T${hour}:00:00Z`,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + '\n';
      const retired = join(root, 'retired.jsonl');
      const active = join(root, 'active.jsonl');
      const sessionId = 'retired-tail-before-anchor';
      const query = { cliId: 'codex' as const, sessionId, cliSessionId: 'native-retired-before', fresh: true };
      const ds = { session: { sessionId, cliId: 'codex', cliSessionId: 'native-retired-before' } } as any;
      const ledgerDir = join(root, 'ledger');
      paths.rollout = active;
      paths.segments = [];
      writeFileSync(retired, context + point(50, '09') + '{"type":"event_msg"');
      writeFileSync(active, context + point(100, '10'));
      recordSessionUsage({ sessionId, cliId: 'codex', usage: getSessionTokenUsage(query, true)!, ledgerDir });
      appendFileSync(active, point(150, '11'));
      paths.segments = [retired, active];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })?.inputTokens).toBe(50);
    } finally { paths.segments = []; rmSync(root, { recursive: true, force: true }); }
  });

  it('ignores a retired partial tail after the anchor but withholds an active preview tail', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-retired-tail-after-anchor-'));
    try {
      const context = JSON.stringify({ type: 'turn_context', payload: { model: 'model-a' } }) + '\n';
      const point = (input: number, hour: string, newline = true) => JSON.stringify({ type: 'event_msg', timestamp: `2026-01-01T${hour}:00:00Z`,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + (newline ? '\n' : '');
      const retired = join(root, 'retired.jsonl');
      const active = join(root, 'active.jsonl');
      const sessionId = 'retired-tail-after-anchor';
      const query = { cliId: 'codex' as const, sessionId, cliSessionId: 'native-retired-after', fresh: true };
      const ds = { session: { sessionId, cliId: 'codex', cliSessionId: 'native-retired-after' } } as any;
      const ledgerDir = join(root, 'ledger');
      paths.rollout = retired;
      paths.segments = [];
      writeFileSync(retired, context + point(100, '10') + '{"type":"event_msg"');
      recordSessionUsage({ sessionId, cliId: 'codex', usage: getSessionTokenUsage(query, true)!, ledgerDir });
      writeFileSync(active, context + point(150, '11'));
      paths.rollout = active;
      paths.segments = [retired, active];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })?.inputTokens).toBe(50);

      // A complete JSON preview without its durable newline must not be billed.
      paths.rollout = active;
      paths.segments = [];
      appendFileSync(active, point(200, '12', false));
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      const state = JSON.parse(readFileSync(join(ledgerDir, 'state-default.json'), 'utf8'));
      expect(state.sessions[sessionId].inputTokens).toBe(150);
      appendFileSync(active, '\n');
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })?.inputTokens).toBe(50);
    } finally { paths.segments = []; rmSync(root, { recursive: true, force: true }); }
  });

  it('records model-less native usage without guessing a price', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-model-less-'));
    try {
      const point = (input: number, hour: string) => JSON.stringify({ type: 'event_msg', timestamp: `2026-01-01T${hour}:00:00Z`,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } }) + '\n';
      const sessionId = 'model-less-recovery';
      const query = { cliId: 'codex' as const, sessionId, cliSessionId: 'native-model-less', fresh: true };
      const ds = { session: { sessionId, cliId: 'codex', cliSessionId: 'native-model-less' } } as any;
      const ledgerDir = join(root, 'ledger');
      paths.rollout = join(root, 'rollout.jsonl');
      paths.segments = [];
      writeFileSync(paths.rollout, point(100, '10'));
      expect(getSessionTokenUsage(query, true)).toMatchObject({ inputTokens: 100, model: '' });
      recordSessionUsage({ sessionId, cliId: 'codex', usage: getSessionTokenUsage(query, true)!, ledgerDir });
      appendFileSync(paths.rollout, point(150, '11'));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      const record = reconcileUsageForDaemonSession(ds, { ledgerDir });
      expect(record).toMatchObject({ inputTokens: 50, model: '' });
      expect(record).not.toHaveProperty('costCny');
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
    } finally { paths.segments = []; rmSync(root, { recursive: true, force: true }); }
  });

  it.each([reconcileUsageForDaemonSession, recordUsageForDaemonSession])('keeps dates and models through %s and a process-memory reset', (record) => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-'));
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      const ledgerDir = join(root, 'ledger');
      const context = (model: string) => JSON.stringify({ type: 'turn_context', payload: { model } });
      const usage = (input: number, timestamp: string) => JSON.stringify({ type: 'event_msg', timestamp,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } } });
      const prefix = context('model-a') + '\n' + usage(100, '2026-01-01T10:00:00Z') + '\n';
      writeFileSync(paths.rollout, prefix);
      const ds = { larkAppId: 'test-app', workingDir: root,
        session: { sessionId: 'bot-session', cliSessionId: 'native-session', cliId: 'codex' } } as any;
      const query = { cliId: 'codex' as const, sessionId: 'bot-session', cliSessionId: 'native-session', fresh: true };
      recordSessionUsage({ sessionId: 'bot-session', cliId: 'codex', larkAppId: 'test-app',
        usage: getSessionTokenUsage(query)!, ledgerDir, now: new Date('2026-01-03T10:00:00Z') });
      writeFileSync(paths.rollout, prefix + usage(150, '2026-01-01T23:00:00Z') + '\n'
        + context('model-b') + '\n' + usage(200, '2026-01-02T01:00:00Z') + '\n');
      __resetUsageLedgerMemoryForTest();
      record(ds, { ledgerDir, now: new Date('2026-01-03T00:00:00Z') });
      const stateFile = readdirSync(ledgerDir).find(f => f.startsWith('state'))!;
      writeFileSync(join(ledgerDir, stateFile), JSON.stringify({ v: 1, sessions: {} }));
      __resetUsageLedgerMemoryForTest();
      expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      const rows = readdirSync(ledgerDir).filter(f => f.startsWith('usage-')).sort().flatMap(f =>
        readFileSync(join(ledgerDir,f),'utf8').trim().split('\n').map(line => JSON.parse(line)));
      expect(rows.map(r => [r.ts, r.model, r.inputTokens])).toEqual([
        ['2026-01-01T23:00:00.000Z', 'model-a', 50], ['2026-01-02T01:00:00.000Z', 'model-b', 50],
        ['2026-01-03T10:00:00.000Z', 'model-a', 100],
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Codex thread changes inside a BotMux session', () => {
  for (const first of [20, 300]) {
    it('settles new thread usage once and resumes the old thread at its own checkpoint (' + first + ')', () => {
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      const root = mkdtempSync(join(tmpdir(), 'ledger-switch-'));
      const ledgerDir = join(root, 'ledger');
      const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'old' } } as any;
      const context = (model: string) => JSON.stringify({ type: 'turn_context', payload: { model } }) + '\n';
      const count = (value: number, out: number, cache: number, at: string) =>
        nativeCountLine(value, out, cache, value + out, at) + '\n';
      const events = () => readLedgerRecords(ledgerDir).filter(r => !r.kind).sort((a, b) => a.ts.localeCompare(b.ts));
      try {
        paths.rollout = join(root, 'old.jsonl');
        writeFileSync(paths.rollout, context('old-model') + count(110, 6, 10, '2026-01-01T10:00:00Z'));
        recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-01T10:00:00Z') });
        ds.session.cliSessionId = 'new';
        paths.rollout = join(root, 'new.jsonl');
        recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-02T23:00:00Z') });
        writeFileSync(paths.rollout, context('new-model') + count(first + 12, 7, 12, '2026-01-02T23:59:59Z')
          + context('next-model') + count(first + 25, 15, 15, '2026-01-03T00:00:01Z'));
        reconcileUsageForDaemonSession(ds, { ledgerDir });
        expect(events().map(r => [r.cliSessionId, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.model, r.ts]))
          .toEqual([
            ['old', 100, 6, 10, 'old-model', '2026-01-01T10:00:00.000Z'],
            ['new', first, 7, 12, 'new-model', '2026-01-02T23:59:59.000Z'],
            ['new', 10, 8, 3, 'next-model', '2026-01-03T00:00:01.000Z'],
          ]);
        rmSync(join(ledgerDir, 'state-default.json'), { force: true });
        __resetUsageLedgerMemoryForTest();
        __resetSessionUsageCachesForTest();
        expect(reconcileUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
        ds.session.cliSessionId = 'old';
        paths.rollout = join(root, 'old.jsonl');
        appendFileSync(paths.rollout, count(133, 10, 20, '2026-01-03T01:00:00Z'));
        expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 13, outputTokens: 4, cacheReadTokens: 10 });
        ds.session.cliSessionId = 'new';
        paths.rollout = join(root, 'new.jsonl');
        expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
        expect(events()).toHaveLength(4);
        expect(new Set(events().map(r => r.recordId)).size).toBe(4);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  it('excludes history before BotMux owned the new thread and waits for a missing ownership marker', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'ledger-adopt-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'old' } } as any;
    try {
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(90, 4, 30, 94, '2026-01-01T09:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, { ledgerDir });
      ds.session.cliSessionId = 'adopted';
      paths.rollout = join(root, 'b.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(300, 10, 50, 310, '2026-01-01T10:00:00Z') + '\n'
        + nativeCountLine(371, 20, 70, 81, '2026-01-01T12:00:00Z') + '\n');
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-01T11:00:00Z') });
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toMatchObject({ inputTokens: 51, outputTokens: 10, cacheReadTokens: 20 });
      expect(recordUsageForDaemonSession(ds, { ledgerDir })).toBeNull();
      expect(readLedgerRecords(ledgerDir).filter(r => !r.kind)).toHaveLength(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  function withTopic(run: (topic: {
    select: (id: string) => void; own: () => void; count: (input: number) => void;
    flush: () => void; restart: (loseState?: boolean) => void; anchor: () => void;
    events: () => ReturnType<typeof readLedgerRecords>;
  }) => void, startAnchored = false) {
    const root = mkdtempSync(join(tmpdir(), 'thread-boundary-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    const restart = (loseState = false) => {
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      if (loseState) rmSync(join(ledgerDir, 'state-default.json'), { force: true });
    };
    const select = (id: string) => {
      ds.session.cliSessionId = id;
      paths.rollout = join(root, id + '.jsonl');
    };
    let tick = Date.parse('2026-02-01T01:00:00Z');
    const now = () => new Date(tick += 1000);
    const opts = () => ({ ledgerDir, now: now() });
    const own = () => recordOwnershipForDaemonSession(ds, opts());
    const count = (input: number) =>
      appendFileSync(paths.rollout, nativeCountLine(input, input ? 1 : 0, 0, input ? input + 1 : 0, now().toISOString()) + '\n');
    const flush = () => recordUsageForDaemonSession(ds, opts());
    const anchor = () => anchorUsageForDaemonSession(ds, opts());
    const events = () => readLedgerRecords(ledgerDir).filter(r => !r.kind);
    try {
      restart();
      select('a'); own(); count(50);
      if (startAnchored) anchor();
      else flush();
      run({ select, own, count, flush, restart, anchor, events });
    } finally {
      restart();
      paths.segments = [];
      rmSync(root, { recursive: true, force: true });
    }
  }

  function withJournalUnavailable(run: () => void, checkpointOnly = false) {
    const append = vi.mocked(appendFileSync);
    const original = append.getMockImplementation()!;
    append.mockImplementation((file, data, options) => {
      if (checkpointOnly && JSON.parse(String(data)).kind !== 'checkpoint') return original(file, data, options);
      throw new Error('injected journal write failure');
    });
    try { run(); } finally { append.mockImplementation(original); }
  }

  it('preserves an initially unbilled anchor when switching away and back', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); own(); count(20); flush();
      restart(); select('a'); count(55); flush();
      expect(events().map(r => r.inputTokens)).toEqual([20, 5]);
    }, true);
  });

  it('recovers a newly owned thread even when all totals return to zero', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); own(); count(20); count(0); flush();
      restart(); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 20]);
    });
  });

  it.each(['normal', 'first anchor unavailable', 'both unavailable, B first', 'both unavailable, A first'])(
    'keeps consecutive manual anchors separate (%s)', scenario => {
      withTopic(({ select, own, count, flush, restart, anchor, events }) => {
        select('b'); own(); count(20); flush();
        select('a'); count(90);
        if (scenario === 'normal') anchor();
        else withJournalUnavailable(anchor);
        select('b'); count(110);
        if (scenario.startsWith('both')) withJournalUnavailable(anchor);
        else anchor();
        const order = scenario.endsWith('A first') ? ['a', 'b'] : ['b', 'a'];
        for (const id of order) {
          restart(); select(id); count(id === 'a' ? 95 : 115); flush();
        }
        expect(events().map(r => r.inputTokens)).toEqual([50, 20, 5, 5]);
      });
    },
  );

  it('retries a failed checkpoint write before replacing the previous anchor', () => {
    withTopic(({ select, own, count, flush, restart, anchor, events }) => {
      count(90); withJournalUnavailable(anchor);
      select('b'); own(); count(12);
      withJournalUnavailable(flush, true);
      expect(events().map(r => r.inputTokens)).toEqual([50]);
      restart(); flush();
      restart(); select('a'); count(95); flush(); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 12, 5]);
    });
  });

  it('keeps offline growth out of the bill even if the journal is unavailable during a manual anchor', () => {
    withTopic(({ select, own, count, flush, restart, anchor, events }) => {
      count(90);
      withJournalUnavailable(anchor);
      restart(); select('b'); own(); count(12); flush();
      restart(); select('a'); count(95); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 12, 5]);
    });
  });

  it.each(['ordinary', 'restart', 'reentry'])('recovers a reset in the new thread on %s', scenario => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); own(); count(12);
      if (scenario === 'restart') { flush(); restart(); }
      count(1); count(4);
      if (scenario === 'reentry') {
        setUsageLedgerRecordSink(() => { setUsageLedgerRecordSink(null); flush(); });
      }
      flush(); restart(); count(6); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 12, 3, 2]);
    });
  });

  it('ignores a reset before ownership and charges only later growth', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(120); count(20); own();
      count(30); flush(); restart(); count(31); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10, 1]);
    });
  });

  it('stops replay when a nested flush has already committed a newer point', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); own(); count(12); count(17);
      setUsageLedgerRecordSink(() => { setUsageLedgerRecordSink(null); count(20); flush(); });
      flush(); restart(); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 12, 5, 3]);
    });
  });

  it('assigns distinct record IDs even when the first totals are identical', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); own(); count(50); flush();
      select('c'); own(); count(50); flush();
      restart(); select('b'); count(55); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 50, 50, 5]);
      expect(new Set(events().map(r => r.recordId)).size).toBe(4);
    });
  });

  it('retries from the first segment if the first journal append failed', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(500); own();
      const first = paths.rollout;
      paths.rollout = join(first, '..', 'continuation.jsonl');
      paths.segments = [first, paths.rollout];
      count(520);
      withJournalUnavailable(flush);
      expect(events().map(r => r.inputTokens)).toEqual([50]);
      flush(); restart(); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 20]);
    });
  });

  it('keeps Codex checkpoints separate when the same thread is assigned to another bot', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-app-'));
    const opts = { ledgerDir: join(root, 'ledger') };
    const ds = { larkAppId: 'app-one', session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'native' } } as any;
    try {
      paths.rollout = join(root, 'rollout.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(50, 1, 0, 51, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, opts);
      ds.larkAppId = 'app-two';
      appendFileSync(paths.rollout, nativeCountLine(75, 2, 0, 26, '2026-01-01T10:01:00Z') + '\n');
      reconcileUsageForDaemonSession(ds, opts);
      appendFileSync(paths.rollout, nativeCountLine(79, 3, 0, 5, '2026-01-01T10:02:00Z') + '\n');
      recordUsageForDaemonSession(ds, opts);
      expect(readLedgerRecords(opts.ledgerDir).filter(r => r.larkAppId === 'app-two' && !r.kind)
        .map(r => r.inputTokens)).toEqual([4]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['topic', 'other', 'next day', 'pending anchor'])('defers a switch on a torn tail (%s)', scenario => {
    const root = mkdtempSync(join(tmpdir(), 'thread-retry-'));
    const opts = { ledgerDir: join(root, 'ledger'), now: new Date('2026-01-01T10:00:00Z') };
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    try {
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(50, 1, 0, 51, opts.now.toISOString()) + '\n');
      recordUsageForDaemonSession(ds, opts);
      if (scenario === 'pending anchor') {
        appendFileSync(paths.rollout, nativeCountLine(90, 2, 0, 41, '2026-01-01T10:01:00Z') + '\n');
        opts.now = new Date('2026-01-01T10:02:00Z');
        withJournalUnavailable(() => anchorUsageForDaemonSession(ds, opts));
        opts.now = new Date('2026-01-02T10:00:00Z');
      }
      ds.session.cliSessionId = 'b';
      recordOwnershipForDaemonSession(ds, opts);
      paths.rollout = join(root, 'b.jsonl');
      const at = new Date(opts.now.getTime() + 1000).toISOString();
      writeFileSync(paths.rollout, nativeCountLine(20, 1, 0, 21, at) + '\n');
      if (scenario === 'next day') {
        appendFileSync(paths.rollout, nativeCountLine(25, 2, 0, 6, '2026-01-02T11:00:00Z') + '\n');
      }
      const day = scenario === 'next day' ? '02' : '01';
      const journal = join(opts.ledgerDir, `usage-2026-01-${day}.jsonl`);
      const intact = existsSync(journal) ? readFileSync(journal, 'utf8') : '';
      const sessionId = scenario === 'topic' ? 'topic' : 'other';
      const torn = intact + '{"sessionId":"' + sessionId + '","totalInputTokens":';
      writeFileSync(journal, torn);
      expect(recordUsageForDaemonSession(ds, opts)).toBeNull();
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(reconcileUsageForDaemonSession(ds, opts)).toBeNull();
      expect(readFileSync(journal, 'utf8')).toBe(torn);
      writeFileSync(journal, intact);
      recordUsageForDaemonSession(ds, opts);
      expect(recordUsageForDaemonSession(ds, opts)).toBeNull();
      const events = readLedgerRecords(opts.ledgerDir).filter(r => !r.kind).sort((a, b) => a.ts.localeCompare(b.ts));
      expect(events.map(r => r.inputTokens))
        .toEqual(scenario === 'next day' ? [50, 20, 5] : [50, 20]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('records ownership for both bots even when the thread ID is shared', () => {
    const root = mkdtempSync(join(tmpdir(), 'thread-ownership-'));
    const opts = { ledgerDir: join(root, 'ledger') };
    const ds = { larkAppId: 'app-one', session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'b' } } as any;
    try {
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      recordOwnershipForDaemonSession(ds, { ...opts, now: new Date('2026-01-01T09:00:00Z') });
      ds.larkAppId = 'app-two';
      ds.session.cliSessionId = 'a';
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(50, 1, 0, 51, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, opts);
      ds.session.cliSessionId = 'b';
      paths.rollout = join(root, 'b.jsonl');
      recordOwnershipForDaemonSession(ds, { ...opts, now: new Date('2026-01-01T11:00:00Z') });
      writeFileSync(paths.rollout, nativeCountLine(70, 2, 0, 72, '2026-01-01T10:30:00Z') + '\n'
        + nativeCountLine(75, 3, 0, 6, '2026-01-01T11:30:00Z') + '\n');
      expect(recordUsageForDaemonSession(ds, opts)).toMatchObject({ inputTokens: 5, outputTokens: 1 });
      expect(recordUsageForDaemonSession(ds, opts)).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('defers a switch when a newline-terminated ledger row is corrupt, then recovers after repair', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-corrupt-row-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    try {
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(110, 6, 10, 116, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-01T10:00:00Z') });

      ds.session.cliSessionId = 'b';
      paths.rollout = join(root, 'b.jsonl');
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-02T09:00:00Z') });
      writeFileSync(paths.rollout, nativeCountLine(312, 7, 12, 319, '2026-01-02T10:00:00Z') + '\n');

      // The row is complete (trailing newline), so the torn-tail guard does
      // not fire; the integrity scan must still withhold the switch settlement.
      const journal = join(ledgerDir, 'usage-2026-01-01.jsonl');
      const intact = readFileSync(journal, 'utf8');
      const corrupt = intact + '{"sessionId":"topic","broken":\n';
      writeFileSync(journal, corrupt);
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-02T10:01:00Z') })).toBeNull();
      expect(readFileSync(journal, 'utf8')).toBe(corrupt);

      writeFileSync(journal, intact);
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-02T10:01:00Z') }))
        .toMatchObject({ inputTokens: 300, outputTokens: 7, cacheReadTokens: 12 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('continues scanning past a capped window whose points all precede ownership', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-oversized-prefix-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    try {
      paths.segments = [];
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(110, 6, 10, 116, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-01T10:00:00Z') });

      ds.session.cliSessionId = 'b';
      paths.rollout = join(root, 'b.jsonl');
      // More than one scan window of pre-ownership history: the capped
      // prefix must not be returned as a proven interval, otherwise the
      // post-ownership delta at the tail is stranded forever.
      const stale = nativeCountLine(100, 1, 0, 101, '2026-01-01T00:00:00Z') + '\n';
      writeFileSync(paths.rollout, stale);
      const chunk = stale.repeat(Math.floor(1024 * 1024 / stale.length));
      const targetSize = MAX_USAGE_TRANSCRIPT_BYTES + 2 * 1024 * 1024;
      while (statSync(paths.rollout).size < targetSize) appendFileSync(paths.rollout, chunk);
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-02T00:00:00Z') });
      appendFileSync(paths.rollout, nativeCountLine(110, 2, 0, 112, '2026-01-03T00:00:00Z') + '\n');

      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:01:00Z') }))
        .toMatchObject({ inputTokens: 10, outputTokens: 1 });
      expect(readLedgerRecords(ledgerDir).filter(r => !r.kind)
        .sort((a, b) => a.ts.localeCompare(b.ts)).map(r => r.inputTokens)).toEqual([100, 10]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('persists a non-billable frontier beyond two windows across restart and state loss', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-durable-frontier-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    try {
      paths.segments = [];
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(110, 6, 10, 116, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-01T10:00:00Z') });

      ds.session.cliSessionId = 'b';
      paths.rollout = join(root, 'b.jsonl');
      const stale = nativeCountLine(100, 1, 0, 101, '2026-01-01T00:00:00Z') + '\n';
      writeFileSync(paths.rollout, stale);
      const chunk = stale.repeat(Math.floor(1024 * 1024 / stale.length));
      const targetSize = 2 * MAX_USAGE_TRANSCRIPT_BYTES + 2 * 1024 * 1024;
      while (statSync(paths.rollout).size < targetSize) appendFileSync(paths.rollout, chunk);
      const ownedSince = Date.parse('2026-01-02T00:00:00Z');
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date(ownedSince) });

      // The first two windows cannot reach the end of pre-ownership history.
      // zero-delta frontier rather than billing pre-ownership history or stalling.
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:01:00Z') })).toBeNull();
      const afterFrontier = readLedgerRecords(ledgerDir);
      const frontier = afterFrontier.find(r => r.recoveryAnchor);
      const transcriptStat = statSync(paths.rollout);
      expect(frontier).toMatchObject({
        kind: 'checkpoint', cliSessionId: 'b', ownedSince,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
        totalInputTokens: 100, totalOutputTokens: 1,
        nativeDev: transcriptStat.dev, nativeIno: transcriptStat.ino,
        recoveryScanDev: transcriptStat.dev, recoveryScanIno: transcriptStat.ino,
      });
      expect(frontier.recoveryScanOffset).toBeGreaterThan(MAX_USAGE_TRANSCRIPT_BYTES);
      expect(frontier.recoveryScanOffset).toBeLessThan(transcriptStat.size);
      expect(afterFrontier.filter(r => !r.kind).map(r => r.inputTokens)).toEqual([100]);
      expect(readLedgerState(ledgerDir).sessions.topic).toMatchObject({
        recoveryAnchor: true, ownedSince, recoveryScanOffset: frontier.recoveryScanOffset,
        nativeDev: transcriptStat.dev, nativeIno: transcriptStat.ino,
      });

      // More pre-ownership history can arrive after a frontier. A transiently
      // missing native id must never turn that history into an aggregate delta.
      appendFileSync(paths.rollout, nativeCountLine(500, 1, 0, 501, '2026-01-01T23:00:00Z') + '\n'
        + nativeCountLine(510, 2, 0, 512, '2026-01-03T00:00:00Z') + '\n');
      ds.session.cliSessionId = undefined;
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:01:30Z') })).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(afterFrontier.length);
      ds.session.cliSessionId = 'b';

      // Lose both the process caches and state.json. The dedicated JSONL control
      // row is the only remaining source of byte provenance for the next scan.
      rmSync(join(ledgerDir, 'state-default.json'));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      const settled = reconcileUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:02:00Z') });
      expect(settled).toMatchObject({ cliSessionId: 'b', inputTokens: 10, outputTokens: 1 });
      expect(settled!.epoch).toBeGreaterThan(frontier.epoch);
      const records = readLedgerRecords(ledgerDir);
      expect(records.filter(r => !r.kind).sort((a, b) => a.ts.localeCompare(b.ts))
        .map(r => r.inputTokens)).toEqual([100, 10]);
      expect(new Set(records.map(r => r.recordId)).size).toBe(records.length);

      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:03:00Z') })).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(records.length);
    } finally {
      paths.segments = [];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('advances through non-token gaps and verifies identical content across inode replacement', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-byte-frontier-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    try {
      paths.segments = [];
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(110, 6, 10, 116, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-01T10:00:00Z') });

      ds.session.cliSessionId = 'b';
      paths.rollout = join(root, 'b.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(100, 1, 0, 101, '2026-01-01T00:00:00Z') + '\n');
      const notice = JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T01:00:00Z',
        payload: { type: 'notice', message: 'no token usage here' } }) + '\n';
      const chunk = notice.repeat(Math.floor(1024 * 1024 / notice.length));
      const targetSize = 2 * MAX_USAGE_TRANSCRIPT_BYTES + 2 * 1024 * 1024;
      while (statSync(paths.rollout).size < targetSize) appendFileSync(paths.rollout, chunk);
      const ownedSince = Date.parse('2026-01-02T00:00:00Z');
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date(ownedSince) });
      appendFileSync(paths.rollout, nativeCountLine(110, 2, 0, 112, '2026-01-03T00:00:00Z') + '\n');

      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:01:00Z') })).toBeNull();
      const frontier = readLedgerRecords(ledgerDir).find(r => r.recoveryAnchor);
      expect(frontier).toMatchObject({
        nativeOffset: 0, totalInputTokens: 100,
        recoveryScanDev: statSync(paths.rollout).dev, recoveryScanIno: statSync(paths.rollout).ino,
      });
      expect(frontier.recoveryScanOffset).toBeGreaterThan(MAX_USAGE_TRANSCRIPT_BYTES);

      // Replace the path with identical bytes under a different inode. Recovery
      // must verify the persisted complete line, not blindly trust or reject it.
      const oldIno = statSync(paths.rollout).ino;
      const replacement = join(root, 'replacement.jsonl');
      copyFileSync(paths.rollout, replacement);
      renameSync(replacement, paths.rollout);
      expect(statSync(paths.rollout).ino).not.toBe(oldIno);
      rmSync(join(ledgerDir, 'state-default.json'));
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();

      expect(reconcileUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:02:00Z') }))
        .toMatchObject({ cliSessionId: 'b', inputTokens: 10, outputTokens: 1 });
      const records = readLedgerRecords(ledgerDir);
      expect(records.filter(r => !r.kind).sort((a, b) => a.ts.localeCompare(b.ts))
        .map(r => r.inputTokens)).toEqual([100, 10]);
      expect(new Set(records.map(r => r.recordId)).size).toBe(records.length);
    } finally {
      paths.segments = [];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('rejects a durable frontier whose complete-line hash no longer matches', () => {
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-frontier-coords-'));
    try {
      paths.segments = [];
      const rollout = join(root, 'b.jsonl');
      const first = nativeCountLine(100, 1, 0, 101, '2026-01-01T00:00:00Z');
      const second = nativeCountLine(110, 2, 0, 112, '2026-01-03T00:00:00Z');
      writeFileSync(rollout, first + '\n' + second + '\n');
      const st = statSync(rollout);
      const lineOffset = 0;
      const scanOffset = Buffer.byteLength(first) + 1;
      const hash = createHash('sha256').update(first).digest('hex');
      const query: any = { cliId: 'codex', sessionId: 'topic', cliSessionId: 'b', cwd: root };
      const ownedSince = Date.parse('2026-01-02T00:00:00Z');
      const previous: any = {
        inputTokens: 100, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0,
        model: 'm', nativeCheckpoint: hash, nativeOffset: lineOffset,
        recoveryAnchor: true,
        recoveryScanOffset: scanOffset, recoveryScanLineOffset: lineOffset,
        recoveryScanCheckpoint: hash, recoveryScanDev: st.dev, recoveryScanIno: st.ino,
        recoveryTokenAt: Date.parse('2026-01-01T00:00:00Z'), recoveryPreviousAt: null,
      };
      paths.rollout = rollout;
      const matching = getSessionUsageRecovery(query, previous, getSessionTokenUsage(query, true)!, ownedSince);
      expect(matching?.map(p => p.usage.inputTokens)).toEqual([110]);

      // Same path and coordinates, but the persisted complete line bytes changed.
      writeFileSync(rollout, nativeCountLine(101, 1, 0, 102, '2026-01-01T00:00:00Z') + '\n' + second + '\n');
      const mismatched = getSessionUsageRecovery(query, previous, getSessionTokenUsage(query, true)!, ownedSince);
      expect(mismatched).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function padRolloutTo(size: number) {
    const chunk = ('{"type":"notice"}'.padEnd(65535) + '\n').repeat(16);
    let remaining = size - statSync(paths.rollout).size;
    while (remaining >= chunk.length) {
      appendFileSync(paths.rollout, chunk);
      remaining -= chunk.length;
    }
    if (remaining > 0) appendFileSync(paths.rollout, ' '.repeat(remaining - 1) + '\n');
  }

  it('resumes at the next segment when each of the two windows ends exactly at a file boundary', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b');
      const first = paths.rollout;
      count(100); padRolloutTo(MAX_USAGE_TRANSCRIPT_BYTES);
      paths.rollout = join(first, '..', 'second.jsonl');
      const second = paths.rollout;
      count(104); padRolloutTo(MAX_USAGE_TRANSCRIPT_BYTES);
      paths.rollout = join(first, '..', 'third.jsonl');
      paths.segments = [first, second, paths.rollout];
      own(); count(110); flush();
      restart(true); flush(); restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 6]);
    });
  }, 30_000);

  it('reads a token row split by the first window at the start of a continuation', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      padRolloutTo(MAX_USAGE_TRANSCRIPT_BYTES - 30);
      const first = paths.rollout;
      paths.rollout = join(first, '..', 'next.jsonl');
      paths.segments = [first, paths.rollout];
      count(105); own(); count(110); flush();
      restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 5]);
    });
  }, 30_000);

  it('resumes more than two windows of unowned history after restart and state loss', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-owned-resume-'));
    const ledgerDir = join(root, 'ledger');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'a' } } as any;
    const opts = { ledgerDir, now: new Date('2026-01-03T00:01:00Z') };
    const restart = () => {
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      rmSync(join(ledgerDir, 'state-default.json'), { force: true });
    };
    try {
      paths.segments = [];
      paths.rollout = join(root, 'a.jsonl');
      writeFileSync(paths.rollout, nativeCountLine(110, 6, 10, 116, '2026-01-01T10:00:00Z') + '\n');
      recordUsageForDaemonSession(ds, opts);
      ds.session.cliSessionId = 'b';
      paths.rollout = join(root, 'b.jsonl');
      // The only baseline and the active model are in the first window.
      writeFileSync(paths.rollout, '{"type":"turn_context","payload":{"model":"old-model"}}\n'
        + nativeCountLine(100, 1, 0, 101, '2026-01-01T12:00:00Z') + '\n');
      padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 2 * 1024 * 1024);
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-02T00:00:00Z') });
      appendFileSync(paths.rollout, nativeCountLine(110, 2, 0, 112, '2026-01-03T00:00:00Z') + '\n');

      expect(recordUsageForDaemonSession(ds, opts)).toBeNull();
      expect(readLedgerRecords(ledgerDir).filter(r => !r.kind).map(r => r.inputTokens)).toEqual([100]);
      restart();
      expect(reconcileUsageForDaemonSession(ds, opts)).toMatchObject({
        inputTokens: 10, outputTokens: 1, model: 'old-model', ts: '2026-01-03T00:00:00.000Z',
      });
      restart();
      expect(recordUsageForDaemonSession(ds, opts)).toBeNull();
      expect(readLedgerRecords(ledgerDir).filter(r => !r.kind).map(r => r.inputTokens)).toEqual([100, 10]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  it('advances through multiple unowned prefixes across a reset, appends and a failed first write', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(400);
      padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      count(100);
      padRolloutTo(4 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      own(); count(110); flush();
      restart(); count(115); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50]);
      restart(); withJournalUnavailable(flush);
      restart(); flush(); restart(); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10, 5]);
    });
  }, 30_000);

  it.each(['same', 'next'])('rejects a changed unowned checkpoint when the %s segment grows', segment => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      const first = paths.rollout;
      const row = JSON.parse(readFileSync(first, 'utf8'));
      if (segment === 'next') {
        row.payload.extra = 'x'.repeat(70 * 1024);
        writeFileSync(first, JSON.stringify(row) + '\n');
        paths.rollout = join(first, '..', 'next.jsonl');
        paths.segments = [first, paths.rollout];
        writeFileSync(paths.rollout, '');
      }
      padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      own(); count(110); flush();
      row.payload.info.total_token_usage.input_tokens = 105;
      writeFileSync(first, JSON.stringify(row) + '\n', { flag: 'r+' });
      count(115); restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50]);
      restart(); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 5, 5]);
    });
  }, 30_000);

  it('preserves a state-only anchor when a switch needs multiple scans', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100); padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      own(); count(110); flush();
      restart(true); flush();
      select('a'); count(55); flush();
      expect(events().map(r => r.inputTokens)).toEqual([10, 5]);
    }, true);
  }, 30_000);

  it('recognizes the replay of a pre-ownership reset beyond a saved prefix', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(200); count(50); count(100);
      const history = readFileSync(paths.rollout);
      padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      appendFileSync(paths.rollout, history);
      own(); count(110); flush();
      restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10]);
    });
  }, 30_000);

  it('ignores a partial replay of older, lower counts in a continuation segment', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(50);
      const early = readFileSync(paths.rollout);
      count(100); padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      const first = paths.rollout;
      paths.rollout = join(first, '..', 'next.jsonl');
      paths.segments = [first, paths.rollout];
      writeFileSync(paths.rollout, early);
      own(); count(110); flush();
      restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10]);
    });
  }, 30_000);

  function appendOversizedNotice() {
    appendFileSync(paths.rollout, '{"type":"notice","text":"');
    const chunk = 'x'.repeat(1024 * 1024);
    while (statSync(paths.rollout).size < 2 * MAX_USAGE_TRANSCRIPT_BYTES + chunk.length) {
      appendFileSync(paths.rollout, chunk);
    }
    appendFileSync(paths.rollout, '"}\n');
  }

  it('continues past an oversized notice spanning more than two windows after an append', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      appendOversizedNotice();
      own(); count(110); flush();
      count(115);
      restart(true); flush(); restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10, 5]);
    });
  }, 30_000);

  it.each(['many', 'one'])('finds a partially committed switch outside the tail after state loss (%s notice)', notices => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      if (notices === 'one') appendOversizedNotice();
      else padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      own(); count(110);
      padRolloutTo(statSync(paths.rollout).size + 40 * 1024 * 1024);
      count(118); flush(); restart(true);
      const append = vi.mocked(appendFileSync);
      const original = append.getMockImplementation()!;
      append.mockImplementation((file, data, options) => {
        if (JSON.parse(String(data)).inputTokens === 8) throw new Error('second append failed');
        return original(file, data, options);
      });
      try { flush(); } finally { append.mockImplementation(original); }
      expect(events().map(r => r.inputTokens)).toEqual([50, 10]);
      restart(true); flush(); restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10, 8]);
    });
  }, 30_000);

  it('settles a complete small-prefix rebuild after the original token row changes', () => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-small-rebuild-'));
    const ledgerDir = join(root, 'ledger');
    const rollout = join(root, 'rollout.jsonl');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'b' } } as any;
    const original = nativeCountLine(100, 1, 0, 101, '2026-01-01T00:00:00Z');
    const notice = JSON.stringify({ type: 'notice', text: 'unchanged scan anchor' });
    const post = nativeCountLine(110, 2, 0, 112, '2026-01-03T00:00:00Z');
    const hash = (line: string) => createHash('sha256').update(line).digest('hex');
    try {
      paths.segments = [];
      paths.rollout = rollout;
      writeFileSync(rollout, original + '\n' + notice + '\n' + post + '\n');
      const st = statSync(rollout);
      const ownedSince = Date.parse('2026-01-02T00:00:00Z');
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date(ownedSince) });
      const originalEnd = Buffer.byteLength(original) + 1;
      const noticeEnd = originalEnd + Buffer.byteLength(notice) + 1;
      writeFileSync(join(ledgerDir, 'state-default.json'), JSON.stringify({ v: 2, sessions: { topic: {
        inputTokens: 100, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0,
        inputTokenSemantics: 'uncached', recordedAt: new Date(ownedSince).toISOString(),
        model: '', nativeCheckpoint: hash(original), nativeOffset: 0,
        nativeDev: st.dev, nativeIno: st.ino,
        recoveryAnchor: true, ownedSince, epoch: 1, cliSessionId: 'b',
        recoveryScanOffset: noticeEnd, recoveryScanLineOffset: originalEnd,
        recoveryScanCheckpoint: hash(notice), recoveryScanDev: st.dev, recoveryScanIno: st.ino,
        recoveryTokenAt: Date.parse('2026-01-01T00:00:00Z'), recoveryPreviousAt: null,
      } } }));

      // Rewrite only the original token row in place. Rebuilding from zero must
      // use the changed pre-ownership total (105), not the stale one (100).
      writeFileSync(rollout, nativeCountLine(105, 1, 0, 106, '2026-01-01T00:00:00Z')
        + '\n' + notice + '\n' + post + '\n');
      expect(statSync(rollout).ino).toBe(st.ino);
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      let settled = reconcileUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:01:00Z') });
      if (!settled) {
        // A safe two-phase implementation may persist a new non-billable anchor
        // first. It must still settle on the next process-like retry.
        __resetUsageLedgerMemoryForTest();
        __resetSessionUsageCachesForTest();
        settled = reconcileUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:02:00Z') });
      }
      expect(settled).toMatchObject({ cliSessionId: 'b', inputTokens: 5, outputTokens: 1 });
      const records = readLedgerRecords(ledgerDir);
      expect(records.filter(r => !r.kind).map(r => r.inputTokens)).toEqual([5]);
      expect(new Set(records.map(r => r.recordId)).size).toBe(records.length);

      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:03:00Z') })).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(records.length);
    } finally {
      paths.segments = [];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues past an oversized event_msg payload notice', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      appendFileSync(paths.rollout, '{"payload":{"type":"notice"},"type":"event_msg","timestamp":"2026-01-01T00:00:00Z","text":"');
      const chunk = 'x'.repeat(1024 * 1024);
      while (statSync(paths.rollout).size < 2 * MAX_USAGE_TRANSCRIPT_BYTES + chunk.length) {
        appendFileSync(paths.rollout, chunk);
      }
      appendFileSync(paths.rollout, '"}\n');
      own(); count(110); flush();
      count(115);
      restart(true); flush(); restart(true); flush();
      expect(events().map(r => r.inputTokens)).toEqual([50, 10, 5]);
    });
  }, 30_000);

  it('does not mistake nested metadata for a top-level notice', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      appendFileSync(paths.rollout, '{"type":"turn_context","meta":{"type":"notice","text":"');
      const chunk = 'x'.repeat(1024 * 1024);
      while (statSync(paths.rollout).size < 2 * MAX_USAGE_TRANSCRIPT_BYTES + chunk.length) {
        appendFileSync(paths.rollout, chunk);
      }
      appendFileSync(paths.rollout, '"},"payload":{"model":"native-model"}}\n');
      own(); count(110); flush();
      restart(true); flush();
      // Nested notice metadata must not turn an otherwise unskippable model
      // row into a notice whose residual bytes can be discarded.
      expect(events().map(r => r.inputTokens)).toEqual([50]);
    });
  }, 30_000);

  it('does not let payload notice supersede the top-level record type', () => {
    withTopic(({ select, own, count, flush, restart, events }) => {
      select('b'); count(100);
      appendFileSync(paths.rollout, '{"payload":{"type":"notice","model":"native-model"},"type":"turn_context","text":"');
      const chunk = 'x'.repeat(1024 * 1024);
      while (statSync(paths.rollout).size < 2 * MAX_USAGE_TRANSCRIPT_BYTES + chunk.length) {
        appendFileSync(paths.rollout, chunk);
      }
      appendFileSync(paths.rollout, '"}\n');
      own(); count(110); flush();
      restart(true); flush();
      // A small payload object followed by top-level turn_context must not be
      // reclassified as event_msg notice merely because payload.type is notice.
      expect(events().map(r => r.inputTokens)).toEqual([50]);
    });
  }, 30_000);

  it.each(['same journal', 'backdated journal', 'active anchor'])('uses the latest reset frontier rather than the higher stale totals for a crash hint (%s)', scenario => {
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'thread-reset-frontier-hint-'));
    const ledgerDir = join(root, 'ledger');
    const rollout = join(root, 'rollout.jsonl');
    const ds = { session: { sessionId: 'topic', cliId: 'codex', cliSessionId: 'b' } } as any;
    const hash = (line: string) => createHash('sha256').update(line).digest('hex');
    const ownedSince = Date.parse('2026-01-01T12:00:00Z');
    try {
      paths.segments = [];
      paths.rollout = rollout;
      const beforeReset = nativeCountLine(400, 4, 0, 404, '2026-01-01T00:00:00Z');
      const afterReset = nativeCountLine(100, 1, 0, 101, '2026-01-01T01:00:00Z');
      const committed = nativeCountLine(110, 2, 0, 112, '2026-01-02T00:00:00Z');
      const current = nativeCountLine(118, 3, 0, 121, '2026-01-03T00:00:00Z');
      writeFileSync(rollout, beforeReset + '\n');
      const firstScanOffset = statSync(rollout).size;
      padRolloutTo(2 * MAX_USAGE_TRANSCRIPT_BYTES + 1024);
      const secondTokenOffset = statSync(rollout).size;
      appendFileSync(rollout, afterReset + '\n');
      const secondScanOffset = statSync(rollout).size;
      padRolloutTo(statSync(rollout).size + 40 * 1024 * 1024);
      appendFileSync(rollout, committed + '\n');
      padRolloutTo(statSync(rollout).size + 40 * 1024 * 1024);
      appendFileSync(rollout, current + '\n');
      const st = statSync(rollout);
      recordOwnershipForDaemonSession(ds, { ledgerDir, now: new Date(ownedSince) });
      const frontier = (recordId: string, total: number, output: number, tokenOffset: number, scanOffset: number, line: string, ts: string, generation?: number) => ({
        v: 2, kind: 'checkpoint', recoveryAnchor: true, ownedSince,
        inputTokenSemantics: 'uncached', recordId, ts, epoch: 1,
        ...(generation ? { recoveryGeneration: generation } : {}),
        sessionId: 'topic', cliId: 'codex', cliSessionId: 'b',
        nativeCheckpoint: hash(line), nativeOffset: tokenOffset,
        nativeDev: st.dev, nativeIno: st.ino,
        recoveryScanOffset: scanOffset, recoveryScanLineOffset: tokenOffset,
        recoveryScanCheckpoint: hash(line), recoveryScanDev: st.dev, recoveryScanIno: st.ino,
        recoveryTokenAt: Date.parse(ts), recoveryPreviousAt: Date.parse(ts), model: '',
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
        totalInputTokens: total, totalOutputTokens: output,
        totalCacheReadTokens: 0, totalCacheCreateTokens: 0,
      });
      const committedRecord = {
        v: 2, inputTokenSemantics: 'uncached', recordId: 'committed-delta', ts: '2026-01-02T00:00:00Z',
        epoch: 2, sessionId: 'topic', cliId: 'codex', cliSessionId: 'b',
        nativeCheckpoint: hash(committed), model: '',
        inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0,
        totalInputTokens: 110, totalOutputTokens: 2, totalCacheReadTokens: 0, totalCacheCreateTokens: 0,
      };
      const rows = [
        frontier('stale-high-frontier', 400, 4, 0, firstScanOffset, beforeReset, '2026-01-01T00:00:00Z',
          scenario !== 'same journal' ? 1 : undefined),
        frontier('latest-reset-frontier', 100, 1, secondTokenOffset, secondScanOffset, afterReset, '2026-01-01T01:00:00Z',
          scenario !== 'same journal' ? 2 : undefined),
        ...(scenario === 'active anchor' ? [] : [committedRecord]),
      ];
      if (scenario !== 'same journal') {
        appendFileSync(join(ledgerDir, 'usage-2026-02-02.jsonl'), JSON.stringify(rows[0]) + '\n');
        appendFileSync(join(ledgerDir, 'usage-2026-02-01.jsonl'), rows.slice(1).map(row => JSON.stringify(row)).join('\n') + '\n');
      } else {
        appendFileSync(join(ledgerDir, 'usage-2026-01-01.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      }
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      const first = reconcileUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:01:00Z') });
      if (scenario === 'active anchor' && first?.inputTokens === 10) {
        __resetUsageLedgerMemoryForTest();
        __resetSessionUsageCachesForTest();
        expect(reconcileUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:02:00Z') }))
          .toMatchObject({ cliSessionId: 'b', inputTokens: 8, outputTokens: 1 });
      } else {
        expect(first).toMatchObject({ cliSessionId: 'b', inputTokens: 8, outputTokens: 1 });
      }
      const records = readLedgerRecords(ledgerDir);
      expect(records.filter(r => !r.kind).sort((a, b) => a.ts.localeCompare(b.ts))
        .map(r => r.inputTokens)).toEqual([10, 8]);
      expect(new Set(records.map(r => r.recordId)).size).toBe(records.length);
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date('2026-01-03T00:02:00Z') })).toBeNull();
      expect(readLedgerRecords(ledgerDir)).toHaveLength(records.length);
    } finally {
      paths.segments = [];
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
