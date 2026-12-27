import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const origin = 'http://update-async.test';
// 非文本断言：品牌 PNG 作为浏览器图片夹具，不读取代码或断言图片字节。
const brandLogo = readFileSync('src/dashboard/web/brand-logo.png');
const status = {
  current: '3.91.0', latest: '3.94.0', behind: true, versionLookupOk: true,
  localDevInstall: false, updateSupported: true, rollbackSupported: false, updateCommand: 'botmux update',
  node: { ok: true, version: '22', required: 22 }, installs: { multiple: false, entries: [] },
};

describe('Dashboard background update in Chromium', () => {
  let browser: Browser;
  let script: string;
  let css: string;
  beforeAll(async () => {
    const bundle = await build({
      entryPoints: ['src/dashboard/web/app.tsx', 'src/dashboard/web/style.css', 'src/dashboard/web/design-tokens.css'],
      outdir: 'out', bundle: true, write: false, format: 'iife', platform: 'browser',
      external: ['/assets/*'],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = bundle.outputFiles.find(file => file.path.endsWith('/app.js'))!.text;
    css = bundle.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  it.each(['topbar', 'settings'])('recovers a gateway timeout in %s and keeps the restart policy', async entry => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    page.setDefaultTimeout(5000);
    let operationId = '';
    let completed = false;
    let reads = 0;
    const writes: string[] = [];
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.route(origin + '/**', route => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === 'POST') writes.push(url.pathname);
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body:
          '<meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="app-root"></div><script src="/app.js"></script>' });
        if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
        if (url.pathname === '/app.css') return route.fulfill({ contentType: 'text/css; charset=utf-8', body: css });
        if (url.pathname === '/assets/brand-logo.png') return route.fulfill({ contentType: 'image/png', body: brandLogo });
        if (url.pathname === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (url.pathname === '/api/update/status') return route.fulfill({ json: {
          ...status, updateInFlight: !!operationId && !completed,
          ...(operationId && !completed ? { binaryUpdate: {
            version: '3.94.0', phase: 'download', bytesReceived: 35_000_000, bytesTotal: 174_000_000,
          } } : {}),
        } });
        if (url.pathname === '/api/update/run') {
          operationId = url.searchParams.get('operationId') ?? '';
          return route.fulfill({ status: 504, contentType: 'text/html', body: '<h1>Gateway Timeout</h1>' });
        }
        if (url.pathname.startsWith('/api/update/operations/')) {
          reads++;
          return route.fulfill({ json: { ok: true, operationId, state: completed ? 'completed' : 'running',
            ...(completed ? { result: { status: 200, body: {
              ok: true, oldVersion: '3.91.0', newVersion: '3.94.0', changed: true, restartRequired: true,
            } } } : {}),
          } });
        }
        if (url.pathname === '/api/update/restart') return route.fulfill({ status: 202, json: { ok: true } });
        if (url.pathname === '/__selfcheck') return route.fulfill({ body: 'original-instance' });
        if (url.pathname === '/__health') return route.fulfill({ status: 503, body: 'restarting' });
        if (url.pathname === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (url.pathname === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'not_found' } });
      });
      await page.goto(origin + '/#/settings');
      const card = page.locator('#settings-update');
      await card.locator('.update-version strong').waitFor();
      if (entry === 'topbar') {
        await page.locator('.dashboard-version-chip').click();
        await page.locator('.dashboard-version-primary').click();
      } else {
        await card.locator('[data-up=update]').click();
        await page.getByRole('dialog').getByRole('button', { name: '执行更新', exact: true }).click();
      }
      await expect.poll(() => reads).toBeGreaterThan(0);
      expect(operationId).toMatch(/^[a-f0-9-]{36}$/);
      expect(writes).toEqual(['/api/update/run']);
      expect(await page.getByText('更新失败：HTTP 504', { exact: false }).count()).toBe(0);
      if (entry === 'topbar') {
        expect(await page.locator('.dashboard-version-primary').isDisabled()).toBe(true);
        await expect.poll(() => page.locator('.dashboard-version-message').first().textContent()).toMatch(/20%/);
        if (process.env.BOTMUX_UPDATE_SCREENSHOT) await page.screenshot({ path: process.env.BOTMUX_UPDATE_SCREENSHOT });
      } else {
        expect(await card.locator('[data-up=update]').isDisabled()).toBe(true);
      }
      completed = true;
      if (entry === 'settings') {
        await page.getByRole('dialog').getByRole('button', { name: '立即重启', exact: true }).click();
      }
      await expect.poll(() => writes).toEqual(['/api/update/run', '/api/update/restart']);
      expect(errors).toEqual([]);
    } catch (error) {
      throw new Error(JSON.stringify({ errors, body: (await page.locator('body').innerText()).slice(0, 3000) }), { cause: error });
    } finally { await page.close(); }
  });
});
