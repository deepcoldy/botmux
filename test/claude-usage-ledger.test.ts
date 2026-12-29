import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __resetSessionUsageCachesForTest, readSessionTokenUsageFile } from '../src/core/cost-calculator.js';
import {
  __resetUsageLedgerMemoryForTest,
  anchorSessionUsage,
  recordSessionUsage,
  type UsageLedgerRecord,
} from '../src/services/usage-ledger.js';
import { queryUsageLedger } from '../src/services/usage-analytics.js';

const START = new Date('2026-06-10T00:00:00Z');
const BASE = {
  larkAppId: 'cli_app', sessionId: 'sess-1', cliId: 'claude-code', cliSessionId: 'cli-sess-1',
} as const;

function assistant(id: string, stopReason: string | null, input: number, output: number, cacheRead = 0): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      id, model: 'claude-sonnet-4', stop_reason: stopReason,
      usage: {
        input_tokens: input, output_tokens: output,
        cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0,
      },
    },
  });
}

function rows(dir: string): UsageLedgerRecord[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
    .flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
}

function seedLegacyPlaceholderBaseline(dir: string): void {
  const legacy = {
    v: 2, inputTokenSemantics: 'uncached', recordId: 'legacy-placeholder',
    ts: '2026-06-10T00:00:00.000Z', epoch: 0,
    larkAppId: BASE.larkAppId, sessionId: BASE.sessionId, cliId: BASE.cliId, cliSessionId: BASE.cliSessionId,
    model: 'claude-sonnet-4', inputTokens: 498_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
    totalInputTokens: 498_000, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheCreateTokens: 0,
  };
  writeFileSync(join(dir, 'usage-2026-06-10.jsonl'), JSON.stringify(legacy) + '\n');
}

let root: string;
let ledgerDir: string;
let transcript: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claude-usage-ledger-'));
  ledgerDir = join(root, 'ledger');
  transcript = join(root, 'session.jsonl');
  __resetSessionUsageCachesForTest();
  __resetUsageLedgerMemoryForTest();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  __resetSessionUsageCachesForTest();
  __resetUsageLedgerMemoryForTest();
});

