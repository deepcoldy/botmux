import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('dashboard-feedback-partial-read', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  const origin = 'http://dashboard.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { renderFeedbackPage } from './src/dashboard/web/feedback-page.tsx';
      renderFeedbackPage(document.getElementById('root'));
      ` },
      bundle: true, write: false, loader: { '.css': 'empty' }, platform: 'browser', format: 'esm', target: 'es2022',
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1100, height: 750 } });
    await page.route(origin + '/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      // 非文本断言：下面读取 src 下两份 CSS 仅作为浏览器夹具的样式内容喂给真实页面，
      // 不断言源码文本；页面行为由 Chromium 内的 DOM 与角色断言验证。
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(file => readFileSync('src/dashboard/web/' + file, 'utf8')).join('\n') });
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><main id="root"></main><script type="module" src="/entry.js"></script>' });
      if (path.endsWith('/summary')) return route.fulfill({ json: { delivered: 7, ratedDeliveries: 2, positiveRate: 1, ratingCoverage: 2/7, deliveryFailures: 0, outboxFailures: 0 } });
      if (path.endsWith('/deliveries')) return route.fulfill({ json: { items: [{ deliveryId: 'delivery-A', createdAt: '2026-11-20' }] } });
      if (path.includes('/feedback/analytics/')) return route.fulfill({ json: { items: [] } });
      if (path === '/api/bots') return route.fulfill({ json: { bots: [] } });
      return route.fulfill({ json: { ok: true } });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it('retains confirmed deliveries and totals when only the trend service is unavailable', async () => {
    let failed = true;
    await page.route('**/analytics/trend?**', route => failed
      ? route.fulfill({ status: 503, body: 'Temporary failure' })
      : route.fulfill({ json: { items: [{ bucket: '2026-11-20', ratings: 2, positive: 2, negative: 0 }] } }));
    await page.goto(origin);
    await page.getByRole('alert').waitFor();
    expect(await page.locator('.feedback-kpis strong').first().textContent()).toBe('7');
    expect(await page.locator('.feedback-deliveries code').allTextContents()).toEqual(['delivery-A']);
    if (process.env.BOTMUX_FEEDBACK_PARTIAL_SCREENSHOT) await page.locator('.feedback-page').screenshot({ path: process.env.BOTMUX_FEEDBACK_PARTIAL_SCREENSHOT });
    const retry = page.getByRole('button', { name: /重试|retry/i });
    failed = false;
    await retry.click();
    await page.locator('.feedback-bar').getByText('2026-11-20', { exact: true }).waitFor();
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('does not display an empty inventory when the delivery response is malformed', async () => {
    await page.route('**/analytics/deliveries?**', route => route.fulfill({ json: { ok: true } }));
    await page.goto(origin);
    await expect.poll(() => page.locator('.feedback-kpis strong').first().allTextContents()).toEqual(['7']);
    expect(await page.getByRole('alert').count()).toBe(1);
    expect(await page.locator('.feedback-deliveries + p').count()).toBe(0);
  });
  it('keeps the last confirmed page on a repeated cursor and can retry without duplicating its records', async () => {
    let attempts = 0;
    await page.route('**/analytics/deliveries?**', route => {
      const next = new URL(route.request().url()).searchParams.has('cursor');
      if (next) attempts++;
      return route.fulfill({ json: {
        items: [{ deliveryId: next && attempts > 1 ? 'Second' : 'First', createdAt: '2026-11-20' }],
        nextCursor: next && attempts > 1 ? null : 'second-page',
      } });
    });
    await page.goto(origin);
    const more = page.locator('.feedback-more');
    await more.click();
    await page.getByRole('alert').waitFor();
    expect(await page.locator('.feedback-deliveries code').allTextContents()).toEqual(['First']);
    await more.click();
    await page.getByText('Second', { exact:true }).waitFor();
    expect(await page.locator('.feedback-deliveries code').allTextContents()).toEqual(['First', 'Second']);
    expect(attempts).toBe(2);
  });

  it('clears the earlier report when a refreshed section denies access', async () => {
    let denied = false;
    await page.route('**/analytics/reasons?**', route => denied
      ? route.fulfill({ status: 403, body: 'Forbidden' }) : route.fulfill({ json: { items: [] } }));
    await page.goto(origin);
    await page.getByText('delivery-A', { exact:true }).waitFor();
    denied = true;
    await page.locator('.feedback-filters button[type="submit"]').click();
    await page.getByRole('alert').waitFor();
    expect(await page.locator('.feedback-kpis strong').first().textContent()).toBe('—');
    expect(await page.locator('.feedback-deliveries code').count()).toBe(0);
  });

  it('lists malformed summary and trend payloads as unavailable while keeping valid sections', async () => {
    await page.route('**/analytics/summary?**', route => route.fulfill({ json: {
      delivered: '7', ratedDeliveries: 2, positiveRate: 1, ratingCoverage: 0.5, deliveryFailures: 0, outboxFailures: 0,
    } }));
    await page.route('**/analytics/trend?**', route => route.fulfill({ json: { items: [
      { bucket: '2026-11-20', ratings: '2', positive: 2, negative: 0 },
    ] } }));
    await page.goto(origin);
    await page.getByRole('alert').waitFor();
    expect(await page.locator('.feedback-deliveries code').allTextContents()).toEqual(['delivery-A']);
    expect(await page.locator('.feedback-kpis strong').first().textContent()).toBe('—');
    expect(await page.locator('.feedback-bar').count()).toBe(0);
    expect(await page.getByRole('alert').first().textContent()).toMatch(/暂时无法读取|Temporarily unavailable/);
  });

  it('shows the bot-roster fallback notice when the roster payload is malformed', async () => {
    await page.route('**/api/bots', route => route.fulfill({ json: { bots: [{ larkAppId: 123 }] } }));
    await page.goto(origin);
    const notice = page.getByText(/机器人列表加载失败|Could not load the bot list/);
    await notice.waitFor();
    // 花名册通知与统计请求并行结算，不能用通知出现的时刻推断 KPI 已渲染。
    await expect.poll(() => page.locator('.feedback-kpis strong').first().allTextContents()).toEqual(['7']);
  });

  it('shows a localized message when load-more is denied with an empty body', async () => {
    await page.route('**/analytics/deliveries?**', route => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (!cursor) {
        return route.fulfill({ json: { items: [{ deliveryId: 'delivery-A', createdAt: '2026-11-20' }], nextCursor: 'page-2' } });
      }
      return route.fulfill({ status: 403, body: '' });
    });
    await page.goto(origin);
    await page.locator('.feedback-more').waitFor();
    await page.locator('.feedback-more').click();
    const alert = page.getByRole('alert');
    await alert.first().waitFor();
    expect(await alert.count()).toBe(1);
    // 中英文备选都要与 i18n.ts 的实际文案一致（R3 nit）；夹具浏览器当前渲染中文。
    expect(await alert.first().textContent()).toMatch(/没有权限读取反馈数据|do not have permission to read feedback data/i);
  });
});
