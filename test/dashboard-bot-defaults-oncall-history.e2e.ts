import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { botDefaultsLayoutApi } from './fixtures/bot-defaults-layout-api.js';

// 非文本断言：用真实 Chromium 的 history.back/forward 验证 Oncall 路由栈与页内返回，
// 断言的是 URL / 面板可见性 / 壳层是否重挂，而不是源码文本。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');

let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/bot-defaults-oncall-history-browser.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js'
      ? bundle.outputFiles[0].text
      : `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function newPage(extraBots?: Array<Record<string, unknown>>): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = botDefaultsLayoutApi(path);
    if (extraBots && path === '/api/bots' && body && Array.isArray((body as { bots?: unknown[] }).bots)) {
      (body as { bots: unknown[] }).bots = [...(body as { bots: unknown[] }).bots, ...extraBots];
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  return page;
}

async function shellRouteCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __shellRouteCalls?: () => number }).__shellRouteCalls?.() ?? -1);
}

describe('Oncall workbench browser history', () => {
  it('pushes Oncall as its own entry; Back returns to the bot config and Forward returns to Oncall without remount', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      expect(new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');

      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=cli_project&tab=oncall');
      // 同路径 query 变化：壳层没有整页重挂。
      expect(await shellRouteCalls(page)).toBe(0);

      await page.goBack();
      await expect.poll(() => page.locator('#bd-panel-oncall').evaluate(node => node.hidden)).toBe(true);
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(() => page.locator('#bd-tab-common').getAttribute('aria-selected')).toBe('true');
      expect(await shellRouteCalls(page)).toBe(0);

      await page.goForward();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=cli_project&tab=oncall');
      await expect.poll(() => page.locator('#bd-tab-oncall').getAttribute('aria-selected')).toBe('true');
      expect(await shellRouteCalls(page)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('returns from a deep-linked Oncall entry to that bot config via the in-page back button', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=oncall`);
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=cli_project&tab=oncall');

      // 左上角「← Bot 配置」面包屑按钮（不是右侧搜索按钮）。
      await page.locator('.oc-crumb > button.oc-link').first().click();
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(() => page.locator('#bd-tab-common').getAttribute('aria-selected')).toBe('true');
      await expect.poll(() => page.locator('#bd-panel-oncall').isHidden()).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('uses browser-back semantics for the in-page crumb in the normal flow (Forward still reaches Oncall)', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=cli_project&tab=oncall');

      // 页内「← Bot 配置」应等价于浏览器后退：回到同一条配置条目，而不是再压一条新记录。
      await page.locator('.oc-crumb > button.oc-link').first().click();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(() => page.locator('#bd-panel-oncall').isHidden()).toBe(true);

      // Oncall 条目仍在前进栈里，Forward 能回去（证明刚才是 back 而不是 push 新配置条目）。
      await page.goForward();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=cli_project&tab=oncall');
    } finally {
      await page.close();
    }
  });

  it('still remounts (shell route) for a same-path deep link carrying section/field locate params', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      const before = await shellRouteCalls(page);
      // 模拟在本页内用 ⌘K 跳到带 section 的深链：必须走完整 route 才能重新消费落点。
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project&section=agent'; });
      await expect.poll(async () => shellRouteCalls(page)).toBe(before + 1);
    } finally {
      await page.close();
    }
  });

  it('falls back to the common tab when a deep-linked Oncall tab is unavailable for an apiOnly bot', async () => {
    const page = await newPage();
    try {
      // local_assistant is apiOnly in the fixture: the Oncall tab is not rendered for it.
      await page.goto(`${origin}/#/bot-defaults?bot=local_assistant&tab=oncall`);
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=local_assistant&tab=common');
      await expect.poll(() => page.locator('#bd-tab-common').getAttribute('aria-selected')).toBe('true');
      await expect.poll(() => page.locator('#bd-panel-common .bd-tile').first().isVisible()).toBe(true);
      // The unavailable Oncall panel must not exist at all for this bot.
      expect(await page.locator('#bd-panel-oncall').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('re-adds the current bot when a same-route hash navigation drops ?bot, and keeps it on Oncall push + reload', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });

      // 模拟本页 ⌘K 分类项 / 侧栏裸 #/bot-defaults：同路径跳转但不带 bot。
      await page.evaluate(() => { location.hash = '#/bot-defaults?tab=security'; });
      // 选中的 Bot 必须被 replace 补回当前条目，而不是让 URL 永久丢失 bot。
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project');

      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => {
        const hashQuery = new URL(page.url()).hash.split('?')[1] ?? '';
        const p = new URLSearchParams(hashQuery);
        return p.get('bot') === 'cli_project' && p.get('tab') === 'oncall';
      }).toBe(true);

      // 刷新 / 分享必须仍落在 cli_project 的 Oncall，而不是名单第一个 apiOnly Bot。
      await page.reload();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project');
    } finally {
      await page.close();
    }
  });

  it('crumb back after an external jump to another bot Oncall returns that bot config, not the stale first bot', async () => {
    const secondBot = {
      larkAppId: 'cli_project_b', botName: '项目助理 B', cliId: 'claude-code', online: true,
      defaultWorkingDir: '/workspace/project-b',
    };
    const page = await newPage([secondBot]);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      // 回到 A 配置，再经外部 hash 导航直接进入 B 的 Oncall（同挂载、非本页 push）。
      await page.goBack();
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project');
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project_b&tab=oncall'; });
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project_b');

      await page.locator('.oc-crumb > button.oc-link').first().click();
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      // 必须回到当前 B Bot 的配置页，而不是历史里的 A。
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project_b');
    } finally {
      await page.close();
    }
  });

  it('keeps the selected bot in the current entry via replaceState without growing history', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults`);
      // 裸路由自动选中名单里的第一个 Bot（local_assistant），并用 replaceState 落到 ?bot=。
      await expect.poll(() => new URL(page.url()).hash).toMatch(/^#\/bot-defaults\?bot=local_assistant$/);
      const lengthAfterAutoSelect = await page.evaluate(() => history.length);
      // 切换到另一个 Bot：只 replace 当前条目，history.length 不增加。
      await page.locator('#bd-bot-selector').click();
      await page.getByRole('option', { name: /项目助理/ }).first().click();
      await expect.poll(() => new URL(page.url()).hash).toMatch(/bot=cli_project/);
      const lengthAfterSwitch = await page.evaluate(() => history.length);
      expect(lengthAfterSwitch).toBe(lengthAfterAutoSelect);
    } finally {
      await page.close();
    }
  });
});
