import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://insight-summary-refresh.test';
const sessionId = 'synthetic-release-review';
const agg = { totalSpans: 1, failedSpans: 0, slowSpans: 0, failByTool: {}, phase: {}, readWriteRatio: null, compactions: 0, subagentCostShare: null };
const report = {
  sessionId, cliId: 'codex', status: 'ok', meta: { detail: 'spans', partial: false },
  agg, suggestions: [], diagnostics: [], recommendations: [], turnDiagnostics: [], turnTimeline: [], spans: [],
};

function overview(title: unknown, aggValue: unknown = agg) {
  return { ok: true, overview: { meta: { analyzedSessions: 1 }, sessions: [
    { sessionId, cliId: 'codex', title, report: { ...report, agg: aggValue }, workingDir: '/fixture/release-review' },
  ] } };
}

describe('Insights summary refresh in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let title: string;
  let response: 'good' | 'offline' | 'malformed' | 'denied' | 'hold' | 'bad-row' | 'bad-aggregate' | 'bad-suggestion';
  let held: Route[];
  let holdDetail: boolean;
  let detail: Route | undefined;
  let summaryUrls: string[];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderInsightsPage } from './src/dashboard/web/insights-page.tsx';
        renderInsightsPage(document.querySelector('#root'));
      ` },
      bundle: true, write: false, format: 'esm', target: 'es2022', platform: 'browser', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    title = 'Archived release review';
    response = 'good';
    held = [];
    holdDetail = false;
    detail = undefined;
    summaryUrls = [];
    page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    await page.route(`${origin}/**`, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      // 非文本断言：真实 Dashboard 样式只交给 Chromium 作截图。
      if (pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (pathname === '/api/insights/summary') {
        summaryUrls.push(route.request().url());
        if (response === 'offline') return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
        if (response === 'denied') return route.fulfill({ status: 403, json: { error: 'host_admin_required' } });
        if (response === 'hold') { held.push(route); return Promise.resolve(); }
        if (response === 'malformed') return route.fulfill({ json: { ok: true, overview: {
          meta: { analyzedSessions: 1 }, sessions: { invalid: true },
        } } });
        if (response === 'bad-row') return route.fulfill({ json: overview({ toString: null }) });
        if (response === 'bad-aggregate') return route.fulfill({ json: overview(title, 'not a report aggregate') });
        if (response === 'bad-suggestion') {
          const body = overview(title);
          (body.overview.sessions[0]!.report as unknown as { suggestions: unknown[] }).suggestions = [null];
          return route.fulfill({ json: body });
        }
        return route.fulfill({ json: overview(title) });
      }
      if (pathname === `/api/sessions/${sessionId}/insight`) {
        if (holdDetail) { detail = route; return Promise.resolve(); }
        return route.fulfill({ json: { ok: true, report } });
      }
      return route.fulfill({ json: { bots: [], chats: [] } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function openDetails() {
    await page.goto(`${origin}/#/insights?tab=sessions&sess=${sessionId}`);
    const render = page.locator('#insight-detail h2');
    await expect.poll(() => render.textContent({ timeout: 1800 })).toBe(title);
    return render;
  }

  it('uses the SWR-friendly read on mount and forces revalidation from the refresh button', async () => {
    await openDetails();
    expect(summaryUrls).toHaveLength(1);
    expect(new URL(summaryUrls[0]!).searchParams.has('refresh')).toBe(false);

    await page.locator('#insight-refresh').click();
    await expect.poll(() => summaryUrls.length).toBe(2);
    expect(new URL(summaryUrls[1]!).searchParams.get('refresh')).toBe('1');
  });

  it.each(['offline', 'malformed', 'bad-row', 'bad-aggregate', 'bad-suggestion'] as const)('keeps the selected session and marks prior results after a %s response', async fault => {
    const heading = await openDetails();
    const before = title;
    const refresh = page.locator('#insight-refresh');
    response = fault;
    await refresh.click({ timeout: 3500 });
    const previous = page.getByTestId('insight-showing-previous');
    await previous.waitFor({ timeout: 3500 });
    expect(await heading.textContent()).toBe(before);
    if (process.env.BOTMUX_INSIGHTS_SUMMARY_SCREENSHOT && fault === 'offline') {
      await page.screenshot({ path: process.env.BOTMUX_INSIGHTS_SUMMARY_SCREENSHOT, animations: 'disabled' });
    }
    response = 'good';
    title = 'Updated archived release review';
    await refresh.click();
    await expect.poll(() => heading.textContent()).toBe(title);
    expect(await previous.count()).toBe(0);
  });

  it('does not revive authorized details from an in-flight request after access is denied', async () => {
    holdDetail = true;
    const heading = await openDetails();
    await expect.poll(() => !!detail).toBe(true);
    response = 'denied';
    await page.locator('#insight-refresh').click({ timeout: 3500 });
    await heading.waitFor({ state: 'hidden', timeout: 3500 });
    const delivered = page.waitForResponse(res => new URL(res.url()).pathname === `/api/sessions/${sessionId}/insight`);
    await detail!.fulfill({ json: { ok: true, report } });
    expect(await (await delivered).finished()).toBeNull();
    expect(await heading.count()).toBe(0);
    expect(await page.locator('.detailtabbar').count()).toBe(0);
  });

  it.each([false, true])('applies only the latest overlapping refresh, latestDenied=%s', async latestDenied => {
    const heading = await openDetails();
    response = 'hold';
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('#insight-refresh')!;
      button.click();
      button.click();
    });
    await expect.poll(() => held.length).toBe(2);
    const { pathname } = new URL(held[1].request().url());
    const deny = (route: Route) => route.fulfill({ status: 403, json: { error: 'host_admin_required' } });
    const good = (route: Route) => route.fulfill({ json: overview('Newest authorized report') });
    await (latestDenied ? deny(held[1]) : good(held[1]));
    if (latestDenied) await heading.waitFor({ state: 'hidden', timeout: 3500 });
    else await expect.poll(() => heading.textContent()).toBe('Newest authorized report');
    const delivered = page.waitForResponse(res => new URL(res.url()).pathname === pathname);
    await (latestDenied ? good(held[0]) : deny(held[0]));
    expect(await (await delivered).finished()).toBeNull();
    if (latestDenied) {
      expect(await heading.count()).toBe(0);
      // The stale older success must not restore the list/overview after the
      // newest denial cleared the page (pins the success-generation guard).
      await expect.poll(() => page.locator('#insight-list-subtitle').textContent({ timeout: 3500 })).toMatch(/0\/0/);
      expect(await page.getByText('Newest authorized report').count()).toBe(0);
    } else {
      expect(await heading.textContent()).toBe('Newest authorized report');
    }
  });

  it('does not keep displaying the last report after an explicit access denial', async () => {
    const heading = await openDetails();
    response = 'denied';
    await page.locator('#insight-refresh').click({ timeout: 3500 });
    await heading.waitFor({ state: 'hidden', timeout: 3500 });
    expect(await page.getByTestId('insight-showing-previous').count()).toBe(0);
  });

  it.each([
    ['newest-503-then-old-403', 'transient-first'] as const,
    ['newest-pending-then-old-403', 'pending-newest'] as const,
  ])('clears retained data when an older refresh answers 403 after %s, and a later newest success recovers', async (_label, mode) => {
    const heading = await openDetails();
    response = 'hold';
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('#insight-refresh')!;
      button.click();
      button.click();
    });
    await expect.poll(() => held.length).toBe(2);
    const older = held[0]!;
    const newer = held[1]!;
    const deny403 = (route: Route) => route.fulfill({ status: 403, json: { error: 'host_admin_required' } });
    const fail503 = (route: Route) => route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    const good = (route: Route) => route.fulfill({ json: overview('Recovered after denial') });

    if (mode === 'transient-first') {
      // Newest refresh fails transiently: the PR keeps the previous data.
      await fail503(newer);
      await page.getByTestId('insight-showing-previous').waitFor({ timeout: 3500 });
      expect(await heading.textContent()).toBe('Archived release review');
      // The older refresh then carries the definitive authorization denial.
      await deny403(older);
    } else {
      // Newest refresh is still pending when the older one's 403 arrives.
      await deny403(older);
    }

    await heading.waitFor({ state: 'hidden', timeout: 3500 });
    expect(await heading.count()).toBe(0);
    expect(await page.locator('.detailtabbar').count()).toBe(0);
    expect(await page.getByTestId('insight-showing-previous').count()).toBe(0);
    await expect.poll(() => page.locator('#insight-list-subtitle').textContent({ timeout: 3500 })).toMatch(/0\/0/);
    expect(await page.getByText('Archived release review').count()).toBe(0);
    await expect.poll(() => page.locator('#insight-status').textContent({ timeout: 3500 })).toContain('host_admin_required');

    if (mode === 'pending-newest') {
      // The still-pending newest refresh is authorized and restores the list.
      await good(newer);
      await expect.poll(() => page.getByText('Recovered after denial').count(), { timeout: 5000 }).toBeGreaterThan(0);
      await expect.poll(() => page.locator('#insight-list-subtitle').textContent({ timeout: 3500 })).toMatch(/1\/1/);
    }
  });
});
