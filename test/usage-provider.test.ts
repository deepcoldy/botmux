import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeUsageProviderConfig,
  normalizeUsageProviderName,
  resolveRecordProviderAttribution,
  resolveUsageProvider,
} from '../src/services/usage-provider.js';
import {
  __resetUsageLedgerMemoryForTest,
  defaultLedgerDir,
  defaultLedgerReadDirs,
  recordSessionUsage,
  setUsageLedgerPricingResolver,
  setUsageLedgerProviderResolver,
  type UsageLedgerRecord,
} from '../src/services/usage-ledger.js';
import { queryUsageLedger } from '../src/services/usage-analytics.js';
import { loadBotConfigs } from '../src/bot-registry.js';
import type { SessionTokenUsage } from '../src/core/cost-calculator.js';

function cumulative(
  input: number,
  output: number,
  model = 'ep-fast',
  models?: SessionTokenUsage['models'],
): SessionTokenUsage {
  return {
    in: input,
    out: output,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    model,
    turns: 1,
    ...(models ? { models } : {}),
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-usage-provider-'));
  __resetUsageLedgerMemoryForTest();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('usage provider normalization and resolution', () => {
  it('accepts string shorthands and structured model maps while dropping malformed and prototype-reserved rules', () => {
    expect(normalizeUsageProviderName('  ark-official  ')).toBe('ark-official');
    expect(normalizeUsageProviderName('')).toBeUndefined();
    expect(normalizeUsageProviderName('bad\nname')).toBeUndefined();
    expect(normalizeUsageProviderName('trailing\n')).toBeUndefined();
    expect(normalizeUsageProviderName('x'.repeat(129))).toBeUndefined();

    expect(normalizeUsageProviderConfig('openai')).toEqual({ default: 'openai' });
    const parsed = normalizeUsageProviderConfig(JSON.parse(JSON.stringify({
      default: '  agent-plan  ',
      models: {
        'gpt-6.2-sol': 'agent-plan',
        'ep-*': 'ark-official',
        'ep-2026*': 'ark-dedicated',
        '*': 'rejected-bare-wildcard',
        'mid*glob': 'rejected-mid-glob',
        'ok-model': '   ',
        constructor: 'ctor-provider',
        toString: 'ts-provider',
        valueOf: 'vo-provider',
        hasOwnProperty: 'hop-provider',
      },
    })));
    expect(parsed).toEqual({
      default: 'agent-plan',
      models: {
        'gpt-6.2-sol': 'agent-plan',
        'ep-*': 'ark-official',
        'ep-2026*': 'ark-dedicated',
      },
    });
    expect(() => String(parsed!.models)).not.toThrow();
    expect(normalizeUsageProviderConfig({ default: '', models: { '*': 'x' } })).toBeUndefined();
    expect(normalizeUsageProviderConfig(null)).toBeUndefined();
    expect(normalizeUsageProviderConfig(['openai'])).toBeUndefined();
  });

  it('resolves exact matches before longest wildcard prefix before default, and stays fail-closed on empty/unconfigured/un-normalized inputs', () => {
    const cfg = normalizeUsageProviderConfig({
      default: 'fallback-provider',
      models: {
        'ep-*': 'ark-official',
        'ep-2026*': 'ark-dedicated',
        'ep-2026-special': 'ark-custom',
      },
    });
    expect(resolveUsageProvider('ep-2026-special', cfg)).toBe('ark-custom');
    expect(resolveUsageProvider('ep-20261130-abc', cfg)).toBe('ark-dedicated');
    expect(resolveUsageProvider('ep-legacy-1', cfg)).toBe('ark-official');
    expect(resolveUsageProvider('gpt-6.2-sol', cfg)).toBe('fallback-provider');
    // Unknown model under multi-provider config fails closed instead of misattributing to default.
    expect(resolveUsageProvider('', cfg)).toBeUndefined();
    // Unknown model under strictly single-provider config safely resolves to default.
    expect(resolveUsageProvider('', { default: 'single-provider' })).toBe('single-provider');
    expect(resolveUsageProvider('', { default: 'single-provider', models: { 'ep-*': 'single-provider' } })).toBe('single-provider');
    expect(resolveUsageProvider('claude-sonnet-4', undefined)).toBeUndefined();
    // Direct un-normalized callers are normalized fail-closed.
    expect(resolveUsageProvider('ep-1', { default: 'fallback', models: { 'ep-1': '' } })).toBe('fallback');
    expect(resolveUsageProvider('ep-1', { default: 'p'.repeat(257) })).toBeUndefined();
  });

  it('attributes uniform and mixed multi-model deltas accurately', () => {
    const cfg = normalizeUsageProviderConfig({
      default: 'agent-plan',
      models: { 'ep-*': 'ark-official' },
    });
    const uniform = resolveRecordProviderAttribution({
      config: cfg,
      model: '',
      deltas: [
        { model: 'ep-1', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 },
        { model: 'ep-2', inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 },
      ],
    });
    expect(uniform).toEqual({ provider: 'ark-official', modelProviders: ['ark-official', 'ark-official'] });

    const mixed = resolveRecordProviderAttribution({
      config: cfg,
      model: '',
      deltas: [
        { model: 'gpt-6.2-sol', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 },
        { model: 'ep-1', inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 },
      ],
    });
    expect(mixed).toEqual({ modelProviders: ['agent-plan', 'ark-official'] });
  });
});

describe('usage ledger provider persistence and read dirs', () => {
  it('persists provider via resolver, explicit override, and mixed multi-model deltas', () => {
    setUsageLedgerProviderResolver((appId) => {
      if (appId !== 'bot-router') return undefined;
      return normalizeUsageProviderConfig({
        default: 'agent-plan',
        models: { 'ep-*': 'ark-official' },
      });
    });

    const single = recordSessionUsage({
      larkAppId: 'bot-router',
      sessionId: 'sess-1',
      cliId: 'codex',
      usage: cumulative(100, 50, 'ep-123'),
      now: new Date('2026-11-10T10:00:00Z'),
      ledgerDir: dir,
    });
    expect(single?.provider).toBe('ark-official');

    const overridden = recordSessionUsage({
      larkAppId: 'bot-router',
      sessionId: 'sess-1',
      cliId: 'codex',
      provider: 'custom-override',
      usage: cumulative(200, 80, 'ep-123'),
      now: new Date('2026-11-10T10:01:00Z'),
      ledgerDir: dir,
    });
    expect(overridden?.provider).toBe('custom-override');

    const mixed = recordSessionUsage({
      larkAppId: 'bot-router',
      sessionId: 'sess-multi',
      cliId: 'antigravity',
      usage: cumulative(300, 120, '', [
        { model: 'gpt-6.2-sol', inputTokens: 100, outputTokens: 40, cacheReadTokens: 0, cacheCreateTokens: 0 },
        { model: 'ep-999', inputTokens: 200, outputTokens: 80, cacheReadTokens: 0, cacheCreateTokens: 0 },
      ]),
      now: new Date('2026-11-10T10:02:00Z'),
      ledgerDir: dir,
    });
    expect(mixed?.provider).toBeUndefined();
    expect(mixed?.models?.map(m => [m.model, m.provider])).toEqual([
      ['ep-999', 'ark-official'],
      ['gpt-6.2-sol', 'agent-plan'],
    ]);

    const persisted = readFileSync(join(dir, 'usage-2026-11-10.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as UsageLedgerRecord);
    expect(persisted[0]!.provider).toBe('ark-official');
    expect(persisted[1]!.provider).toBe('custom-override');
    expect(persisted[2]!.provider).toBeUndefined();
    expect(persisted[2]!.models?.map(m => m.provider)).toEqual(['ark-official', 'agent-plan']);
  });

  it('survives throwing pricing/provider resolvers without dropping billable usage records', () => {
    setUsageLedgerPricingResolver(() => { throw new Error('Bot not registered: cli_missing'); });
    setUsageLedgerProviderResolver(() => { throw new Error('Bot not registered: cli_missing'); });

    const rec = recordSessionUsage({
      larkAppId: 'cli_missing',
      sessionId: 'sess-fault',
      cliId: 'codex',
      usage: cumulative(100, 50, 'ep-1'),
      now: new Date('2026-11-10T10:00:00Z'),
      ledgerDir: dir,
    });
    expect(rec).not.toBeNull();
    expect(rec?.inputTokens).toBe(100);
    expect(rec?.provider).toBeUndefined();
    expect(rec?.costCny).toBeUndefined();
  });

  it('does not misattribute an aggregate-only baseline upgrade even when default is configured alongside per-model rules', () => {
    setUsageLedgerProviderResolver(() => normalizeUsageProviderConfig({
      default: 'agent-plan',
      models: { 'ep-*': 'ark-official' },
    }));
    // Seed a legacy aggregate-only baseline without per-model totals.
    recordSessionUsage({
      larkAppId: 'bot-legacy',
      sessionId: 'sess-upgrade',
      cliId: 'codex',
      usage: cumulative(100, 20, 'gpt-6.2-sol'),
      now: new Date('2026-11-10T10:00:00Z'),
      ledgerDir: dir,
    });
    // Upgrade to per-model snapshot: deltas cannot be attributed to a specific model,
    // so record.model becomes "" and provider stays undefined rather than misattributing to default.
    const next = recordSessionUsage({
      larkAppId: 'bot-legacy',
      sessionId: 'sess-upgrade',
      cliId: 'codex',
      usage: cumulative(250, 50, 'ep-new', [
        { model: 'gpt-6.2-sol', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 },
        { model: 'ep-new', inputTokens: 150, outputTokens: 30, cacheReadTokens: 0, cacheCreateTokens: 0 },
      ]),
      now: new Date('2026-11-10T10:01:00Z'),
      ledgerDir: dir,
    });
    expect(next?.model).toBe('');
    expect(next?.provider).toBeUndefined();
  });

  it('strips invalid/control-char providers from un-normalized configs so analytics never drops or leaks them', async () => {
    const rec1 = recordSessionUsage({
      larkAppId: 'bot-raw',
      sessionId: 'sess-raw-1',
      cliId: 'codex',
      usageProvider: { default: 'p'.repeat(257) },
      usage: cumulative(500, 200, 'ep-1'),
      now: new Date('2026-11-10T10:00:00Z'),
      ledgerDir: dir,
    });
    const rec2 = recordSessionUsage({
      larkAppId: 'bot-raw',
      sessionId: 'sess-raw-2',
      cliId: 'codex',
      usageProvider: { default: 'ark\n\x1b[31mred' },
      usage: cumulative(100, 50, 'ep-2'),
      now: new Date('2026-11-10T10:01:00Z'),
      ledgerDir: dir,
    });
    expect(rec1?.provider).toBeUndefined();
    expect(rec2?.provider).toBeUndefined();
    const report = await queryUsageLedger(
      { from: '2026-11-10T00:00:00Z', to: '2026-11-11T00:00:00Z', timeZone: 'UTC' },
      { ledgerDir: dir },
    );
    expect(report.coverage.invalidRecords).toBe(0);
    expect(report.summary.totalTokens).toBe(850);
    expect(report.options.providers).toEqual([]);
  });

  it('combines BOTMUX_USAGE_DIR and BOTMUX_USAGE_READ_DIRS in order without duplicates and ignores whitespace-only BOTMUX_USAGE_DIR', () => {
    const dirA = join(dir, 'slot-a');
    const dirB = join(dir, 'slot-b');
    vi.stubEnv('BOTMUX_USAGE_DIR', dirA);
    vi.stubEnv('BOTMUX_USAGE_READ_DIRS', [dirB, `${dirA}/`, '  ', dirB].join(delimiter));
    expect(defaultLedgerReadDirs()).toEqual([resolve(dirA), resolve(dirB)]);

    vi.stubEnv('BOTMUX_USAGE_DIR', '   ');
    vi.stubEnv('BOTMUX_USAGE_READ_DIRS', '');
    const expectedDefault = join(homedir(), '.botmux', 'usage');
    expect(defaultLedgerDir()).toBe(expectedDefault);
    expect(defaultLedgerReadDirs()).toEqual([resolve(expectedDefault)]);
  });

  it('loads normalized usageProvider from bots.json', () => {
    const botsFile = join(dir, 'bots.json');
    writeFileSync(botsFile, JSON.stringify([
      {
        larkAppId: 'cli_bot_a',
        larkAppSecret: 'secret-a',
        cliId: 'codex',
        usageProvider: { default: 'agent-plan', models: { 'ep-*': 'ark-official' } },
      },
      {
        larkAppId: 'cli_bot_b',
        larkAppSecret: 'secret-b',
        cliId: 'antigravity',
        usageProvider: 'custom-gateway',
      },
      {
        larkAppId: 'cli_bot_c',
        larkAppSecret: 'secret-c',
        cliId: 'claude-code',
        usageProvider: { models: { '*': 'invalid' } },
      },
    ]));
    vi.stubEnv('BOTS_CONFIG', botsFile);
    const loaded = loadBotConfigs();
    expect(loaded[0]!.usageProvider).toEqual({ default: 'agent-plan', models: { 'ep-*': 'ark-official' } });
    expect(loaded[1]!.usageProvider).toEqual({ default: 'custom-gateway' });
    expect(loaded[2]!.usageProvider).toBeUndefined();
  });
});
