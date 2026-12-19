import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { botDefaultsLayoutApi, botDefaultsLayoutBots } from './fixtures/bot-defaults-layout-api.js';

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

async function newPage(extraBots?: Array<Record<string, unknown>>, delayBotsMs = 0, extraWecom?: Array<Record<string, unknown>>): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = botDefaultsLayoutApi(path);
    if (extraBots && path === '/api/bots' && body && Array.isArray((body as { bots?: unknown[] }).bots)) {
      (body as { bots: unknown[] }).bots = [...(body as { bots: unknown[] }).bots, ...extraBots];
    }
    if (extraWecom && path === '/api/wecom/connections' && body && Array.isArray((body as { connections?: unknown[] }).connections)) {
      (body as { connections: unknown[] }).connections = [...(body as { connections: unknown[] }).connections, ...extraWecom];
    }
    if (delayBotsMs > 0 && path === '/api/bots') await new Promise(resolve => setTimeout(resolve, delayBotsMs));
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
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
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
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');
      expect(await shellRouteCalls(page)).toBe(0);

      await page.goForward();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash)
        .toBe('#/bot-defaults?bot=cli_project&tab=oncall');
      // Oncall 入口已不是 tab：激活态用 aria-current 表达，且不在 tablist 内。
      await expect.poll(() => page.locator('#bd-tab-oncall').getAttribute('aria-current')).toBe('page');
      expect(await page.locator('[role="tablist"] #bd-tab-oncall').count()).toBe(0);
      expect(await page.locator('#bd-tab-oncall').getAttribute('role')).toBeNull();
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
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');
      await expect.poll(() => page.locator('#bd-panel-oncall').isHidden()).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('uses browser-back semantics for the in-page crumb in the normal flow (Forward still reaches Oncall)', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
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

  it('keeps the second in-page crumb on history.back after Back then Forward (entry-token ownership)', async () => {
    // 回归（第七轮 P2）：Forward 曾被一律当外部导航清掉所有权，导致第二次页内返回从
    // history.back() 退化为 push 新配置条目，history.length +1 并截断前进栈。
    // 所有权必须绑定到具体 history entry（state token），Forward 恢复同一 Oncall 条目。
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      const lengthAtConfig = await page.evaluate(() => history.length);

      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=oncall');
      const lengthAtOncall = await page.evaluate(() => history.length);
      expect(lengthAtOncall).toBe(lengthAtConfig + 1);

      // First crumb: history.back to config.
      await page.locator('.oc-crumb > button.oc-link').first().click();
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');

      // Forward restores the SAME owned Oncall entry.
      await page.goForward();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });

      // Second crumb must still be history.back(), not a fallback push.
      await page.locator('.oc-crumb > button.oc-link').first().click();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');
      const lengthAfterSecondBack = await page.evaluate(() => history.length);
      expect(lengthAfterSecondBack).toBe(lengthAtOncall);
    } finally {
      await page.close();
    }
  });

  it('honors the entry token at crumb-click time after a cross-page remount and Back restore', async () => {
    // 回归（第八轮 P2）：Oncall → 跨页 Settings 触发真实 route+remount → Back 恢复 Oncall
    // 时新页面可能错过 hashchange，oncallOwnEntryRef 停在 false；点击页内返回必须直接读
    // 当前条目 history.state token 走 history.back()，否则退化为 push 并截断前进栈，Forward 回不来。
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });

      // Cross-page navigation forces the shell route()/remount path.
      await page.evaluate(() => { location.hash = '#/settings'; });
      await page.waitForTimeout(200);
      // Back restores the token-tagged Oncall entry; the page remounts and may miss the hashchange.
      await page.goBack();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=oncall');

      // Crumb must use history.back(), preserving the forward entry.
      await page.locator('.oc-crumb > button.oc-link').first().click();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');

      // Forward must still restore Oncall (a fallback push would have truncated the stack).
      await page.goForward();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=oncall');
    } finally {
      await page.close();
    }
  });

  it('still remounts (shell route) for a same-path deep link carrying section/field locate params', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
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
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });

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
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      // 回到 A 配置，再经外部 hash 导航直接进入 B 的 Oncall（同挂载、非本页 push）。
      await page.goBack();
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project');
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project_b&tab=oncall'; });
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project_b');

      await page.locator('.oc-crumb > button.oc-link').first().click();
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      // 必须回到当前 B Bot 的配置页，而不是历史里的 A。
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project_b');
    } finally {
      await page.close();
    }
  });

  it('discards an unconsumed section deep link when navigating to another clean tab before bots load', async () => {
    // 回归（独立对抗复核 P2）：旧 section=agent 深链尚未消费时，同路由跳到另一 Bot 的
    // Security；来源带一次性参数必须触发整页重挂，旧 deepLinkRef 不能在名单到达后覆盖新分类。
    const page = await newPage(undefined, 1500);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&section=agent`);
      // 名单被延迟：旧深链仍 pending。在响应前跳到干净的 Security 目标。
      await page.waitForTimeout(300);
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=local_assistant&tab=security'; });
      // 等待延迟名单返回并完成落点消费。
      await expect.poll(() => page.locator('#bd-tab-security').getAttribute('aria-selected'), { timeout: 12_000 }).toBe('true');
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=security');
      await expect.poll(() => page.locator('#bd-panel-security').isHidden()).toBe(false);
    } finally {
      await page.close();
    }
  });

  it('invalidates a pending deep link across a same-path locale rewrite that drops section', async () => {
    // 回归（第六轮相邻变体）：section=agent 深链未消费时，桌面同路径 locale 改写把 hash 换成
    // 干净的 ?locale=en（shell locale 分支不 route 且更新 routedHash），随后导航到 Security。
    // 页面侧必须在干净 hashchange 时作废旧 deepLinkRef，否则名单返回后旧 section 覆盖 Security。
    const page = await newPage(undefined, 1500);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&section=agent`);
      await page.waitForTimeout(300);
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project&locale=en'; });
      await page.waitForTimeout(100);
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project&tab=security'; });
      await expect.poll(() => page.locator('#bd-tab-security').getAttribute('aria-selected'), { timeout: 12_000 }).toBe('true');
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=security');
      await expect.poll(() => page.locator('#bd-panel-security').isHidden()).toBe(false);
    } finally {
      await page.close();
    }
  });

  it('keeps a bare provider=wecom history entry on WeCom after Back instead of rewriting to a Lark bot', async () => {
    const wecom = [{
      id: 'w1', label: 'WeCom w1', botIdHint: '…w1', allowedUserCount: 1, coreMode: 'managed',
      configuration: 'ready', gateway: 'running', connection: 'connected', ownership: 'fleet',
      canStart: false, canStop: true, canRestart: true,
    }];
    const page = await newPage(undefined, 0, wecom);
    try {
      await page.goto(`${origin}/#/bot-defaults?provider=wecom`);
      await expect.poll(() => page.locator('#bd-bot-selector').innerText()).toContain('WeCom w1');

      // 同挂载内打开一个飞书 Bot（压入一条历史），再 Back 回不带 bot 的企微条目。
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project'; });
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await page.goBack();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?provider=wecom');
      await expect.poll(() => page.locator('#bd-bot-selector').innerText()).toContain('WeCom w1');
      expect(await page.locator('#bd-panel-oncall').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('does not remount when a replaceState-drifted bot selection is navigated back via hash', async () => {
    // 回归（第四轮 P2）：初始在 A（routedHash=A），下拉选 B 经对账 replaceState 把当前条目
    // 改成 B（无 hashchange，routedHash 仍 A）；再真实导航回 A 时必须按真实来源 B 判为
    // 同路径 query 变化而原地同步，不能因 target===陈旧 routedHash 误判 same-hash 而整页重挂。
    const secondBot = {
      larkAppId: 'cli_project_b', botName: '项目助理 B', cliId: 'claude-code', online: true,
      defaultWorkingDir: '/workspace/project-b',
    };
    const page = await newPage([secondBot]);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await page.locator('#bd-bot-selector').click();
      await page.getByRole('option', { name: /项目助理 B/ }).first().click();
      await expect.poll(() => new URL(page.url()).hash).toContain('bot=cli_project_b');
      const before = await shellRouteCalls(page);
      // 真实 hash 导航回 A（oldURL 是漂移后的 B）。
      await page.evaluate(() => { location.hash = '#/bot-defaults?bot=cli_project'; });
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await expect.poll(async () => shellRouteCalls(page)).toBe(before);
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');
    } finally {
      await page.close();
    }
  });

  it('restores the quota-blocked bot Advanced tab through Oncall Back', async () => {
    const base = botDefaultsLayoutBots.find(b => b.larkAppId === 'cli_project')!;
    const quotaBot = {
      ...base,
      larkAppId: 'quota_bot', botName: '配额受限机器人',
      startupBlocked: { reason: 'quota_fallback_cycle', cycle: ['codex', 'claude-code'] },
    };
    const page = await newPage([quotaBot]);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await page.locator('#bd-bot-selector').click();
      await page.getByRole('option', { name: /配额受限机器人/ }).first().click();
      // 手动选中受限 Bot 后 Advanced 必须落到当前历史条目。
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=advanced');
      await expect.poll(() => page.locator('#bd-tab-advanced').getAttribute('aria-selected')).toBe('true');
      // 进入 Oncall 再 Back：回到的应是 Advanced，而不是被缺省归一化成 Common。
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await page.goBack();
      await expect.poll(() => new URL(page.url()).hash).toContain('tab=advanced');
      await expect.poll(() => page.locator('#bd-tab-advanced').getAttribute('aria-selected')).toBe('true');
    } finally {
      await page.close();
    }
  });

  it('keeps the selected bot in the current entry via replaceState without growing history', async () => {
    const page = await newPage();
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=local_assistant`);
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      const lengthBeforeSwitch = await page.evaluate(() => history.length);
      // 切换到另一个 Bot：只 replace 当前条目，history.length 不增加。
      await page.locator('#bd-bot-selector').click();
      await page.getByRole('option', { name: /项目助理/ }).first().click();
      await expect.poll(() => new URL(page.url()).hash).toMatch(/bot=cli_project/);
      const lengthAfterSwitch = await page.evaluate(() => history.length);
      expect(lengthAfterSwitch).toBe(lengthBeforeSwitch);
    } finally {
      await page.close();
    }
  });

  it('shows avatars in the oncall bot switcher and widens its popup so names are not truncated', async () => {
    const extraBots = [
      { larkAppId: 'oncall_avatar_alpha', botName: '值班机器人一号', cliId: 'codex', online: true },
      { larkAppId: 'oncall_avatar_beta', botName: 'Oncall Avatar Beta', cliId: 'claude-code', online: true },
    ];
    const page = await newPage(extraBots);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=oncall`);
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      const trigger = page.locator('#bd-menu-oncallBot');
      await trigger.waitFor({ state: 'visible' });
      // 收起态也显示选中 bot 的同一颗头像。
      expect(await trigger.locator('.dropdown-field-choice .orb-avatar').count()).toBe(1);

      await trigger.locator('.sect-sort-trigger').click();
      const popup = page.locator('.sect-sort-pop[data-menu~="oncall-bot-menu"]').first();
      await popup.waitFor({ state: 'visible' });

      const box = await popup.boundingBox();
      expect(box).not.toBeNull();
      // 弹层不再锁死面包屑里的窄触发器宽度：至少达到声明的最小宽度 210px。
      // 变异证据：摘掉 oncall-bot-menu 加宽规则后弹层回到锚点宽 ~124px，本断言变红。
      expect(box!.width).toBeGreaterThanOrEqual(209);
      expect(box!.width).toBeLessThanOrEqual(281);

      const items = popup.locator('.sect-sort-item');
      expect(await items.count()).toBeGreaterThanOrEqual(3);
      for (let i = 0; i < await items.count(); i++) {
        const avatar = items.nth(i).locator('.sect-sort-option-leading .orb-avatar');
        expect(await avatar.count()).toBe(1);
        const avatarBox = await avatar.boundingBox();
        expect(Math.round(avatarBox!.width)).toBe(24);
        expect(Math.round(avatarBox!.height)).toBe(24);
      }

      // 普通长度的名字在加宽后的文字列里不被省略号截断。
      const alphaTitle = popup.locator('.sect-sort-item').filter({ hasText: '值班机器人一号' }).first()
        .locator('.sect-sort-option-title');
      await expect.poll(() => alphaTitle.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

      // 390px 窄屏：弹层仍在视口内，页面无横向溢出。
      await page.setViewportSize({ width: 390, height: 844 });
      await page.keyboard.press('Escape');
      await trigger.locator('.sect-sort-trigger').click();
      await popup.waitFor({ state: 'visible' });
      const narrowBox = await popup.boundingBox();
      expect(narrowBox!.x).toBeGreaterThanOrEqual(0);
      expect(narrowBox!.x + narrowBox!.width).toBeLessThanOrEqual(390);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  });
});
