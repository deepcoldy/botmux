import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildMarkdownCard,
  buildReplyCardFooter,
  cardUsageFooterSegment,
  formatCardCost,
  REPLY_CARD_FOOTER_MARKER,
  type CardUsageSnapshot,
} from '../src/im/lark/md-card.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';
import {
  __testOnly_resetStatuslineCache,
  parseStatuslinePayload,
  readStatuslineSnapshot,
  resolveStatuslineCostOverlay,
  writeStatuslineSnapshot,
} from '../src/services/statusline-snapshot.js';
import { DEFAULT_USD_CNY } from '../src/services/model-pricing.js';
import { REMOTE_RUNNER_PROTOCOL_VERSION } from '../src/adapters/backend/remote-runner-protocol.js';
import { shouldSkipStatuslineWrite } from '../src/services/statusline-command.js';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as costCalculator from '../src/core/cost-calculator.js';
import {
  getDaemonReplyCardRenderSnapshot,
  getDaemonReplyCardUsageSnapshot,
  getDaemonSessionUsageSnapshot,
  getDaemonStreamingCardUsageSnapshot,
  usageRefreshShouldRun,
} from '../src/core/worker-pool.js';
import { findConfigField } from '../src/services/bot-config-store.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';

describe('formatCardCost', () => {
  it('omits null, undefined, zero, negative, non-finite, and invalid currency inputs', () => {
    expect(formatCardCost(undefined)).toBeNull();
    expect(formatCardCost(null)).toBeNull();
    for (const amount of [0, -0.01, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatCardCost({ amount, currency: 'usd' })).toBeNull();
      expect(formatCardCost({ amount, currency: 'cny' })).toBeNull();
    }
    expect(formatCardCost({ amount: 1.5, currency: 'eur' as any })).toBeNull();
  });

  it('formats sub-cent, rounded 2-decimal, and compact K/M/B amounts with boundary promotion', () => {
    const cases: Array<[number, 'usd' | 'cny', string]> = [
      [0.0001, 'usd', '<$0.01'],
      [0.004, 'usd', '<$0.01'],
      [0.0099, 'usd', '<$0.01'],
      [0.01, 'usd', '$0.01'],
      [0.126, 'usd', '$0.13'],
      [12.3, 'usd', '$12.30'],
      [999.994, 'usd', '$999.99'],
      [999.996, 'usd', '$1.00K'],
      [1_000, 'usd', '$1.00K'],
      [1_234.56, 'usd', '$1.23K'],
      [999_994, 'usd', '$999.99K'],
      [999_996, 'usd', '$1.00M'],
      [1_250_000, 'usd', '$1.25M'],
      [999_996_000, 'usd', '$1.00B'],
      [1_250_000_000, 'usd', '$1.25B'],
      [0.004, 'cny', '<¥0.01'],
      [0.126, 'cny', '¥0.13'],
      [12.3, 'cny', '¥12.30'],
      [999.996, 'cny', '¥1.00K'],
      [1_250_000, 'cny', '¥1.25M'],
    ];
    for (const [amount, currency, expected] of cases) {
      expect(formatCardCost({ amount, currency }), `${currency} ${amount}`).toBe(expected);
    }
  });
});

