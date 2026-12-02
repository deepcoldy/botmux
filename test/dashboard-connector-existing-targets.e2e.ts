import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://connector-existing-targets.test';
const bot = { larkAppId: 'cli_alerts', botName: 'Alert assistant' };
const defaultBot = { larkAppId: 'cli_default', botName: 'Default assistant' };
const group = { chatId: 'oc_visible', name: 'Deployment reviews', memberBots: [{ ...bot, inChat: true }] };
const hidden = 'oc_temporarily_missing';
const connector = {
  id: 'ci-notice', name: 'CI notice', enabled: true,
  target: { botId: bot.larkAppId, kind: 'turn', mode: 'dynamic', allowChats: [group.chatId, hidden] },
  verify: { type: 'token' },
};

// 非文本断言：本文件读取 src/dashboard/web 下的 design-tokens.css 与 style.css
// 仅作为浏览器路由夹具原样注入页面，不断言任何源码文本；全部断言针对 Chromium
// 内的真实交互与发往本地测试接口的保存请求体。
describe('editing existing Webhook groups in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let groups: unknown[];
  let requests: Array<{ method: string; path: string; body: any }>;

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderConnectorsPage } from './src/dashboard/web/connectors-page.tsx';
        renderConnectorsPage(document.querySelector('#root'));
      ` },
      bundle: true, write: false, format: 'esm', target: 'es2022', platform: 'browser', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    groups = [group];
    requests = [];
    page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    await page.route(`${origin}/**`, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      if (pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (pathname === '/api/bots') return route.fulfill({ json: { bots: [defaultBot, bot] } });
      if (pathname === '/api/groups') return route.fulfill({ json: { chats: groups } });
      if (pathname === '/api/connectors') return route.fulfill({ json: { connectors: [connector] } });
      if (pathname === '/api/connectors/ci-notice' && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        requests.push({ method: 'PUT', path: pathname, body });
        return route.fulfill({ json: { ok: true, connector: { ...connector, ...body } } });
      }
      return route.fulfill({ status: 404 });
    });
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function openEditor() {
    await page.goto(`${origin}/#/connectors`);
    await page.locator('.connector-item-actions button').first().click({ timeout: 3500 });
    await page.locator('#cn-name').waitFor({ timeout: 3500 });
  }

  it.each([false, true])('retains the saved allowlist while renaming with a missing roster, empty=%s', async completelyMissing => {
    if (completelyMissing) groups = [];
    await openEditor();
    await page.locator('#cn-name').fill('CI release notice');
    await page.locator('#cn-create').click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].body.name).toBe('CI release notice');
    expect(requests[0].body.target).toMatchObject(connector.target);
  });

  it('does not carry a hidden choice to another bot when that bot can see the group', async () => {
    groups = [
      { ...group, memberBots: [...group.memberBots, { ...defaultBot, inChat: true }] },
      { chatId: hidden, name: 'Visible only to the other bot', memberBots: [{ ...defaultBot, inChat: true }] },
    ];
    await openEditor();
    await page.locator('#cn-bot').click({ timeout: 3500 });
    await page.getByRole('option', { name: 'Default assistant' }).click({ timeout: 3500 });
    await page.locator('#cn-create').click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].body.target.botId).toBe(defaultBot.larkAppId);
    expect(requests[0].body.target.allowChats).toEqual([group.chatId]);
  });

  it('can clear the whole allowlist explicitly without restoring saved hidden choices', async () => {
    await openEditor();
    await page.locator('#cn-allow-chats').click({ timeout: 3500 });
    await page.locator('.connector-group-option-all').click({ timeout: 3500 });
    await page.locator('#cn-create').click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].body.target.allowChats).toEqual([]);
  });

  it('does not restore a hidden choice after switching back to the original bot', async () => {
    groups = [{ ...group, memberBots: [...group.memberBots, { ...defaultBot, inChat: true }] }];
    await openEditor();
    await page.locator('#cn-bot').click({ timeout: 3500 });
    await page.getByRole('option', { name: 'Default assistant' }).click({ timeout: 3500 });
    await page.locator('#cn-bot').click({ timeout: 3500 });
    await page.getByRole('option', { name: 'Alert assistant' }).click({ timeout: 3500 });
    await page.locator('#cn-create').click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].body.target.botId).toBe(bot.larkAppId);
    expect(requests[0].body.target.allowChats).toEqual([group.chatId]);
  });

  it('shows a saved group missing from the live roster and allows explicit removal', async () => {
    await openEditor();
    await page.locator('#cn-allow-chats').click({ timeout: 3500 });
    const savedOption = page.getByRole('option', { name: new RegExp(hidden) });
    await savedOption.waitFor({ timeout: 3500 });
    await savedOption.click();
    if (process.env.BOTMUX_CONNECTOR_TARGETS_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_CONNECTOR_TARGETS_SCREENSHOT });
    }
    await page.locator('#cn-create').click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].body.target.allowChats).toEqual([group.chatId]);
  });
});
