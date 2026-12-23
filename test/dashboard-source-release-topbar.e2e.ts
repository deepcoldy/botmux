import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('source release pending restart in the dashboard shell', () => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: "import './src/dashboard/web/app.tsx';" },
      bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  async function open(page: Page, pending: boolean, latest: string | null) {
    const writes: string[] = [];
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => {
      const request = route.request();
      const { pathname, search } = new URL(request.url());
      if (request.method() !== 'GET') writes.push(pathname);
      if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
      if (pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
      if (pathname === '/api/update/status') {
        if (search) return route.fulfill({ status: 503, json: { error: 'offline' } });
        return route.fulfill({ json: {
          current: '3.59.27', latest, behind: false, sourceReleasePending: pending,
          updateSupported: true, rollbackSupported: true, localDevInstall: false,
          cliUpdates: [], node: { ok: true, version: '22.20.0', required: '22' },
          installs: { entries: [], multiple: false },
        } });
      }
      if (pathname === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
      if (pathname === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
      if (pathname === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
      return route.fulfill({ status: 404, json: { error: 'unavailable' } });
    });
    await page.goto('http://dashboard.test/#/sessions');
    await page.locator('.dashboard-version-chip').click();
    return writes;
  }

  it.each(['3.59.27', null])('links to restart after installing even when latest is %s', async latest => {
    const page = await browser.newPage();
    try {
      const writes = await open(page, true, latest);
      const refresh = page.locator('.dashboard-version-refresh');
      await Promise.all([page.waitForResponse(url => url.url().includes('refresh=1')), refresh.click()]);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      expect(await page.locator('.dashboard-version-state').innerText()).toBe('↻');
      expect(await page.locator('.dashboard-version-message').first().getAttribute('role')).toBe('status');
      expect(await page.locator('.dashboard-version-popover [role=alert]').innerText()).toMatch(/刷新|检查/);
      expect(await page.locator('.dashboard-version-rollback').count()).toBe(0);
      await page.getByRole('button', { name: '前往设置重启' }).click();
      await page.waitForURL('**/#/settings');
      expect(writes).toEqual([]);
    } finally { await page.close(); }
  });

  it('still reports a failed refresh for an ordinary install without version data', async () => {
    const page = await browser.newPage();
    try {
      const writes = await open(page, false, null);
      await page.locator('.dashboard-version-refresh').click();
      await expect.poll(() => page.locator('.dashboard-version-state').innerText()).toBe('!');
      expect(await page.locator('.dashboard-version-message').getAttribute('role')).toBe('alert');
      expect(writes).toEqual([]);
    } finally { await page.close(); }
  });
});
