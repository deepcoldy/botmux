import { mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUsageAnalytics, queryUsageLedger, validateUsageQuery } from '../src/services/usage-analytics.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-usage-test-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const query = { from: '2026-11-09T16:00:00.000Z', to: '2026-11-11T16:00:00.000Z', timeZone: 'Asia/Shanghai' };
function record(overrides: Record<string, unknown> = {}) {
  return { v: 2, inputTokenSemantics: 'uncached', recordId: 'r1', ts: '2026-11-10T15:59:59Z',
    larkAppId: 'bot-a', model: 'model-a', sessionId: 'session-a', title: 'Session A',
    inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreateTokens: 40,
    totalInputTokens: 1000000, totalOutputTokens: 2000000, ...overrides };
}
function ledger(day: string, records: unknown[]) { writeFileSync(join(dir, `usage-${day}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n'); }

describe('usage ledger analytics', () => {
  it('sums deltas once, keeps all four buckets and preserves separate bot partitions', async () => {
    const rows = [record(), record(), record({ larkAppId: 'bot-b', title: 'Other bot' }),
      record({ kind: 'ownership' }),
      record({ kind: 'reset', recordId: 'reset-1', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, epoch: 1 }),
      record({ recordId: 'r2', costCny: 0, inputTokens: 5 })];
    ledger('2026-11-10', rows);
    const before = readFileSync(join(dir, 'usage-2026-11-10.jsonl'), 'utf8');
    const result = await queryUsageLedger(query, { ledgerDir: dir });
    expect(result.summary).toEqual({ inputTokens: 25, outputTokens: 60, cacheReadTokens: 90,
      cacheCreateTokens: 120, totalTokens: 295, records: 3, costCny: 0, pricedRecords: 1 });
    expect(result.coverage.duplicateRecords).toBe(1);
    // Ownership/reset markers are expected bookkeeping, not usage or invalid rows.
    expect(result.coverage.invalidRecords).toBe(0);
    expect(result.sessions).toHaveLength(2);
    expect(result.bots.map(r => [r.id, r.totalTokens])).toEqual([['bot-a', 195], ['bot-b', 100]]);
    expect(readFileSync(join(dir, 'usage-2026-11-10.jsonl'), 'utf8')).toBe(before);
  });

  it('migrates legacy cache-inclusive inputs without double counting cache tokens', async () => {
    ledger('2026-11-10', [record({ v: 1, inputTokenSemantics: undefined, cliId: 'traex', inputTokens: 100 }),
      record({ v: 1, inputTokenSemantics: undefined, cliId: 'claude', recordId: 'r2', inputTokens: 100 })]);
    const result = await queryUsageLedger(query, { ledgerDir: dir });
    expect(result.summary.inputTokens).toBe(130);
    expect(result.summary.totalTokens).toBe(310);
    expect(result.summary.costCny).toBeNull();
  });

  it('uses [from,to), fills local days and keeps filter choices independent of applied filters', async () => {
    ledger('2026-11-09', [record({ ts: query.from, recordId: 'start' })]);
    ledger('2026-11-10', [record({ ts: '2026-11-10T16:00:00Z', recordId: 'next-day' }),
      record({ recordId: 'other', larkAppId: 'bot-b', model: 'model-b' })]);
    ledger('2026-11-11', [record({ ts: query.to, recordId: 'end' })]);
    const result = await queryUsageLedger({ ...query, bot: 'bot-a', model: 'model-a' }, { ledgerDir: dir });
    expect(result.summary.records).toBe(2);
    expect(result.trend.map(r => [r.id, r.totalTokens])).toEqual([['2026-11-10', 100], ['2026-11-11', 100]]);
    expect(result.options).toEqual({ bots: ['bot-a', 'bot-b'], clis: [], providers: [], models: ['model-a', 'model-b'], callers: [] });
    expect(result.coverage.firstRecordAt).toBe(query.from);
    expect(result.coverage.lastRecordAt).toBe('2026-11-10T16:00:00.000Z');
  });

  it('labels malformed, future-schema and inconsistent records without treating them as valid zeros', async () => {
    ledger('2026-11-10', [record(), record({ v: 3, recordId: 'future' }), record({ recordId: 'negative', outputTokens: -1 }),
      record({ recordId: 'fraction', inputTokens: 1.5 }), record({ v: 1, inputTokenSemantics: 'includes_cache', inputTokens: 1 }),
      record({ recordId: 'v2-cache-inclusive', inputTokenSemantics: 'includes_cache', inputTokens: 100 })]);
    const path = join(dir, 'usage-2026-11-10.jsonl'); writeFileSync(path, readFileSync(path, 'utf8') + '{"partial":');
    const result = await queryUsageLedger(query, { ledgerDir: dir });
    expect(result.summary.records).toBe(1);
    expect(result.coverage.invalidRecords).toBe(6);
  });

  it('keeps a 25-hour daylight-saving day in one local trend bucket', async () => {
    ledger('2026-11-01', [record({ ts: '2026-11-01T04:00:00Z', recordId: 'start' })]);
    ledger('2026-11-02', [record({ ts: '2026-11-02T04:59:59Z', recordId: 'last' }), record({ ts: '2026-11-02T05:00:00Z', recordId: 'outside' })]);
    const result = await queryUsageLedger({ from: '2026-11-01T04:00:00Z', to: '2026-11-02T05:00:00Z', timeZone: 'America/New_York' }, { ledgerDir: dir });
    expect(result.summary.records).toBe(2);
    expect(result.trend.map(r => [r.id, r.totalTokens])).toEqual([['2026-11-01', 200]]);
  });

  it('distinguishes a missing ledger from a readable ledger with no matching consumption', async () => {
    const missing = await queryUsageLedger(query, { ledgerDir: join(dir, 'missing') });
    expect(missing.coverage.ledgerMissing).toBe(true);
    const empty = await queryUsageLedger(query, { ledgerDir: dir });
    expect(empty.coverage.ledgerMissing).toBe(false);
    expect(empty.trend).toHaveLength(2);
    expect(empty.summary.costCny).toBeNull();
  });

  it('rejects unreadable and oversized sources instead of returning partial totals', async () => {
    mkdirSync(join(dir, 'usage-2026-11-10.jsonl'));
    await expect(queryUsageLedger(query, { ledgerDir: dir })).rejects.toMatchObject({ status: 503 });
    rmSync(join(dir, 'usage-2026-11-10.jsonl'), { recursive: true });
    writeFileSync(join(dir, 'usage-2026-11-10.jsonl'), '');
    truncateSync(join(dir, 'usage-2026-11-10.jsonl'), 64 * 1024 * 1024 + 1);
    await expect(queryUsageLedger(query, { ledgerDir: dir })).rejects.toMatchObject({ code: 'usage_ledger_too_large' });
  });

  it('reuses an identical query for five seconds without caching failures', async () => {
    let now = Date.parse('2026-11-13T00:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const usage = createUsageAnalytics(dir);
      ledger('2026-11-10', [record()]);
      expect((await usage(query)).summary.records).toBe(1);
      ledger('2026-11-10', [record(), record({ recordId: 'r2' })]);
      expect((await usage(query)).summary.records).toBe(1);
      expect((await usage({ ...query, bot: 'bot-a' })).summary.records).toBe(2);
      now += 5001;
      expect((await usage(query)).summary.records).toBe(2);

      const path = join(dir, 'usage-2026-11-10.jsonl');
      rmSync(path); mkdirSync(path); now += 5001;
      await expect(usage(query)).rejects.toMatchObject({ status: 503 });
      rmSync(path, { recursive: true }); ledger('2026-11-10', [record()]);
      expect((await usage(query)).summary.records).toBe(1);
    } finally { clock.mockRestore(); }
  });

  it('rejects ambiguous dates, impossible dates, reversed ranges and invalid zones', () => {
    for (const from of ['2026-11-10', '2026-02-30T00:00:00Z', query.to]) {
      expect(() => validateUsageQuery({ ...query, from })).toThrow();
    }
    expect(() => validateUsageQuery({ ...query, from: '2020-01-01T00:00:00Z' })).toThrow('usage_range_too_large');
    expect(() => validateUsageQuery({ ...query, timeZone: 'Mars/Phobos' })).toThrow('usage_invalid_timezone');
  });

  it('computes minute peaks, rates, quantiles and priced-token costs from one deduplicated cohort', async () => {
    const rows = [
      record({ recordId: 'b', ts: '2026-11-10T00:01:01Z', larkAppId: 'bot-b', model: 'model-b', sessionId: 'session-b', inputTokens: 30, outputTokens: 70, cacheReadTokens: 20, cacheCreateTokens: 30, costCny: .3 }),
      record({ recordId: 'a1', ts: '2026-11-10T00:00:05Z', inputTokens: 10, outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 10, costCny: .5 }),
      record({ recordId: 'a2', ts: '2026-11-10T00:00:45Z', inputTokens: 20, outputTokens: 30, cacheReadTokens: 30, cacheCreateTokens: 20 }),
    ];
    ledger('2026-11-10', [...rows, rows[1], record({ kind: 'ownership' })]);
    const range = { from: '2026-11-10T00:00:00Z', to: '2026-11-10T00:02:00Z', timeZone: 'Asia/Shanghai' };
    const result = await queryUsageLedger(range, { ledgerDir: dir, now: new Date('2026-11-10T01:00:00Z') });
    const m = result.metrics;
    expect(m).toMatchObject({ elapsedMinutes: 2, activeMinutes: 2, averageTpm: 150, averageOutputTpm: 60,
      activeMinuteAverageTpm: 150, peakMinuteTpm: 150, peakMinuteAt: '2026-11-10T00:00:00.000Z',
      tokensPerRecordMean: 100, tokensPerRecordP50: 100, tokensPerRecordP95: 150, tokensPerRecordMax: 150, tokensPerSessionMean: 150 });
    expect(m.cacheReadShare).toBeCloseTo(1 / 3); expect(m.outputInputRatio).toBeCloseTo(2 / 3);
    expect(m.pricedTokenShare).toBeCloseTo(2 / 3); expect(m.costPerMillionTokens).toBeCloseTo(4000);
    expect(result.bots.map(b => b.averageTpm)).toEqual([75, 75]);
    // 分组行的缓存读取占比以该组全部输入（含缓存读写）为分母，与全局指标同口径。
    expect(result.bots[0]!.cacheReadShare).toBeCloseTo(.4);
    expect(result.bots[1]!.cacheReadShare).toBeCloseTo(.25);
    expect(result.models[0]!.cacheReadShare).toBeCloseTo(.4);
    expect(result.models[1]!.cacheReadShare).toBeCloseTo(.25);
    const filtered = await queryUsageLedger({ ...range, bot: 'bot-a' }, { ledgerDir: dir, now: new Date('2026-11-10T01:00:00Z') });
    expect(filtered.metrics).toMatchObject({ averageTpm: 75, activeMinutes: 1, activeMinuteAverageTpm: 150,
      tokensPerRecordMean: 75, tokensPerRecordP50: 75, tokensPerRecordP95: 100, tokensPerSessionMean: 150 });
    expect(filtered.metrics.cacheReadShare).toBeCloseTo(.4);
    expect(filtered.metrics.costPerMillionTokens).toBeCloseTo(10000);
    // 定价覆盖按 Token 加权：已定价 50 / 共 150 Token；按记录数会得到 1/2。
    expect(filtered.metrics.pricedTokenShare).toBeCloseTo(1 / 3);
  });

  it('uses elapsed time today, includes the snapshot instant, and excludes future-dated records', async () => {
    ledger('2026-11-10', [record({ recordId: 'early', ts: '2026-11-10T11:59:00Z' }),
      record({ recordId: 'snapshot', ts: '2026-11-10T12:00:00Z' }), record({ recordId: 'future', ts: '2026-11-10T13:00:00Z' })]);
    const result = await queryUsageLedger({ from: '2026-11-10T00:00:00Z', to: '2026-11-11T00:00:00Z', timeZone: 'UTC' }, { ledgerDir: dir, now: new Date('2026-11-10T12:00:00Z') });
    expect(result.summary.records).toBe(2); expect(result.coverage.futureRecords).toBe(1);
    expect(result.metrics.elapsedMinutes).toBe(720); expect(result.metrics.averageTpm).toBeCloseTo(200 / 720);
    expect(result.metrics.activeMinuteAverageTpm).toBe(100); expect(result.metrics.rateWindowEnd).toBe('2026-11-10T12:00:00.000Z');
    // 分组行与总览同口径：今天只按已过的 720 分钟摊，而不是整天 1440 分钟。
    expect(result.bots[0]!.averageTpm).toBeCloseTo(200 / 720); expect(result.models[0]!.averageTpm).toBeCloseTo(200 / 720);
    const future = await queryUsageLedger({ from: '2026-11-11T00:00:00Z', to: '2026-11-12T00:00:00Z', timeZone: 'UTC' }, { ledgerDir: dir, now: new Date('2026-11-10T12:00:00Z') });
    expect(future.metrics.elapsedMinutes).toBe(0); expect(future.metrics.averageTpm).toBeNull();
  });

  it('treats the repeated DST hour as distinct UTC minutes and averages a 25-hour day', async () => {
    ledger('2026-11-01', [record({ ts: '2026-11-01T05:30:00Z', recordId: 'first-hour' }), record({ ts: '2026-11-01T06:30:00Z', recordId: 'repeated-hour' })]);
    const result = await queryUsageLedger({ from: '2026-11-01T04:00:00Z', to: '2026-11-02T05:00:00Z', timeZone: 'America/New_York' }, { ledgerDir: dir });
    expect(result.metrics.elapsedMinutes).toBe(1500); expect(result.metrics.activeMinutes).toBe(2);
    expect(result.metrics.peakMinuteTpm).toBe(100); expect(result.metrics.averageTpm).toBeCloseTo(200 / 1500);
  });

  it('uses the nearest-rank P95 and the arithmetic median, while keeping zero denominators unknown', async () => {
    ledger('2026-11-10', Array.from({ length: 20 }, (_, i) => record({ recordId: String(i), ts: '2026-11-10T00:00:00Z', inputTokens: (i + 1) * 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 })));
    const result = await queryUsageLedger(query, { ledgerDir: dir });
    expect(result.metrics.tokensPerRecordP50).toBe(1050); expect(result.metrics.tokensPerRecordP95).toBe(1900); expect(result.metrics.tokensPerRecordMax).toBe(2000);
    expect(result.metrics.costPerMillionTokens).toBeNull(); expect(result.metrics.pricedTokenShare).toBe(0);
    ledger('2026-11-10', [record({ ts: '2026-11-10T00:00:00Z', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costCny: 0 })]);
    const zero = await queryUsageLedger(query, { ledgerDir: dir });
    expect(zero.metrics.tokensPerRecordP50).toBe(0); expect(zero.metrics.activeMinutes).toBe(0); expect(zero.metrics.activeMinuteAverageTpm).toBeNull();
    expect(zero.metrics.cacheReadShare).toBeNull(); expect(zero.metrics.outputInputRatio).toBeNull(); expect(zero.metrics.costPerMillionTokens).toBeNull();
    const missing = await queryUsageLedger(query, { ledgerDir: dir + '/missing' });
    expect(missing.metrics.averageTpm).toBeNull(); expect(missing.metrics.elapsedMinutes).toBeNull();
  });

  it('keeps an overflowing derived unit price unknown instead of returning Infinity', async () => {
    ledger('2026-11-10', [record({ inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costCny: 1e308 })]);
    const result = await queryUsageLedger(query, { ledgerDir: dir });
    expect(result.metrics.costPerMillionTokens).toBeNull();
  });

  it('groups and filters by cliId, provider, and bot × cli × provider while keeping options independent', async () => {
    ledger('2026-11-10', [
      record({ recordId: 'r-codex-plan', larkAppId: 'bot-a', cliId: 'codex', provider: 'agent-plan', model: 'gpt-6.2-sol', inputTokens: 40, outputTokens: 60, cacheReadTokens: 0, cacheCreateTokens: 0, costCny: 1.5 }),
      record({ recordId: 'r-codex-ark', larkAppId: 'bot-a', cliId: 'codex', provider: 'ark-official', model: 'ep-1', inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0, costCny: 2.0 }),
      record({ recordId: 'r-agy-mesh', larkAppId: 'bot-b', cliId: 'antigravity', provider: 'custom-gateway', model: 'gemini-4', inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Legacy record without cliId or provider remains valid under unattributed buckets.
      record({ recordId: 'r-legacy', larkAppId: 'bot-c', model: 'legacy-m', inputTokens: 10, outputTokens: 15, cacheReadTokens: 0, cacheCreateTokens: 0 }),
    ]);
    const all = await queryUsageLedger(query, { ledgerDir: dir });
    expect(all.coverage.invalidRecords).toBe(0);
    expect(all.options).toEqual({
      bots: ['bot-a', 'bot-b', 'bot-c'],
      clis: ['antigravity', 'codex'],
      providers: ['agent-plan', 'ark-official', 'custom-gateway'],
      models: ['ep-1', 'gemini-4', 'gpt-6.2-sol', 'legacy-m'],
      callers: [],
    });
    expect(all.clis.map(r => [r.id, r.totalTokens])).toEqual([['antigravity', 300], ['codex', 300], ['', 25]]);
    expect(all.providers.map(r => [r.id, r.totalTokens])).toEqual([['custom-gateway', 300], ['ark-official', 200], ['agent-plan', 100], ['', 25]]);
    expect(all.botProviders.map(r => [r.bot, r.cliId, r.provider, r.totalTokens])).toEqual([
      ['bot-b', 'antigravity', 'custom-gateway', 300],
      ['bot-a', 'codex', 'ark-official', 200],
      ['bot-a', 'codex', 'agent-plan', 100],
      ['bot-c', '', '', 25],
    ]);

    const byProvider = await queryUsageLedger({ ...query, provider: 'ark-official' }, { ledgerDir: dir });
    expect(byProvider.summary.totalTokens).toBe(200);
    expect(byProvider.summary.records).toBe(1);
    expect(byProvider.providers.map(r => r.id)).toEqual(['ark-official']);
    expect(byProvider.options.providers).toEqual(['agent-plan', 'ark-official', 'custom-gateway']);

    const byCli = await queryUsageLedger({ ...query, cliId: 'codex' }, { ledgerDir: dir });
    expect(byCli.summary.totalTokens).toBe(300);
    expect(byCli.providers.map(r => [r.id, r.totalTokens])).toEqual([['ark-official', 200], ['agent-plan', 100]]);
  });

  it('handles multi-model turns across same and different providers without inflating records or diluting cost', async () => {
    ledger('2026-11-10', [
      // One turn with two models on the same provider (one priced, one unpriced) and one model on another provider.
      record({
        recordId: 'r-mixed',
        larkAppId: 'bot-a',
        cliId: 'codex',
        model: '',
        inputTokens: 60,
        outputTokens: 30,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        models: [
          { model: 'ep-1', provider: 'ark-official', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, costCny: 0.5 },
          { model: 'ep-2', provider: 'ark-official', inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheCreateTokens: 0 },
          { model: 'gpt-6.2-sol', provider: 'agent-plan', inputTokens: 30, outputTokens: 15, cacheReadTokens: 0, cacheCreateTokens: 0, costCny: 1.2 },
        ],
      }),
    ]);

    const all = await queryUsageLedger(query, { ledgerDir: dir });
    const ark = all.providers.find(p => p.id === 'ark-official')!;
    const plan = all.providers.find(p => p.id === 'agent-plan')!;
    expect(ark.totalTokens).toBe(45);
    expect(ark.records).toBe(1);
    // ep-2 is unpriced -> combined ark-official slice stays fail-closed (null cost) instead of diluting unit cost.
    expect(ark.costCny).toBeNull();
    expect(plan.totalTokens).toBe(45);
    expect(plan.records).toBe(1);
    expect(plan.costCny).toBeCloseTo(1.2);

    const onlyArk = await queryUsageLedger({ ...query, provider: 'ark-official' }, { ledgerDir: dir });
    expect(onlyArk.summary.totalTokens).toBe(45);
    expect(onlyArk.summary.records).toBe(1);
    expect(onlyArk.summary.costCny).toBeNull();
    expect(onlyArk.models.map(m => [m.id, m.totalTokens])).toEqual([['ep-2', 30], ['ep-1', 15]]);

    const onlyPlan = await queryUsageLedger({ ...query, provider: 'agent-plan' }, { ledgerDir: dir });
    expect(onlyPlan.summary.totalTokens).toBe(45);
    expect(onlyPlan.summary.records).toBe(1);
    expect(onlyPlan.summary.costCny).toBeCloseTo(1.2);
  });

  it('rejects malformed or control-character cliId/provider fields as invalid records', async () => {
    ledger('2026-11-10', [
      record({ recordId: 'ok', provider: 'ark-official' }),
      record({ recordId: 'bad-provider-type', provider: 123 }),
      record({ recordId: 'bad-cli-type', cliId: { name: 'codex' } }),
      record({ recordId: 'long-provider', provider: 'p'.repeat(257) }),
      record({ recordId: 'ctrl-provider', provider: 'ark\n\x1b[31mred' }),
      record({
        recordId: 'bad-part-provider',
        inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreateTokens: 40,
        models: [{ model: 'm1', provider: 42, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreateTokens: 40 }],
      }),
    ]);
    const result = await queryUsageLedger(query, { ledgerDir: dir });
    expect(result.summary.records).toBe(1);
    expect(result.coverage.invalidRecords).toBe(5);
  });

  it('keeps costCny consistent between unfiltered and sole-provider filtered views', async () => {
    ledger('2026-11-10', [
      record({
        recordId: 'r-top-cost-only',
        larkAppId: 'bot-a',
        cliId: 'codex',
        provider: 'ark-official',
        model: 'ep-1',
        inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0,
        costCny: 1.5,
        models: [{ model: 'ep-1', provider: 'ark-official', inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 }],
      }),
    ]);
    const unfiltered = await queryUsageLedger(query, { ledgerDir: dir });
    const filtered = await queryUsageLedger({ ...query, provider: 'ark-official' }, { ledgerDir: dir });
    expect(unfiltered.providers[0]!.costCny).toBeCloseTo(1.5);
    expect(filtered.summary.costCny).toBeCloseTo(1.5);
    expect(filtered.providers[0]!.costCny).toBeCloseTo(1.5);
  });

  it('aggregates multiple read-only ledger directories, preserves newest session title across dirs, deduplicates symlinks/records, and fails closed on unreadable dirs', async () => {
    const slot1 = join(dir, 'slot1');
    const slot2 = join(dir, 'slot2');
    const slot2Link = join(dir, 'slot2-link');
    const missing = join(dir, 'not-created-yet');
    mkdirSync(slot1);
    mkdirSync(slot2);
    symlinkSync(slot2, slot2Link);

    writeFileSync(
      join(slot1, 'usage-2026-11-11.jsonl'),
      [
        record({ recordId: 's1-newer', ts: '2026-11-11T01:00:00Z', larkAppId: 'bot-a', sessionId: 'sess-shared', title: 'Newer Title', cliId: 'codex', provider: 'agent-plan' }),
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
    );
    writeFileSync(
      join(slot1, 'usage-2026-11-10.jsonl'),
      [
        record({ recordId: 'shared', larkAppId: 'bot-a', sessionId: 'sess-shared', title: 'Mid Title', cliId: 'codex', provider: 'agent-plan' }),
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
    );
    writeFileSync(
      join(slot2, 'usage-2026-11-10.jsonl'),
      [
        record({ recordId: 's2-older', ts: '2026-11-10T01:00:00Z', larkAppId: 'bot-a', sessionId: 'sess-shared', title: 'Older Title', cliId: 'codex', provider: 'agent-plan' }),
        record({ recordId: 's2-r1', larkAppId: 'bot-b', cliId: 'antigravity', provider: 'custom-gateway' }),
        // Duplicate of slot1 record across dirs must be collapsed.
        record({ recordId: 'shared', larkAppId: 'bot-a', sessionId: 'sess-shared', title: 'Mid Title', cliId: 'codex', provider: 'agent-plan' }),
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
    );

    const merged = await queryUsageLedger(query, { ledgerDirs: [slot1, slot2, slot2Link, missing] });
    expect(merged.coverage.ledgerMissing).toBe(false);
    // slot2Link resolves to slot2, so only 3 files are read (not 4).
    expect(merged.coverage.filesRead).toBe(3);
    expect(merged.coverage.duplicateRecords).toBe(1);
    expect(merged.summary.records).toBe(4);
    expect(merged.summary.totalTokens).toBe(400);
    expect(merged.sessions.find(s => s.id === 'sess-shared')?.title).toBe('Newer Title');
    expect(merged.botProviders.map(r => [r.bot, r.cliId, r.provider, r.totalTokens])).toEqual([
      ['bot-a', 'codex', 'agent-plan', 300],
      ['bot-b', 'antigravity', 'custom-gateway', 100],
    ]);

    const allMissing = await queryUsageLedger(query, { ledgerDirs: [missing, join(dir, 'missing-2')] });
    expect(allMissing.coverage.ledgerMissing).toBe(true);

    const brokenFile = join(dir, 'not-a-dir');
    writeFileSync(brokenFile, 'oops');
    await expect(queryUsageLedger(query, { ledgerDirs: [slot1, brokenFile] }))
      .rejects.toMatchObject({ code: 'usage_ledger_unavailable', status: 503 });
  });

  it('computes session primaryModel with deterministic tie-breaking and omits it when unattributed', async () => {
    ledger('2026-11-10', [
      // Multi-model session: model-b consumes more total tokens than model-a across fewer records.
      record({ recordId: 'mm-1', sessionId: 'sess-multi', model: 'model-a', inputTokens: 60, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'mm-2', sessionId: 'sess-multi', model: 'model-a', inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'mm-3', sessionId: 'sess-multi', model: 'model-b', inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Tie on tokens (100 vs 100): higher record count wins regardless of arrival order (z-model: 2 records > a-model: 1 record).
      record({ recordId: 'tr-1', sessionId: 'sess-tie-records', model: 'a-model', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'tr-2', sessionId: 'sess-tie-records', model: 'z-model', inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'tr-3', sessionId: 'sess-tie-records', model: 'z-model', inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Tie on both tokens (100 vs 100) and records (1 vs 1): lexicographically smaller model wins even when arriving second.
      record({ recordId: 'tl-1', sessionId: 'sess-tie-lex', model: 'zeta-model', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'tl-2', sessionId: 'sess-tie-lex', model: 'alpha-model', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Unattributed record does not shadow an attributed model in the same session.
      record({ recordId: 'ua-1', sessionId: 'sess-mixed-unattr', model: '', inputTokens: 900, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'ua-2', sessionId: 'sess-mixed-unattr', model: 'claude-sonnet', inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Fully unattributed session omits primaryModel instead of returning empty string.
      record({ recordId: 'empty-m-1', sessionId: 'sess-no-model', model: '', inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Multi-model single turn with empty top-level model attributes parts accurately.
      record({
        recordId: 'turn-parts',
        sessionId: 'sess-turn-parts',
        model: '',
        inputTokens: 260,
        outputTokens: 140,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        models: [
          { model: 'ep-small', provider: 'ark-official', inputTokens: 60, outputTokens: 40, cacheReadTokens: 0, cacheCreateTokens: 0 },
          { model: 'ep-large', provider: 'ark-official', inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
        ],
      }),
    ]);

    const result = await queryUsageLedger(query, { ledgerDir: dir });
    const byId = new Map(result.sessions.map(s => [s.id, s]));

    expect(byId.get('sess-multi')?.primaryModel).toBe('model-b');
    expect(byId.get('sess-tie-records')?.primaryModel).toBe('z-model');
    expect(byId.get('sess-tie-lex')?.primaryModel).toBe('alpha-model');
    expect(byId.get('sess-mixed-unattr')?.primaryModel).toBe('claude-sonnet');
    expect(byId.get('sess-no-model')?.primaryModel).toBeUndefined();
    expect('primaryModel' in byId.get('sess-no-model')!).toBe(false);
    expect(byId.get('sess-turn-parts')?.primaryModel).toBe('ep-large');
    expect(byId.get('sess-turn-parts')?.peakEventTokens).toBe(400);

    // Filtered view reflects only matched model parts for both primaryModel and peakEventTokens.
    const filtered = await queryUsageLedger({ ...query, model: 'ep-small' }, { ledgerDir: dir });
    expect(filtered.sessions).toHaveLength(1);
    expect(filtered.sessions[0]).toMatchObject({
      id: 'sess-turn-parts',
      primaryModel: 'ep-small',
      peakEventTokens: 100,
      totalTokens: 100,
      records: 1,
    });
  });

  it('computes peakEventTokens, single-record/empty boundaries, and multi-bot isolation accurately', async () => {
    ledger('2026-11-10', [
      // Steady long session: 5 records × 200 = 1000 total, peak 200.
      ...Array.from({ length: 5 }, (_, i) => record({
        recordId: `steady-${i}`,
        sessionId: 'sess-steady',
        ts: `2026-11-10T01:0${i}:00Z`,
        inputTokens: 100, outputTokens: 50, cacheReadTokens: 30, cacheCreateTokens: 20,
      })),
      // Spike session: 2 records (100 + 900 = 1000 total, peak 900); duplicate record ignored.
      record({ recordId: 'spike-1', sessionId: 'sess-spike', ts: '2026-11-10T02:00:00Z', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'spike-2', sessionId: 'sess-spike', ts: '2026-11-10T02:05:00Z', inputTokens: 600, outputTokens: 100, cacheReadTokens: 150, cacheCreateTokens: 50 }),
      record({ recordId: 'spike-2', sessionId: 'sess-spike', ts: '2026-11-10T02:05:00Z', inputTokens: 600, outputTokens: 100, cacheReadTokens: 150, cacheCreateTokens: 50 }),
      // Single-record session with zero tokens: peakEventTokens = 0, activeSpanMs = 0.
      record({ recordId: 'zero-1', sessionId: 'sess-zero', ts: '2026-11-10T03:00:00Z', model: 'model-zero', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      // Same sessionId on a different bot stays isolated.
      record({ recordId: 'other-bot-1', larkAppId: 'bot-b', sessionId: 'sess-spike', model: 'model-other', ts: '2026-11-10T04:00:00Z', inputTokens: 25, outputTokens: 25, cacheReadTokens: 0, cacheCreateTokens: 0 }),
    ]);

    const result = await queryUsageLedger(query, { ledgerDir: dir });
    const steady = result.sessions.find(s => s.id === 'sess-steady')!;
    const spikeA = result.sessions.find(s => s.id === 'sess-spike' && s.bot === 'bot-a')!;
    const spikeB = result.sessions.find(s => s.id === 'sess-spike' && s.bot === 'bot-b')!;
    const zero = result.sessions.find(s => s.id === 'sess-zero')!;

    expect(steady).toMatchObject({ totalTokens: 1000, records: 5, peakEventTokens: 200, primaryModel: 'model-a' });
    expect(spikeA).toMatchObject({ totalTokens: 1000, records: 2, peakEventTokens: 900, primaryModel: 'model-a' });
    expect(spikeB).toMatchObject({
      totalTokens: 50,
      records: 1,
      peakEventTokens: 50,
      primaryModel: 'model-other',
      firstActiveAt: '2026-11-10T04:00:00.000Z',
      lastActiveAt: '2026-11-10T04:00:00.000Z',
      activeSpanMs: 0,
    });
    expect(zero).toMatchObject({
      totalTokens: 0,
      records: 1,
      peakEventTokens: 0,
      primaryModel: 'model-zero',
      firstActiveAt: '2026-11-10T03:00:00.000Z',
      lastActiveAt: '2026-11-10T03:00:00.000Z',
      activeSpanMs: 0,
    });

    // Empty match / no matching sessions stays safe.
    const empty = await queryUsageLedger({ ...query, bot: 'bot-nonexistent' }, { ledgerDir: dir });
    expect(empty.sessions).toEqual([]);
    expect(empty.sessionCount).toBe(0);
  });

  it('computes firstActiveAt, lastActiveAt and activeSpanMs across days and out-of-order ledger entries', async () => {
    ledger('2026-11-09', [
      record({ recordId: 'day1-late', sessionId: 'sess-cross-day', ts: '2026-11-09T23:30:00.000Z', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
    ]);
    ledger('2026-11-10', [
      // Out-of-order entries within the same day file for sess-ooo.
      record({ recordId: 'ooo-late', sessionId: 'sess-ooo', ts: '2026-11-10T12:00:00.000Z', inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'ooo-early', sessionId: 'sess-ooo', ts: '2026-11-10T10:00:00.000Z', inputTokens: 250, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'day2-mid', sessionId: 'sess-cross-day', ts: '2026-11-10T12:00:00.000Z', inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
    ]);
    ledger('2026-11-11', [
      record({ recordId: 'day3-early', sessionId: 'sess-cross-day', ts: '2026-11-11T01:45:30.500Z', inputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
    ]);

    const result = await queryUsageLedger(query, { ledgerDir: dir });
    const crossDay = result.sessions.find(s => s.id === 'sess-cross-day')!;
    const outOfOrder = result.sessions.find(s => s.id === 'sess-ooo')!;

    expect(crossDay).toMatchObject({
      records: 3,
      totalTokens: 800,
      peakEventTokens: 500,
      firstActiveAt: '2026-11-09T23:30:00.000Z',
      lastActiveAt: '2026-11-11T01:45:30.500Z',
      activeSpanMs: 26 * 3600_000 + 15 * 60_000 + 30_500,
    });
    expect(outOfOrder).toMatchObject({
      records: 2,
      totalTokens: 300,
      peakEventTokens: 250,
      firstActiveAt: '2026-11-10T10:00:00.000Z',
      lastActiveAt: '2026-11-10T12:00:00.000Z',
      activeSpanMs: 2 * 3600_000,
    });
  });
});
