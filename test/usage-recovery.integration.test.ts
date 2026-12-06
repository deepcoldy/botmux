import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, appendFileSync, writeFileSync, readdirSync, readFileSync, rmSync, truncateSync, statSync, readSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:fs', () => {
  // Wrap readSync so a test can inject a one-shot EIO into the reader's
  // back-scan; every other fs function stays the real implementation.
  const original = require('node:fs') as typeof import('node:fs');
  return { ...original, readSync: vi.fn(original.readSync) };
});

const paths = vi.hoisted(() => ({ rollout: '', segments: [] as string[] }));
vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: () => ({ path: paths.rollout }),
  resolveSessionTranscriptPaths: () => paths.segments.length ? paths.segments : [paths.rollout],
  cachedTranscriptPathLookup: (_key: string, lookup: () => unknown) => lookup(),
  __resetTranscriptResolverCacheForTest: () => {},
  kimiEnvForBot: () => ({}),
}));
import { getSessionTokenUsage, MAX_USAGE_TRANSCRIPT_BYTES, CODEX_USAGE_TRANSCRIPT_TAIL_BYTES, __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { recordSessionUsage, recordUsageForDaemonSession, reconcileUsageForDaemonSession, __resetUsageLedgerMemoryForTest } from '../src/services/usage-ledger.js';

function readLedgerRecords(ledgerDir: string): any[] {
  if (!existsSync(ledgerDir)) return [];
  return readdirSync(ledgerDir).filter(name => name.endsWith('.jsonl'))
    .flatMap(name => readFileSync(join(ledgerDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
}

describe('native rollout to restored ledger', () => {
  it('withholds a model-less positive delta while model recovery is incomplete, then records the recovered model', () => {
    // P2-1 sequence: a one-shot EIO on the model back-scan makes the first
    // ledger read degrade to tail usage with an empty model. The ledger
    // boundary must NOT persist that model-less positive delta (later
    // checkpoint dedup would never correct it); the next fresh call retries
    // recovery and writes exactly one correctly-attributed record.
    __resetUsageLedgerMemoryForTest();
    __resetSessionUsageCachesForTest();
    const root = mkdtempSync(join(tmpdir(), 'recovery-eio-ledger-'));
    const fsReadSync = vi.mocked(readSync);
    const originalReadSync = fsReadSync.getMockImplementation() as unknown as (
      fd: number, buffer: Buffer, offset: number, length: number, position: number | null,
    ) => number;
    let eioRemaining = 1;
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
