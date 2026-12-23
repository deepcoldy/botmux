import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const origin = 'http://update-error.test';
const status = {
  current: '3.68.0', latest: '3.70.0', behind: true, versionLookupOk: true,
  localDevInstall: false, updateSupported: true, updateCommand: 'botmux update',
  node: { ok: true, version: '22', required: 22 }, installs: { multiple: false, entries: [] },
};

describe('Dashboard version check errors in Chromium', () => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    const bundle = await build({
      entryPoints: ['src/dashboard/web/app.tsx'], bundle: true, write: false, format: 'iife',
      platform: 'browser', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  it.each([
    { name: 'structured error and human detail', error: { message: 'upstream unavailable' }, detail: 'gateway is starting', notice: 'gateway is starting' },
    { name: 'structured error and structured detail', error: { message: 'upstream unavailable' }, detail: { response: 502 }, notice: 'HTTP 502' },
    { name: 'text error with detail', error: 'request timed out', detail: 'gateway is starting', notice: 'request timed out' },
    { name: 'blank error', error: ' ', detail: 'gateway is starting', notice: 'gateway is starting' },
  ])('keeps the settings retry usable for $name', async ({ error, detail, notice }) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    const writes: string[] = [];
    let healthy = false;
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await page.route(origin + '/**', route => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== 'GET') writes.push(url.pathname);
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
          body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (url.pathname === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (url.pathname === '/api/update/status') return healthy
          ? route.fulfill({ json: status })
          : route.fulfill({ status: 502, json: { error, detail } });
        if (url.pathname === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (url.pathname === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'not_found' } });
      });
      await page.goto(origin + '/#/settings');
      const section = page.locator('#settings-update');
      await expect.poll(async () => pageErrors[0]
        ?? (await section.getByText(notice).isVisible() ? notice : undefined)).toBe(notice);
      healthy = true;
      await section.getByRole('button', { name: '检查更新' }).click();
      await section.locator('.update-version').getByText(status.current).waitFor();
      expect(pageErrors).toEqual([]);
      expect(writes).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
