import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const status = {
  current: '3.59.20', latest: null, behind: false, localDevInstall: false,
  updateSupported: true, updateCommand: 'botmux update', node: { ok: true, version: '22', required: 22 },
  installs: { multiple: false, entries: [] },
};

// 交错读取测试共用：页面侧包装 fetch，计数 /api/update/status 响应被页面消费完
// （非 2xx/网络失败在响应到达或抛错时计数；成功体在 json() 解析结束计数）。
async function installStatusSettledCounter(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript(() => {
    const w = window as any, original = window.fetch.bind(window);
    w.__statusSettled = 0;
    window.fetch = async (input: unknown, init?: RequestInit) => {
      if (!String((input as Request)?.url ?? input).includes('/api/update/status')) {
        return original(input as RequestInfo, init);
      }
      try {
        const response = await original(input as RequestInfo, init);
        if (!response.ok) { w.__statusSettled += 1; return response; }
        const json = response.json.bind(response);
        response.json = () => json().finally(() => { w.__statusSettled += 1; });
        return response;
      } catch (error) { w.__statusSettled += 1; throw error; }
    };
  });
  return () => page.evaluate(() => (window as any).__statusSettled as number);
}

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

  async function routeVersionFixture(page: Page, onStatus: (route: import('playwright').Route) => Promise<void>) {
    await page.route('**/*', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
      if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
      if (path === '/api/update/status') return onStatus(route);
      if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
      if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
      return route.fulfill({ status: 404, json: { error: 'unavailable' } });
    });
  }

  it('keeps the settings version and topbar in sync when either control refreshes', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    let current = '3.59.20';
    try {
      await routeVersionFixture(page, route => route.fulfill({ json: { ...status, current } }));
      await page.goto('http://dashboard.test/#/settings');
      const chip = page.locator('.dashboard-version-chip');
      const cardVersion = page.locator('#settings-update .update-version strong');
      await expect.poll(() => cardVersion.textContent()).toBe('v3.59.20');
      await chip.click();
      current = '3.60.0';
      await page.locator('.dashboard-version-refresh').click();
      await expect.poll(() => chip.locator('span').first().textContent()).toBe('v3.60.0');
      await expect.poll(() => cardVersion.textContent()).toBe('v3.60.0');
      await page.locator('.dashboard-version-close').click();
      current = '3.61.0';
      await page.locator('#settings-update [data-up=check]').click();
      await expect.poll(() => cardVersion.textContent()).toBe('v3.61.0');
      await expect.poll(() => chip.locator('span').first().textContent()).toBe('v3.61.0');
    } finally { await page.close(); }
  });

  it('bypasses a cached settings version when the server already has a newer install', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    try {
      await page.addInitScript(cachedStatus => {
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await original(input, init);
          if (String(input).includes('/api/update/status') && init?.cache !== 'no-store') {
            return Response.json(cachedStatus);
          }
          return response;
        };
      }, status);
      await routeVersionFixture(page, route => route.fulfill({ json: { ...status, current: '3.60.0' } }));
      await page.goto('http://dashboard.test/#/settings');
      await expect.poll(() => page.locator('.dashboard-version-chip span').first().textContent()).toBe('v3.60.0');
      await expect.poll(() => page.locator('#settings-update .update-version strong').textContent()).toBe('v3.60.0');
    } finally { await page.close(); }
  });

  it.each(['settings', 'topbar'] as const)('ignores an older %s response after the other control reads a newer version', async olderControl => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    const settled = await installStatusSettledCounter(page);
    let holdNext = false;
    let releaseOlder = () => {};
    const olderHeld = new Promise<void>(resolve => { releaseOlder = resolve; });
    let markOlderSeen = () => {};
    const olderSeen = new Promise<void>(resolve => { markOlderSeen = resolve; });
    let current = '3.59.20';
    try {
      await routeVersionFixture(page, async route => {
        const snapshot = { ...status, current };
        if (holdNext) {
          holdNext = false;
          markOlderSeen();
          await olderHeld;
        }
        await route.fulfill({ json: snapshot });
      });
      await page.goto('http://dashboard.test/#/settings');
      const chip = page.locator('.dashboard-version-chip');
      const cardVersion = page.locator('#settings-update .update-version strong');
      await expect.poll(() => cardVersion.textContent()).toBe('v3.59.20');
      await expect.poll(settled).toBe(2);
      if (olderControl === 'topbar') await chip.click();
      holdNext = true;
      await page.locator(olderControl === 'settings' ? '#settings-update [data-up=check]' : '.dashboard-version-refresh').click();
      await olderSeen;
      current = '3.60.0';
      if (olderControl === 'settings') await chip.click();
      else await page.locator('.dashboard-version-close').click();
      await page.locator(olderControl === 'settings' ? '.dashboard-version-refresh' : '#settings-update [data-up=check]').click();
      await expect.poll(settled).toBe(3);
      releaseOlder();
      await expect.poll(settled).toBe(4);
      await expect.poll(() => cardVersion.textContent()).toBe('v3.60.0');
      await expect.poll(() => chip.locator('span').first().textContent()).toBe('v3.60.0');
    } finally { releaseOlder(); await page.close(); }
  });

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

  // R2 阻断回归：手动刷新 A 先发出并挂起，更晚发出的周期读取 B 先失败
  // （HTTP 502 / 网络中断），A 随后也失败时，最终代际的失败必须传播给等待
  // 中的手动刷新；否则主动操作结束后既无失败提示也无重试入口（R2 review 6209418060）。
  it.each([
    ['HTTP 502', 'http502'],
    ['network error', 'network'],
  ] as const)('propagates the newer periodic failure to the waiting manual refresh when both reads fail (%s)', async (_label, failure) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    const errors: string[] = [], writes: string[] = [];
    let reads = 0;
    let releaseManual = () => {};
    const manualHeld = new Promise<void>(resolve => { releaseManual = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    const settled = await installStatusSettledCounter(page);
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
          if (manual) {
            // A：用户手动刷新，先发出并挂起，等较新的周期失败被消费后再放行。
            await manualHeld;
            if (failure === 'network') return route.abort('connectionreset');
            return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          }
          // B：更晚发出的周期读取，作为最终代际直接失败。
          if (failure === 'network') return route.abort('connectionreset');
          return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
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
      await page.locator('.dashboard-version-refresh').click();
      await expect.poll(() => reads).toBe(2);
      await page.clock.fastForward(30 * 60_000 + 1000);
      await expect.poll(() => reads).toBe(3);
      await expect.poll(settled).toBe(2);
      releaseManual();
      await expect.poll(settled).toBe(3);
      const alert = page.locator('.dashboard-version-message[role=alert]').first();
      await alert.waitFor();
      expect(await alert.textContent()).toContain('刷新版本失败');
      expect(errors).toEqual([]);
      expect(writes).toEqual([]);
    } finally { releaseManual(); await page.close(); }
  });

  // 对称方向：较新的手动读取先失败，较早的周期读取随后返回成功快照时，
  // 旧成功不得越过代际守卫写状态、清掉失败提示（守卫行为覆盖；摘守卫应咬红）。
  it.each([
    ['unreadable body', 'unreadable'],
    ['HTTP 502', 'http502'],
    ['network error', 'network'],
    ['versionLookupOk false', 'lookup-false'],
  ] as const)('keeps the newer manual failure when the older periodic read answers successfully later (%s)', async (_label, failure) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    const errors: string[] = [], writes: string[] = [];
    let reads = 0;
    let releasePeriodic = () => {};
    const periodicHeld = new Promise<void>(resolve => { releasePeriodic = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    const settled = await installStatusSettledCounter(page);
    const goodLater = { ...status, latest: '3.60.0', behind: true, rollbackSupported: true };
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
          if (!manual) {
            // A：周期读取先发出并挂起，最后才返回有效新快照。
            await periodicHeld;
            return route.fulfill({ json: goodLater });
          }
          // B：手动刷新更晚发出，作为当时的最终代际先失败。
          if (failure === 'unreadable') return route.fulfill({ contentType: 'text/html', body: '<html>Bad gateway</html>' });
          if (failure === 'network') return route.abort('connectionreset');
          if (failure === 'http502') return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          return route.fulfill({ json: { ...status, versionLookupOk: false } });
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
      await page.clock.fastForward(30 * 60_000 + 1000);
      await expect.poll(() => reads).toBe(2);
      await page.locator('.dashboard-version-refresh').click();
      await expect.poll(() => reads).toBe(3);
      // 正对照：较新的手动失败必须先显示失败提示。
      const alert = page.locator('.dashboard-version-message[role=alert]').first();
      await alert.waitFor();
      expect(await alert.textContent()).toContain('刷新版本失败');
      await expect.poll(settled).toBe(2);
      releasePeriodic();
      await expect.poll(settled).toBe(3);
      await page.clock.runFor(100);
      await page.evaluate(() => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(0);
      }));
      // 较早的成功响应被代际守卫挡住，失败提示保持。
      expect(await page.locator('.dashboard-version-message[role=alert]').count()).toBe(1);
      expect(await page.locator('.dashboard-version-message[role=alert]').first().textContent()).toContain('刷新版本失败');
      expect(errors).toEqual([]);
      expect(writes).toEqual([]);
    } finally { releasePeriodic(); await page.close(); }
  });

  // 更新流程中「服务端跳过更新」分支的隐式刷新（run() 内的 onRefresh）与手动
  // 刷新共用同一传播路径：A=隐式 force 刷新先发出挂起，B=较晚周期读取 502，
  // A 随后也 502 时，run() 必须置失败提示，不能走 null 跳过（R2 更新消费点缺口）。
  it('propagates the final-generation failure to the post-update implicit refresh', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [], writes: string[] = [];
    let statusReads = 0, refreshReads = 0;
    let releaseImplicit = () => {};
    const implicitHeld = new Promise<void>(resolve => { releaseImplicit = resolve; });
    let markPeriodicB = () => {};
    const periodicBSeen = new Promise<void>(resolve => { markPeriodicB = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    const healthyBehind = {
      ...status, current: '3.59.20', latest: '3.60.0', behind: true,
      updateSupported: true, rollbackSupported: true, localDevInstall: false,
      node: { ok: true, version: '22', required: '22' },
      installs: { multiple: false, entries: [] },
    };
    try {
      await page.clock.install();
      await page.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (request.method() !== 'GET') writes.push(path);
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/__selfcheck') return route.fulfill({ contentType: 'text/plain; charset=utf-8', body: 'instance-pr4665-fix' });
        if (path === '/api/update/run' && request.method() === 'POST') {
          return route.fulfill({ json: { ok: true, oldVersion: '3.59.20', newVersion: '3.60.0', changed: false, skipped: true } });
        }
        if (path === '/api/update/status') {
          statusReads += 1;
          if (url.searchParams.has('refresh')) {
            refreshReads += 1;
            // A：更新跳过分支后的隐式 force 刷新，挂起到周期 B 失败之后。
            await implicitHeld;
            return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          }
          // 第一次非 refresh 读取是启动徽标；之后的状态轮询 tick 与 30 分钟周期
          // B 都走失败分支（轮询不消费非 2xx，周期 B 是最终代际）。
          if (statusReads === 1) return route.fulfill({ json: healthyBehind });
          if (refreshReads >= 1) markPeriodicB();
          return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
        }
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/');
      const chip = page.locator('.dashboard-version-chip');
      await chip.waitFor();
      expect(statusReads).toBe(1);
      await chip.click();
      const primary = page.locator('.dashboard-version-popover .dashboard-version-primary');
      await primary.waitFor();
      await primary.click();
      await expect.poll(() => refreshReads).toBe(1);
      await page.clock.fastForward(30 * 60_000 + 1000);
      await periodicBSeen;
      releaseImplicit();
      const alert = page.locator('.dashboard-version-message[role=alert]').first();
      await alert.waitFor();
      expect(await alert.textContent()).toContain('刷新版本失败');
      expect(writes).toContain('/api/update/run');
      expect(errors).toEqual([]);
    } finally { releaseImplicit(); await page.close(); }
  });

  // R3 阻断回归（R3 review 6209498549）：三代交叠时接力不能只在各代自身
  // 结算后串联——A（手动）先结算并挂到中间代 B 的承诺上，B 一直挂起，最新代
  // C 已结算（成功/失败）也无法把结果传回 A。等待者必须在最新代结算时被直接
  // 扇出转接，中间代挂起不能阻塞旧等待者；两条用例全程不放行 B。
  it.each([
    ['C fails with HTTP 502', 'c-fail'],
    ['C succeeds with unchanged versions', 'c-success'],
  ] as const)('relays the newest generation outcome past a hung middle generation (%s)', async (_label, cKind) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [], writes: string[] = [];
    let statusReads = 0, periodicCount = 0;
    let releaseA = () => {};
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    let releaseB = () => {};
    const gateB = new Promise<void>(resolve => { releaseB = resolve; });
    let markBSeen = () => {};
    const bSeen = new Promise<void>(resolve => { markBSeen = resolve; });
    let markCSeen = () => {};
    const cSeen = new Promise<void>(resolve => { markCSeen = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    const settled = await installStatusSettledCounter(page);
    try {
      await page.clock.install();
      await page.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (request.method() !== 'GET') writes.push(path);
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/api/update/status') {
          statusReads += 1;
          if (statusReads === 1) return route.fulfill({ json: { ...status, rollbackSupported: true } });
          if (url.searchParams.has('refresh')) {
            // A：本集唯一的手动 refresh 请求，先挂起，等 B 发出后再以 502 结算。
            await gateA;
            return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          }
          periodicCount += 1;
          if (periodicCount === 1) {
            // B：第一个 30 分钟周期读取（中间代），断言期间始终挂起。
            markBSeen();
            await gateB;
            return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          }
          // C：第二个 30 分钟周期读取（最新代），立即结算；成功用例保持
          // current/latest 与初始一致，避免 status effect 重置 refreshing 掩盖卡死。
          markCSeen();
          if (cKind === 'c-fail') return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          return route.fulfill({ json: { ...status, rollbackSupported: true } });
        }
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/');
      const chip = page.locator('.dashboard-version-chip');
      await chip.waitFor();
      expect(statusReads).toBe(1);
      await chip.click();
      const refreshBtn = page.locator('.dashboard-version-refresh');
      await refreshBtn.click();
      await expect.poll(() => statusReads).toBe(2); // A 已发出并挂在 gateA
      await page.clock.fastForward(30 * 60_000 + 1000);
      await bSeen; // B 已发出并挂在 gateB
      releaseA(); // A 以 502 结算：旧 R3 接力在此挂到 B 的 pending 承诺
      await expect.poll(settled).toBe(2); // 初始读取 + A 的非 2xx 响应已消费
      // 前置断言：C 发出前手动刷新仍在进行（A 的消费方未结束）。
      await expect.poll(async () => refreshBtn.isDisabled()).toBe(true);
      expect(await refreshBtn.evaluate(el => el.classList.contains('is-refreshing'))).toBe(true);
      await page.clock.fastForward(30 * 60_000 + 1000);
      await cSeen; // C 已到达路由并结算
      await expect.poll(settled).toBe(3); // C 的响应已消费
      if (cKind === 'c-fail') {
        const alert = page.locator('.dashboard-version-message[role=alert]').first();
        await alert.waitFor();
        expect(await alert.textContent()).toContain('刷新版本失败');
      } else {
        // C 成功且 B 不放行：A 的刷新必须随最新代 C 结束，按钮恢复可用、无失败提示。
        await expect.poll(() => refreshBtn.isEnabled(), { timeout: 5000 }).toBe(true);
        expect(await refreshBtn.evaluate(el => el.classList.contains('is-refreshing'))).toBe(false);
        expect(await page.locator('.dashboard-version-message[role=alert]').count()).toBe(0);
      }
      expect(errors).toEqual([]);
      expect(writes).toEqual([]);
    } finally {
      releaseA();
      releaseB();
      await page.close();
    }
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
