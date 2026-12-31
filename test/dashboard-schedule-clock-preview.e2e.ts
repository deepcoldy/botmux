import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

const origin = 'http://schedule-clock-preview.test';
const untimed = '2028-05-15T10:00';
const timed = `${untimed}+08:00`;

// 交互锚点文案一律取真实 zh translator 的键值，改措辞不会让行为测试变红；
// 浏览器上下文固定 en-US，使预览里的日期时间格式断言保持稳定。
const zhTr = createDashboardTranslator('zh');
const HOST_CLOCK_HELP = zhTr('schedules.form.hostClockHelp');
const SCHEDULE_HELP_PLACEHOLDER = zhTr('schedules.form.scheduleHelp');
const SAVE_BUTTON_LABEL = zhTr('schedules.form.save');

describe('schedule clock preview in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let requested: unknown[];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderSchedulesPage } from './src/dashboard/web/schedules-page.tsx';
        import { store } from './src/dashboard/web/store.ts';
        store.replaceSnapshot([], [{
          id: 'clock', name: 'Release review', prompt: 'Review the release plans.',
          schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true,
          larkAppId: 'cli_release', executionPosition: 'top-level', chatIds: ['oc_release'],
        }], new URLSearchParams(location.search).get('zone') || 'Asia/Shanghai');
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
    requested = [];
    page = await browser.newPage({ viewport: { width: 1280, height: 920 }, timezoneId: 'America/Los_Angeles', locale: 'en-US' });
    await page.route(`${origin}/**`, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      // 非文本断言：真实样式作为浏览器截图夹具，测试本身操作表单。
      if (pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (pathname === '/api/schedules/clock' && route.request().method() === 'PATCH') {
        requested.push(route.request().postDataJSON());
        return route.fulfill({ json: { ok: true } });
      }
      const bot = { larkAppId: 'cli_release', botName: 'Release assistant' };
      return route.fulfill({ json: { ok: true, bots: [bot], chats: [
        { chatId: 'oc_release', name: 'Release', memberBots: [{ ...bot, inChat: true }] },
      ], calendars: [], logs: [] } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function openEditor(zone = 'Asia/Shanghai') {
    await page.goto(`${origin}/?zone=${encodeURIComponent(zone)}#/schedules`);
    await page.locator('.schedule-edit-button').click({ timeout: 3500 });
    return page.locator('.schedule-form-dialog[open]');
  }

  it('shows only future runs in both previews during the repeated hour in New York', async () => {
    // 01:05 EST. The scheduled 01:30 EDT already passed at 05:30 UTC.
    await page.clock.setFixedTime(new Date('2027-11-07T06:05:00Z'));
    const dialog = await openEditor('America/New_York');
    await dialog.getByPlaceholder(SCHEDULE_HELP_PLACEHOLDER).fill('30 1 * * *');
    const dates = ['08', '09', '10', '11', '12'].map(day => `11/${day}/2027, 01:30:00 AM`);
    expect(await dialog.locator('.schedule-form-preview').textContent()).toContain(dates[0]);
    expect(await dialog.locator('.schedule-preview-runs li').allTextContents())
      .toEqual(dates.map(date => expect.stringContaining(date)));
  });

  it.each([
    untimed,
    '2028-03-12T02:30',
    '2028-11-05T01:30',
    // AM/PM 是 12 小时制时间标记，不是时区：仍按宿主挂钟时间处理（R3 边界）。
    '2028-05-15 10:00 PM',
    '2028-05-15 10:00 am',
    '2028-05-15 10:00:00 PM',
    '2028-05-15 10:00 (PST)',
    '2028-05-15 10:00 PM (office)',
    '2028-05-15 (UTC)',
    '2028-05-15 10:00 May',
  ])(
    'leaves unqualified %s to the host instead of showing an instant computed by the browser',
    async input => {
      const dialog = await openEditor();
      const field = dialog.getByPlaceholder(SCHEDULE_HELP_PLACEHOLDER);
      await field.fill(input);
      await dialog.getByText(HOST_CLOCK_HELP).waitFor({ timeout: 3500 });
      expect(await dialog.locator('.schedule-form-preview').count()).toBe(0);
      const described = await field.evaluate(element => {
        const id = element.getAttribute('aria-describedby');
        return id ? document.getElementById(id)?.textContent ?? '' : '';
      });
      expect(described).toContain(HOST_CLOCK_HELP);
      if (process.env.BOTMUX_SCHEDULE_CLOCK_SCREENSHOT && input === untimed) {
        await dialog.screenshot({ path: process.env.BOTMUX_SCHEDULE_CLOCK_SCREENSHOT, animations: 'disabled' });
      }
      await dialog.getByRole('button', { name: SAVE_BUTTON_LABEL, exact: true }).click();
      await expect.poll(() => requested.length).toBe(1);
      expect(requested[0]).toMatchObject({ schedule: input });
    },
  );

  it.each([
    [timed, '05/15/2028, 10:00:00 AM'],
    ['2028-05-15T02:00:00Z', '05/15/2028, 10:00:00 AM'],
    ['2028-05-15', '05/15/2028, 08:00:00 AM'],
    // 显式 GMT/UTC 小时偏移与命名时区：Date 与服务端解析均为确定瞬时，
    // 不得回退成「宿主时区解释」提示（R2 回归）。
    ['2028-05-15 10:00:00 GMT+8', '05/15/2028, 10:00:00 AM'],
    ['2028-05-15 10:00:00 GMT+08', '05/15/2028, 10:00:00 AM'],
    ['2028-05-15 10:00:00 UTC+8', '05/15/2028, 10:00:00 AM'],
    ['2028-05-15 10:00:00 GMT-5', '05/15/2028, 11:00:00 PM'],
    ['2028-05-15 10:00:00 PST', '05/16/2028, 02:00:00 AM'],
    // 末尾括号是时区可读说明，显式区标识在括号前（R3 边界）。
    ['2028-05-15 10:00:00 GMT+0800 (China Standard Time)', '05/15/2028, 10:00:00 AM'],
    ['2028-05-15 10:00:00 GMT+08:00 (China Standard Time)', '05/15/2028, 10:00:00 AM'],
    ['2028-05-15 10:00:00 UTC (Coordinated Universal Time)', '05/15/2028, 06:00:00 PM'],
    ['2028-05-15 10:00:00 GMT-0500 (one) (two)', '05/15/2028, 11:00:00 PM'],
    ['2028-05-15 10:00:00 GMT+0800 (note (PST))', '05/15/2028, 10:00:00 AM'],
    // 时区在前、AM/PM 在末尾：meridiem 归一化后仍按括号外显式时区预览（R4 边界）。
    ['2028-05-15 10:00 PST PM', '05/16/2028, 02:00:00 PM'],
    ['2028-05-15 10:00 GMT+0800 PM', '05/15/2028, 10:00:00 PM'],
    ['2028-05-15 10:00+08:00 PM', '05/15/2028, 10:00:00 PM'],
    ['2028-05-15 10:00 GMT+0800 (comment) PM', '05/15/2028, 10:00:00 PM'],
  ])('keeps showing a precise preview and original value for %s', async (input, shown) => {
    const dialog = await openEditor();
    await dialog.getByPlaceholder(SCHEDULE_HELP_PLACEHOLDER).fill(input);
    const preview = dialog.locator('.schedule-form-preview');
    await preview.waitFor({ timeout: 3500 });
    expect(await preview.textContent()).toContain(shown);
    expect(await dialog.getByText(HOST_CLOCK_HELP, { exact: true }).count()).toBe(0);
    await dialog.getByRole('button', { name: SAVE_BUTTON_LABEL, exact: true }).click();
    await expect.poll(() => requested.length).toBe(1);
    expect(requested[0]).toMatchObject({ schedule: input });
  });
});
