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

  // 三代交叠（P2-1 修订）：A（手动）先发出、B（周期中间代）挂起不放行、
  // C（最新代）随后结算。每个 refresh() 只等自己的读取结束，因此 A 以 502
  // 结算后手动按钮立即恢复，不会被一直挂起的 B 接管；但状态仍只由最新代提交，
  // A 的旧失败不得盖掉快照。最终 C 的成败决定提示（旧的「最新代统一扇出」会让
  // 已成功/已失败的旧调用被挂起的新请求无限卡住，见 P2-1）。
  it.each([
    ['C fails with HTTP 502', 'c-fail'],
    ['C succeeds with unchanged versions', 'c-success'],
  ] as const)('lets the newest generation decide the outcome past a hung middle generation (%s)', async (_label, cKind) => {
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
      releaseA(); // A 以 502 结算：它已是旧代，不提交快照，也不再接管等待者
      await expect.poll(settled).toBe(2); // 初始读取 + A 的非 2xx 响应已消费
      // P2-1：A 自己的读取结束后手动刷新即结束（按钮恢复），不被仍挂起的 B
      // 无限接管；旧代 A 的失败也不得提前弹出告警（状态仍停留在初始好快照）。
      await expect.poll(async () => refreshBtn.isEnabled()).toBe(true);
      expect(await refreshBtn.evaluate(el => el.classList.contains('is-refreshing'))).toBe(false);
      expect(await page.locator('.dashboard-version-message[role=alert]').count()).toBe(0);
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

  // P2-2 回归：顶部更新 POST 进行中时，设置页的状态读取经共享 store 把 latest
  // 从 3.60.0 改成 3.61.0，不得触发顶部弹层的版本变化重置（清空 in-flight、
  // 停轮询、回到 idle），否则进度环消失、主按钮提前恢复而更新 POST 仍未结算。
  // 本 e2e 构建把 CSS 置空，长设置页里坐标点击会错位，因此设置页检查按钮用
  // DOM click 触发（只发 click、不发 pointerdown，弹层不会被外部点击关闭）。
  it('keeps an in-flight topbar update alive when settings refreshes a newer latest', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    let releaseRun = () => {};
    const runHeld = new Promise<void>(resolve => { releaseRun = resolve; });
    let runStarted = false;
    let latest = '3.60.0';
    const behind = {
      ...status, current: '3.59.20', latest: '3.60.0', behind: true,
      updateSupported: true, rollbackSupported: true, localDevInstall: false,
      node: { ok: true, version: '22', required: '22' },
    };
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/__selfcheck') return route.fulfill({ contentType: 'text/plain; charset=utf-8', body: 'instance-p22' });
        if (path === '/api/update/run' && request.method() === 'POST') {
          runStarted = true;
          await runHeld;
          return route.fulfill({ json: { ok: true, oldVersion: '3.59.20', newVersion: '3.61.0', changed: true, restarted: true } });
        }
        if (path === '/api/update/status') {
          return route.fulfill({ json: { ...behind, latest } });
        }
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/settings');
      const card = page.locator('#settings-update');
      await card.locator('.update-version strong').waitFor();
      await page.locator('.dashboard-version-chip').click();
      const popover = page.locator('.dashboard-version-popover');
      const primary = popover.locator('.dashboard-version-primary');
      await primary.waitFor();
      await primary.click();
      await popover.locator('.dashboard-version-ring').waitFor();
      await expect.poll(() => runStarted).toBe(true);
      await expect.poll(() => primary.isDisabled()).toBe(true);

      // 设置页检查更新：服务端 latest 变为 3.61.0，共享快照提交到两个消费者。
      latest = '3.61.0';
      await page.$eval('#settings-update [data-up=check]', (el) => (el as HTMLButtonElement).click());
      await expect.poll(() => card.locator('.update-badge-new').first().textContent(), { timeout: 3000 }).toContain('3.61.0');
      // 排空顶部版本变化 effect，确保重置逻辑有机会执行。
      await page.evaluate(() => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(0);
      }));

      // 守卫生效：进行中的更新 UI 未被版本变化重置（进度环仍在、主按钮仍禁用）。
      await expect.poll(() => popover.locator('.dashboard-version-ring').count(), { timeout: 3000 }).toBe(1);
      await expect.poll(() => popover.locator('.dashboard-version-primary').isDisabled()).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      releaseRun();
      await page.close();
    }
  });

  // P2-3 回归：设置页已持有 sourceReleasePending（待重启）快照时，顶部刷新收到
  // 502 会经共享 store 写入 error；UpdateCard 不得因此退化成纯错误分支而移除
  // Restart。有缓存快照时应保留 Restart 等必要动作，只对更新/回滚 fail-closed，
  // 并在卡片内展示失败原因与重试入口。
  it('keeps the restart action for a pending source release after a shared refresh failure', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    let failManualRefresh = false;
    const pending = {
      ...status, current: '3.66.0', latest: '3.66.0', behind: false,
      sourceReleasePending: true, sourceReleaseAvailable: true,
      updateSupported: true, rollbackSupported: true,
    };
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/api/update/status') {
          if (failManualRefresh && url.searchParams.has('refresh')) {
            return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          }
          return route.fulfill({ json: pending });
        }
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/settings');
      const card = page.locator('#settings-update');
      const restart = card.locator('[data-up=restart]');
      await restart.waitFor();
      await expect.poll(() => restart.isEnabled()).toBe(true);

      // 顶部手动刷新失败（共享 store 记录 error，但保留 pending 快照）。
      await page.locator('.dashboard-version-chip').click();
      failManualRefresh = true;
      await page.locator('.dashboard-version-refresh').click();
      await page.locator('.dashboard-version-message[role=alert]').first().waitFor();

      // 设置页仍必须能执行重启，且失败原因可见、检查入口仍在。
      await expect.poll(() => restart.count()).toBe(1);
      await expect.poll(() => restart.isEnabled()).toBe(true);
      await expect.poll(() => card.textContent()).toContain('检查失败');
      expect(await card.locator('[data-up=check]').count()).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  // 第四轮 P2（fail-open）：缓存错误态下所有「会改版本」的按钮都必须禁用，
  // 包括不走 updateSupported 的本地更新/强制更新与 Install Release；Check 与
  // Restart 保持可用。正对照：失败前这些按钮是可用的。
  it.each([
    ['local-dev', {
      patch: { current: '3.60.0', latest: '3.60.0', localDevInstall: true, localDevUpdatable: true, updateSupported: true },
      buttons: ['[data-up=update]', '[data-up=force-update]'],
    }],
    ['source-release', {
      patch: { current: '3.66.0', latest: '3.61.0', behind: true, sourceReleaseAvailable: true },
      buttons: ['[data-up=install-release]'],
    }],
  ] as const)('disables version-changing actions in the cached error state (%s)', async (_kind, variant) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    let failManualRefresh = false;
    const healthy = { ...status, ...variant.patch };
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="app-root"></div><script src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (path === '/api/settings') return route.fulfill({ json: { authed: true, lang: 'zh', settings: {} } });
        if (path === '/api/update/status') {
          if (failManualRefresh && url.searchParams.has('refresh')) {
            return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
          }
          return route.fulfill({ json: healthy });
        }
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        if (path === '/api/groups') return route.fulfill({ json: { bots: [], chats: [] } });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });
      await page.goto('http://dashboard.test/#/settings');
      const card = page.locator('#settings-update');
      await card.locator('.update-version strong').waitFor();
      for (const selector of variant.buttons) {
        const btn = card.locator(selector);
        await btn.waitFor();
        // 正对照：健康缓存下这些版本变更动作可用。
        await expect.poll(() => btn.isDisabled()).toBe(false);
      }

      await page.locator('.dashboard-version-chip').click();
      failManualRefresh = true;
      await page.locator('.dashboard-version-refresh').click();
      await page.locator('.dashboard-version-message[role=alert]').first().waitFor();

      for (const selector of variant.buttons) {
        await expect.poll(() => card.locator(selector).isDisabled(), { timeout: 3000 }).toBe(true);
      }
      // 重试（Check）与应用已安装版本（Restart）不受读取失败阻断。
      await expect.poll(() => card.locator('[data-up=check]').isDisabled()).toBe(false);
      await expect.poll(() => card.locator('[data-up=restart]').isDisabled()).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
