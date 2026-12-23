import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 非文本断言：真实 dashboard CSS 仅作为 Chromium 夹具，断言只针对抽屉交互行为。
describe('session-drawer-receipts', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const origin = 'http://workbench.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
      import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
      import { store } from './src/dashboard/web/store.ts';
      localStorage.setItem('botmux.dashboard.sessions.view', 'table');
      const rows = ['Alpha', 'Beta'].map((title, index) => ({
        sessionId: title, title, scope: 'thread', chatId: 'oc_' + title, status: 'working',
        cliId: 'codex', lastMessageAt: 1_800_000_000_000 - index, feishuThreadLink: '/thread/' + title,
      }));
      store.replaceSessionsSnapshot(rows.map(row => ({ ...row, status: row.sessionId === 'Alpha' ? 'closed' : 'working',
        queued: row.sessionId === 'Beta', larkAppId: 'cli_team', chatDisplayName: row.title, chatType:'group', spawnedAt: 1_800_000_000_000 })),
        { closedCursor: null, closedTotal: 1 });
      window.addEventListener('fixture-resumed', () => store.applySse('session.update', { sessionId: 'Alpha', patch: { status: 'working' } }));
      window.addEventListener('fixture-renamed', () => store.applySse('session.update', { sessionId: 'Beta', patch: { title: 'Beta renamed' } }));
      createRoot(document.querySelector('#overlay')).render(<ConfirmModalRoot />);
      renderSessionsPage(document.querySelector('#mount'));
      ` },
      bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await page.route(origin + '/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/module.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><main id="mount"></main><div id="overlay"></div><script type="module" src="/module.js"></script>' });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it.each(['Beta', 'Alpha'])('leaves the current drawer open when the previous resume finishes after opening %s', async target => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let writes = 0;
    await page.route('**/api/sessions/Alpha/resume', async route => {
      writes++;
      await gate;
      await route.fulfill({ json: { ok: true } });
    });
    await page.goto(origin + '/#/sessions?session=Alpha');
    await page.locator('#resume-btn').click();
    await expect.poll(() => writes).toBe(1);
    await page.locator('#drawer-close').click();
    const drawer = page.locator('#drawer');
    await drawer.waitFor({ state: 'hidden' });
    if (target === 'Alpha') await page.evaluate(() => window.dispatchEvent(new Event('fixture-resumed')));
    await page.locator('tr[data-id="' + target + '"]').click();
    await drawer.getByRole('heading', { name: target, exact: true }).waitFor();
    const response = page.waitForResponse(reply => reply.url().endsWith('/Alpha/resume'));
    release();
    await response;
    await page.evaluate(() => new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame)));
    expect(await drawer.isVisible()).toBe(true);
    expect(await drawer.locator('h3').textContent()).toBe(target);
    expect(writes).toBe(1);
    if (target === 'Beta' && process.env.BOTMUX_DRAWER_RECEIPT_SCREENSHOT) {
      await drawer.screenshot({ path: process.env.BOTMUX_DRAWER_RECEIPT_SCREENSHOT });
    }
  });

  it.each(['start', 'restart'])('only dismisses the original opening when %s returns first', async firstAction => {
    const releases = new Map<string, () => void>();
    await page.route('**/api/sessions/Beta/{start,restart}', async route => {
      const action = new URL(route.request().url()).pathname.split('/').at(-1)!;
      await new Promise<void>(resolve => releases.set(action, resolve));
      await route.fulfill({ json: { ok: true } });
    });
    await page.goto(origin + '/#/sessions?session=Beta');
    const drawer = page.locator('#drawer');
    await drawer.locator('.drawer-more summary').click();
    await drawer.locator('#start-btn').click();
    await drawer.locator('#restart-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click();
    await expect.poll(() => releases.size).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-renamed')));
    await drawer.getByRole('heading', { name: 'Beta renamed' }).waitFor();
    releases.get(firstAction)!();
    await drawer.waitFor({ state: 'hidden' });
    await page.locator('tr[data-id="Beta"]').click();
    await drawer.waitFor();
    const secondAction = firstAction === 'start' ? 'restart' : 'start';
    const response = page.waitForResponse(reply => reply.url().endsWith('/Beta/' + secondAction));
    releases.get(secondAction)!();
    await response;
    await page.evaluate(() => new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame)));
    expect(await drawer.isVisible()).toBe(true);
    expect(await drawer.locator('h3').textContent()).toBe('Beta renamed');
  });

  it('closes the original drawer only after its resume succeeds', async () => {
    let writes = 0;
    await page.route('**/api/sessions/Alpha/resume', route => {
      writes++;
      return route.fulfill(writes === 1 ? { status: 409, json: { ok: false, error: 'not_closed' } } : { json: { ok: true } });
    });
    await page.goto(origin + '/#/sessions?session=Alpha');
    const drawer = page.locator('#drawer');
    await page.locator('#resume-btn').click();
    await expect.poll(() => writes).toBe(1);
    expect(await drawer.isVisible()).toBe(true);
    await page.locator('#resume-btn').click();
    await drawer.waitFor({ state: 'hidden' });
    expect(writes).toBe(2);
  });
});
