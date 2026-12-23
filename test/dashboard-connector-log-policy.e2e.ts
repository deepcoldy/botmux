import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://connector-log-policy.test';
const oldPolicy = { storePayload: false, storeHeaders: false, retentionDays: 3 };
const record = {
  id: 'ci-policy', name: 'Release notice', enabled: true, verify: { type: 'token' },
  target: { botId: 'cli_release', kind: 'turn', mode: 'dynamic', allowChats: [] },
};

describe('Webhook logging policy in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let connector: typeof record & { loggingPolicy?: typeof oldPolicy };
  let sent: Array<Record<string, unknown>>;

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
    sent = [];
    connector = { ...record, loggingPolicy: { ...oldPolicy } };
    page = await browser.newPage({ viewport: { width: 1180, height: 850 } });
    await page.route(`${origin}/**`, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      // 非文本断言：Chrome 截图使用生产样式，行为断言检查实际保存请求。
      if (pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (pathname === '/api/bots') return route.fulfill({ json: { bots: [{ larkAppId: 'cli_release', botName: 'Release assistant' }] } });
      if (pathname === '/api/groups') return route.fulfill({ json: { chats: [] } });
      if (pathname === '/api/connectors') return route.fulfill({ json: { connectors: [connector] } });
      if (pathname === '/api/connectors/ci-policy' && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        sent.push(body);
        connector = { ...connector, ...body, loggingPolicy: { ...connector.loggingPolicy, ...body.loggingPolicy } };
        return route.fulfill({ json: { ok: true, connector } });
      }
      return route.fulfill({ status: 404 });
    });
    await page.goto(`${origin}/#/connectors`);
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  it('renames without resetting custom header logging or retention', async () => {
    await page.getByRole('button', { name: '编辑', exact: true }).click({ timeout: 3500 });
    await page.locator('#cn-name').fill('Release audit');
    if (process.env.BOTMUX_CONNECTOR_LOG_POLICY_SCREENSHOT) {
      await page.locator('#cn-store-payload').scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.BOTMUX_CONNECTOR_LOG_POLICY_SCREENSHOT, animations: 'disabled' });
    }
    await page.locator('#cn-create').click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).not.toHaveProperty('loggingPolicy');
    expect(connector.loggingPolicy).toEqual(oldPolicy);
  });

  it('updates body recording without sending sibling policy fields from the edit form', async () => {
    await page.getByRole('button', { name: '编辑', exact: true }).click({ timeout: 3500 });
    await page.locator('#cn-store-payload').check({ timeout: 3500 });
    await page.locator('#cn-create').click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].loggingPolicy).toEqual({ storePayload: true });
    expect(connector.loggingPolicy).toEqual({ ...oldPolicy, storePayload: true });
  });

  it('leaves an older record with no logging policy unchanged on rename', async () => {
    delete connector.loggingPolicy;
    await page.reload();
    await page.getByRole('button', { name: '编辑', exact: true }).click({ timeout: 3500 });
    expect(await page.locator('#cn-store-payload').isChecked()).toBe(true);
    await page.locator('#cn-name').fill('Renamed older connector');
    await page.locator('#cn-create').click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).not.toHaveProperty('loggingPolicy');
  });

  it('does not undo another editor after the checkbox is changed and changed back', async () => {
    await page.getByRole('button', { name: '编辑', exact: true }).click({ timeout: 3500 });
    const checkbox = page.locator('#cn-store-payload');
    await checkbox.check();
    await checkbox.uncheck();
    connector.loggingPolicy = { storePayload: true, storeHeaders: false, retentionDays: 2 };
    await page.locator('#cn-name').fill('Renamed without changing logging');
    await page.locator('#cn-create').click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).not.toHaveProperty('loggingPolicy');
    expect(connector.loggingPolicy).toEqual({ storePayload: true, storeHeaders: false, retentionDays: 2 });
  });

  it('leaves a concurrent change to retention and headers intact when toggling recording from the list', async () => {
    const enable = page.getByRole('button', { name: '日志记录请求体' });
    await enable.waitFor({ timeout: 3500 });
    connector.loggingPolicy = { ...oldPolicy, retentionDays: 2 };
    await enable.click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({ loggingPolicy: { storePayload: true } });
    expect(connector.loggingPolicy).toEqual({ storePayload: true, storeHeaders: false, retentionDays: 2 });
  });
});