describe('card rendering with cost', () => {
  it('renders cost in both footer and streaming variants after credits and before extensionSegments', () => {
    const usage: CardUsageSnapshot = {
      context: { usedTokens: 50_000, windowTokens: 200_000, percentUsed: 25 },
      tokens: { in: 100_000, out: 10_000 },
      turnTokens: { in: 5_000, out: 1_000 },
      credits: 0.49,
      cost: { amount: 0.126, currency: 'usd' },
      extensionSegments: ['team-a'],
    };

    const footer = cardUsageFooterSegment(usage, 'zh', 'footer')!;
    const streaming = cardUsageFooterSegment(usage, 'zh', 'streaming')!;
    // Cost sits immediately after credits and before custom extensionSegments in both variants
    expect(footer).toContain('0.49 credits · $0.13 · team-a');
    expect(streaming).toContain('0.49 credits · $0.13 · team-a');
    expect(streaming.length).toBeGreaterThan(footer.length);
  });

  it('renders the session cache hit rate from corrected Claude totals', () => {
    // Totals produced after same message.id placeholder→settlement folding:
    // incremental uncached input plus the cache-read split, not the placeholder
    // row's full-context input.
    const usage: CardUsageSnapshot = {
      context: { usedTokens: 661_687 },
      tokens: {
        in: 661_687,
        out: 12_000,
        inputTokens: 2_355,
        outputTokens: 12_000,
        cacheReadTokens: 659_332,
        cacheCreateTokens: 0,
      },
    };

    const footer = cardUsageFooterSegment(usage, 'zh', 'footer', { includeTokens: true })!;
    expect(footer).toContain('缓存命中 99%');
    // The old placeholder denominator (498k input, 0 cache reads) would hide
    // the cache segment entirely; guard that the segment is actually emitted.
    expect(footer).toContain('↑661.7K');
  });

  it('renders cost-only snapshots on reply footers and streaming cards and keeps off-mode byte-identical', () => {
    const baseUsage: CardUsageSnapshot = { context: null, tokens: null, model: 'claude-sonnet-4' };
    const costUsage: CardUsageSnapshot = { ...baseUsage, cost: { amount: 1.25, currency: 'cny' } };

    const footerWithoutCost = buildReplyCardFooter({ usage: baseUsage, locale: 'zh' });
    const footerWithCost = buildReplyCardFooter({ usage: costUsage, locale: 'zh' });
    expect(footerWithoutCost?.content).not.toContain('¥');
    expect(footerWithCost?.content).toContain('¥1.25');
    expect(footerWithCost?.content).toContain(REPLY_CARD_FOOTER_MARKER);

    const mdCardOffA = buildMarkdownCard('Done.', undefined, undefined, 'zh', undefined, 'lexical', baseUsage);
    const mdCardOffB = buildMarkdownCard('Done.', undefined, undefined, 'zh', undefined, 'lexical', {
      ...baseUsage,
      cost: undefined,
    });
    expect(mdCardOffA).toBe(mdCardOffB);

    const streamingOffA = buildStreamingCard(
      'sess-1', 'om_root', 'http://localhost/t', 'title', '', 'working', 'claude-code', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false, baseUsage,
    );
    const streamingOffB = buildStreamingCard(
      'sess-1', 'om_root', 'http://localhost/t', 'title', '', 'working', 'claude-code', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false, { ...baseUsage, cost: undefined },
    );
    expect(streamingOffA).toBe(streamingOffB);

    const streamingWithCost = buildStreamingCard(
      'sess-1', 'om_root', 'http://localhost/t', 'title', '', 'working', 'claude-code', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false, costUsage,
    );
    expect(streamingWithCost).toContain('¥1.25');
  });

  it('renders cost on unified turn reply cards without duplicating cost on settled final cards when showLiveUsage is false', () => {
    const baseRecord: any = {
      key: 'app:sess:turn:0',
      mode: 'unified',
      turnId: 'turn-1',
      sessionId: 'sess-1',
      larkAppId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_1',
      phase: 'working',
      createdAtMs: 1_000,
      progress: ['checking'],
      tools: [],
      usage: {
        context: { usedTokens: 10_000, windowTokens: 200_000, percentUsed: 5 },
        tokens: { in: 10_000, out: 1_000 },
        cost: { amount: 0.42, currency: 'usd' },
        model: 'claude-sonnet-4',
      } satisfies CardUsageSnapshot,
    };

    // Working card with showLiveUsage: false shows cost (and runtime) without leaking context/tokens
    const workingCard = JSON.parse(buildTurnReplyCard(baseRecord, {
      locale: 'en',
      showProcess: true,
      showLiveUsage: false,
      canStop: false,
    }));
    const workingUsageEl = workingCard.body.elements.find((el: any) => el.element_id === 'botmux_turn_usage');
    expect(workingUsageEl?.content).toContain('$0.42');
    expect(workingUsageEl?.content).not.toContain('10K/200K');

    // Settled final card with showLiveUsage: false omits duplicate standalone cost line
    const settledCard = JSON.parse(buildTurnReplyCard({
      ...baseRecord,
      phase: 'completed',
      finalText: 'All done.',
      finalCard: buildMarkdownCard('All done.', undefined, undefined, 'en', undefined, 'lexical', {
        context: null,
        tokens: null,
        cost: { amount: 0.42, currency: 'usd' },
        model: 'claude-sonnet-4',
      }),
    }, {
      locale: 'en',
      showProcess: true,
      showLiveUsage: false,
      canStop: false,
    }));
    expect(settledCard.body.elements.find((el: any) => el.element_id === 'botmux_turn_usage')).toBeUndefined();
    const footerEl = settledCard.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    expect(footerEl?.content).toContain('$0.42');

    // Settled final card with showLiveUsage: true (default usageDisplay='streaming') omits cost
    // from botmux_turn_usage because botmux_reply_footer already carries it (no duplicate cost)
    const settledLiveCard = JSON.parse(buildTurnReplyCard({
      ...baseRecord,
      phase: 'completed',
      finalText: 'All done.',
      finalCard: buildMarkdownCard('All done.', undefined, undefined, 'en', undefined, 'lexical', {
        context: null,
        tokens: null,
        cost: { amount: 0.42, currency: 'usd' },
        model: 'claude-sonnet-4',
      }),
    }, {
      locale: 'en',
      showProcess: true,
      showLiveUsage: true,
      canStop: false,
    }));
    const settledLiveUsageEl = settledLiveCard.body.elements.find((el: any) => el.element_id === 'botmux_turn_usage');
    expect(settledLiveUsageEl?.content).not.toContain('$0.42');
    const settledLiveFooterEl = settledLiveCard.body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    expect(settledLiveFooterEl?.content).toContain('$0.42');
  });
});

