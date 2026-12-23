import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://monitor-popout.test';

describe('monitor room enlarged terminal while a session changes', () => {
  let browser: Browser;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { store } from './src/dashboard/web/store.ts';
        import { renderMonitorRoomPage } from './src/dashboard/web/monitor-room.ts';
        import { writeMonitorRoomSessionIds } from './src/dashboard/web/monitor-room-store.ts';
        writeMonitorRoomSessionIds(['watched']);
        store.replaceSessionsSnapshot([{
          sessionId: 'watched', status: 'working', title: 'Log triage', botName: 'Release Bot',
          cliId: 'codex', webPort: 31191, lastMessageAt: Date.now(),
          proxyPort: location.protocol === 'https:' ? 443 : undefined,
        }]);
        window.updateMonitoredSession = patch => store.applySse('session.update', { sessionId: 'watched', patch });
        renderMonitorRoomPage(document.getElementById('root'));
      ` },
      bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1060, height: 840 } });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'monitor-popout.test') return route.abort();
      if (url.port || url.pathname === '/s/watched') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<title>Terminal fixture</title><p style="font:16px monospace">Terminal instance ${url.port || 'proxied'}</p><input aria-label="Fixture terminal focus">`,
      });
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script defer src="/bundle.js"></script>',
      });
      if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      // 非文本断言：把仓库生产 CSS（design-tokens.css / style.css）作为真实样式夹具交给 Chromium 渲染，本测试不断言其源码文本。
      if (url.pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      return route.fulfill({ json: { ok: true, bots: [], chats: [] } });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function update(patch: Record<string, unknown>): Promise<void> {
    await page.evaluate(patch => {
      (window as unknown as { updateMonitoredSession(patch: Record<string, unknown>): void }).updateMonitoredSession(patch);
    }, patch);
  }

  async function openMonitor(secure = false): Promise<void> {
    await page.goto(secure ? origin.replace('http:', 'https:') : origin);
    await page.locator('button[data-popout="watched"]').click();
    await page.frameLocator('.monitor-room-popover-frame')
      .getByText(`Terminal instance ${secure ? 'proxied' : '31191'}`).waitFor();
  }

  it('follows the same session to a new terminal address after recovery', async () => {
    await openMonitor();
    await page.frameLocator('.monitor-room-popover-frame').getByRole('textbox', { name: 'Fixture terminal focus' }).focus();
    expect(await page.evaluate(() => document.activeElement?.matches('.monitor-room-popover-frame'))).toBe(true);
    await update({ webPort: 31192, status: 'idle' });
    await page.frameLocator('.monitor-room-frame').getByText('Terminal instance 31192').waitFor();
    await page.frameLocator('.monitor-room-popover-frame').getByText('Terminal instance 31192').waitFor({ timeout: 3500 });
    expect(await page.locator('.monitor-room-popover').count()).toBe(1);
    expect(await page.evaluate(() => document.activeElement?.matches('.monitor-room-popover'))).toBe(true);
  });

  it('releases the old frame during temporary unavailability and follows its return', async () => {
    await openMonitor();
    await update({ webPort: null, status: 'dormant' });
    const popout = page.locator('.monitor-room-popover');
    await popout.locator('.monitor-room-placeholder').waitFor({ timeout: 3500 });
    expect(await popout.locator('iframe').count()).toBe(0);
    if (process.env.BOTMUX_MONITOR_POPOUT_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_MONITOR_POPOUT_SCREENSHOT });
    }
    await update({ webPort: 31193, status: 'working' });
    await page.frameLocator('.monitor-room-popover-frame').getByText('Terminal instance 31193').waitFor();
    expect(await popout.locator('.monitor-room-placeholder').count()).toBe(0);
  });

  it('updates the heading without losing focus or reloading an unchanged terminal URL', async () => {
    await openMonitor();
    const before = await page.locator('.monitor-room-popover-frame').elementHandle();
    await page.frameLocator('.monitor-room-popover-frame').getByRole('textbox', { name: 'Fixture terminal focus' }).focus();
    await update({ status: 'idle', title: 'Verify the final logs', lastMessageAt: 2000000000000 });
    expect(await page.evaluate(before => before === document.querySelector('.monitor-room-popover-frame'), before)).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.matches('.monitor-room-popover-frame'))).toBe(true);
    expect(await page.locator('.monitor-room-popover-head').getByText('Verify the final logs', { exact: true }).isVisible()).toBe(true);
    await page.locator('[data-popover-close]').click();
    await page.locator('.monitor-room-popover').waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => document.activeElement?.matches('button[data-popout="watched"]'))).toBe(true);
  });

  it('returns focus to the popout trigger when a real mouse click dismisses the backdrop', async () => {
    await openMonitor();
    // 真实鼠标点击左上角遮罩空白处（面板之外）：pointerdown 处理里先还焦会被
    // 随后 mousedown 的默认焦点行为覆盖，必须在 click 路径（事件序列末尾）关闭还焦。
    await page.mouse.click(5, 5);
    await page.locator('.monitor-room-popover').waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => document.activeElement?.matches('button[data-popout="watched"]'))).toBe(true);
  });

  it('keeps the unavailable placeholder inside the popover on a short viewport', async () => {
    await page.setViewportSize({ width: 700, height: 300 });
    await openMonitor();
    await update({ webPort: null, status: 'dormant' });
    const popout = page.locator('.monitor-room-popover');
    await popout.locator('.monitor-room-placeholder').waitFor({ timeout: 3500 });
    const geometry = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.monitor-room-popover')!;
      const placeholder = panel.querySelector<HTMLElement>('.monitor-room-placeholder')!;
      const panelRect = panel.getBoundingClientRect();
      const placeholderRect = placeholder.getBoundingClientRect();
      return { panelBottom: panelRect.bottom, placeholderBottom: placeholderRect.bottom };
    });
    expect(geometry.placeholderBottom).toBeLessThanOrEqual(geometry.panelBottom + 1);
  });

  it('restores focus after a slow backdrop click despite the focusout timer', async () => {
    await openMonitor();
    // 非零按下时长：mousedown 默认失焦触发的 focusout 零延时回调会在按住期间
    // 先执行，旧实现可能以不还焦的 close() 抢在 click 关闭之前。
    await page.mouse.click(5, 5, { delay: 100 });
    await page.locator('.monitor-room-popover').waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => document.activeElement?.matches('button[data-popout="watched"]'))).toBe(true);
  });

  it('keeps the popover open when a drag starts inside the panel and releases on the backdrop', async () => {
    await openMonitor();
    // 从面板头部内 (300,70) 按下，拖到遮罩空白 (5,5) 释放：浏览器把 click
    // 定位到按下/释放目标的共同祖先（遮罩），但手势起点在面板内，不应关闭。
    await page.mouse.move(300, 70);
    await page.mouse.down();
    await page.mouse.move(5, 5, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await page.locator('.monitor-room-popover').count()).toBe(1);
  });

  it('keeps the popover open when a drag starts on the backdrop and releases inside the panel', async () => {
    await openMonitor();
    // 反向拖拽：从遮罩空白 (5,5) 按下，拖到面板头部 (300,70) 释放。
    // 跨节点 click 的目标仍是共同祖先遮罩，因此必须用真实 pointerup 目标判定释放点。
    await page.mouse.move(5, 5);
    await page.mouse.down();
    await page.mouse.move(300, 70, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await page.locator('.monitor-room-popover').count()).toBe(1);
  });

  it('reattaches to the same HTTPS session proxy after terminal availability returns', async () => {
    await openMonitor(true);
    const previous = await page.locator('.monitor-room-popover-frame').elementHandle();
    await update({ webPort: null, proxyPort: null, status: 'dormant' });
    await page.locator('.monitor-room-popover .monitor-room-placeholder').waitFor();
    await update({ webPort: 31194, proxyPort: 443, status: 'idle' });
    await page.frameLocator('.monitor-room-popover-frame').getByText('Terminal instance proxied').waitFor();
    expect(await page.locator('.monitor-room-popover-frame').getAttribute('src')).toBe('https://monitor-popout.test/s/watched');
    expect(await page.evaluate(previous => previous === document.querySelector('.monitor-room-popover-frame'), previous)).toBe(false);
  });
});