describe('Claude provisional usage and durable ledger baselines', () => {
  it('withholds placeholder snapshots from usage records and anchors, then records the settlement once', () => {
    writeFileSync(transcript, assistant('m', null, 498_000, 0) + '\n');
    const placeholder = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: placeholder, ledgerDir, now: START })).toBeNull();
    anchorSessionUsage({ ...BASE, usage: placeholder, ledgerDir, now: START });

    appendFileSync(transcript, assistant('m', 'end_turn', 2_355, 12_000, 659_332) + '\n');
    const settlement = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    const record = recordSessionUsage({ ...BASE, usage: settlement, ledgerDir, now: new Date('2026-06-10T00:01:00Z') });
    expect(record).toMatchObject({
      inputTokens: 2_355, outputTokens: 12_000, cacheReadTokens: 659_332, cacheCreateTokens: 0,
      totalInputTokens: 2_355, totalOutputTokens: 12_000, totalCacheReadTokens: 659_332,
    });
    expect(record?.kind).toBeUndefined();
    expect(rows(ledgerDir)).toHaveLength(1);
  });

  it('migrates a legacy placeholder baseline without swallowing settlement or new-turn growth, and replays the marker', () => {
    mkdirSync(ledgerDir, { recursive: true });
    seedLegacyPlaceholderBaseline(ledgerDir);
    writeFileSync(transcript, [
      assistant('m', null, 498_000, 0),
      assistant('m', 'end_turn', 2_355, 12_000, 659_332),
      assistant('y', 'end_turn', 100, 50, 20),
      // This id was not present at the legacy baseline. It must be billed at
      // its final 5/6/70 values, not at its new placeholder's 1000 input.
      assistant('w', null, 1_000, 0),
      assistant('w', 'end_turn', 5, 6, 70),
    ].join('\n') + '\n');
    const current = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    const migrated = recordSessionUsage({ ...BASE, usage: current, ledgerDir, now: new Date('2026-06-10T00:01:00Z') });
    expect(migrated).toMatchObject({
      // The immutable old input record is retained. Settlement input must not be
      // billed again; new ids contribute only their final 100 + 5 input.
      inputTokens: 105, outputTokens: 12_056, cacheReadTokens: 659_422, cacheCreateTokens: 0,
      totalInputTokens: 2_460, totalOutputTokens: 12_056, totalCacheReadTokens: 659_422,
    });
    expect(migrated?.kind).toBeUndefined();
    expect(rows(ledgerDir)).toHaveLength(2);

    // A lost state file must rebuild the migrated, versioned baseline from the
    // ordinary usage row itself; replaying the same snapshot cannot migrate twice.
    __resetUsageLedgerMemoryForTest();
    rmSync(join(ledgerDir, 'state-cli_app.json'));
    expect(recordSessionUsage({ ...BASE, usage: current, ledgerDir, now: new Date('2026-06-10T00:02:00Z') })).toBeNull();
    expect(rows(ledgerDir)).toHaveLength(2);

    appendFileSync(transcript, assistant('z', 'end_turn', 10, 5, 7) + '\n');
    const next = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: next, ledgerDir, now: new Date('2026-06-10T00:03:00Z') }))
      .toMatchObject({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 });
  });

  it('feeds legacy migration deltas to analytics as ordinary usage without counting cumulative totals again', async () => {
    mkdirSync(ledgerDir, { recursive: true });
    seedLegacyPlaceholderBaseline(ledgerDir);
    writeFileSync(transcript, [
      assistant('m', null, 498_000, 0),
      assistant('m', 'end_turn', 2_355, 12_000, 659_332),
      assistant('y', 'end_turn', 100, 50, 20),
      // This id was not present at the legacy baseline. It must be billed at
      // its final 5/6/70 values, not at its new placeholder's 1000 input.
      assistant('w', null, 1_000, 0),
      assistant('w', 'end_turn', 5, 6, 70),
    ].join('\n') + '\n');
    const current = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    recordSessionUsage({ ...BASE, usage: current, ledgerDir, now: new Date('2026-06-10T00:01:00Z') });

    const report = await queryUsageLedger({
      from: '2026-06-10T00:00:00.000Z', to: '2026-06-11T00:00:00.000Z', timeZone: 'UTC',
    }, { ledgerDir, now: new Date('2026-06-11T00:00:00Z') });
    expect(report.summary).toMatchObject({
      inputTokens: 498_105, outputTokens: 12_056, cacheReadTokens: 659_422, cacheCreateTokens: 0,
      totalTokens: 1_169_583, records: 2,
    });
    expect(report.coverage.invalidRecords).toBe(0);
  });

  it('keeps true transcript shrink on reset semantics after the new baseline contract is established', () => {
    writeFileSync(transcript, [
      assistant('old', null, 100, 0),
      assistant('old', 'end_turn', 2, 3, 50),
    ].join('\n') + '\n');
    const before = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: before, ledgerDir, now: START })).toMatchObject({ inputTokens: 2, outputTokens: 3 });

    const cleared = join(root, 'cleared.jsonl');
    writeFileSync(cleared, [
      assistant('new', null, 80, 0),
      assistant('new', 'end_turn', 1, 2, 40),
    ].join('\n') + '\n');
    const after = readSessionTokenUsageFile(cleared, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: after, ledgerDir, now: new Date('2026-06-10T00:01:00Z') })).toBeNull();
    expect(rows(ledgerDir).at(-1)).toMatchObject({
      kind: 'reset', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      totalInputTokens: 1, totalOutputTokens: 2, totalCacheReadTokens: 40,
    });
  });

  it('advances epoch for a positive migration before ledger-only replay with new growth', () => {
    mkdirSync(ledgerDir, { recursive: true });
    seedLegacyPlaceholderBaseline(ledgerDir);
    writeFileSync(transcript, [
      assistant('m', null, 498_000, 0),
      assistant('m', 'end_turn', 2_355, 100),
    ].join('\n') + '\n');
    const settlement = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    const first = recordSessionUsage({ ...BASE, usage: settlement, ledgerDir, now: new Date('2026-06-10T00:01:00Z') });
    expect(first).toMatchObject({ epoch: 1, inputTokens: 0, outputTokens: 100 });

    __resetUsageLedgerMemoryForTest();
    rmSync(join(ledgerDir, 'state-cli_app.json'));
    appendFileSync(transcript, assistant('y', 'end_turn', 10, 50) + '\n');
    const next = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: next, ledgerDir, now: new Date('2026-06-10T00:02:00Z') }))
      .toMatchObject({ epoch: 1, inputTokens: 10, outputTokens: 50 });
    const all = rows(ledgerDir);
    expect(all).toHaveLength(3);
    expect(all.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(150);
  });

  it('records later final turns while an aborted provisional id never settles', () => {
    writeFileSync(transcript, assistant('old', 'end_turn', 10, 20, 30) + '\n');
    const old = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: old, ledgerDir, now: START })).toMatchObject({ inputTokens: 10, outputTokens: 20 });

    appendFileSync(transcript, assistant('aborted', null, 1_000, 0) + '\n');
    const provisional = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: provisional, ledgerDir, now: new Date('2026-06-10T00:01:00Z') })).toBeNull();

    appendFileSync(transcript, assistant('next', 'end_turn', 5, 6, 7) + '\n');
    const next = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: next, ledgerDir, now: new Date('2026-06-10T00:02:00Z') }))
      .toMatchObject({ inputTokens: 5, outputTokens: 6, cacheReadTokens: 7 });
    expect(rows(ledgerDir)).toHaveLength(2);
  });

  it('anchors stable pre-spawn history while withholding only the provisional group', () => {
    writeFileSync(transcript, [
      assistant('history', 'end_turn', 10, 20, 30),
      assistant('m', null, 1_000, 0),
    ].join('\n') + '\n');
    const provisional = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    anchorSessionUsage({ ...BASE, usage: provisional, ledgerDir, now: START });

    appendFileSync(transcript, assistant('m', 'end_turn', 2, 3, 400) + '\n');
    const settled = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: settled, ledgerDir, now: new Date('2026-06-10T00:01:00Z') }))
      .toMatchObject({ inputTokens: 2, outputTokens: 3, cacheReadTokens: 400 });
    expect(rows(ledgerDir)).toHaveLength(1);
  });

  it('persists a zero-delta legacy correction as a replayable contract checkpoint', () => {
    mkdirSync(ledgerDir, { recursive: true });
    seedLegacyPlaceholderBaseline(ledgerDir);
    writeFileSync(transcript, [
      assistant('m', null, 498_000, 0),
      assistant('m', 'end_turn', 2_355, 0),
    ].join('\n') + '\n');
    const current = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: current, ledgerDir, now: new Date('2026-06-10T00:01:00Z') })).toBeNull();
    expect(rows(ledgerDir).at(-1)).toMatchObject({
      kind: 'checkpoint', claudeMessageGroups: 1, inputTokens: 0, outputTokens: 0, totalInputTokens: 2_355,
    });

    __resetUsageLedgerMemoryForTest();
    rmSync(join(ledgerDir, 'state-cli_app.json'));
    expect(recordSessionUsage({ ...BASE, usage: current, ledgerDir, now: new Date('2026-06-10T00:02:00Z') })).toBeNull();
    expect(rows(ledgerDir)).toHaveLength(2);
  });

  it('does not migrate across native session ids even when legacy totals match a prefix', () => {
    mkdirSync(ledgerDir, { recursive: true });
    seedLegacyPlaceholderBaseline(ledgerDir);
    writeFileSync(transcript, [
      assistant('m', null, 498_000, 0),
      assistant('m', 'end_turn', 2_355, 12_000, 659_332),
    ].join('\n') + '\n');
    const current = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({
      ...BASE, cliSessionId: 'different-native-session', usage: current, ledgerDir,
      now: new Date('2026-06-10T00:01:00Z'),
    })).toBeNull();
    expect(rows(ledgerDir).at(-1)).toMatchObject({ kind: 'reset', inputTokens: 0, outputTokens: 0 });
  });

  it('falls back to reset when the old baseline has no exact prefix in the current transcript', () => {
    mkdirSync(ledgerDir, { recursive: true });
    seedLegacyPlaceholderBaseline(ledgerDir);
    writeFileSync(transcript, [
      assistant('new', null, 100, 0),
      assistant('new', 'end_turn', 2, 3, 50),
    ].join('\n') + '\n');
    const current = readSessionTokenUsageFile(transcript, 'claude', { fresh: true })!;
    expect(recordSessionUsage({ ...BASE, usage: current, ledgerDir, now: new Date('2026-06-10T00:01:00Z') })).toBeNull();
    expect(rows(ledgerDir).at(-1)).toMatchObject({ kind: 'reset', totalInputTokens: 2, totalOutputTokens: 3 });
  });
});
