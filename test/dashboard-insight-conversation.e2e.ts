import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://insight-conversation.test';
const sessionId = 'synthetic-archived-review';
const alternateSession = 'synthetic-second-review';
const agg = { totalSpans: 0, failedSpans: 0, slowSpans: 0, failByTool: {}, phase: {}, readWriteRatio: null, compactions: 0, subagentCostShare: null };
const report = {
  sessionId, cliId: 'codex', status: 'ok', meta: { detail: 'spans', partial: false },
  agg, suggestions: [], diagnostics: [], recommendations: [], turnDiagnostics: [], turnTimeline: [], spans: [],
};
const overview = { meta: { analyzedSessions: 2 }, sessions: [
  { sessionId, cliId: 'codex', title: 'Archived review', report },
  { sessionId: alternateSession, cliId: 'codex', title: 'Another session', report: { ...report, sessionId: alternateSession } },
] };

function reply(route: Route, texts: string[] = [], hasMore = false, nextOffset = texts.length) {
  const messages = texts.map((text, index) => ({ id: text, turnIndex: index + 1, text, role: 'user' }));
  return route.fulfill({ json: { ok: true, conversation: { messages, total: nextOffset + Number(hasMore), hasMore, nextOffset } } });
}

// 非文本断言：CSS 仅交给 Chromium 渲染，不断言其文本
describe('Insights conversation replay in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let respond: (route: Route, params: URLSearchParams) => Promise<void>;
  let requests: Array<{ q: string; offset: number }>;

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
    requests = [];
    respond = route => reply(route, ['Initial message']);
    page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
    await page.route(`${origin}/**`, route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      if (url.pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (url.pathname === '/api/insights/summary') return route.fulfill({ json: { ok: true, overview } });
      if (url.pathname === `/api/sessions/${alternateSession}/insight`) return route.fulfill({ json: { ok: true, report: { ...report, sessionId: alternateSession } } });
      if (url.pathname === `/api/sessions/${sessionId}/insight`) {
        if (url.searchParams.get('detail') !== 'conversation') return route.fulfill({ json: { ok: true, report } });
        requests.push({ q: url.searchParams.get('q') ?? '', offset: Number(url.searchParams.get('offset')) });
        return respond(route, url.searchParams);
      }
      return route.fulfill({ json: { bots: [], chats: [] } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function openReplay() {
    await page.goto(`${origin}/#/insights?tab=sessions&sess=${sessionId}`);
    await page.getByRole('tab', { name: '对话回放' }).click({ timeout: 3500 });
  }

  it('settles a completed empty replay and reuses it when returning to the tab', async () => {
    respond = route => requests.length === 1 ? reply(route) : Promise.resolve();
    await openReplay();
    await page.getByText('没有匹配的消息', { exact: true }).waitFor({ timeout: 3500 });
    await page.locator('.detailtabbar [role=tab]').first().click();
    await page.getByRole('tab', { name: '对话回放' }).click();
    expect(await page.getByText('没有匹配的消息', { exact: true }).isVisible()).toBe(true);
    expect(requests).toEqual([{ q: '', offset: 0 }]);
  });

  it('lets an explicit newer search replace a pending one without using the late result', async () => {
    let held: Route | undefined;
    respond = async (route, params) => {
      if (params.get('q') === 'old') { held = route; return; }
      await reply(route, params.get('q') === 'new' ? ['New scoped result'] : ['Initial message']);
    };
    await openReplay();
    await page.getByText('Initial message', { exact: true }).waitFor({ timeout: 3500 });
    const field = page.getByPlaceholder('搜索对话内容…');
    await field.fill('old');
    await field.press('Enter');
    await expect.poll(() => !!held).toBe(true);
    await field.fill('new');
    await field.press('Enter');
    await page.getByText('New scoped result', { exact: true }).waitFor({ timeout: 3500 });
    await reply(held!, ['Old scoped result']);
    await expect.poll(() => page.getByText('New scoped result', { exact: true }).count()).toBe(1);
    expect(await page.getByText('Old scoped result', { exact: true }).count()).toBe(0);
    expect(requests.map(r => r.q)).toEqual(['', 'old', 'new']);
  });

  it('ignores the old replay when a user leaves and returns to the same session', async () => {
    let held: Route | undefined;
    respond = async (route, params) => {
      if (params.has('q')) { held = route; return; }
      await reply(route, [requests.length === 1 ? 'Initial message' : 'Current replay']);
    };
    await openReplay();
    await page.getByText('Initial message', { exact: true }).waitFor({ timeout: 3500 });
    const field = page.getByPlaceholder('搜索对话内容…');
    await field.fill('old');
    await field.press('Enter');
    await expect.poll(() => !!held).toBe(true);
    await page.locator('#insight-back').click();
    const list = page.locator('#insight-list');
    await list.getByText('Another session', { exact: true }).click();
    await page.locator('#insight-detail h2').getByText('Another session').waitFor();
    await page.locator('#insight-back').click();
    await list.getByText('Archived review', { exact: true }).click();
    await page.locator('#insight-detail h2').getByText('Archived review').waitFor();
    const delivered = page.waitForResponse(response => response.url().includes('q=old'));
    await reply(held!, ['Old replay']);
    expect(await (await delivered).finished()).toBeNull();
    await page.getByRole('tab', { name: '对话回放' }).click();
    await page.getByText('Current replay', { exact: true }).waitFor({ timeout: 3500 });
    expect(await page.getByText('Old replay', { exact: true }).count()).toBe(0);
  });

  it('waits for composition to finish before running a Chinese query', async () => {
    respond = (route, params) => reply(route, [params.get('q') ? 'Search result' : 'Initial message']);
    await openReplay();
    await page.getByText('Initial message', { exact: true }).waitFor({ timeout: 3500 });
    const field = page.getByPlaceholder('搜索对话内容…');
    await field.fill('发布');
    await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    expect(await page.getByText('Initial message', { exact: true }).isVisible()).toBe(true);
    await field.press('Enter');
    await page.getByText('Search result', { exact: true }).waitFor({ timeout: 3500 });
    expect(requests.map(r => r.q)).toEqual(['', '发布']);
  });

  it('offers explicit retry on failure and retains the loaded page when load-more fails', async () => {
    let mode: 'initial-failure' | 'first' | 'next-failure' | 'next' = 'initial-failure';
    respond = (route, params) => {
      if (mode === 'initial-failure') return route.fulfill({ status: 503, json: { error: 'temporary' } });
      if (mode === 'next-failure') return reply(route, ['will be repeated'], true, 1);
      return params.get('offset') === '0' ? reply(route, ['Earlier message'], true, 1) : reply(route, ['Later message'], false, 2);
    };
    await openReplay();
    const retry = page.getByRole('button', { name: '重试读取对话' });
    await retry.waitFor({ timeout: 3500 });
    expect(requests).toEqual([{ q: '', offset: 0 }]);
    if (process.env.BOTMUX_INSIGHT_CONVERSATION_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_INSIGHT_CONVERSATION_SCREENSHOT });
    }
    mode = 'first';
    await retry.click();
    await page.getByText('Earlier message', { exact: true }).waitFor({ timeout: 3500 });
    mode = 'next-failure';
    await page.getByRole('button', { name: /加载更多/ }).click();
    await retry.waitFor({ timeout: 3500 });
    expect(await page.getByText('Earlier message', { exact: true }).isVisible()).toBe(true);
    mode = 'next';
    await retry.click();
    await page.getByText('Later message', { exact: true }).waitFor({ timeout: 3500 });
    expect(requests.map(r => r.offset)).toEqual([0, 0, 1, 1]);
  });

  it('maps the server unavailable envelope to retry and recovers', async () => {
    let mode: 'unavailable' | 'ok' = 'unavailable';
    respond = (route) => {
      if (mode === 'unavailable') {
        return route.fulfill({ json: { ok: true, conversation: {
          status: 'transcript_missing', total: 0, hasMore: false, messages: [],
          error: { code: 'transcript_missing', message: 'transcript missing' },
        } } });
      }
      return reply(route, ['Recovered message']);
    };
    await openReplay();
    const retry = page.getByRole('button', { name: '重试读取对话' });
    await retry.waitFor({ timeout: 3500 });
    expect(await page.getByText('暂时无法读取对话。', { exact: true }).isVisible()).toBe(true);
    expect(requests).toEqual([{ q: '', offset: 0 }]);
    mode = 'ok';
    await retry.click();
    await page.getByText('Recovered message', { exact: true }).waitFor({ timeout: 3500 });
    expect(requests.map(r => r.offset)).toEqual([0, 0]);
  });
});
