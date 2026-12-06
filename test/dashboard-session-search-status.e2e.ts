import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://session-search-status.test';
const note = { sessionId: 'content-only', title: 'Release checklist', status: 'idle', cliId: 'codex' };

describe('session content search status in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let response: 'unavailable' | 'transport' | 'ok' | 'not_allowed' | 'too_short';
  const contentQueries: string[] = [];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { CommandPalette } from './src/dashboard/web/command-palette.tsx';
        import { renderAgentWorkbenchPage } from './src/dashboard/web/agent-workbench-page.tsx';
        import { store } from './src/dashboard/web/store.ts';
        store.replaceSessionsSnapshot([
          { sessionId: 'title-only', title: 'Nightly test report', status: 'working', cliId: 'codex' },
        ], { closedCursor: null });
        const root = document.querySelector('#root');
        if (new URL(location.href).searchParams.has('palette')) {
          createRoot(root).render(createElement(CommandPalette, {
            open: true, onClose: () => {}, mac: false,
            context: { pages: [], manageDataReady: false, setLocale: () => {}, openCreateSession: () => {}, openCreateBot: () => {} },
          }));
        } else {
          renderAgentWorkbenchPage(root);
        }
      ` },
      bundle: true, write: false, format: 'esm', target: 'es2022', platform: 'browser', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    response = 'unavailable';
    contentQueries.length = 0;
    page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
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
      if (url.pathname === '/api/sessions' && url.searchParams.get('view') === 'content') {
        contentQueries.push(url.searchParams.get('q')!);
        if (response === 'transport') return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        if (response === 'ok') return route.fulfill({
          json: { contentSearch: 'ok', sessions: [note], contentMatches: [{ sessionId: note.sessionId, snippet: `Checklist for ${contentQueries.at(-1)}`, time: null }] },
        });
        return route.fulfill({ json: { contentSearch: response, sessions: [], contentMatches: [] } });
      }
      return route.fulfill({ json: { ok: true, bots: [], groups: [], enabled: false } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  it('retains title matches in Workbench and lets the same query recover from an unavailable index', async () => {
    await page.goto(`${origin}/#/agent-workbench`);
    await page.getByRole('searchbox').fill('nightly');
    const retry = page.getByRole('button', { name: '重试正文搜索' });
    await retry.waitFor({ timeout: 3500 });
    expect(await page.locator('.wb-session-list').getByText('Nightly test report', { exact: true }).isVisible()).toBe(true);
    if (process.env.BOTMUX_SESSION_SEARCH_STATUS_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_SESSION_SEARCH_STATUS_SCREENSHOT });
    }
    response = 'ok';
    await retry.click();
    await page.locator('.wb-session-list').getByText('Release checklist', { exact: true }).waitFor();
    expect(await retry.count()).toBe(0);
    expect(contentQueries).toEqual(['nightly', 'nightly']);
  });

  it('can retry a 503 from the command palette without typing the query again', async () => {
    response = 'transport';
    await page.goto(`${origin}/?palette`);
    const field = page.locator('.cmdk-input');
    await field.fill('regression');
    const retry = page.getByRole('button', { name: '重试正文搜索' });
    await retry.waitFor({ timeout: 3500 });
    response = 'ok';
    await field.press('Tab');
    expect(await retry.evaluate(button => button === document.activeElement)).toBe(true);
    await retry.press('Enter');
    await page.getByText('Release checklist', { exact: true }).waitFor();
    expect(await field.inputValue()).toBe('regression');
    expect(contentQueries).toEqual(['regression', 'regression']);
  });

  it('keeps keyboard scope navigation available while the retry button is shown', async () => {
    await page.goto(`${origin}/?palette`);
    const field = page.getByRole('combobox');
    await field.fill('regression');
    const retry = page.getByRole('button', { name: '重试正文搜索' });
    const tabs = page.getByRole('tablist');
    const all = tabs.getByRole('tab').nth(0);
    const sessions = tabs.getByRole('tab').nth(1);
    await retry.waitFor({ timeout: 3500 });
    await field.press('Tab');
    await retry.press('Shift+Tab');
    expect(await field.evaluate(input => input === document.activeElement)).toBe(true);
    expect(await all.getAttribute('aria-selected')).toBe('true');
    await field.press('Tab');
    await retry.press('Tab');
    expect(await sessions.getAttribute('aria-selected')).toBe('true');
    expect(await field.evaluate(input => input === document.activeElement)).toBe(true);
    await field.fill('a');
    response = 'too_short';
    await expect.poll(() => contentQueries).toEqual(['regression', 'a']);
    expect(await retry.count()).toBe(0);
    await field.press('Shift+Tab');
    expect(await all.getAttribute('aria-selected')).toBe('true');
  });

  it('uses metadata matches when the audience has no content-search capability', async () => {
    response = 'not_allowed';
    await page.goto(`${origin}/#/agent-workbench`);
    await page.getByRole('searchbox').fill('nightly');
    await expect.poll(() => contentQueries).toEqual(['nightly']);
    expect(await page.locator('.wb-session-list').getByText('Nightly test report', { exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole('button', { name: '重试正文搜索' }).count()).toBe(0);
  });
});
