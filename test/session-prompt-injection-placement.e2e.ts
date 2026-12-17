import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { scopedInjectionFixture } from './fixtures/scoped-injection-browser-api.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

// Derive the expected mode label from the same dictionary the page renders, so
// the assertion checks that the chosen mode is shown without pinning wording.
const zhTranslate = createDashboardTranslator('zh');

// 非文本断言：生产 CSS 和页面作为浏览器夹具，断言渲染后的入口归属与真实交互请求。
const css = ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n');
const origin = 'http://scoped-injection.test';
let browser: Browser;
let page: Page;
let bundle: string;
let calls: unknown[];
let scenario: string;

beforeAll(async () => {
  bundle = (await build({ entryPoints: ['test/fixtures/scoped-injection-browser.tsx'], bundle: true, write: false,
    format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' })).outputFiles[0].text;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
});
beforeEach(async () => {
  calls = []; scenario = 'ready';
  page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
  page.setDefaultTimeout(8000);
  await page.route(`${origin}/**`, async route => {
    const { pathname } = new URL(route.request().url());
    const state = scopedInjectionFixture(scenario);
    const fulfill = (body: unknown) => route.fulfill({ json: body });
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh" data-theme="light"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}
#root { height: 100dvh; display: flex; flex-direction: column; min-height: 0; }</style><div id="root"></div><script src="/fixture.js"></script></html>` });
    if (pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (pathname === '/api/bots') return fulfill({ bots: state.bots });
    if (pathname === '/api/agents') return fulfill(state.agents);
    if (pathname === '/api/cli-options') return fulfill({ options: [{ id: 'codex', label: 'Codex', available: true, modelChoices: ['gpt-6.1'] }], webSession: { status: 'scan_required' } });
    if (pathname === '/api/settings') return fulfill({ cardBrandLabelEnabled: true });
    if (pathname.endsWith('/connections')) return fulfill({ connections: [] });
    if (pathname.endsWith('/session-env')) return fulfill({ scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, conflicts: [], sessions: [], redactedHostKeys: [], inherit: { mode: 'inherit' } });
    if (pathname === '/api/groups') return fulfill({ chats: [] });
    if (pathname === '/api/session-prompt-injection') {
      const post = route.request().method() === 'POST';
      const data = post ? route.request().postDataJSON() : null;
      if (post) calls.push(data);
      const allIds = ['bot-alpha', 'bot-beta', 'bot-gamma'];
      const ids = post
        ? ('agentId' in data ? ['bot-beta', 'bot-gamma']
          : 'botId' in data ? [data.botId]
          : Array.isArray(data.botIds) ? data.botIds
          : allIds)
        : new URL(route.request().url()).searchParams.get('botIds')!.split(',');
      return fulfill({ ok: true, results: ids.map(botId => ({ botId, ok: true, items: [{ sessionId: botId + '-one', title: '回归测试', mode: scenario === 'default' ? 'default' : 'none', status: post ? 'pending' : 'applied' }] })) });
    }
    return fulfill({});
  });
});
afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); });

async function openBot(id = 'bot-alpha') {
  await page.goto(`${origin}/?scenario=${scenario}#/bot-defaults?bot=${id}`);
  await page.locator('#bd-tab-advanced').click();
  await page.locator('#bd-section-prompt-injection [data-session-prompt-injection-bulk]').waitFor();
}
async function openAgent() {
  await page.goto(`${origin}/?scenario=${scenario}#/agents?agent=agent-review`);
  await page.locator('.ag-name-input').waitFor();
}
async function screenshot(name: string) {
  if (!process.env.BOTMUX_ACCEPTANCE_DIR) return;
  mkdirSync(process.env.BOTMUX_ACCEPTANCE_DIR, { recursive: true });
  await page.screenshot({ path: `${process.env.BOTMUX_ACCEPTANCE_DIR}/${name}.png`, fullPage: true });
}
const update = () => page.locator('[data-session-prompt-injection-bulk]');
async function confirmUpdate(name: string) {
  await update().getByRole('button').click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor();
  expect(calls).toHaveLength(0);
  expect(await dialog.innerText()).toContain(name);
  expect(await dialog.innerText()).toContain(zhTranslate(scenario === 'default' ? 'sessionInjection.default' : 'sessionInjection.none'));
  await screenshot('研发 Agent' === name ? 'agent-confirmation' : 'bot-confirmation');
  await dialog.locator('.btn-primary').click();
}


describe('existing-session updates inside prompt injection settings', () => {
  it.each([{ width: 1360, height: 900 }, { width: 1360, height: 650 }, { width: 390, height: 844 }])('preserves pre-fleet scrolling without reserving a utility row: %j', async viewport => {
    await page.setViewportSize(viewport); await openBot();
    const desktop = viewport.width > 980;
    const measure = () => page.evaluate(() => {
      const main = document.querySelector('main')!;
      const chrome = document.querySelector('.bd-profile-chrome')!;
      const detail = document.querySelector('.bd-detail')!;
      const layout = document.querySelector('.bd-layout')!;
      const heading = document.querySelector('.page-heading')!;
      return { top: chrome.getBoundingClientRect().top,
        detailTop: detail.getBoundingClientRect().top,
        mainScroll: main.scrollTop, detailScroll: detail.scrollTop,
        mainOverflow: getComputedStyle(main).overflowY, detailOverflow: getComputedStyle(detail).overflowY,
        sticky: getComputedStyle(chrome).position, utilities: document.querySelectorAll('.bd-page-utilities').length,
        headingBottom: heading.getBoundingClientRect().bottom, layoutTop: layout.getBoundingClientRect().top };
    });
    await page.evaluate(() => { document.querySelector('main')!.scrollTop = 0; document.querySelector('.bd-detail')!.scrollTop = 0; });
    const before = await measure();
    expect(before.utilities).toBe(0); expect(before.sticky).toBe(desktop ? 'sticky' : 'static');
    expect(before.layoutTop - before.headingBottom).toBeLessThan(40);
    expect(before.mainOverflow).toBe(desktop ? 'hidden' : 'auto');
    await page.evaluate(desktop => { document.querySelector(desktop ? '.bd-detail' : 'main')!.scrollTop = 450; }, desktop);
    const after = await measure();
    if (desktop) {
      expect(after.detailScroll).toBeGreaterThan(200); expect(after.mainScroll).toBe(0);
      // 资料概览已拆到吸顶 chrome 之外随正文滚走：滚动后只剩分类/筛选栏钉在详情容器顶部，
      // 不再要求 chrome 停在滚动前的初始位置（那是旧「头部整体吸顶」的几何）。
      expect(Math.abs(after.top - after.detailTop)).toBeLessThan(2);
    } else {
      expect(after.mainScroll).toBeGreaterThan(200); expect(after.detailScroll).toBe(0);
      expect(after.top).toBeLessThan(before.top - 200);
    }
    await screenshot(`pre-fleet-scroll-${viewport.width}-${viewport.height}`);
  });
  it('removes the global temporary-mode panel from Bot configuration', async () => {
    await openBot();
    expect(await page.locator('[data-session-prompt-injection-fleet]').count()).toBe(0);
    expect(await page.locator('.bd-page-utilities [data-session-prompt-injection-bulk]').count()).toBe(0);
    await screenshot('bot-no-global-panel');
  });
  it('retains the bounded fullscreen layout in the Oncall tab', async () => {
    await openBot(); await page.locator('#bd-tab-oncall').click();
    await page.locator('#bd-panel-oncall:not([hidden])').waitFor();
    expect(await page.locator('main').evaluate(node => getComputedStyle(node).overflowY)).toBe('hidden');
    // Oncall 全屏态必须连同拆分出去的资料概览（身份头 + 摘要）一起隐藏，不能只藏导航 chrome。
    expect(await page.locator('.bd-profile-overview').isVisible()).toBe(false);
    expect(await page.locator('.bd-profile-head').isVisible()).toBe(false);
    expect(await page.locator('.bd-profile-chrome').isVisible()).toBe(false);
  });
  it('places the Bot action in Advanced and submits only that Bot', async () => {
    await openBot();
    expect(await page.locator('[data-session-prompt-injection-bulk]').count()).toBe(1);
    expect(await update().locator('select,input').count()).toBe(0);
    await screenshot('bot-advanced');
    await confirmUpdate('开发助手');
    await expect.poll(() => calls).toEqual([{ botId: 'bot-alpha', expected: { mode: scenario === 'default' ? 'default' : 'none', botIds: ['bot-alpha'] } }]);
    await expect.poll(() => update().getByRole('button').isDisabled()).toBe(true);
    await expect.poll(() => update().getByRole('button').isEnabled(), { timeout: 5000 }).toBe(true);
    await screenshot('bot-updated');
  });
  it.each(['cancel', 'escape'])('does not dispatch after dismissing confirmation via %s', async how => {
    await openBot(); await update().getByRole('button').click();
    const dialog = page.locator('dialog[open]'); await dialog.waitFor();
    expect(calls).toHaveLength(0);
    if (how === 'cancel') await dialog.locator('.btn-cancel').click();
    else await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    expect(calls).toHaveLength(0);
    expect(await update().getByRole('button').isEnabled()).toBe(true);
  });
  it('withdraws an open confirmation when switching from Bot to Agent', async () => {
    await openBot(); await update().getByRole('button').click();
    await page.locator('dialog[open]').waitFor(); await openAgent();
    expect(await page.locator('dialog[open]').count()).toBe(0); expect(calls).toHaveLength(0);
  });
  it('locks the Bot action under Agent management and offers an Agent link', async () => {
    await openBot('bot-beta');
    expect(await update().getByRole('button').isDisabled()).toBe(true);
    expect(await page.locator('[data-agent-lock="promptInjection"] a[href^="#/agents"]').count()).toBe(1);
    await screenshot('bot-agent-managed');
    expect(calls).toHaveLength(0);
  });
  it('places the Agent action inside its zero injection section and submits the Agent identity', async () => {
    await openAgent();
    expect(await update().locator('select,input').count()).toBe(0);
    expect(await update().locator('..').locator('[data-action="agent-prompt-injection"]').count()).toBe(1);
    await screenshot('agent-zero-injection');
    await confirmUpdate('研发 Agent');
    await expect.poll(() => calls).toEqual([{ agentId: 'agent-review', expected: { mode: 'none', botIds: ['bot-beta', 'bot-gamma'] } }]);
    await expect.poll(() => update().locator('.session-injection-result').count()).toBe(2);
    await expect.poll(() => update().getByRole('button').isEnabled(), { timeout: 5000 }).toBe(true);
    await screenshot('agent-updated');
  });
  it('blocks updates while Agent edits have not been saved', async () => {
    await openAgent();
    await page.locator('.ag-name-input').fill('研发 Agent 新配置');
    expect(await update().getByRole('button').isDisabled()).toBe(true);
    await screenshot('agent-unsaved'); expect(calls).toHaveLength(0);
  });
  it.each(['unsynced', 'empty'])('blocks Agent updates with %s targets', async value => {
    scenario = value; await openAgent();
    expect(await update().getByRole('button').isDisabled()).toBe(true);
    await screenshot(`agent-${value}`); expect(calls).toHaveLength(0);
  });
  it('supports restoring the saved default injection mode', async () => {
    scenario = 'default'; await openBot();
    await confirmUpdate('开发助手');
    await expect.poll(() => calls).toEqual([{ botId: 'bot-alpha', expected: { mode: scenario === 'default' ? 'default' : 'none', botIds: ['bot-alpha'] } }]);
    await screenshot('bot-default-mode');
  });
  it('fits the Bot and Agent actions into a narrow viewport', async () => {
    await page.setViewportSize({ width: 390, height: 844 }); await openBot();
    await update().scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot('bot-mobile');
    await openAgent(); await update().scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot('agent-mobile');
    await update().getByRole('button').click();
    await page.locator('dialog[open]').waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot('agent-confirmation-mobile');
    await page.locator('dialog[open] .btn-cancel').click();
  });
  it('does not expose an enabled action to read-only visitors', async () => {
    scenario = 'readonly'; await openAgent();
    const buttons = update().getByRole('button');
    expect(await buttons.count() === 0 || await buttons.isDisabled()).toBe(true);
    await screenshot('agent-readonly'); expect(calls).toHaveLength(0);
  });

});
