import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsagePage } from '../src/dashboard/web/usage-page.js';
import { usageAnalyticsQuery, usageDateRange } from '../src/dashboard/web/usage-filters.js';
import { emptyUsageTotals } from '../src/services/usage-analytics.js';
import { emptyUsageMetrics } from '../src/services/usage-metrics.js';
import { usageMetricNumber, usageMetricShare } from '../src/dashboard/web/usage-format.js';
import type { UsageReport } from '../src/dashboard/usage-types.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const body = (totalTokens = 100): UsageReport => ({ query: { from: '2026-11-01T00:00:00Z', to: '2026-11-14T00:00:00Z', timeZone: 'Asia/Shanghai' },
  generatedAt: '2026-11-13T12:00:00Z', summary: { ...emptyUsageTotals(), totalTokens, records: 1 }, metrics: { ...emptyUsageMetrics('2026-11-13T12:00:00Z'), averageTpm: totalTokens / 2 }, trend: [], bots: [], clis: [], providers: [], botProviders: [], models: [], sessions: [], sessionCount: 0,
  options: { bots: ['bot-a'], clis: ['codex'], providers: ['ark-official'], models: ['model-a'] }, coverage: { ledgerMissing: false, filesRead: 1, invalidRecords: 0, duplicateRecords: 0, futureRecords: 0, firstRecordAt: null, lastRecordAt: null } });
// 直接 createElement(UsagePage, { initialData }) 在 tsc 下报 TS2769（本文件不在 typecheck 范围，运行时不受影响）；显式标注 props 类型。
const page = (initialData: UsageReport) => React.createElement(UsagePage as React.FC<{ initialData?: UsageReport }>, { initialData });
const response = (report: unknown, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => report, text: async () => 'error' }) as Response;
let renderer: TestRenderer.ReactTestRenderer | undefined;
const requests: { url: URL; signal?: AbortSignal | null }[] = [];
function api(override?: (url: URL) => Promise<Response> | undefined) {
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://localhost'); requests.push({ url, signal: init?.signal });
    if (url.pathname === '/api/bots') return response({ bots: [{ larkAppId: 'bot-a', botName: 'Bot A' }] });
    return override?.(url) ?? response(body(url.searchParams.has('bot') ? 5 : 100));
  }));
}
const total = () => renderer!.root.findByProps({ className: 'usage-metrics' }).findAllByType('strong')[0]!.children.join('');
const change = (id: string, value: string) => act(() => renderer!.root.findByProps({ id }).props.onChange({ target: { value } }));
const submit = () => act(async () => { renderer!.root.findByType('form').props.onSubmit({ preventDefault() {} }); });

