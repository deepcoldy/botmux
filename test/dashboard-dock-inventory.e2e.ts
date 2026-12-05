import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('dashboard-dock-inventory', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  const origin = 'http://dashboard.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { store } from './src/dashboard/web/store.ts';
      import { renderAgentWorkbenchDockPage } from './src/dashboard/web/agent-workbench-dock-page.tsx';
      window.addEventListener('fixture-inventory', e => store.replaceSessionsSnapshot(e.detail.map(id => ({
        sessionId: id, title: id, status: 'working', scope: 'thread', chatId: 'oc_' + id, lastMessageAt: Date.now(),
      }))));
      renderAgentWorkbenchDockPage(document.getElementById('root'));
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
    page.setDefaultTimeout(5000);
    await page.route(origin + '/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      // 非文本断言：读取真实样式用于 Chromium 渲染。
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(file => readFileSync('src/dashboard/web/' + file, 'utf8')).join('\n') });
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><main id="root"></main><script type="module" src="/entry.js"></script>' });

      return route.fulfill({ json: { ok: true } });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  async function inventory(ids: string[]) {
    await page.evaluate(rows => window.dispatchEvent(new CustomEvent('fixture-inventory', { detail: rows })), ids);
  }

  it('selects the first available session when the initial snapshot arrives after the dock mounts', async () => {
    await page.goto(origin + '/#/agent-workbench-dock');
    await page.getByText('请选择一个会话。').waitFor();
    await inventory(['Alpha']);
    await page.getByRole('option').filter({ hasText: 'Alpha' }).waitFor();
    expect(await page.locator('.wb-dock-selected strong').allTextContents()).toEqual(['Alpha']);
    expect(await page.locator('.wb-primary-action').getAttribute('href')).toContain('Alpha');
    await inventory(['Beta', 'Alpha']);
    expect(await page.locator('.wb-dock-selected strong').textContent()).toBe('Alpha');
    await page.getByRole('option').filter({ hasText: 'Beta' }).click();
    await inventory(['Gamma', 'Alpha', 'Beta']);
    expect(await page.locator('.wb-dock-selected strong').textContent()).toBe('Beta');
    if (process.env.BOTMUX_DOCK_INVENTORY_SCREENSHOT) await page.locator('.agent-workbench-dock').screenshot({ path: process.env.BOTMUX_DOCK_INVENTORY_SCREENSHOT });
  });

  it('waits for an explicitly linked session, and retains the user’s subsequent selection', async () => {
    await page.goto(origin + '/#/agent-workbench-dock/Beta');
    // An older bookmark can show its lookup status before any inventory arrives.
    await page.locator('.agent-workbench-dock').waitFor();
    expect(await page.locator('.wb-dock-selected').count()).toBe(0);
    await inventory(['Alpha']);
    await page.getByRole('option').filter({ hasText: 'Alpha' }).waitFor();
    expect(await page.locator('.wb-dock-selected').count()).toBe(0);
    await inventory(['Alpha', 'Beta']);
    await page.locator('.wb-dock-selected').waitFor();
    expect(await page.locator('.wb-dock-selected strong').textContent()).toBe('Beta');
    await page.getByRole('option').filter({ hasText: 'Alpha' }).click();
    await inventory(['Beta', 'Alpha']);
    expect(await page.locator('.wb-dock-selected strong').textContent()).toBe('Alpha');
  });
});