describe('normalizeCardUsageSnapshot — cost allowlist', () => {
  it('preserves valid usd and cny cost objects and strips malformed ones without affecting sibling fields', () => {
    expect(normalizeCardUsageSnapshot({
      context: null,
      tokens: null,
      cost: { amount: 0.004, currency: 'usd' },
      model: 'claude-sonnet-4',
    })).toEqual({
      context: null,
      tokens: null,
      cost: { amount: 0.004, currency: 'usd' },
      model: 'claude-sonnet-4',
    });

    expect(normalizeCardUsageSnapshot({
      context: null,
      tokens: null,
      cost: { amount: 12.34, currency: 'cny' },
    })).toEqual({
      context: null,
      tokens: null,
      cost: { amount: 12.34, currency: 'cny' },
    });

    for (const badCost of [
      { amount: 0, currency: 'usd' },
      { amount: -1, currency: 'usd' },
      { amount: Number.NaN, currency: 'usd' },
      { amount: Number.POSITIVE_INFINITY, currency: 'cny' },
      { amount: '1.2', currency: 'usd' },
      { amount: 1.2, currency: 'eur' },
      null,
      [],
      '1.2',
    ]) {
      const normalized = normalizeCardUsageSnapshot({
        context: { usedTokens: 100 },
        tokens: null,
        cost: badCost,
      });
      expect(normalized).toEqual({ context: { usedTokens: 100 }, tokens: null });
      expect('cost' in normalized!).toBe(false);
    }
  });
});

