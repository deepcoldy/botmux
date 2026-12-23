import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('dashboard-whiteboard-detail-read', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  const origin = 'http://dashboard.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { renderWhiteboardsPage } from './src/dashboard/web/whiteboards-page.tsx';
      renderWhiteboardsPage(document.getElementById('root'));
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
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(file => readFileSync('src/dashboard/web/' + file, 'utf8')).join('\n') });
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><main id="root"></main><script type="module" src="/entry.js"></script>' });
      if (path === '/api/whiteboards') return route.fulfill({ json: { enabled: true, whiteboards:
        ['Alpha', 'Beta'].map(id => ({ id, title: id, scope: 'local', path: '/tmp/' + id, updatedAt: '2026-10-01', logCount: 0 })) } });
      if (path === '/api/whiteboards/Alpha') return route.fulfill({ json: { ok: true, content: 'First board notes' } });
      if (path === '/api/groups') return route.fulfill({ json: { chats: [] } });
      return route.fulfill({ json: { ok: true } });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it.each(['http', 'shape', 'network', 'wrong board'])('lets the reader retry the selected whiteboard after %s failure', async failure => {
    let reads = 0;
    await page.route('**/api/whiteboards/Beta', route => {
      reads++;
      if (reads > 1) return route.fulfill({ json: { ok: true, content: 'Second board notes' } });
      if (failure === 'network') return route.abort();
      if (failure === 'http') return route.fulfill({ status: 503, json: { error: 'unavailable' } });
      return route.fulfill({ json: failure === 'wrong board' ? { id: 'Alpha', content: 'Not Beta' } : { ok: true } });
    });
    await page.goto(origin + '/#/whiteboards/Alpha');
    await page.getByText('First board notes').waitFor();
    await page.locator('[data-whiteboard-id="Beta"]').click();
    await expect.poll(() => reads).toBe(1);
    const detail = page.locator('#whiteboard-detail');
    const retry = detail.getByRole('button', { name: /重试|retry/i });
    await expect.poll(() => retry.count()).toBe(1);
    expect(await detail.locator('[data-delete-whiteboard]').count()).toBe(0);
    if (failure === 'http' && process.env.BOTMUX_WHITEBOARD_DETAIL_SCREENSHOT) await page.locator('.wb-split').screenshot({ path: process.env.BOTMUX_WHITEBOARD_DETAIL_SCREENSHOT });
    await retry.click();
    await detail.getByText('Second board notes').waitFor();
    expect(reads).toBe(2);
  });
  it('keeps the empty-but-confirmed board selected when an earlier detail returns late', async () => {
    let finish!: () => void;
    await page.route('**/api/whiteboards/Alpha', async route => {
      await new Promise<void>(resolve => { finish = resolve; });
      await route.fulfill({ status: 503, json: { error: 'unavailable' } });
    });
    await page.route('**/api/whiteboards/Beta', route => route.fulfill({ json: { id: 'Beta', content: '' } }));
    await page.goto(origin + '/#/whiteboards');
    await page.locator('[data-whiteboard-id="Alpha"]').click();
    await expect.poll(() => Boolean(finish)).toBe(true);
    await page.locator('[data-whiteboard-id="Beta"]').click();
    const detail = page.locator('#whiteboard-detail');
    await detail.getByText('（暂无内容）').waitFor();
    const reply = page.waitForResponse(r => r.url().endsWith('/whiteboards/Alpha'));
    finish(); await reply;
    await page.evaluate(() => new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame)));
    expect(await detail.getByRole('heading', { name: 'Beta' }).count()).toBe(1);
    expect(await detail.getByRole('alert').count()).toBe(0);
    expect(await detail.locator('[data-delete-whiteboard]').isVisible()).toBe(true);
  });
});
