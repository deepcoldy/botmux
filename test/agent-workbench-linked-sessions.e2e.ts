import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { selectSessionPage } from '../src/dashboard/session-pagination.js';

const origin = 'http://workbench-link.test';
const rows = Array.from({ length: 73 }, (_, i) => ({
  sessionId: `case-${i}`, status: i === 72 ? 'working' : 'closed',
  title: i === 0 ? 'Earlier release investigation' : `Fixture task ${i}`,
  chatId: 'oc_fixture', larkAppId: 'cli_demo', botName: 'Release Bot', cliId: 'codex', lastMessageAt: 1700000000000 + i,
}));

describe('links to older Workbench sessions', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let failLookup: boolean;
  let holdLookup: Promise<void> | undefined;
  const queries: string[] = [];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { bootstrap } from './src/dashboard/web/store.ts';
        import { renderAgentWorkbenchPage } from './src/dashboard/web/agent-workbench-page.tsx';
        import { renderAgentWorkbenchDockPage } from './src/dashboard/web/agent-workbench-dock-page.tsx';
        window.EventSource = class { addEventListener() {} close() {} };
        const dock = location.hash.startsWith('#/agent-workbench-dock');
        (dock ? renderAgentWorkbenchDockPage : renderAgentWorkbenchPage)(document.getElementById('root'));
        void bootstrap({ canReadSchedules: () => false });
      ` },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    failLookup = false;
    holdLookup = undefined;
    queries.length = 0;
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route(`${origin}/**`, async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (url.pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (url.pathname === '/api/sessions') {
        queries.push(url.search);
        if (url.searchParams.get('view') === 'single') {
          await holdLookup;
          if (failLookup) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        }
        return route.fulfill({ json: selectSessionPage(rows, url.searchParams) });
      }
      return route.fulfill({ json: { ok: true, enabled: false } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  it.each([
    ['agent-workbench', '.wb-session-row.is-selected'],
    ['agent-workbench-dock', '.wb-dock-selected'],
  ])('uses the bounded single-session read when opening a bookmarked %s', async (route, title) => {
    await page.goto(`${origin}/#/${route}/case-0`);
    await page.locator(title).getByText('Earlier release investigation', { exact: true }).waitFor({ timeout: 3500 });
    expect(queries).toEqual(['?view=board', '?view=single&sessionId=case-0']);
    if (route === 'agent-workbench-dock') {
      // The dock's action card follows the link, but the shared list must also
      // scroll the resolved row into view instead of leaving it virtualized out.
      const dockRow = page.locator('.wb-session-list .wb-session-row.is-selected')
        .getByText('Earlier release investigation', { exact: true });
      await dockRow.waitFor({ timeout: 3500 });
      expect(await dockRow.evaluate(el => {
        const row = el.getBoundingClientRect();
        const list = el.closest('.wb-session-list')!.getBoundingClientRect();
        return list.top <= row.top && row.bottom <= list.bottom;
      })).toBe(true);
    }
    if (route === 'agent-workbench' && process.env.BOTMUX_WORKBENCH_LINK_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_WORKBENCH_LINK_SCREENSHOT });
    }
  });

  it('lets a temporarily unavailable lookup retry while keeping the bookmark', async () => {
    failLookup = true;
    await page.goto(`${origin}/#/agent-workbench/case-0`);
    const retry = page.getByRole('button', { name: '重试读取会话' });
    await retry.waitFor({ timeout: 3500 });
    failLookup = false;
    await retry.click();
    await page.locator('.wb-session-row.is-selected').getByText('Earlier release investigation', { exact: true }).waitFor({ timeout: 3500 });
    expect(queries).toEqual(['?view=board', '?view=single&sessionId=case-0', '?view=single&sessionId=case-0']);
    expect(new URL(page.url()).hash).toBe('#/agent-workbench/case-0');
  });

  it('uses the board snapshot without an extra lookup for a present row', async () => {
    await page.goto(`${origin}/#/agent-workbench/case-72`);
    await page.locator('.wb-session-row.is-selected').getByText('Fixture task 72', { exact: true }).waitFor({ timeout: 3500 });
    expect(queries).toEqual(['?view=board']);
  });

  it('opens a bookmarked old row on mobile while preserving the saved collapsed preference', async () => {
    await page.setViewportSize({ width: 400, height: 780 });
    await page.addInitScript(() => localStorage.setItem('botmux.agent-workbench.collapsed.v1', '["recent"]'));
    await page.goto(`${origin}/#/agent-workbench/case-0`);
    const selected = page.locator('.wb-session-row.is-selected').getByText('Earlier release investigation', { exact: true });
    await selected.waitFor({ timeout: 3500 });
    expect(await selected.evaluate(el => {
      const row = el.getBoundingClientRect();
      const list = el.closest('.wb-session-list')!.getBoundingClientRect();
      return list.top <= row.top && row.bottom <= list.bottom;
    })).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('botmux.agent-workbench.collapsed.v1'))).toBe('["recent"]');
    await page.locator('.wb-session-list').evaluate(list => { list.scrollTop = 0; });
    await page.locator('.wb-session-group-toggle').filter({ hasText: '进行中' }).click();
    expect(await page.evaluate(() => localStorage.getItem('botmux.agent-workbench.collapsed.v1'))).toBe('["recent","active"]');
  });

  it('does not surface a previous bookmark error after the reader selects another row', async () => {
    let finishLookup!: () => void;
    holdLookup = new Promise(resolve => { finishLookup = resolve; });
    try {
      failLookup = true;
      await page.goto(`${origin}/#/agent-workbench/case-0`);
      await expect.poll(() => queries).toContain('?view=single&sessionId=case-0');
      await page.getByRole('listbox').press('ArrowDown');
      const selected = page.locator('.wb-session-row.is-selected').getByText('Fixture task 72', { exact: true });
      await selected.waitFor();
      const received = page.waitForResponse(response => response.url().includes('view=single'));
      finishLookup();
      await (await received).finished();
      expect(await selected.isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: '重试读取会话' }).count()).toBe(0);
      expect(new URL(page.url()).hash).toBe('#/agent-workbench/case-72');
    } finally {
      finishLookup();
    }
  });

  it('shows a neutral unavailable state for a missing link in the mobile Dock', async () => {
    await page.setViewportSize({ width: 400, height: 780 });
    await page.goto(`${origin}/#/agent-workbench-dock/unknown-session`);
    const actions = page.locator('.wb-dock-actions');
    await actions.getByText('无法查看链接指向的会话。', { exact: true }).waitFor();
    expect(await actions.getByRole('button', { name: '重试读取会话' }).isVisible()).toBe(true);
    expect(queries).toEqual(['?view=board', '?view=single&sessionId=unknown-session']);
  });

  it('locates a linked row after expanding the initially collapsed desktop rail', async () => {
    await page.addInitScript(() => localStorage.setItem('botmux.agent-workbench.rail.v1',
      JSON.stringify({ version: 1, railWidth: 310, railCollapsed: true })));
    await page.goto(`${origin}/#/agent-workbench/case-0`);
    await page.locator('.wb-session-rail.is-collapsed').waitFor();
    await page.locator('.wb-workspace-title').getByText('Earlier release investigation', { exact: true }).waitFor({ state: 'attached' });
    expect(queries).toEqual(['?view=board', '?view=single&sessionId=case-0']);

    await page.getByRole('button', { name: '展开会话列表' }).click();
    const selected = page.locator('.wb-session-list .wb-session-row.is-selected')
      .getByText('Earlier release investigation', { exact: true });
    await selected.waitFor({ timeout: 3500 });
    expect(await selected.evaluate(el => {
      const row = el.getBoundingClientRect();
      const list = el.closest('.wb-session-list')!.getBoundingClientRect();
      return list.top <= row.top && row.bottom <= list.bottom;
    })).toBe(true);
  });

  it('shows the retry control with a collapsed desktop rail', async () => {
    failLookup = true;
    await page.addInitScript(() => localStorage.setItem('botmux.agent-workbench.rail.v1',
      JSON.stringify({ version: 1, railWidth: 310, railCollapsed: true })));
    await page.goto(`${origin}/#/agent-workbench/case-0`);
    await page.locator('.wb-session-rail.is-collapsed').waitFor();
    await page.getByRole('button', { name: '重试读取会话' }).waitFor({ timeout: 3500 });
    expect(await page.locator('.wb-session-rail.is-collapsed').isVisible()).toBe(true);
  });
});
