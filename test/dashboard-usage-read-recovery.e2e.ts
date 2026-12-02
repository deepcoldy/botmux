import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://usage-read-recovery.test';

function usageReport(query: URLSearchParams, total: number, records = 1) {
  return {
    query: Object.fromEntries(query),
    generatedAt: '2026-12-01T00:00:00Z',
    summary: { totalTokens: total, inputTokens: total, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, records, costCny: null, pricedRecords: 0 },
    metrics: {},
    trend: [], bots: [], models: [], sessions: [], sessionCount: 0,
    coverage: { ledgerMissing: false, invalidRecords: 0, futureRecords: 0 },
    options: { bots: ['bot-a'], models: ['model-a'] },
  };
}

describe('usage report refresh in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let roster: unknown;
  let response: 'ok' | 'offline' | 'bad' | 'bad-filters' | 'bad-zone' | 'denied' | 'too-large' | 'empty-zero';
  let total: number;
  let requested: URLSearchParams[];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderUsagePage } from './src/dashboard/web/usage-page.tsx';
        renderUsagePage(document.querySelector('#root'));
      ` },
      bundle: true, write: false, format: 'esm', target: 'es2022', platform: 'browser', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    roster = { bots: [{ larkAppId: 'bot-a', botName: 'Review assistant' }] };
    response = 'ok';
    total = 100;
    requested = [];
    page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    await page.route(`${origin}/**`, route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      if (url.pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        // 非文本断言：真实 CSS 仅作为 Chromium 页面的样式夹具加载，不断言 CSS 源码文本。
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (url.pathname === '/api/bots') return route.fulfill({ json: roster });
      if (url.pathname === '/api/usage/summary') {
        requested.push(url.searchParams);
        switch (response) {
          case 'offline': return route.fulfill({ status: 503, json: { error: 'usage_ledger_unavailable' } });
          case 'bad': return route.fulfill({ contentType: 'text/html', body: '<h1>Waiting for daemon</h1>' });
          case 'denied': return route.fulfill({ status: 403, json: { error: 'host_admin_required' } });
          case 'too-large': return route.fulfill({ status: 503, json: { error: 'usage_ledger_too_large' } });
          case 'empty-zero': return route.fulfill({ json: usageReport(url.searchParams, 0, 0) });
          case 'bad-zone': return route.fulfill({ json: {
            ...usageReport(url.searchParams, total),
            query: { ...Object.fromEntries(url.searchParams), timeZone: 'Unknown/Time_Zone' },
          } });
          case 'bad-filters': return route.fulfill({ json: {
            ...usageReport(url.searchParams, total), options: { bots: { unexpected: true }, models: [] },
          } });
          case 'ok': return route.fulfill({ json: usageReport(url.searchParams, total) });
        }
      }
      return route.fulfill({ status: 404 });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function openReport(expected: string) {
    await page.goto(`${origin}/#/usage`);
    const shownTotal = page.locator('.usage-metrics strong').first();
    await expect.poll(() => shownTotal.textContent({ timeout: 1200 })).toBe(expected);
    return shownTotal;
  }

  it('keeps the last report for the same scope on a failed refresh, then refreshes it', async () => {
    const value = await openReport('100');
    const refresh = page.getByRole('button', { name: '刷新' });
    response = 'offline';
    await refresh.click();
    const alert = page.getByRole('alert');
    await alert.waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('100');
    expect(await alert.getAttribute('data-stale-report')).toBe('true');
    expect(await alert.getAttribute('data-error-code')).toBe('usage_ledger_unavailable');
    if (process.env.BOTMUX_USAGE_RECOVERY_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_USAGE_RECOVERY_SCREENSHOT });
    }
    response = 'ok';
    total = 140;
    await refresh.click();
    await expect.poll(() => value.textContent()).toBe('140');
    expect(await alert.count()).toBe(0);
    expect(requested.map(query => query.toString())).toEqual(Array(3).fill(requested[0].toString()));
  });

  it('does not display the last report as a different bot filter when that filtered request fails', async () => {
    const value = await openReport('100');
    response = 'offline';
    await page.locator('#usage-bot').selectOption('bot-a');
    await page.getByRole('button', { name: '查询' }).click();
    const alert = page.getByRole('alert');
    await alert.waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('—');
    expect(await alert.getAttribute('data-stale-report')).toBeNull();
    expect(await alert.getAttribute('data-error-code')).toBe('usage_ledger_unavailable');
    expect(await page.locator('.usage-trend .usage-empty').getAttribute('data-usage-empty')).toBe('error');
    expect(requested.at(-1)?.get('bot')).toBe('bot-a');
  });

  it('keeps usage readable when a bot display name is malformed', async () => {
    roster = { bots: [{ larkAppId: 'bot-a', botName: { invalid: true }, name: 'Fallback assistant' }] };
    await openReport('100');
    expect(await page.locator('#usage-bot option').allTextContents()).toContain('Fallback assistant');
  });

  it('keeps the confirmed report when a successful HTTP response contains an unreadable filter list', async () => {
    const value = await openReport('100');
    response = 'bad-filters';
    total = 999;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('alert').waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('100');
    expect(await page.locator('#usage-bot option').allTextContents()).toContain('Review assistant');
  });

  it('clears the previous statistics when the server explicitly denies the refreshed read', async () => {
    const value = await openReport('100');
    response = 'denied';
    await page.getByRole('button', { name: '刷新' }).click();
    const alert = page.getByRole('alert');
    await alert.waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('—');
    expect(await alert.getAttribute('data-stale-report')).toBeNull();
    expect(await alert.getAttribute('data-error-code')).toBe('host_admin_required');
  });

  it('keeps the live page usable when the report supplies an unrecognizable time zone', async () => {
    const value = await openReport('100');
    response = 'bad-zone';
    total = 999;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('alert').waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('100');
  });

  it('reads totals with unnamed bots and recovers from a malformed successful reply', async () => {
    roster = { ok: true };
    const value = await openReport('100');
    expect(await page.locator('#usage-bot option').allTextContents()).toContain('bot-a');
    response = 'bad';
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('alert').waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('100');
    response = 'ok';
    total = 200;
    await page.getByRole('button', { name: '刷新' }).click();
    await expect.poll(() => value.textContent()).toBe('200');
  });

  it('keeps the stale report and still surfaces the actionable ledger-too-large guidance', async () => {
    // 同范围刷新因账本增长返回 usage_ledger_too_large（可操作错误）：旧报表保留，
    // 但横幅必须同时给出「缩小日期范围」的具体指引，不能被通用 stale 文案吞掉。
    const value = await openReport('100');
    response = 'too-large';
    await page.getByRole('button', { name: '刷新' }).click();
    const alert = page.getByRole('alert');
    await alert.waitFor({ timeout: 3500 });
    expect(await value.textContent()).toBe('100');
    expect(await alert.getAttribute('data-stale-report')).toBe('true');
    expect(await alert.getAttribute('data-error-code')).toBe('usage_ledger_too_large');
    expect(await alert.textContent()).toContain('缩小日期范围');
  });

  it('shows the empty trend state instead of a no-data error when a zero-record report is retained', async () => {
    // 成功读取 records=0 的报表后同范围刷新失败：顶部保留 0 值报表，趋势区应显示
    // 普通空态（data-usage-empty="empty"），而不是「当前没有可用的统计结果」的加载失败文案。
    response = 'empty-zero';
    const value = await openReport('0');
    const trendEmpty = page.locator('.usage-trend .usage-empty');
    expect(await trendEmpty.getAttribute('data-usage-empty')).toBe('empty');
    expect(await trendEmpty.textContent()).toContain('暂无已记录用量');
    response = 'offline';
    await page.getByRole('button', { name: '刷新' }).click();
    const alert = page.getByRole('alert');
    await alert.waitFor({ timeout: 3500 });
    expect(await alert.getAttribute('data-stale-report')).toBe('true');
    expect(await trendEmpty.getAttribute('data-usage-empty')).toBe('empty');
    expect(await trendEmpty.textContent()).toContain('暂无已记录用量');
  });
});
