import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('dashboard-create-session-receipt', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  const origin = 'http://dashboard.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { store } from './src/dashboard/web/store.ts';
      import { ui } from './src/dashboard/web/ui.ts';
      import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ToastStack } from './src/dashboard/web/toast.tsx';
      ui.authed = true;
      store.replaceSessionsSnapshot([]);
      renderSessionsPage(document.getElementById('root'));
      createRoot(document.getElementById('toasts')).render(<ToastStack />);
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
        body: '<link rel="stylesheet" href="/style.css"><main id="root"></main><div id="toasts"></div><dialog id="create-session-modal" class="create-session-modal"></dialog><script type="module" src="/entry.js"></script>' });
      if (path.startsWith('/api/')) return route.fulfill({ json: { ok: true, bots: [{ larkAppId: 'cli_fixture', botName: 'Fixture bot' }], chats: [], failures: [] } });
      return route.fulfill({ json: { ok: true } });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it.each([false, true])('keeps a reopened draft when a previous submission succeeds (keep open %s)', async keepOpen => {
    const posts: string[] = [];
    let finish!: () => void;
    await page.route('**/api/sessions/create', async route => {
      posts.push(route.request().postDataJSON().content);
      await new Promise<void>(resolve => { finish = resolve; });
      await route.fulfill({ json: { ok: true, spawned: [{ sessionId: 'alpha' }] } });
    });
    await page.goto(origin + '/#/sessions');
    const open = page.locator('.create-session-btn');
    await open.click();
    const draft = page.locator('#create-session-modal textarea');
    await draft.fill('Original task');
    await page.locator('input[name="keepOpen"]').setChecked(keepOpen);
    await page.getByText('Fixture bot', { exact: true }).first().click();
    await page.locator('.cs-submit').click();
    await expect.poll(() => posts.length).toBe(1);
    await page.locator('#cs-cancel').click();
    await open.click();
    await draft.fill('New unsent draft');
    const reply = page.waitForResponse(response => response.url().endsWith('/sessions/create'));
    finish();
    await reply;
    await page.evaluate(() => new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame)));
    expect(await draft.count()).toBe(1);
    expect(await draft.inputValue()).toBe('New unsent draft');
    expect(posts).toEqual(['Original task']);
    await page.locator('#toasts').getByText(/Original task/).waitFor();
    if (!keepOpen && process.env.BOTMUX_CREATE_RECEIPT_SCREENSHOT) await page.screenshot({ path: process.env.BOTMUX_CREATE_RECEIPT_SCREENSHOT });
  });
  it('preserves the new in-flight submission and attributes a late error to its original task', async () => {
    const finish = new Map<string, () => void>();
    await page.route('**/api/sessions/create', async route => {
      const title = route.request().postDataJSON().content;
      await new Promise<void>(resolve => finish.set(title, resolve));
      await route.fulfill(title === 'Former task' ? { status: 503, json: { error: 'unavailable' } } : { json: { ok: true, spawned: [] } });
    });
    await page.goto(origin + '/#/sessions');
    const open = page.locator('.create-session-btn');
    const submit = page.locator('.cs-submit');
    async function begin(title: string) {
      await open.click();
      await page.locator('#create-session-modal textarea').fill(title);
      await page.getByText('Fixture bot', {exact:true}).first().click();
      await page.locator('input[name="keepOpen"]').uncheck();
      await submit.click();
      await expect.poll(() => finish.has(title)).toBe(true);
    }
    await begin('Former task');
    await page.locator('#cs-cancel').click();
    await begin('New task');
    finish.get('Former task')!();
    await page.locator('#toasts').getByText(/Former task.*unavailable/).waitFor();
    expect(await submit.isDisabled()).toBe(true);
    finish.get('New task')!();
    await page.locator('#cs-done').waitFor();
    expect([...finish.keys()]).toEqual(['Former task','New task']);
  });
});
