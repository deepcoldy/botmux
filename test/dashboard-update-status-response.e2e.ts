import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const status = {
  current: '3.59.20', latest: null, behind: false, localDevInstall: false,
  updateSupported: true, updateCommand: 'botmux update', node: { ok: true, version: '22', required: 22 },
  installs: { multiple: false, entries: [] },
};

describe('recovering from an unreadable version response', () => {
  let script: string;
  let browser: Browser;
  beforeAll(async () => {
    const result = await build({
      entryPoints: ['src/dashboard/web/app.tsx'], bundle: true, write: false, format: 'iife',
      platform: 'browser', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  it('keeps Botmux version settings usable when a legacy Codex row omits runtimeId', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    const writes: string[] = [];
    try {
      await page.route('**/*', route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (request.method() !== 'GET') writes.push(path);
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/api/update/status') return route.fulfill({ json: {
          ...status,
          cliUpdates: [{ cliId: 'codex', binPath: '/opt/bin/codex', current: '0.140.0', latest: '0.141.0',
            managed: true, updateAvailable: true, updateCommand: 'codex update', lastCheckedAt: 1 }],
        } });
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/settings');
      const card = page.locator('#settings-update');
      await card.locator('.update-version').waitFor();
      const runtime = card.locator('.cli-runtime-updates li');
      expect(await runtime.first().textContent()).toContain('codex');
      // The legacy row omits displayName: the head name span must render the
      // cliId fallback ('codex') rather than an empty name.
      const nameSpan = runtime.first().locator('.cli-runtime-update-head > span').first();
      expect(await nameSpan.textContent()).toBe('codex');
      expect(await runtime.first().textContent()).toContain('/opt/bin/codex');
      expect(await runtime.first().textContent()).toContain('0.141.0');
      expect(writes).toEqual([]);
    } finally { await page.close(); }
  });

  // Badge reads only: the settings page reads the same endpoint, so start from a route that does not.
  it.each([
    ['periodic read', 'unreadable'],
    ['manual refresh', 'unreadable'],
    ['manual refresh', 'HTTP 502'],
    ['manual refresh', 'network error'],
  ] as const)('ignores a superseded %s that answers last (%s)', async (stale, failure) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    const errors: string[] = [], writes: string[] = [];
    let reads = 0, release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    // Counts badge reads the page has finished consuming (body parsed, or failed before that).
    await page.addInitScript(() => {
      const w = window as any, original = window.fetch.bind(window);
      w.__statusSettled = 0;
      window.fetch = async (input, init) => {
        if (!String((input as Request)?.url ?? input).includes('/api/update/status')) return original(input, init);
        try {
          const response = await original(input, init);
          if (!response.ok) { w.__statusSettled += 1; return response; }
          const json = response.json.bind(response);
          response.json = () => json().finally(() => { w.__statusSettled += 1; });
          return response;
        } catch (error) { w.__statusSettled += 1; throw error; }
      };
    });
    const settled = () => page.evaluate(() => (window as any).__statusSettled as number);
    const newer = { ...status, latest: '3.60.0', behind: true, rollbackSupported: true };
    try {
      await page.clock.install();
      await page.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (request.method() !== 'GET') writes.push(path);
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/api/update/status') {
          reads += 1;
          if (reads === 1) return route.fulfill({ json: { ...status, rollbackSupported: true } });
          const manual = url.searchParams.has('refresh');
          if ((stale === 'manual refresh') !== manual) return route.fulfill({ json: newer });
          await held;
          if (failure === 'network error') return route.abort('connectionreset');
          if (failure === 'HTTP 502') return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          return route.fulfill({ contentType: 'text/html', body: '<html>Bad gateway</html>' });
        }
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/');
      const chip = page.locator('.dashboard-version-chip');
      await chip.waitFor();
      expect(reads).toBe(1);
      await chip.click();
      const fireManual = () => page.locator('.dashboard-version-refresh').click();
      const firePeriodic = async () => { await page.clock.fastForward(30 * 60_000 + 1000); };
      // The stale request is issued first and held; the newer one answers first.
      if (stale === 'periodic read') { await firePeriodic(); await expect.poll(() => reads).toBe(2); await fireManual(); }
      else { await fireManual(); await expect.poll(() => reads).toBe(2); await firePeriodic(); }
      await expect.poll(settled).toBe(2);
      await page.locator('.dashboard-version-message', { hasText: '3.60.0' }).first().waitFor();

      release();
      await expect.poll(settled).toBe(3);
      await page.clock.runFor(100);
      await page.evaluate(() => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(0);
      }));
      expect(await page.locator('.dashboard-version-message[role=alert]').count()).toBe(0);
      expect(await page.locator('.dashboard-version-rollback').count()).toBe(1);
      expect(await page.locator('.dashboard-version-message').first().textContent()).toContain('3.60.0');
      expect(errors).toEqual([]);
      expect(writes).toEqual([]);
    } finally { release(); await page.close(); }
  });

  it.each(['proxy HTML', 'missing version fields', 'invalid installs', 'unreadable runtime', 'invalid capability', 'poisoned backup field', 'poisoned runtime key', 'poisoned cliId fallback', 'missing behind flag', 'late failure after a good read'] as const)(
    'keeps settings usable on %s and accepts the next valid response', async fault => {
      const page = await browser.newPage();
      page.setDefaultTimeout(3000);
      const errors: string[] = [], writes: string[] = [];
      let healthy = fault === 'late failure after a good read';
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.route('**/*', route => {
          const request = route.request(), path = new URL(request.url()).pathname;
          if (request.method() !== 'GET') writes.push(path);
          if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
          if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
          if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
          if (path === '/api/update/status') {
            if (healthy) return route.fulfill({ json: fault === 'late failure after a good read'
              ? { ...status, latest: '3.60.0', behind: true } : status });
            if (fault === 'proxy HTML') return route.fulfill({ contentType: 'text/html', body: '<html>Unavailable</html>' });
            return route.fulfill({ json: fault === 'missing version fields' ? { ok: true }
              : fault === 'invalid installs' ? { ...status, installs: { multiple: true, entries: null } }
              : fault === 'invalid capability' ? { ...status, updateSupported: 'false', sourceReleaseAvailable: 'false' }
              : fault === 'unreadable runtime' ? { ...status, cliUpdates: [{ cliId: 'codex', runtimeId: 'codex', displayName: { nested: true } }] }
              : fault === 'poisoned backup field' ? { ...status, sourceReleaseBackup: { toString: null } }
              : fault === 'poisoned runtime key' ? { ...status, cliUpdates: [{ cliId: 'codex', runtimeId: { toString: null }, displayName: 'Codex', binPath: '/bin/codex' }] }
              : fault === 'poisoned cliId fallback' ? { ...status, cliUpdates: [{ cliId: { message: 'bad' }, runtimeId: 'codex', binPath: '/bin/codex', managed: true, current: '0.1.0', latest: '0.2.0', updateAvailable: false, updateCommand: null }] }
              : fault === 'missing behind flag' ? {
                  current: status.current, latest: '3.60.0', localDevInstall: false,
                  updateSupported: true, updateCommand: status.updateCommand,
                  node: status.node, installs: status.installs,
                }
              : { ...status, cliUpdates: [{ cliId: 'codex', runtimeId: 'codex', displayName: { nested: true } }] } });
          }
          if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
          if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
          return route.fulfill({ status: 404, json: { error: 'unavailable' } });
        });
        await page.goto('http://dashboard.test/#/settings');
        const card = page.locator('#settings-update');
        if (fault === 'late failure after a good read') {
          await card.locator('.update-version').waitFor();
          const chip = page.locator('.dashboard-version-chip');
          await chip.click();
          healthy = false;
          await page.locator('.dashboard-version-refresh').click();
          await page.locator('.dashboard-version-message[role=alert]').waitFor();
          expect(await chip.textContent()).toContain('3.59.20');
          expect(await page.locator('.dashboard-version-rollback').count()).toBe(0);
          expect(await page.locator('.dashboard-version-primary').count()).toBe(1);
          // In the retained-failure state the primary action only routes to
          // settings; its click below must navigate (waitForURL) and must not
          // POST an update (writes assertion at the end).
          await page.locator('.dashboard-version-primary').click();
          await page.waitForURL('**/#/settings');
          // The parameterized case also promises recovery on the next valid read:
          // reopen the popover and re-check against a healthy response.
          await chip.click();
          await page.locator('.dashboard-version-popover').waitFor();
          healthy = true;
          await page.locator('.dashboard-version-refresh').click();
          await expect.poll(
            () => page.locator('.dashboard-version-message').first().textContent(),
            { timeout: 5000 },
          ).toContain('3.60.0');
          expect(await page.locator('.dashboard-version-message[role=alert]').count()).toBe(0);
          expect(await page.locator('.dashboard-version-rollback').count()).toBe(1);
          // Recovery restores the primary update action structurally; the
          // upgrade prompt carrying the new version was asserted above, so no
          // Chinese button copy is pinned here.
          expect(await page.locator('.dashboard-version-primary').count()).toBe(1);
          expect(await page.locator('.dashboard-version-primary').isEnabled()).toBe(true);
          expect(errors).toEqual([]);
          expect(writes).toEqual([]);
          return;
        }
        await card.locator('.hint-warn').waitFor();
        expect(await card.locator('[data-up=update],[data-up=restart]').count()).toBe(0);
        expect(await page.locator('.dashboard-version-chip').count()).toBe(0);
        expect(errors).toEqual([]);
        if (fault === 'proxy HTML' && process.env.BOTMUX_UPDATE_STATUS_SCREENSHOT) {
          // 非文本断言：以下真实 CSS 仅作为样式夹具注入截图页面，测试不断言其源码文本。
          for (const name of ['design-tokens.css', 'style.css']) await page.addStyleTag({ content: readFileSync('src/dashboard/web/' + name, 'utf8') });
          await card.screenshot({ path: process.env.BOTMUX_UPDATE_STATUS_SCREENSHOT });
        }
        healthy = true;
        await card.locator('[data-up=check]').click();
        await expect.poll(() => card.locator('.update-version').textContent()).toContain('3.59.20');
        expect(writes).toEqual([]);
      } finally { await page.close(); }
    },
  );
});
