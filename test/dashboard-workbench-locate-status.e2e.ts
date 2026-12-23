import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('workbench-locate-status', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const origin = 'http://workbench.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { WorkbenchSessionList } from './src/dashboard/web/agent-workbench-session-list.tsx';
      import { createWorkbenchApi } from './src/dashboard/web/agent-workbench-api.ts';
      const rows = ['Alpha', 'Beta'].map((title, index) => ({
        sessionId: title, title, scope: 'thread', chatId: 'oc_' + title, status: 'working',
        cliId: 'codex', lastMessageAt: 1_800_000_000_000 - index, feishuThreadLink: '/thread/' + title,
      }));
      const api = createWorkbenchApi();
      createRoot(document.querySelector('#mount')).render(<WorkbenchSessionList sessions={rows} online
        selectedSessionId="Alpha" onSelect={() => {}} onOpenTerminal={() => {}}
        onLocate={id => api.locateSession(id)} />);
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
        body: '<link rel="stylesheet" href="/style.css"><style>#mount .wb-session-rail{width:min(480px,100vw);height:540px}</style><main id="mount"></main><script type="module" src="/module.js"></script>' });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it('waits for a receipt even past 30 seconds, and lets other topics locate independently', async () => {
    let finish!: () => void;
    let requests = 0;
    const response = new Promise<void>(resolve => { finish = resolve; });
    await page.route('**/api/sessions/*/locate', async route => {
      requests++;
      if (route.request().url().includes('/Alpha/')) await response;
      await route.fulfill({ json: { ok: true } });
    });
    await page.clock.install();
    await page.goto(origin);
    const buttons = page.locator('.wb-session-row-action.is-locate');
    await buttons.first().focus();
    await buttons.first().click();
    await expect.poll(() => requests).toBe(1);
    expect(await buttons.first().textContent()).toBe('发送中');
    await page.clock.fastForward(31_000);
    expect(await buttons.first().isDisabled()).toBe(true);
    await buttons.nth(1).focus();
    await buttons.nth(1).click();
    await expect.poll(() => buttons.nth(1).textContent()).toBe('已发送');
    expect(requests).toBe(2);
    finish();
    await expect.poll(() => buttons.first().textContent()).toBe('已发送');
    await page.clock.fastForward(31_000);
    expect(await buttons.first().isEnabled()).toBe(true);
    expect(requests).toBe(2);
  });

  it('identifies a rate-limited marker as unsent and permits retry only on request', async () => {
    let requests = 0;
    await page.route('**/api/sessions/*/locate', route => {
      requests++;
      return requests === 1
        ? route.fulfill({ status: 429, headers: { 'retry-after': '5' }, json: { ok: false, error: 'rate_limited' } })
        : route.fulfill({ json: { ok: true } });
    });
    await page.clock.install();
    await page.goto(origin);
    const button = page.locator('.wb-session-row-action.is-locate').first();
    await button.focus();
    await button.click();
    await expect.poll(() => button.getAttribute('title')).toContain('rate_limited');
    expect(await button.isDisabled()).toBe(true);
    expect(await button.getAttribute('aria-label')).not.toContain('已发送');
    if (process.env.BOTMUX_WORKBENCH_LOCATE_SCREENSHOT) {
      await page.locator('.wb-session-rail').screenshot({ path: process.env.BOTMUX_WORKBENCH_LOCATE_SCREENSHOT });
    }
    await page.clock.fastForward(5_200);
    expect(await button.isEnabled()).toBe(true);
    expect(requests).toBe(1);
    await button.focus();
    await button.click();
    await expect.poll(() => button.textContent()).toBe('已发送');
    expect(requests).toBe(2);
  });

  it('keeps an unconfirmed successful HTTP result separate from a delivered marker', async () => {
    await page.route('**/api/sessions/*/locate', route => route.fulfill({ json: { status: 'ok' } }));
    await page.goto(origin);
    const button = page.locator('.wb-session-row-action.is-locate').first();
    await button.focus();
    await button.click();
    await expect.poll(() => button.getAttribute('title')).toContain('未确认');
    expect(await button.isEnabled()).toBe(true);
    expect(await button.textContent()).toBe('定位');
  });
});
