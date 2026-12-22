/** Browser regression coverage for bounded snapshots, explicit history paging and archived deep links. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sessionHistoryRedirect } from '../src/core/session-history-route.js';
import { selectSessionPage } from '../src/dashboard/session-pagination.js';
import type { GuidanceView } from '../src/services/private-guidance.js';

// 非文本断言：生产会话页与 CSS 交给 Chromium，验证分页按钮实际请求下一页及历史深链接。
describe('dashboard history pagination in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let failSingleSessionRead = false;
  let holdSingleSessionRead: Promise<void> | undefined;
  const requests: string[] = [];
  const emptyGuidance: GuidanceView = { title: 'Fixture guidance', question: '', turns: [], revision: 'fixture', busy: false };
  const rows = Array.from({ length: 2098 }, (_, index) => ({
    sessionId: `s-${String(index).padStart(4, '0')}`,
    larkAppId: index === 2097 ? 'cli_other' : 'cli_fixture',
    botName: index === 2097 ? 'Other fixture bot' : 'Fixture bot', cliId: 'codex',
    chatId: `oc_${index}`, chatDisplayName: `Fixture chat ${index}`,
    title: index === 70 ? 'Archived monthly reconciliation'
      : index === 2097 ? 'Newer monthly reconciliation' : `Fixture session ${index}`,
    status: index < 69 ? 'idle' : 'closed',
    lastMessageAt: 1700000000000 + index * 1000, spawnedAt: 1700000000000,
  }));

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { bootstrap, store } from './src/dashboard/web/store.ts';
        import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
        import { ui } from './src/dashboard/web/ui.ts';
        class Stream { addEventListener() {} close() {} }
        window.EventSource = Stream;
        ui.authed = location.search === '?operator';
        if (ui.authed) ui.hostTerminal = true;
        renderSessionsPage(document.getElementById('root'));
        void bootstrap({ canReadSchedules: () => false });
        window.fixtureStore = store;
      ` },
      bundle: true, write: false, loader: { '.css': 'empty' }, platform: 'browser', format: 'esm', target: 'es2022',
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    requests.length = 0;
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.route('http://pagination.test/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        return route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><head><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>' });
      }
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: script });
      if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8') + readFileSync('src/dashboard/web/session-history/session-history.css', 'utf8') });
      if (url.pathname.endsWith('/private-guidance')) return route.fulfill({ json: emptyGuidance });
      if (url.pathname.endsWith('/turns')) return route.fulfill({ json: { turns: [], next: '0' } });
      if (url.pathname === '/api/sessions') {
        requests.push(url.search);
        if (url.searchParams.get('view') === 'single') {
          await holdSingleSessionRead;
          if (failSingleSessionRead) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        }
        return route.fulfill({ json: selectSessionPage(rows, url.searchParams) });
      }
      return route.fulfill({ json: { bots: [], groups: [], failures: [], sessions: [], schedules: [] } });
    });
  });

  afterEach(async () => { await page.close(); });

  it.each([
    { status: 401, headers: {}, hint: '请先登录后台', platformLogin: false },
    { status: 401, headers: { 'x-botmux-login-url': 'https://login.example.test/open/machine' }, hint: '请先登录后台', platformLogin: true },
    { status: 401, headers: { 'x-botmux-auth-scope': 'workbench' }, hint: '当前登录身份无权查看', platformLogin: false },
    { status: 403, headers: {}, hint: '当前登录身份无权查看', platformLogin: false },
  ])('offers the appropriate access guidance after a denied history request ($status, $hint)', async ({ status, headers, hint, platformLogin }) => {
    await page.route('**/api/sessions/s-0001/history?*', route => route.fulfill({ status, headers: headers as Record<string, string> }));
    await page.goto('http://pagination.test/#/sessions?history=s-0001');
    const modal = page.locator('#history-modal');
    await modal.getByRole('status').filter({ hasText: hint }).waitFor();
    expect(await modal.getByText(`历史拉取失败: ${status}`).count()).toBe(0);
    expect(await modal.locator('#history-assistant-input').count()).toBe(0);
    const link = modal.getByRole('link', { name: '登录并返回本会话' });
    if (platformLogin) {
      const href = await link.getAttribute('href');
      expect(href && new URL(href).searchParams.get('next')).toBe('/#/sessions?history=s-0001');
    } else {
      expect(await link.count()).toBe(0);
      if (status === 401 && Object.keys(headers).length === 0) {
        expect(await modal.getByText('botmux dashboard', { exact: false }).count()).toBe(1);
      }
    }
  });

  it.each([
    { status: 401, hint: '请先登录后台' },
    { status: 403, hint: '当前登录身份无权查看' },
  ])('keeps access guidance after close and reopen for a $status denial', async ({ status, hint }) => {
    await page.addInitScript(() => {
      try { window.localStorage.setItem('botmux.dashboard.sessions.view', 'table'); } catch { /* noop */ }
    });
    await page.route('**/api/sessions/s-0001/history?*', route => route.fulfill({ status }));
    await page.goto('http://pagination.test/#/sessions?history=s-0001');
    const modal = page.locator('#history-modal');
    await modal.getByRole('status').filter({ hasText: hint }).waitFor();

    // Close the modal, then reopen the same session's history through the row
    // drawer in the same document so the in-memory LRU is still populated.
    await page.keyboard.press('Escape');
    await expect.poll(() => new URL(page.url()).hash).toBe('#/sessions');
    await page.locator('tr[data-id="s-0001"]').first().click();
    const drawer = page.locator('#drawer');
    await drawer.waitFor();
    await drawer.locator('.drawer-more summary').click();
    await page.locator('#history-drawer-btn').click();

    // Denied state must not be served from the LRU (it is not cacheable), so
    // the fresh 401/403 response restores the guidance instead of an empty page.
    await modal.getByRole('status').filter({ hasText: hint }).waitFor();
  });

  it('opens history from the card URL and shows private chat only for an authorized viewer', async () => {
    const guidanceRequests: string[] = [];
    const destination = sessionHistoryRedirect('/session-history/s-0001');
    expect(destination).toBeDefined();
    await page.route('**/api/sessions/s-0001/history?*', route => route.fulfill({ json: { ok: true, messages: [] } }));
    await page.route('**/api/im-user-bridge/status?*', route => route.fulfill({ json: {
      ok: true, available: true, bridges: [{
        pluginId: 'fixture-bridge', displayName: 'Fixture', platform: 'lark', ready: true, authenticated: true, capabilities: ['send'],
      }],
      sessionContext: { supported: true, platform: 'lark', scope: 'chat', chatType: 'group', canSend: true },
    } }));
    await page.route('**/api/sessions/s-0001/private-guidance', route => {
      guidanceRequests.push(route.request().postDataJSON().op);
      return route.fulfill({ json: emptyGuidance });
    });
    await page.goto(`http://pagination.test${destination}`);
    await page.locator('#history-modal').waitFor();
    expect(await page.locator('#history-assistant-input').count()).toBe(0);
    expect(guidanceRequests).toEqual([]);
    await page.goto(`http://pagination.test/?operator${destination!.slice(1)}`);
    const composer = page.locator('#history-assistant-input');
    await page.getByTestId('mode-assistant').waitFor();
    await composer.waitFor();
    expect(await page.getByTestId('mode-assistant').getAttribute('aria-selected')).toBe('true');
    await expect.poll(() => guidanceRequests[0]).toBe('open');
    expect(await page.locator('#drawer[open]').count()).toBe(0);
    if (process.env.BOTMUX_SESSION_HISTORY_SCREENSHOT) {
      await page.locator('#history-modal').screenshot({ path: process.env.BOTMUX_SESSION_HISTORY_SCREENSHOT });
    }
    await page.keyboard.press('Escape');
    await expect.poll(() => new URL(page.url()).hash).toBe('#/sessions');
  });

  it.each(['HTTP error', 'malformed success', 'repeated cursor'])('keeps earlier Feishu messages reachable after a %s', async failure => {
    const routePath = '**/api/sessions/s-0001/history?*';
    const tokens: Array<string | null> = [];
    const message = (id: string, value: string) => ({ messageId: id, msgType: 'text', senderType: 'user',
      content: value, parts: [{ type: 'text', text: value }] });
    await page.route(routePath, route => {
      const token = new URL(route.request().url()).searchParams.get('pageToken');
      tokens.push(token);
      if (!token) return route.fulfill({ json: { ok: true, messages: [message('om_latest', '移动端发布已通过冒烟验证')],
        hasMore: true, pageToken: 'page-two' } });
      if (tokens.length === 2 && failure === 'repeated cursor') return route.fulfill({ json: { messages: [], hasMore: true, pageToken: token } });
      if (tokens.length === 2) return failure === 'HTTP error'
        ? route.fulfill({ status: 502, json: { error: 'upstream_unavailable' } })
        : route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Bad gateway</title>' });
      return route.fulfill({ json: { ok: true, messages: [message('om_earlier', '请记录本次验收结果')], hasMore: false } });
    });
    try {
      await page.goto('http://pagination.test/#/sessions?session=s-0001');
      await page.locator('.drawer-more summary').click();
      await page.locator('#history-drawer-btn').click();
      const modal = page.locator('#history-modal');
      await modal.getByText('移动端发布已通过冒烟验证', { exact: true }).waitFor();
      // A short page (single message) now auto-requests the first older segment
      // once the initial bottom pin completes; that first page-two hits the
      // injected failure, so the alert appears without a manual click.
      await expect.poll(() => tokens.filter(token => token !== null).length).toBeGreaterThanOrEqual(1);
      await modal.getByRole('alert').waitFor({ timeout: 5000 });
      expect(await modal.getByText('移动端发布已通过冒烟验证', { exact: true }).isVisible()).toBe(true);
      const screenshot = process.env.BOTMUX_HISTORY_PAGE_SCREENSHOT;
      if (screenshot && failure === 'HTTP error') {
        mkdirSync(dirname(screenshot), { recursive: true });
        await modal.screenshot({ path: screenshot });
      }
      // Manual retry requests the second page-two, which the route fulfills.
      await modal.getByRole('button', { name: '加载更早消息' }).click();
      await modal.getByText('请记录本次验收结果', { exact: true }).waitFor();
      expect(tokens).toEqual([null, 'page-two', 'page-two']);
      expect(await modal.getByRole('alert').count()).toBe(0);
    } finally {
      await page.unroute(routePath);
    }
  });

  it.each([
    ['malformed first page', { messages: [null] }, '服务未返回有效的历史消息。'],
    ['legitimate empty page', { messages: [], hasMore: false }, '没有消息'],
  ])('distinguishes a %s from a failed pagination request', async (_label, response, expectedText) => {
    await page.route('**/api/sessions/s-0001/history?*', route => route.fulfill({ json: response }));
    await page.goto('http://pagination.test/#/sessions?session=s-0001');
    await page.locator('.drawer-more summary').click();
    await page.locator('#history-drawer-btn').click();
    const modal = page.locator('#history-modal');
    await modal.getByText(String(expectedText), { exact: false }).waitFor({ timeout: 3000 });
    expect(await modal.getByRole('button', { name: '加载更早消息' }).count()).toBe(0);
  });

  it('auto-loads one earlier segment near the top, retries manually after failure, and preserves the reading anchor', async () => {
    const routePath = '**/api/sessions/s-0001/history?*';
    const calls: Array<{ token: string | null; limit: string | null }> = [];
    const message = (id: string, value: string, index: number) => ({
      messageId: id, msgType: 'text', senderType: 'user', senderId: `ou_${index % 2}`,
      senderName: `User ${index % 2}`, content: value, createTime: 1700000000000 + index * 1000,
      parts: [{ type: 'text', text: value }],
    });
    await page.route(routePath, route => {
      const url = new URL(route.request().url());
      const token = url.searchParams.get('pageToken');
      calls.push({ token, limit: url.searchParams.get('limit') });
      if (!token) {
        return route.fulfill({ json: {
          ok: true, hasMore: true, pageToken: 'older-page',
          messages: Array.from({ length: 25 }, (_, index) => message(`om_new_${index}`, `new-${index}`, index)),
        } });
      }
      if (calls.length === 2) return route.fulfill({ status: 502, json: { error: 'temporary' } });
      return route.fulfill({ json: {
        ok: true, hasMore: false,
        messages: Array.from({ length: 30 }, (_, index) => message(`om_old_${index}`, `old-${index}`, index)),
      } });
    });
    try {
      await page.goto('http://pagination.test/#/sessions?session=s-0001');
      await page.locator('.drawer-more summary').click();
      await page.locator('#history-drawer-btn').click();
      const modal = page.locator('#history-modal');
      const body = modal.locator('.history-body');
      await modal.getByText('new-24', { exact: true }).waitFor();
      await expect.poll(() => body.evaluate(element => element.scrollTop)).toBeGreaterThan(0);

      const anchorBefore = await body.evaluate(element => {
        element.scrollTop = 0;
        const anchor = element.querySelector('[data-message-id="om_new_0"]')!;
        const top = anchor.getBoundingClientRect().top - element.getBoundingClientRect().top;
        // Repeated events before the response must share one in-flight segment.
        for (let index = 0; index < 3; index += 1) element.dispatchEvent(new Event('scroll'));
        return top;
      });
      await modal.getByRole('alert').waitFor();
      expect(calls).toHaveLength(2);
      expect(calls.map(call => call.limit)).toEqual(['25', '30']);

      await body.evaluate(element => {
        for (let index = 0; index < 3; index += 1) element.dispatchEvent(new Event('scroll'));
      });
      await page.waitForTimeout(150);
      expect(calls).toHaveLength(2); // failed automatic loads wait for a human retry
      await modal.getByRole('button', { name: '加载更早消息' }).click();
      await modal.getByText('old-0', { exact: true }).waitFor();
      await expect.poll(() => calls.length).toBe(3);
      const anchorAfter = await body.evaluate(element => {
        const anchor = element.querySelector('[data-message-id="om_new_0"]')!;
        return anchor.getBoundingClientRect().top - element.getBoundingClientRect().top;
      });
      expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThanOrEqual(2);
      expect(await body.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      expect(calls[2]).toEqual({ token: 'older-page', limit: '30' });
    } finally {
      await page.unroute(routePath);
    }
  });

  it('pins an instant cached dialog through SWR growth, releases on upward intent, and silently revalidates on reopen', async () => {
    const routePath = '**/api/sessions/s-0001/history?*';
    const calls: string[] = [];
    let releaseRefresh!: () => void;
    let refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const message = (id: string, value: string, index: number) => ({
      messageId: id, msgType: 'text', senderType: 'user', senderId: 'ou_fixture',
      senderName: 'Fixture user', content: `${value} — ${'history layout '.repeat(4)}`,
      createTime: 1700000000000 + index * 1000,
      parts: [{ type: 'text', text: `${value} — ${'history layout '.repeat(4)}` }],
    });
    await page.route(routePath, async route => {
      const url = new URL(route.request().url());
      calls.push(url.search);
      if (url.searchParams.get('cache') === 'only') {
        return route.fulfill({ json: { ok: true, messages: [], hasMore: false, cacheMiss: true } });
      }
      if (url.searchParams.get('refresh') === '1') {
        await refreshGate;
        return route.fulfill({ json: {
          ok: true, hasMore: false,
          messages: Array.from({ length: 26 }, (_, index) => message(`om_live_${index}`, `live-${index}`, index)),
        } });
      }
      return route.fulfill({ json: {
        ok: true, cacheHit: true, hasMore: false,
        messages: Array.from({ length: 25 }, (_, index) => message(`om_cached_${index}`, `cached-${index}`, index)),
      } });
    });
    try {
      await page.goto('http://pagination.test/#/sessions?session=s-0001');
      await page.locator('.drawer-more summary').click();
      await page.locator('#history-drawer-btn').click();
      const modal = page.locator('#history-modal');
      const body = modal.locator('.history-body');
      await modal.getByText(/cached-24/).waitFor();
      await expect.poll(() => body.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(2);
      expect(calls.filter(value => value.includes('refresh=1'))).toHaveLength(1);

      const screenshot = process.env.BOTMUX_HISTORY_STICKY_SCREENSHOT;
      if (screenshot) {
        mkdirSync(dirname(screenshot), { recursive: true });
        await modal.screenshot({ path: screenshot, animations: 'disabled' });
      }

      await body.evaluate(element => {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true }));
        element.scrollTop = 0;
        element.dispatchEvent(new Event('scroll'));
      });
      releaseRefresh();
      await modal.getByText(/live-25/).waitFor();
      expect(await body.evaluate(element => element.scrollTop)).toBe(0);

      await page.locator('#history-close').click();
      await page.locator('#history-drawer-btn').click();
      await expect.poll(() => body.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(2);
      // Reopen always issues one silent refresh: the daemon revision is not
      // pushed onto composed browser rows on every bump, so a revision-equality
      // skip could show stale edit/recall content. First open + reopen = 2.
      await expect.poll(() => calls.filter(value => value.includes('refresh=1'))).toHaveLength(2);
    } finally {
      releaseRefresh();
      refreshGate = Promise.resolve();
      await page.unroute(routePath);
    }
  });

  afterAll(async () => { await browser?.close(); });

  it('keeps the session list usable and lets users dismiss an unavailable link', async () => {
    await page.goto('http://pagination.test/#/sessions?session=missing-history&from=fixture');
    const hint = page.getByText('无法查看链接指向的会话。');
    await hint.waitFor({ timeout: 3000 });
    await page.getByRole('button', { name: '忽略会话链接' }).click();
    await hint.waitFor({ state: 'hidden' });
    expect(new URL(page.url()).hash).toBe('#/sessions?from=fixture');
    expect(await page.getByRole('searchbox').isVisible()).toBe(true);
  });

  it('offers a targeted retry after the link lookup fails and opens the same session', async () => {
    requests.length = 0;
    failSingleSessionRead = true;
    await page.goto('about:blank');
    await page.goto('http://pagination.test/#/sessions?session=s-0069');
    const retry = page.getByRole('button', { name: '重试打开会话' });
    await retry.waitFor({ timeout: 3000 });
    expect(new URL(page.url()).hash).toBe('#/sessions?session=s-0069');
    if (process.env.BOTMUX_DEEP_LINK_SCREENSHOT) {
      const path = process.env.BOTMUX_DEEP_LINK_SCREENSHOT;
      mkdirSync(dirname(path), { recursive: true });
      await page.screenshot({ path });
    }
    failSingleSessionRead = false;
    await retry.click();
    await page.getByText('Fixture session 69', { exact: true }).first().waitFor();
    expect(requests.filter(query => query === '?view=single&sessionId=s-0069')).toHaveLength(2);
    expect(await retry.count()).toBe(0);
  });

  it('does not open a dismissed link when its successful response arrives late', async () => {
    requests.length = 0;
    let releaseRead!: () => void;
    holdSingleSessionRead = new Promise(resolve => { releaseRead = resolve; });
    try {
      await page.goto('about:blank');
      await page.goto('http://pagination.test/#/sessions?session=s-0070&from=fixture');
      await expect.poll(() => requests).toContain('?view=single&sessionId=s-0070');
      await page.getByRole('button', { name: '忽略会话链接' }).click();
      releaseRead();
      await page.waitForFunction(() => (window as unknown as { fixtureStore: { sessions: Map<string, unknown> } }).fixtureStore.sessions.has('s-0070'));
      expect(await page.locator('#drawer[open]').count()).toBe(0);
      expect(await page.locator('.sessions-link-feedback').count()).toBe(0);
      expect(new URL(page.url()).hash).toBe('#/sessions?from=fixture');
    } finally {
      releaseRead();
      holdSingleSessionRead = undefined;
    }
  });

  it('starts with 69 active and 50 closed rows, loads one history page per click, and resolves old deep links', async () => {
    requests.length = 0;
    failSingleSessionRead = false;
    await page.goto('about:blank');
    await page.goto('http://pagination.test/#/sessions');
    const more = page.getByRole('button', { name: '加载更早的已关闭会话' });
    await more.waitFor();
    expect(requests).toEqual(['?view=board']);
    // The banner reads like the dormant-session hint next to it: muted 12px text with a link-style button.
    const look = await page.evaluate(() => {
      const banner = document.querySelector('.sessions-history-pagination')!;
      const button = banner.querySelector('button')!;
      const [b, btn] = [getComputedStyle(banner), getComputedStyle(button)];
      return { fontSize: b.fontSize, border: btn.borderTopWidth, background: btn.backgroundColor, cursor: btn.cursor };
    });
    expect(look).toEqual({ fontSize: '12px', border: '0px', background: 'rgba(0, 0, 0, 0)', cursor: 'pointer' });
    expect(await page.evaluate(() => (window as unknown as { fixtureStore: { sessions: Map<string, unknown> } }).fixtureStore.sessions.size)).toBe(119);
    if (process.env.BOTMUX_PAGINATION_SCREENSHOT) {
      mkdirSync(dirname(process.env.BOTMUX_PAGINATION_SCREENSHOT), { recursive: true });
      await page.screenshot({ path: process.env.BOTMUX_PAGINATION_SCREENSHOT, fullPage: false });
    }
    await more.click();
    await page.waitForFunction(() => (window as unknown as { fixtureStore: { sessions: Map<string, unknown> } }).fixtureStore.sessions.size === 169);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain('view=closed&cursor=');
    await page.goto('about:blank');
    await page.goto('http://pagination.test/#/sessions?session=s-0069');
    await page.waitForFunction(() => (window as unknown as { fixtureStore?: { sessions: Map<string, unknown> } }).fixtureStore?.sessions.has('s-0069'));
    expect(requests).toContain('?view=single&sessionId=s-0069');
    await page.getByText('Fixture session 69', { exact: true }).first().waitFor();
  });

  it('finds an archived session by title without paging through unrelated closed sessions', async () => {
    requests.length = 0;
    // Leave any reused hash page before mounting the app exactly once.
    await page.goto('about:blank');
    await page.goto('http://pagination.test/#/sessions');
    await page.getByRole('button', { name: '加载更早的已关闭会话' }).waitFor();
    await page.getByRole('searchbox').fill('monthly reconciliation');
    const match = page.getByText('Archived monthly reconciliation', { exact: true }).first();
    await match.waitFor({ timeout: 4000 });
    // The settled query drives both the closed-archive search (the behavior
    // under test) and the independent server full-text content search.
    await expect.poll(() => requests.filter(r => r.includes('view=content&q=monthly')).length).toBe(1);
    expect(requests).toContain('?view=closed&q=monthly%20reconciliation');
    expect(requests).toContain('?view=content&q=monthly%20reconciliation');
    expect(await page.evaluate(() => (window as unknown as { fixtureStore: { sessions: Map<string, unknown> } }).fixtureStore.sessions.size)).toBe(120);
    if (process.env.BOTMUX_ARCHIVE_SEARCH_SCREENSHOT) {
      const path = process.env.BOTMUX_ARCHIVE_SEARCH_SCREENSHOT;
      mkdirSync(dirname(path), { recursive: true });
      await page.screenshot({ path, fullPage: false });
    }
  });

  it('starts archive search only when the current view includes closed sessions and keeps Bot filters applied', async () => {
    requests.length = 0;
    await page.clock.install();
    await page.goto('about:blank');
    await page.goto('http://pagination.test/#/sessions');
    await page.getByRole('button', { name: '加载更早的已关闭会话' }).waitFor();
    await page.getByRole('button', { name: '表格', exact: true }).click();
    await page.getByRole('searchbox').fill('monthly reconciliation');
    await page.clock.runFor(350);
    // 路由命中经 CDP 异步记入 requests；负向断言前留落账窗口，否则门控失效时
    // 已发出的查询可能在断言之后才入数组，摘掉门控的变异会漏网。
    await new Promise(resolve => setTimeout(resolve, 500));
    // Table/default-open scope must NOT start the closed-archive search; this
    // is the gate the test guards (a broken gate still emits view=closed).
    // The independent full-text content search is not scope-gated and may run.
    expect(requests.some(request => request.includes('view=closed'))).toBe(false);
    expect(requests).toContain('?view=content&q=monthly%20reconciliation');

    await page.locator('.sect-sort-trigger[aria-label="机器人"]').click();
    await page.getByRole('option', { name: 'Fixture bot', exact: true }).click();
    await page.locator('.sect-sort-trigger[aria-label="会话范围"]').click();
    await page.getByRole('option', { name: '全部（含已关闭）', exact: true }).click();
    await page.getByText('Archived monthly reconciliation', { exact: true }).first().waitFor();
    expect(await page.getByText('Newer monthly reconciliation', { exact: true }).count()).toBe(0);
    // Opening the closed scope starts the archive search; the content search
    // already ran for the same settled query and is not duplicated.
    await expect.poll(() => requests.filter(request => request.includes('view=closed&q=monthly')).length).toBe(1);
    expect(requests).toContain('?view=content&q=monthly%20reconciliation');
    await page.getByRole('button', { name: '加载更早的已关闭会话' }).click();
    await expect.poll(() => requests.at(-1)).toMatch(/^\?view=closed&cursor=/);
  });
});
