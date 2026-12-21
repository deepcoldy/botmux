import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://schedule-log-page-retry.test';
const run = (id: number) => ({
  id: `run-${id}`, taskId: 'clock', trigger: 'dashboard',
  startedAt: `2026-12-01T0${id}:00:00.000Z`,
  finishedAt: `2026-12-01T0${id}:00:01.000Z`,
  durationMs: 1000, outcome: 'model_dispatched', precondition: 'none',
});

describe('schedule execution log navigation in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let offsets: number[];
  let response: (offset: number) => { logs: unknown[]; hasMore: boolean; total: number } | null;

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderSchedulesPage } from './src/dashboard/web/schedules-page.tsx';
        import { store } from './src/dashboard/web/store.ts';
        store.replaceSnapshot([], [{
          id: 'clock', name: 'Release checker', prompt: 'Check the rollout.',
          schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true,
          larkAppId: 'cli_release', executionPosition: 'top-level', chatIds: ['oc_release'],
        }], 'Asia/Shanghai');
        renderSchedulesPage(document.querySelector('#root'));
      ` },
      bundle: true, write: false, format: 'esm', target: 'es2022', platform: 'browser', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    offsets = [];
    response = () => ({ logs: [run(4), run(3)], hasMore: true, total: 4 });
    page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
    await page.route(`${origin}/**`, route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      // 非文本断言：真实样式只用于浏览器呈现，回归检查日志位置和实际读取请求。
      if (url.pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (url.pathname === '/api/schedules/clock/logs') {
        const offset = Number(url.searchParams.get('offset'));
        offsets.push(offset);
        const data = response(offset);
        return data ? route.fulfill({ json: data }) : route.fulfill({ status: 503, json: { error: 'temporarily unavailable' } });
      }
      return route.fulfill({ json: { bots: [], chats: [], calendars: [] } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function openLogs() {
    await page.goto(`${origin}/#/schedules`);
    await page.locator('.schedule-log-button').click({ timeout: 3500 });
    const dialog = page.locator('#schedule-run-log-dialog[open]');
    await dialog.locator('.schedule-run-log-row').nth(1).waitFor({ timeout: 3500 });
    // Focus on pagination requests after both the card preview and first page.
    offsets.length = 0;
    return dialog;
  }

  it('retries the failed page without dropping the earlier page or selected run', async () => {
    const dialog = await openLogs();
    const rows = dialog.locator('.schedule-run-log-row');
    await rows.nth(1).click();
    const expectedRun = run(3).startedAt;
    response = offset => offset === 2 ? null : { logs: [run(4), run(3)], hasMore: true, total: 4 };
    await dialog.locator('.schedule-run-log-more').click();
    await dialog.getByRole('alert').waitFor({ timeout: 3500 });
    if (process.env.BOTMUX_SCHEDULE_LOG_PAGE_SCREENSHOT) {
      await dialog.screenshot({ path: process.env.BOTMUX_SCHEDULE_LOG_PAGE_SCREENSHOT, animations: 'disabled' });
    }
    response = offset => offset === 2
      ? { logs: [run(2), run(1)], hasMore: false, total: 4 }
      : { logs: [run(4), run(3)], hasMore: true, total: 4 };
    await dialog.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(() => offsets.length).toBe(2);
    expect(offsets).toEqual([2, 2]);
    await expect.poll(() => rows.count()).toBe(4);
    expect(await dialog.locator('.schedule-run-log-row[aria-current=true] time').getAttribute('datetime')).toBe(expectedRun);
  });

  it('shows each execution session and links to its exact topic or chat on desktop and mobile', async () => {
    response = () => ({ logs: [{ ...run(4), sessions: [
      { sessionId: 'session-actual-topic', chatId: 'oc_release', scope: 'thread', rootMessageId: 'om_actual', larkThreadId: 'omt_actual' },
      { sessionId: 'session-other-chat', chatId: 'oc_other', scope: 'chat', brand: 'lark' },
    ] }, run(3)], hasMore: false, total: 2 });
    const dialog = await openLogs();
    const sessions = dialog.locator('.schedule-run-log-sessions');
    const links = sessions.locator('.schedule-run-log-session-jump');
    expect(await sessions.locator('li').count()).toBe(2);
    expect(await sessions.locator('a').first().getAttribute('href')).toBe('#/sessions?session=session-actual-topic');
    const topic = new URL((await links.nth(0).getAttribute('href'))!);
    expect(topic.searchParams.get('open_thread_id')).toBe('omt_actual');
    expect(topic.searchParams.get('open_chat_id')).toBe('oc_release');
    const chat = new URL((await links.nth(1).getAttribute('href'))!);
    expect(chat.hostname).toBe('applink.larksuite.com');
    expect(chat.searchParams.get('openChatId')).toBe('oc_other');
    if (process.env.BOTMUX_SCHEDULE_SESSION_SCREENSHOT_DIR) {
      await dialog.screenshot({ path: `${process.env.BOTMUX_SCHEDULE_SESSION_SCREENSHOT_DIR}/desktop.png` });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await sessions.scrollIntoViewIfNeeded();
    expect(await sessions.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (process.env.BOTMUX_SCHEDULE_SESSION_SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.BOTMUX_SCHEDULE_SESSION_SCREENSHOT_DIR}/mobile.png` });
    }
    await sessions.locator('a').first().click();
    await dialog.waitFor({ state: 'hidden' });
    expect(page.url()).toContain('#/sessions?session=session-actual-topic');
  });

  it('keeps background sessions reachable without inventing an IM link or a session for old logs', async () => {
    response = () => ({ logs: [{ ...run(4), sessions: [
      { sessionId: 'private-execution', chatId: 'schedule-private', scope: 'chat' },
    ] }, run(3)], hasMore: false, total: 2 });
    const dialog = await openLogs();
    const sessions = dialog.locator('.schedule-run-log-sessions');
    expect(await sessions.locator('.schedule-run-log-session-jump').count()).toBe(0);
    expect(await sessions.locator('a').getAttribute('href')).toBe('#/sessions?session=private-execution');
    await dialog.locator('.schedule-run-log-row').nth(1).click();
    expect(await sessions.locator('a').count()).toBe(0);
    expect(await dialog.locator('.schedule-run-log-row').count()).toBe(2);
  });

  it('continues after all response rows even when a later page overlaps earlier IDs', async () => {
    const dialog = await openLogs();
    const rows = dialog.locator('.schedule-run-log-row');
    response = offset => offset === 2
      ? { logs: [run(3), run(2), run(2)], hasMore: true, total: 6 }
      : { logs: [run(1)], hasMore: false, total: 6 };
    const more = dialog.locator('.schedule-run-log-more');
    await more.click();
    await expect.poll(() => rows.count()).toBe(3);
    await more.click();
    await expect.poll(() => offsets.length).toBe(2);
    expect(offsets).toEqual([2, 5]);
    await expect.poll(() => rows.count()).toBe(4);
  });

  it('preserves the selected run when a manual refresh still contains it', async () => {
    const dialog = await openLogs();
    const rows = dialog.locator('.schedule-run-log-row');
    await rows.nth(1).click();
    response = () => ({ logs: [run(5), run(4), run(3)], hasMore: false, total: 3 });
    await dialog.locator('.schedule-run-log-refresh').click();
    await expect.poll(() => rows.count()).toBe(3);
    expect(await dialog.locator('.schedule-run-log-row[aria-current=true] time').getAttribute('datetime')).toBe(run(3).startedAt);
    response = () => ({ logs: [run(6), run(5)], hasMore: false, total: 2 });
    await dialog.locator('.schedule-run-log-refresh').click();
    await expect.poll(() => rows.count()).toBe(2);
    expect(await dialog.locator('.schedule-run-log-row[aria-current=true] time').getAttribute('datetime')).toBe(run(6).startedAt);
  });

  it('keeps confirmed runs when a successful HTTP response includes an invalid row', async () => {
    const dialog = await openLogs();
    const rows = dialog.locator('.schedule-run-log-row');
    await rows.nth(1).click();
    response = () => ({ logs: [run(2), null], hasMore: false, total: 4 });
    await dialog.locator('.schedule-run-log-more').click();
    await dialog.getByRole('alert').waitFor({ timeout: 3500 });
    expect(await rows.count()).toBe(2);
    expect(await dialog.locator('.schedule-run-log-row[aria-current=true] time').getAttribute('datetime')).toBe(run(3).startedAt);
    response = () => ({ logs: [run(2), run(1)], hasMore: false, total: 4 });
    await dialog.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(() => rows.count()).toBe(4);
    expect(offsets).toEqual([2, 2]);
  });
});