describe('token usage page', () => {
  beforeEach(() => { requests.length = 0; vi.stubEnv('TZ', 'Asia/Shanghai'); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-13T12:00:00+08:00')); });
  afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('queries inclusive calendar days and applies bot/cli/provider/model to all panels in one response', async () => {
    api(); await act(async () => { renderer = TestRenderer.create(React.createElement(UsagePage)); });
    expect(total()).toBe('100'); requests.length = 0;
    change('usage-from', '2026-11-10'); change('usage-to', '2026-11-10');
    change('usage-bot', 'bot-a'); change('usage-cli', 'codex'); change('usage-provider', 'ark-official'); change('usage-model', 'model-a');
    expect(requests).toHaveLength(0); await submit();
    expect(requests).toHaveLength(1);
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({
      from: '2026-11-09T16:00:00.000Z', to: '2026-11-10T16:00:00.000Z', timeZone: 'Asia/Shanghai',
      bot: 'bot-a', cliId: 'codex', provider: 'ark-official', model: 'model-a',
    });
    expect(total()).toBe('5');
    expect(renderer!.root.findByProps({ 'data-usage-metric': 'average-tpm' }).findByType('strong').children.join('')).toBe('2.5');
  });

  it('ignores an old response after filters change', async () => {
    let resolve!: (response: Response) => void;
    const old = new Promise<Response>(r => { resolve = r; });
    api(url => !url.searchParams.has('bot') ? old : undefined);
    await act(async () => { renderer = TestRenderer.create(React.createElement(UsagePage)); });
    const first = requests.find(r => r.url.pathname === '/api/usage/summary')!;
    change('usage-bot', 'bot-a'); await submit(); expect(first.signal?.aborted).toBe(true); expect(total()).toBe('5');
    await act(async () => resolve(response(body(999)))); expect(total()).toBe('5');
    expect(renderer!.root.findByProps({ 'data-usage-metric': 'average-tpm' }).findByType('strong').children.join('')).toBe('2.5');
  });

  it('keeps a seeded initialData report usable when applying a different filter scope', async () => {
    // initialData 种子路径下 apply() 会在同一事件里直接 load(新快照) 并 setQuery；
    // 加载 effect 的 cleanup 不得 abort 这次刚启动的请求，否则新范围报表永不结算、loading 卡死。
    api();
    await act(async () => { renderer = TestRenderer.create(page(body(100))); });
    expect(total()).toBe('100');
    change('usage-bot', 'bot-a');
    await submit();
    const usage = requests.filter(r => r.url.pathname === '/api/usage/summary');
    expect(usage).toHaveLength(1);
    expect(usage[0]!.url.searchParams.get('bot')).toBe('bot-a');
    expect(usage[0]!.signal?.aborted).toBe(false);
    expect(total()).toBe('5');
  });

  it('does not replace a failed or missing read with a zero consumption claim', async () => {
    api(() => Promise.resolve(response({ error: 'usage_ledger_unavailable' }, false)));
    await act(async () => { renderer = TestRenderer.create(React.createElement(UsagePage)); });
    expect(total()).toBe('—'); expect(renderer!.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
    await act(async () => renderer!.unmount());
    const missing = body(0); missing.coverage.ledgerMissing = true;
    await act(async () => { renderer = TestRenderer.create(page(missing)); });
    expect(total()).toBe('—');
    expect(renderer!.root.findByProps({ 'data-usage-metric': 'average-tpm' }).findByType('strong').children.join('')).toBe('—');
  });

  it('keeps small positive rates visible and does not cap output/input ratios at 100%', async () => {
    const report = body(); report.metrics.averageTpm = .0001;
    report.metrics.cacheReadShare = .9; report.metrics.outputInputRatio = 1.5;
    await act(async () => { renderer = TestRenderer.create(page(report)); });
    const value = (id: string) => renderer!.root.findByProps({ 'data-usage-metric': id }).findByType('strong').children.join('');
    expect(value('average-tpm')).toBe('<0.01'); expect(value('cache-share')).toBe('90%'); expect(value('output-input')).toBe('150%');
    expect(usageMetricNumber(0)).toBe('0'); expect(usageMetricShare(null)).toBe('—'); expect(usageMetricShare(NaN)).toBe('—');
  });

  it('discloses excluded future records and renders unit cost, per-group rates and the peak minute in the queried zone', async () => {
    const report = body(); report.query.timeZone = 'UTC'; report.coverage.futureRecords = 2;
    Object.assign(report.metrics, { costPerMillionTokens: 4000, pricedTokenShare: .5, peakMinuteTpm: 150, peakMinuteAt: '2026-11-10T00:00:00.000Z' });
    report.bots = [{ id: 'bot-a', ...emptyUsageTotals(), totalTokens: 100, records: 1, averageTpm: 75, cacheReadShare: .4 }];
    await act(async () => { renderer = TestRenderer.create(page(report)); });
    const text = (node: TestRenderer.ReactTestInstance): string => node.children.map(c => typeof c === 'string' ? c : text(c)).join('');
    // 排除的未来记录必须有可见提示，不能静默从总量里消失。
    const notices = renderer!.root.findAll(n => n.props.className === 'usage-notice');
    expect(notices).toHaveLength(1); expect(text(notices[0]!)).toContain('2');
    const costCard = renderer!.root.findByProps({ className: 'usage-metrics' }).findAllByType('article').at(-1)!;
    const unitCost = text(costCard.findAllByType('small').at(-1)!);
    expect(unitCost).toContain(new Intl.NumberFormat(undefined, { style: 'currency', currency: 'CNY' }).format(4000)); expect(unitCost).toContain('50%');
    const botCells = renderer!.root.findAll(n => n.props.className === 'usage-table')[0]!.findByType('tbody').findAllByType('td').map(text);
    expect(botCells.slice(4, 6)).toEqual(['75', '40%']);
    // 峰值分钟按查询时区（UTC）显示，而不是浏览器时区（Asia/Shanghai）。
    const peakAt = new Date('2026-11-10T00:00:00.000Z');
    const peakHint = text(renderer!.root.findByProps({ 'data-usage-metric': 'peak-tpm' }).findByType('small'));
    expect(peakHint).toBe(peakAt.toLocaleString(undefined, { timeZone: 'UTC', timeZoneName: 'shortOffset' }));
    expect(peakHint).not.toBe(peakAt.toLocaleString(undefined, { timeZone: 'Asia/Shanghai', timeZoneName: 'shortOffset' }));
  });

  it('validates dates and supports calendar week/month presets', () => {
    expect(usageDateRange('week', new Date('2026-11-13T12:00:00+08:00'))).toEqual({ fromDate: '2026-11-09', toDate: '2026-11-13' });
    expect(usageDateRange('month', new Date('2026-11-13T12:00:00+08:00'))).toEqual({ fromDate: '2026-11-01', toDate: '2026-11-13' });
    expect(() => usageAnalyticsQuery({ fromDate: '2026-02-30', toDate: '2026-11-13', bot: '', model: '' })).toThrow();
    expect(() => usageAnalyticsQuery({ fromDate: '2026-11-14', toDate: '2026-11-13', bot: '', model: '' })).toThrow();
    vi.stubEnv('TZ', 'America/New_York');
    const dst = usageAnalyticsQuery({ fromDate: '2026-11-01', toDate: '2026-11-01', bot: '', model: '' });
    expect(dst.get('from')).toBe('2026-11-01T04:00:00.000Z');
    expect(dst.get('to')).toBe('2026-11-02T05:00:00.000Z');
  });

  it('renders agent × provider breakdown rows with resolved bot names and fallback labels', async () => {
    const report = body(300);
    report.botProviders = [
      { id: '["bot-a","codex","ark-official"]', bot: 'bot-a', cliId: 'codex', provider: 'ark-official', ...emptyUsageTotals(), inputTokens: 120, outputTokens: 80, totalTokens: 200, records: 2, averageTpm: 100, cacheReadShare: null },
      { id: '["","",""]', bot: '', cliId: '', provider: '', ...emptyUsageTotals(), inputTokens: 60, outputTokens: 40, totalTokens: 100, records: 1, averageTpm: 50, cacheReadShare: null },
    ];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UsagePage as React.FC<{ initialData?: UsageReport; initialBots?: { larkAppId: string; botName?: string }[] }>, {
        initialData: report,
        initialBots: [{ larkAppId: 'bot-a', botName: 'Alpha Bot' }],
      }));
    });
    const text = (node: TestRenderer.ReactTestInstance): string => node.children.map(c => typeof c === 'string' ? c : text(c)).join('');
    const panel = renderer!.root.findByProps({ 'data-usage-breakdown': 'agent-provider' });
    const rows = panel.findByType('tbody').findAllByType('tr');
    expect(rows).toHaveLength(2);
    expect(text(rows[0]!.findByType('th'))).toBe('Alpha Bot');
    expect(rows[0]!.findAllByType('td').slice(0, 2).map(text)).toEqual(['codex', 'ark-official']);
    expect(rows[1]!.findAllByType('td').slice(0, 2).map(text).every(cell => cell.length > 0)).toBe(true);
  });

  it('renders by-caller breakdown, sorts sessions by dialogue user, and supports caller-clustered session view', async () => {
    const report = body(900);
    report.options.callers = [
      { id: 'on_alice', name: 'Alice' },
      { id: 'ou_bob', name: 'Bob' },
    ];
    report.callers = [
      { id: 'ou_bob', name: 'Bob', openIds: ['ou_bob'], sessionCount: 1, botCount: 1, ...emptyUsageTotals(), totalTokens: 600, records: 3, averageTpm: 30, cacheReadShare: 0.5 },
      { id: 'on_alice', name: 'Alice', openIds: ['ou_a1', 'ou_a2'], sessionCount: 2, botCount: 2, ...emptyUsageTotals(), totalTokens: 300, records: 2, averageTpm: 15, cacheReadShare: 0.2 },
    ];
    report.sessions = [
      { id: 's-bob', bot: 'bot-a', title: 'Bob Session', primaryCallerId: 'ou_bob', primaryCallerName: 'Bob', callerCount: 1, ...emptyUsageTotals(), totalTokens: 600, records: 3 },
      { id: 's-alice-1', bot: 'bot-a', title: 'Alice Group', primaryCallerId: 'on_alice', primaryCallerName: 'Alice', callerCount: 3, ...emptyUsageTotals(), totalTokens: 200, records: 1 },
      { id: 's-alice-2', bot: 'bot-a', title: 'Alice Direct', primaryCallerId: 'on_alice', primaryCallerName: 'Alice', callerCount: 1, ...emptyUsageTotals(), totalTokens: 100, records: 1 },
    ];

    api();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UsagePage as React.FC<{ initialData?: UsageReport; initialBots?: { larkAppId: string; botName?: string }[] }>, {
        initialData: report,
        initialBots: [{ larkAppId: 'bot-a', botName: 'Alpha Bot' }],
      }));
    });
    const text = (node: TestRenderer.ReactTestInstance): string => node.children.map(c => typeof c === 'string' ? c : text(c)).join('');

    // By-caller panel renders default token order (Bob -> Alice), then sorts by caller name ascending (Alice -> Bob).
    const callerPanel = renderer!.root.findByProps({ 'data-usage-breakdown': 'caller' });
    expect(callerPanel.findByType('tbody').findAllByType('tr').map(tr => text(tr.findByType('th')))).toEqual([
      'Bob',
      'Alice×2 ID',
    ]);
    await act(async () => {
      callerPanel.findByProps({ 'data-sort-key': 'name' }).props.onClick();
    });
    expect(callerPanel.findByType('tbody').findAllByType('tr').map(tr => text(tr.findByType('th')))).toEqual([
      'Alice×2 ID',
      'Bob',
    ]);

    // Sessions panel sorts by dialogue user ascending (Alice sessions before Bob) and descending on second click.
    const sessionsPanel = renderer!.root.findByProps({ 'data-usage-breakdown': 'sessions' });
    await act(async () => {
      sessionsPanel.findByProps({ 'data-sort-key': 'caller' }).props.onClick();
    });
    expect(sessionsPanel.findByType('tbody').findAllByType('tr').map(tr => text(tr.findByType('th')))).toEqual([
      'Alice Group',
      'Alice Direct',
      'Bob Session',
    ]);
    await act(async () => {
      sessionsPanel.findByProps({ 'data-sort-key': 'caller' }).props.onClick();
    });
    expect(sessionsPanel.findByType('tbody').findAllByType('tr').map(tr => text(tr.findByType('th')))).toEqual([
      'Bob Session',
      'Alice Group',
      'Alice Direct',
    ]);

    // Switch to caller-clustered session view: creates 2 clusters (Bob & Alice) and sorts clusters by caller name.
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-view-clustered' }).props.onClick();
    });
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'cluster-sort-caller' }).props.onClick();
    });
    const clusters = sessionsPanel.findByProps({ 'data-usage-session-clusters': true }).findAllByType('details');
    expect(clusters.map(c => c.props['data-caller-cluster'])).toEqual(['on_alice', 'ou_bob']);

    // Clicking a caller link triggers a filtered /api/usage/summary request carrying caller=on_alice.
    await act(async () => {
      callerPanel.findByProps({ 'data-caller-id': 'on_alice' }).props.onClick();
    });
    const callerReq = requests.find(r => r.url.pathname === '/api/usage/summary' && r.url.searchParams.get('caller') === 'on_alice');
    expect(callerReq).toBeDefined();
  });

  it('renders session 4-bucket burn mix, cache hit badges, anomaly quick filters, and extended session sorts', async () => {
    const report = body(100_000);
    report.summary = {
      ...emptyUsageTotals(),
      inputTokens: 25_000,
      outputTokens: 15_000,
      cacheReadTokens: 55_000,
      cacheCreateTokens: 5_000,
      totalTokens: 100_000,
      records: 10,
      costCny: 16,
      pricedRecords: 9,
    };
    report.sessionCount = 3;
    report.sessions = [
      {
        id: 's-healthy',
        bot: 'bot-a',
        title: 'Healthy Long Session',
        primaryCallerId: 'on_alice',
        primaryCallerName: 'Alice',
        inputTokens: 2_000,
        cacheReadTokens: 25_000,
        cacheCreateTokens: 1_000,
        outputTokens: 2_000,
        totalTokens: 30_000,
        costCny: 1.5,
        pricedRecords: 4,
        records: 4,
      },
      {
        id: 's-burn',
        bot: 'bot-a',
        title: 'Cache Busting Burn',
        primaryCallerId: 'ou_bob',
        primaryCallerName: 'Bob',
        inputTokens: 23_000,
        cacheReadTokens: 2_000,
        cacheCreateTokens: 4_000,
        outputTokens: 13_000,
        totalTokens: 42_000,
        costCny: 14.5,
        pricedRecords: 5,
        records: 5,
      },
      // Legacy session with missing 4-bucket fields and null cost.
      {
        id: 's-legacy',
        bot: 'bot-a',
        title: 'Legacy No Buckets',
        primaryCallerId: 'ou_carol',
        primaryCallerName: 'Carol',
        totalTokens: 28_000,
        records: 1,
      } as unknown as UsageReport['sessions'][number],
    ];

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UsagePage as React.FC<{ initialData?: UsageReport; initialBots?: { larkAppId: string; botName?: string }[] }>, {
        initialData: report,
        initialBots: [{ larkAppId: 'bot-a', botName: 'Alpha Bot' }],
      }));
    });
    const text = (node: TestRenderer.ReactTestInstance): string => node.children.map(c => typeof c === 'string' ? c : text(c)).join('');
    const sessionsPanel = renderer!.root.findByProps({ 'data-usage-breakdown': 'sessions' });
    const rowTitles = () => sessionsPanel.findByType('tbody').findAllByType('tr').map(tr => text(tr.findByType('th')));

    // Default order by totalTokens desc: Cache Busting Burn (42k) -> Healthy Long Session (30k) -> Legacy No Buckets (28k).
    expect(rowTitles()).toEqual(['Cache Busting Burn', 'Healthy Long Session', 'Legacy No Buckets']);

    // Verify no NaN leaks for legacy rows and cache badges + anomaly tags render properly.
    const fullText = text(sessionsPanel);
    expect(fullText).not.toContain('NaN');
    const cacheBadges = sessionsPanel.findAllByProps({ 'data-session-cache-badge': '' });
    expect(cacheBadges.map(b => b.props['data-cache-health'])).toEqual(['low', 'healthy', 'unknown']);
    const anomalyBadges = sessionsPanel.findAll(n => typeof n.props['data-session-anomaly'] === 'string');
    const anomalyCodes = anomalyBadges.map(b => b.props['data-session-anomaly']);
    expect(anomalyCodes).toContain('low-cache-high-input');
    expect(anomalyCodes).toContain('high-cost-burn');

    // Sort by cacheHitRate desc -> Healthy (89.3%) -> Cache Busting (6.9%) -> Legacy (null last).
    await act(async () => {
      sessionsPanel.findByProps({ 'data-sort-key': 'cacheHitRate' }).props.onClick();
    });
    expect(rowTitles()).toEqual(['Healthy Long Session', 'Cache Busting Burn', 'Legacy No Buckets']);
    // Toggle cacheHitRate asc -> Cache Busting (worst hit) first, Legacy still last.
    await act(async () => {
      sessionsPanel.findByProps({ 'data-sort-key': 'cacheHitRate' }).props.onClick();
    });
    expect(rowTitles()).toEqual(['Cache Busting Burn', 'Healthy Long Session', 'Legacy No Buckets']);

    // Sort by costCny desc -> Cache Busting (14.5) -> Healthy (1.5) -> Legacy (null last).
    await act(async () => {
      sessionsPanel.findByProps({ 'data-sort-key': 'costCny' }).props.onClick();
    });
    expect(rowTitles()).toEqual(['Cache Busting Burn', 'Healthy Long Session', 'Legacy No Buckets']);

    // Sort by outputTokens desc -> Cache Busting (13k) -> Healthy (2k) -> Legacy (0/missing).
    await act(async () => {
      sessionsPanel.findByProps({ 'data-sort-key': 'outputTokens' }).props.onClick();
    });
    expect(rowTitles()).toEqual(['Cache Busting Burn', 'Healthy Long Session', 'Legacy No Buckets']);

    // Quick filter: low-cache surfaces only Cache Busting Burn.
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-filter-low-cache' }).props.onClick();
    });
    expect(rowTitles()).toEqual(['Cache Busting Burn']);

    // Quick filter: high-cost surfaces only Cache Busting Burn.
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-filter-high-cost' }).props.onClick();
    });
    expect(rowTitles()).toEqual(['Cache Busting Burn']);

    // Back to all & switch to clustered view, sort clusters by cost.
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-filter-all' }).props.onClick();
    });
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-view-clustered' }).props.onClick();
    });
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'cluster-sort-cost' }).props.onClick();
    });
    const clusters = sessionsPanel.findByProps({ 'data-usage-session-clusters': true }).findAllByType('details');
    expect(clusters.map(c => c.props['data-caller-cluster'])).toEqual(['ou_bob', 'on_alice', 'ou_carol']);
  });

  it('shows resettable empty state when a quick filter matches zero sessions', async () => {
    const report = body(10_000);
    report.sessionCount = 1;
    report.sessions = [
      {
        id: 's-ok',
        bot: 'bot-a',
        title: 'Clean Session',
        inputTokens: 1_000,
        cacheReadTokens: 8_500,
        cacheCreateTokens: 0,
        outputTokens: 500,
        totalTokens: 10_000,
        costCny: 0.2,
        pricedRecords: 2,
        records: 2,
      },
    ];
    await act(async () => {
      renderer = TestRenderer.create(page(report));
    });
    const sessionsPanel = renderer!.root.findByProps({ 'data-usage-breakdown': 'sessions' });
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-filter-low-cache' }).props.onClick();
    });
    expect(sessionsPanel.findAllByProps({ 'data-usage-session-filter-empty': '' })).toHaveLength(1);
    await act(async () => {
      sessionsPanel.findByProps({ 'data-action': 'sessions-filter-reset' }).props.onClick();
    });
    expect(sessionsPanel.findAllByProps({ 'data-usage-session-filter-empty': '' })).toHaveLength(0);
    expect(sessionsPanel.findByType('tbody').findAllByType('tr')).toHaveLength(1);
  });
});