describe('statusline cost.total_cost_usd & worker-pool cost resolution', () => {
  let tmpDir: string;
  let origDataDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botmux-card-cost-'));
    origDataDir = config.session.dataDir;
    config.session.dataDir = tmpDir;
    __testOnly_resetStatuslineCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.session.dataDir = origDataDir;
    __testOnly_resetStatuslineCache();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('shows an opt-in quote on the bound final reply only, without pulling hidden session usage', () => {
    const settings = { enabled: true, mode: 'detailed', currency: 'usd', showSessionTotal: true } as const;
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: { cliId: 'pi', replyFooterCost: settings } } as any);
    vi.spyOn(botRegistry, 'resolveCostDisplay').mockReturnValue('off');
    vi.spyOn(botRegistry, 'resolveUsageDisplay').mockReturnValue('streaming');
    const read = vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockImplementation(q => ({
      context: { usedTokens: 200 }, tokens: null, turnTokens: null,
      ...(q.replyQuote?.startedAtMs === 100 ? { replyCost: {
        mode: 'detailed', currency: 'usd', input: 8000, output: 500, cacheRead: 6000, amount: 0.0032, sessionAmount: 0.5,
      } } : {}),
    }));
    const key = JSON.stringify(['current', 1]);
    const starts = new Map([[key, { startedAtMs: 100, workerGeneration: 1, completed: false }]]);
    const ds = { larkAppId: 'app_example', session: { sessionId: 'example', cliId: 'pi' },
      replyExecutionStarts: starts, workerGeneration: 1 } as any;
    const opts = { turnId: 'current', dispatchAttempt: 1 };
    expect(getDaemonReplyCardRenderSnapshot(ds, opts).usage.replyCost).toBeUndefined();
    expect(getDaemonReplyCardRenderSnapshot(ds, { ...opts, finalSend: true, dispatchAttempt: 2 }).usage.replyCost).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const snapshot = getDaemonReplyCardRenderSnapshot(ds, { ...opts, finalSend: true });
    const usage = normalizeCardUsageSnapshot(JSON.parse(JSON.stringify(snapshot.usage)))!;
    expect(usage.context).toBeNull();
    expect(usage.tokens).toBeNull();
    const content = buildReplyCardFooter({ usage, locale: 'zh' })?.content;
    expect(content).toContain('75%');
    expect(content).toContain('$0.0032');
    expect(content).toContain('$0.50');
    expect(cardUsageFooterSegment(usage, 'en', 'streaming')).toBeNull();
    const finalTiming = { executionStartedAtMs: 100, durationMs: 25 };
    getDaemonReplyCardRenderSnapshot(ds, { ...opts, finalTiming });
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({
      replyQuote: { settings, startedAtMs: 100, completedAtMs: 125 },
    }));
    starts.set(key, { startedAtMs: 100, workerGeneration: 1, completed: true });
    expect(getDaemonReplyCardRenderSnapshot(ds, { ...opts, finalSend: true }).usage.replyCost).toBeUndefined();
    starts.set('another', { startedAtMs: 130, workerGeneration: 1, completed: false });
    expect(getDaemonReplyCardRenderSnapshot(ds, { ...opts, finalTiming }).usage.replyCost).toBeUndefined();
  });

  it('parses, persists, reads, and invalidates dedupe on Claude Code cost.total_cost_usd', () => {
    const parsed = parseStatuslinePayload({
      session_id: 'claude-sid-1',
      model: { id: 'claude-sonnet-4-5' },
      context_window: { used_percentage: 20, context_window_size: 200_000 },
      cost: { total_cost_usd: 0.3456 },
    }, 10_000);
    expect(parsed?.costUsd).toBe(0.3456);

    // Negative / non-finite / Antigravity payloads do not emit costUsd
    expect(parseStatuslinePayload({ cost: { total_cost_usd: -0.1 } }, 10_000)?.costUsd).toBeUndefined();
    expect(parseStatuslinePayload({ product: 'antigravity', cost: { total_cost_usd: 0.5 } }, 10_000)?.costUsd).toBeUndefined();

    writeStatuslineSnapshot(tmpDir, 'sess-cost-sl', parsed!);
    const readBack = readStatuslineSnapshot(tmpDir, 'sess-cost-sl', { now: 10_500 });
    expect(readBack?.costUsd).toBe(0.3456);

    // Changing costUsd must NOT be skipped by the 30s statusline write dedupe
    const prevRaw = JSON.stringify(parsed);
    const updated = { ...parsed!, costUsd: 0.51, ts: 11_000 };
    expect(shouldSkipStatuslineWrite(prevRaw, updated)).toBe(false);
    expect(shouldSkipStatuslineWrite(prevRaw, { ...parsed!, ts: 11_000 })).toBe(true);
  });

  it('prefers Claude Code statusline cost over transcript estimate, rejects mismatched native session, and converts CNY', () => {
    const now = Date.now();
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: {
        larkAppId: 'cli_claude_cost',
        cliId: 'claude-code',
        name: 'claude',
        costDisplay: 'usd',
        pricing: { usdCny: 8 },
      },
    } as any);
    const costDisplaySpy = vi.spyOn(botRegistry, 'resolveCostDisplay').mockReturnValue('usd');
    vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockReturnValue({
      context: { usedTokens: 50_000 },
      tokens: {
        in: 100_000, out: 10_000, inputTokens: 100_000, outputTokens: 10_000,
        cacheReadTokens: 0, cacheCreateTokens: 0, model: 'claude-sonnet-4', turns: 1,
      },
      turnTokens: { in: 100_000, out: 10_000 },
      costUsd: 0.45,
      costCny: 3.6,
    });

    writeStatuslineSnapshot(tmpDir, 's-claude-cost', {
      ts: now,
      claudeSessionId: 'native-1',
      model: 'claude-sonnet-4',
      costUsd: 0.89,
    });

    const ds = {
      larkAppId: 'cli_claude_cost',
      session: { sessionId: 's-claude-cost', cliSessionId: 'native-1' },
      workingDir: '/repo',
    } as any;

    // Matching native session → prefers statusline 0.89 USD over transcript 0.45 USD
    expect(getDaemonSessionUsageSnapshot(ds, 'claude-code').cost).toEqual({ amount: 0.89, currency: 'usd' });

    // CNY mode converts native statusline USD using bot's pricing.usdCny (8)
    costDisplaySpy.mockReturnValue('cny');
    expect(getDaemonSessionUsageSnapshot(ds, 'claude-code').cost).toEqual({ amount: 0.89 * 8, currency: 'cny' });

    // Mismatched native session (e.g. after /clear) ignores stale statusline cost and uses transcript estimate
    const rotatedDs = {
      larkAppId: 'cli_claude_cost',
      session: { sessionId: 's-claude-cost', cliSessionId: 'native-2' },
      workingDir: '/repo',
    } as any;
    costDisplaySpy.mockReturnValue('usd');
    expect(getDaemonSessionUsageSnapshot(rotatedDs, 'claude-code').cost).toEqual({ amount: 0.45, currency: 'usd' });

    // Explicit `/clear` empty context frame (`contextEmpty: true`) suppresses stale pre-/clear transcript cost
    expect(resolveStatuslineCostOverlay({ contextEmpty: true, costUsd: 0 }, 'mismatch'))
      .toEqual({ clearTranscriptCost: true });
    // Identity-unverified frames (no sid/path to compare) must NOT let a positive
    // native cost override the transcript estimate or survive a /clear reset.
    expect(resolveStatuslineCostOverlay({ contextEmpty: false, costUsd: 6 }, 'unknown'))
      .toEqual({ clearTranscriptCost: false });
    expect(resolveStatuslineCostOverlay({ contextEmpty: true, costUsd: 6 }, 'unknown'))
      .toEqual({ clearTranscriptCost: true });
    writeStatuslineSnapshot(tmpDir, 's-claude-cleared', {
      ts: now,
      claudeSessionId: 'native-fresh',
      model: 'claude-sonnet-4',
      contextEmpty: true,
      costUsd: 0,
    });
    const clearedDs = {
      larkAppId: 'cli_claude_cost',
      session: { sessionId: 's-claude-cleared', cliSessionId: 'native-old' },
      workingDir: '/repo',
    } as any;
    expect(getDaemonSessionUsageSnapshot(clearedDs, 'claude-code').cost).toBeUndefined();
  });

  it('estimates cost for remote-runner sessions and allows 12s streaming refresh when costDisplay is enabled', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_remote_cost', cliId: 'codex', name: 'codex', costDisplay: 'usd' },
    } as any);
    vi.spyOn(botRegistry, 'resolveCostDisplay').mockReturnValue('usd');
    const usageDisplaySpy = vi.spyOn(botRegistry, 'resolveUsageDisplay').mockReturnValue('footer');

    const remoteDs = {
      larkAppId: 'cli_remote_cost',
      activeModel: 'gpt-5',
      session: {
        sessionId: 's-remote-cost',
        backendType: 'remote-runner',
        status: 'active',
        remoteBackendState: { version: REMOTE_RUNNER_PROTOCOL_VERSION, generation: 3, provider: 'test' },
        remoteRunnerUsage: {
          generation: 3,
          snapshot: {
            context: { usedTokens: 20_000, windowTokens: 200_000, percentUsed: 10 },
            tokens: { in: 1_000_000, out: 100_000, cacheReadTokens: 200_000 },
            model: 'gpt-5',
          },
        },
      },
    } as any;
    const remoteSnap = getDaemonSessionUsageSnapshot(remoteDs, 'codex');
    // gpt-5: input 1.25 / output 10 / cacheRead 0.125 USD per 1M
    // uncached input = 800K * 1.25 + cacheRead 200K * 0.125 + output 100K * 10 = 1.0 + 0.025 + 1.0 = 2.025 USD
    expect(remoteSnap.cost?.currency).toBe('usd');
    expect(remoteSnap.cost?.amount).toBeCloseTo(2.025, 6);

    // 12s live streaming-card refresh stays enabled under usageDisplay='footer' or 'off' when costDisplay !== 'off'
    const workingDs = {
      larkAppId: 'cli_remote_cost',
      streamCardId: 'om_stream',
      lastScreenStatus: 'working',
      worker: { killed: false, connected: true },
      workerReady: true,
      session: { sessionId: 's-refresh', status: 'active', cliId: 'codex' },
    } as any;
    expect(usageRefreshShouldRun(workingDs)).toBe(true);
    usageDisplaySpy.mockReturnValue('off');
    expect(usageRefreshShouldRun(workingDs)).toBe(true);
    vi.spyOn(botRegistry, 'resolveCostDisplay').mockReturnValue('off');
    expect(usageRefreshShouldRun(workingDs)).toBe(false);
  });

  it('surfaces cost on both reply footers and streaming cards across all usageDisplay modes without leaking hidden metrics', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_mix', cliId: 'codex', name: 'codex' },
    } as any);
    const usageDisplaySpy = vi.spyOn(botRegistry, 'resolveUsageDisplay').mockReturnValue('streaming');
    const costDisplaySpy = vi.spyOn(botRegistry, 'resolveCostDisplay').mockReturnValue('usd');
    const usageSpy = vi.spyOn(costCalculator, 'getSessionUsageSnapshot').mockImplementation((q) => {
      // Confirm built-in fallback pricing was supplied even though bot.config.pricing is unset
      const hasPricing = q.pricing !== undefined;
      return {
        context: { usedTokens: 40_000, windowTokens: 200_000, percentUsed: 20 },
        tokens: {
          in: 100_000, out: 10_000, inputTokens: 100_000, outputTokens: 10_000,
          cacheReadTokens: 0, cacheCreateTokens: 0, model: 'gpt-5', turns: 1,
        },
        turnTokens: null,
        credits: 1.5,
        extensionSegments: ['team-pro'],
        ...(hasPricing ? { costUsd: 0.225, costCny: 0.225 * q.pricing!.usdCny } : {}),
      };
    });

    const ds = {
      larkAppId: 'cli_mix',
      session: { sessionId: 's-mix', model: 'gpt-5' },
      workingDir: '/repo',
    } as any;

    // 1. Default usageDisplay='streaming' + costDisplay='usd':
    //    Streaming card gets full usage + cost; reply footer gets ONLY cost (no context/tokens leak)
    const streamingDefault = getDaemonStreamingCardUsageSnapshot(ds, 'codex');
    expect(streamingDefault.context?.percentUsed).toBe(20);
    expect(streamingDefault.cost).toEqual({ amount: 0.225, currency: 'usd' });

    const replyDefault = getDaemonReplyCardUsageSnapshot(ds, 'codex');
    expect(replyDefault.context).toBeNull();
    expect(replyDefault.tokens).toBeNull();
    expect(replyDefault.cost).toEqual({ amount: 0.225, currency: 'usd' });
    expect(cardUsageFooterSegment(replyDefault, 'en', 'footer')).toBe('$0.23');

    // 2. usageDisplay='footer' + costDisplay='cny':
    //    Reply footer gets full usage + cost; streaming card gets ONLY cost
    usageDisplaySpy.mockReturnValue('footer');
    costDisplaySpy.mockReturnValue('cny');
    const replyFooterMode = getDaemonReplyCardUsageSnapshot(ds, 'codex');
    expect(replyFooterMode.context?.percentUsed).toBe(20);
    expect(replyFooterMode.cost?.currency).toBe('cny');
    expect(replyFooterMode.cost?.amount).toBeCloseTo(0.225 * DEFAULT_USD_CNY, 6);

    const streamingFooterMode = getDaemonStreamingCardUsageSnapshot(ds, 'codex');
    expect(streamingFooterMode.context).toBeNull();
    expect(streamingFooterMode.tokens).toBeNull();
    expect(streamingFooterMode.cost?.currency).toBe('cny');

    // 3. usageDisplay='off' + costDisplay='usd':
    //    Both cards show ONLY cost (no context/tokens leak)
    usageDisplaySpy.mockReturnValue('off');
    costDisplaySpy.mockReturnValue('usd');
    const replyOffMode = getDaemonReplyCardUsageSnapshot(ds, 'codex');
    const streamingOffMode = getDaemonStreamingCardUsageSnapshot(ds, 'codex');
    expect(replyOffMode.context).toBeNull();
    expect(replyOffMode.cost).toEqual({ amount: 0.225, currency: 'usd' });
    expect(streamingOffMode.context).toBeNull();
    expect(streamingOffMode.cost).toEqual({ amount: 0.225, currency: 'usd' });

    // 4. costDisplay='off' + usageDisplay='streaming':
    //    Reply footer does not read transcript at all; streaming card has no cost and pricing stays undefined
    usageSpy.mockClear();
    usageDisplaySpy.mockReturnValue('streaming');
    costDisplaySpy.mockReturnValue('off');
    const replyDisabled = getDaemonReplyCardUsageSnapshot(ds, 'codex');
    expect(replyDisabled.cost).toBeUndefined();
    expect(usageSpy).not.toHaveBeenCalled();

    const streamingDisabled = getDaemonStreamingCardUsageSnapshot(ds, 'codex');
    expect(streamingDisabled.cost).toBeUndefined();
    expect(usageSpy).toHaveBeenCalledWith(expect.objectContaining({ pricing: undefined }));

    // 5. usageDisplay='off' + replyFooterTokens / replyFooterTemplate:
    //    Retains requested tokens/context without leaking unrequested metrics
    const getBotSpy = vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_mix', cliId: 'codex', replyFooterTokens: true },
    } as any);
    try {
      usageDisplaySpy.mockReturnValue('off');
      costDisplaySpy.mockReturnValue('usd');
      const replyTokensAndCost = getDaemonReplyCardUsageSnapshot(ds, 'codex');
      expect(replyTokensAndCost.context).toBeNull();
      expect(replyTokensAndCost.tokens).toMatchObject({ in: 100_000, out: 10_000 });
      expect(replyTokensAndCost.cost).toEqual({ amount: 0.225, currency: 'usd' });

      costDisplaySpy.mockReturnValue('off');
      const replyTokensOnly = getDaemonReplyCardUsageSnapshot(ds, 'codex');
      expect(replyTokensOnly.context).toBeNull();
      expect(replyTokensOnly.tokens).toMatchObject({ in: 100_000, out: 10_000 });
      expect(replyTokensOnly.cost).toBeUndefined();

      getBotSpy.mockReturnValue({
        config: { larkAppId: 'cli_mix', cliId: 'codex', replyFooterTemplate: '{model} · {tokensRaw} ({cacheHitPct})' },
      } as any);
      const replyTemplateTokens = getDaemonReplyCardUsageSnapshot(ds, 'codex');
      expect(replyTemplateTokens.context).toBeNull();
      expect(replyTemplateTokens.tokens).toMatchObject({ in: 100_000, out: 10_000 });

      getBotSpy.mockReturnValue({
        config: { larkAppId: 'cli_mix', cliId: 'codex', replyFooterTemplate: '{model} · {context}' },
      } as any);
      const replyTemplateContext = getDaemonReplyCardUsageSnapshot(ds, 'codex');
      expect(replyTemplateContext.context?.percentUsed).toBe(20);

      // P2: {credits}/{extension} are public placeholders and must be fetched
      // on demand even under usageDisplay=off + costDisplay=off, while context
      // and quota stay stripped.
      costDisplaySpy.mockReturnValue('off');
      getBotSpy.mockReturnValue({
        config: { larkAppId: 'cli_mix', cliId: 'codex', replyFooterTemplate: '{credits} · {extension}' },
      } as any);
      const replyExtras = getDaemonReplyCardUsageSnapshot(ds, 'codex');
      expect(replyExtras.context).toBeNull();
      expect(replyExtras.credits).toBe(1.5);
      expect(replyExtras.extensionSegments).toEqual(['team-pro']);
      const extrasSegment = cardUsageFooterSegment(replyExtras, 'en', 'footer', { includeTokens: false });
      expect(extrasSegment).toContain('1.50 credits');
      expect(extrasSegment).toContain('team-pro');
    } finally {
      getBotSpy.mockRestore();
    }
  });
});

