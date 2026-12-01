import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ORIGIN = 'http://bulk-close.test';

describe('Dashboard bulk session close in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const requests: string[] = [];
  let failedReply: 'unavailable' | 'invalid' | 'acknowledged';
  let holdUnsettledReply: Promise<void> | undefined;

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { store } from './src/dashboard/web/store.ts';
        import { ui } from './src/dashboard/web/ui.ts';
        import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
        import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
        import { ToastStack } from './src/dashboard/web/toast.tsx';
        ui.authed = true;
        localStorage.setItem('botmux.dashboard.sessions.view', 'table');
        store.replaceSessionsSnapshot([
          { sessionId: 'settled', title: 'Release notes', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture' },
          { sessionId: 'unsettled', title: 'Production checklist', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture' },
          { sessionId: 'untouched', title: 'Follow-up work', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture' },
        ]);
        renderSessionsPage(document.getElementById('root'));
        window.observeSessionClose = sessionId => store.applySse('session.update', { sessionId, patch: { status: 'closed' } });
        createRoot(document.getElementById('dialogs')).render(
          createElement('div', null, createElement(ConfirmModalRoot), createElement(ToastStack))
        );
      ` },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    await page?.close();
    requests.length = 0;
    failedReply = 'unavailable';
    page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    await page.route(`${ORIGIN}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><div id="dialogs"></div><script type="module" src="/entry.js"></script>',
      });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (path === '/style.css') return route.fulfill({
        contentType: 'text/css', body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (path.endsWith('/close')) {
        requests.push(path);
        if (path.includes('/unsettled/')) await holdUnsettledReply;
        if (path.includes('/unsettled/') && failedReply === 'unavailable') return route.fulfill({ status: 503, json: { ok: false } });
        if (path.includes('/unsettled/') && failedReply === 'invalid') return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Proxy error</p>' });
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: { ok: true, chats: [], bots: [], failures: [] } });
    });
    await page.goto(`${ORIGIN}/#/sessions`);
  });

  afterAll(async () => { await browser?.close(); });

  const selection = (title: string) => page.getByRole('row').filter({ hasText: title }).getByRole('checkbox');
  async function closeSelection(): Promise<void> {
    await page.locator('#bulk-close').click();
    await page.getByRole('button', { name: '确认', exact: true }).click();
  }

  async function observeClose(sessionId: string): Promise<void> {
    await page.evaluate(sessionId => {
      (window as unknown as { observeSessionClose(id: string): void }).observeSessionClose(sessionId);
    }, sessionId);
  }

  it('keeps a failed close selected so an explicit retry only resends that session', async () => {
    await selection('Release notes').check();
    await selection('Production checklist').check();
    await closeSelection();
    await page.locator('.toast-item-error').waitFor();
    expect(await selection('Release notes').isChecked()).toBe(false);
    expect(await selection('Production checklist').isChecked()).toBe(true);
    expect(await selection('Follow-up work').isChecked()).toBe(false);
    if (process.env.BOTMUX_BULK_CLOSE_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_BULK_CLOSE_SCREENSHOT });
    }
    failedReply = 'acknowledged';
    await closeSelection();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests.filter(path => path.includes('/settled/'))).toHaveLength(1);
    expect(requests.filter(path => path.includes('/unsettled/'))).toHaveLength(2);
    expect(requests.filter(path => path.includes('/untouched/'))).toHaveLength(0);
  });

  it('keeps an unconfirmed close selected when an intermediary replies with an invalid success body', async () => {
    failedReply = 'invalid';
    await selection('Production checklist').check();
    await closeSelection();
    await page.locator('.toast-item-error').waitFor({ timeout: 3000 });
    expect(await selection('Production checklist').isChecked()).toBe(true);
    expect(requests).toEqual(['/api/sessions/unsettled/close']);
  });

  it('does not post a second close when the selected row closes while confirmation is open', async () => {
    await selection('Release notes').check();
    await selection('Production checklist').check();
    await page.locator('#bulk-close').click();
    await observeClose('unsettled');
    await page.getByRole('button', { name: '确认', exact: true }).click();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests).toEqual(['/api/sessions/settled/close']);
    expect(await page.locator('.toast-item-error').count()).toBe(0);
  });

  it('accepts a live closed update even when the in-flight request fails', async () => {
    let releaseReply!: () => void;
    holdUnsettledReply = new Promise(resolve => { releaseReply = resolve; });
    try {
      await selection('Release notes').check();
      await selection('Production checklist').check();
      await closeSelection();
      await expect.poll(() => requests).toContain('/api/sessions/unsettled/close');
      await observeClose('unsettled');
      releaseReply();
      await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
      expect(await page.locator('.toast-item-error').count()).toBe(0);
    } finally {
      releaseReply();
      holdUnsettledReply = undefined;
    }
  });
});