describe('costDisplay config normalization, env fallback, and store persistence', () => {
  let tmpDir: string;
  let botsFile: string;
  const savedEnv = {
    BOTS_CONFIG: process.env.BOTS_CONFIG,
    BOTMUX_LARK_APP_ID: process.env.BOTMUX_LARK_APP_ID,
    BOTMUX_COST_DISPLAY: process.env.BOTMUX_COST_DISPLAY,
    BOTMUX_CARD_PRICING: process.env.BOTMUX_CARD_PRICING,
    BOTMUX_BOT_INDEX: process.env.BOTMUX_BOT_INDEX,
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botmux-cost-cfg-'));
    botsFile = join(tmpDir, 'bots.json');
    process.env.BOTS_CONFIG = botsFile;
    delete process.env.BOTMUX_LARK_APP_ID;
    delete process.env.BOTMUX_COST_DISPLAY;
    delete process.env.BOTMUX_CARD_PRICING;
    delete process.env.BOTMUX_BOT_INDEX;
    botRegistry.__testOnly_resetBotRegistry();
  });

  afterEach(() => {
    botRegistry.__testOnly_resetBotRegistry();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes costDisplay enum values and resolves registry / disk / own-bot env fallback', () => {
    expect(botRegistry.normalizeCostDisplay(undefined)).toBe('off');
    expect(botRegistry.normalizeCostDisplay({})).toBe('off');
    expect(botRegistry.normalizeCostDisplay({ costDisplay: 'usd' })).toBe('usd');
    expect(botRegistry.normalizeCostDisplay({ costDisplay: 'cny' })).toBe('cny');
    expect(botRegistry.normalizeCostDisplay({ costDisplay: 'off' })).toBe('off');
    expect(botRegistry.normalizeCostDisplay({ costDisplay: 'eur' })).toBe('off');

    // Disk fallback when registry is empty
    writeFileSync(botsFile, JSON.stringify([
      { larkAppId: 'app_disk', larkAppSecret: 's', costDisplay: 'cny' },
      { larkAppId: 'app_default', larkAppSecret: 's' },
    ]));
    expect(botRegistry.resolveCostDisplay('app_disk')).toBe('cny');
    expect(botRegistry.resolveCostDisplay('app_default')).toBe('off');

    // Own-bot env fallback when bots.json does not have the bot (e.g. sandboxed pane)
    process.env.BOTMUX_LARK_APP_ID = 'app_sandbox';
    process.env.BOTMUX_COST_DISPLAY = 'usd';
    expect(botRegistry.resolveCostDisplay('app_sandbox')).toBe('usd');
    expect(botRegistry.resolveCostDisplay('app_other')).toBe('off');
  });

  it('resolves pricing overrides from registry, disk bots.json (worker/CLI fallback), and own-bot env', () => {
    // Disk fallback when in-memory registry is empty (e.g. worker spawning child env)
    writeFileSync(botsFile, JSON.stringify([
      {
        larkAppId: 'app_priced',
        larkAppSecret: 's',
        pricing: {
          usdCny: 7.5,
          models: { 'gpt-5': { input: 2, output: 12 } },
        },
      },
      { larkAppId: 'app_unpriced', larkAppSecret: 's' },
    ]));
    expect(botRegistry.resolveBotPricingOverrides('app_priced')).toEqual({
      usdCny: 7.5,
      models: { 'gpt-5': { input: 2, output: 12 } },
    });
    expect(botRegistry.resolveBotPricingOverrides('app_unpriced')).toBeUndefined();

    // Hot disk update invalidates the cache without needing registry reload
    writeFileSync(botsFile, JSON.stringify([
      {
        larkAppId: 'app_priced',
        larkAppSecret: 's',
        pricing: { usdCny: 6.8 },
      },
      { larkAppId: 'app_unpriced', larkAppSecret: 's' },
    ]));
    expect(botRegistry.resolveBotPricingOverrides('app_priced')).toEqual({ usdCny: 6.8 });

    // A bot explicitly present on disk with no pricing must not fall back to stale env
    process.env.BOTMUX_LARK_APP_ID = 'app_unpriced';
    process.env.BOTMUX_CARD_PRICING = JSON.stringify({ usdCny: 9.9 });
    expect(botRegistry.resolveBotPricingOverrides('app_unpriced')).toBeUndefined();

    // Own-bot env fallback when the bot is absent from readable bots.json (sandboxed pane)
    process.env.BOTMUX_LARK_APP_ID = 'app_sandbox';
    process.env.BOTMUX_CARD_PRICING = JSON.stringify({ usdCny: 7.4, models: { 'gpt-5': { input: 1.5, output: 8 } } });
    expect(botRegistry.resolveBotPricingOverrides('app_sandbox')).toEqual({
      usdCny: 7.4,
      models: { 'gpt-5': { input: 1.5, output: 8 } },
    });
    expect(botRegistry.resolveBotPricingOverrides('app_other')).toBeUndefined();

    // In-memory registry wins over disk bots.json when registered
    botRegistry.registerBot({
      larkAppId: 'app_priced',
      larkAppSecret: 's',
      cliId: 'claude-code',
      pricing: { usdCny: 7.1 },
    } as any);
    expect(botRegistry.resolveBotPricingOverrides('app_priced')).toEqual({ usdCny: 7.1 });
  });

  it('selects the raw bots.json row by BOTMUX_BOT_INDEX for duplicate appId rows', () => {
    // Duplicate hosted/direct rows share an appId; a later disabled slot keeps
    // its array index and must not overwrite the running slot's pricing.
    writeFileSync(botsFile, JSON.stringify([
      { larkAppId: 'app_dup', larkAppSecret: 's', pricing: { usdCny: 7.5 } },
      { larkAppId: 'app_dup', larkAppSecret: 's', disabled: true, pricing: { usdCny: 99 } },
    ]));
    process.env.BOTMUX_BOT_INDEX = '0';
    expect(botRegistry.resolveBotPricingOverrides('app_dup')).toEqual({ usdCny: 7.5 });

    // Two enabled duplicates are legitimate (hosted/direct): the index still
    // selects the exact raw row rather than last-row-wins.
    writeFileSync(botsFile, JSON.stringify([
      { larkAppId: 'app_dup', larkAppSecret: 's', pricing: { usdCny: 7.5 } },
      { larkAppId: 'app_dup', larkAppSecret: 's', pricing: { usdCny: 8.8 } },
    ]));
    expect(botRegistry.resolveBotPricingOverrides('app_dup')).toEqual({ usdCny: 7.5 });

    // Without an index (CLI pane strips BOTMUX_BOT_INDEX), multiple enabled
    // matches are ambiguous: do not guess a row, use the worker-injected env.
    delete process.env.BOTMUX_BOT_INDEX;
    process.env.BOTMUX_LARK_APP_ID = 'app_dup';
    process.env.BOTMUX_CARD_PRICING = JSON.stringify({ usdCny: 7.5 });
    expect(botRegistry.resolveBotPricingOverrides('app_dup')).toEqual({ usdCny: 7.5 });

    // A unique enabled row is still authoritative over a later disabled dup.
    process.env.BOTMUX_CARD_PRICING = JSON.stringify({ usdCny: 9.9 });
    writeFileSync(botsFile, JSON.stringify([
      { larkAppId: 'app_dup', larkAppSecret: 's', pricing: { usdCny: 7.5 } },
      { larkAppId: 'app_dup', larkAppSecret: 's', disabled: true, pricing: { usdCny: 99 } },
    ]));
    expect(botRegistry.resolveBotPricingOverrides('app_dup')).toEqual({ usdCny: 7.5 });
  });

  it('uses the sole runnable row when duplicates are pending, deactivating, retired, or activating', () => {
    // No BOTMUX_BOT_INDEX and no env snapshot (offline host CLI with an empty
    // registry): non-runnable slots must not count as a second candidate.
    const cases: Array<Record<string, unknown>> = [
      { activationPending: true },
      { activationDeactivating: { jobId: 'job-1' } },
      { activationStarting: { appId: 'app_life', jobId: 'job-1' } },
      { activationCommitted: { appId: 'app_life', jobId: 'job-1' } },
      { cliId: 'gemini' },
    ];
    for (const marker of cases) {
      writeFileSync(botsFile, JSON.stringify([
        { larkAppId: 'app_life', larkAppSecret: 's', cliId: 'claude-code', pricing: { usdCny: 7.5 } },
        { larkAppId: 'app_life', larkAppSecret: 's', pricing: { usdCny: 99 }, ...marker },
      ]));
      expect(botRegistry.resolveBotPricingOverrides('app_life'), JSON.stringify(marker))
        .toEqual({ usdCny: 7.5 });
    }
  });

  it('registers costDisplay in bot-config-store and persists sparsely via card-prefs-store', async () => {
    const spec = findConfigField('costDisplay');
    expect(spec).toBeDefined();
    expect(spec?.kind).toBe('enum');
    expect(spec?.effect).toBe('immediate');
    expect(spec?.clearable).toBe(true);
    expect(spec?.enumValues).toEqual(['off', 'usd', 'cny']);

    writeFileSync(botsFile, JSON.stringify([
      { larkAppId: 'app_prefs', larkAppSecret: 's', cliId: 'claude-code' },
    ]));
    const loaded = botRegistry.loadBotConfigs();
    for (const cfg of loaded) botRegistry.registerBot(cfg);

    expect(getBotCardPrefs('app_prefs').costDisplay).toBe('off');

    const rUsd = await updateBotCardPrefs('app_prefs', { costDisplay: 'usd' });
    expect(rUsd.ok).toBe(true);
    expect(getBotCardPrefs('app_prefs').costDisplay).toBe('usd');
    expect(JSON.parse(readFileSync(botsFile, 'utf-8'))[0].costDisplay).toBe('usd');

    const rOff = await updateBotCardPrefs('app_prefs', { costDisplay: 'off' });
    expect(rOff.ok).toBe(true);
    expect(getBotCardPrefs('app_prefs').costDisplay).toBe('off');
    expect(JSON.parse(readFileSync(botsFile, 'utf-8'))[0].costDisplay).toBeUndefined();
  });
});
