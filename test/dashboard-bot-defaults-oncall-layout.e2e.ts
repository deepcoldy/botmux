import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { botDefaultsLayoutApi, botDefaultsLayoutBots } from './fixtures/bot-defaults-layout-api.js';

// 非文本断言：真实 Chromium + 生产 CSS/React 配置页，只断言可见性、占位与几何宽度。
// 覆盖 Oncall 工作台两处布局缺陷：档案横幅漏出、.bd-layout 被 1140px 硬收缩。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

const linkedAgents = {
  agents: [{ id: 'agent-1', name: '统一管家 Agent' }],
  links: { cli_project: 'agent-1' },
};

beforeAll(async () => {
  const bundle = await build({ entryPoints: ['test/fixtures/bot-defaults-layout-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}\n@media(max-width:980px){.fixture-sidebar{display:none}}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openOncallPage(width = 1440, height = 900, botsOverride?: unknown[]): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/api/agents' ? linkedAgents
      : path === '/api/bots' && botsOverride ? { bots: botsOverride }
      : botDefaultsLayoutApi(path);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  page.setDefaultTimeout(10_000);
  await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
  await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
  // 正向对照：已关联 Agent 的 Bot 在配置页确实渲染横幅。
  await page.locator('[data-agent-linked="agent-1"]').waitFor({ state: 'visible' });
  return { page, errors };
}

async function enterOncall(page: Page) {
  await page.locator('#bd-tab-oncall').click();
  await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
  // 等入场动画/布局收敛（reducedMotion 下动画关闭，仍留一帧给 sticky 几何）。
  await page.waitForTimeout(120);
}

describe('Oncall workspace profile banners', () => {
  it('unmounts the agent-linked banner in Oncall and restores it on return to Bot config', async () => {
    const { page, errors } = await openOncallPage();
    try {
      await enterOncall(page);
      await expect.poll(() => page.locator('[data-agent-linked]').count()).toBe(0);
      expect(await page.locator('.bd-startup-blocked').count()).toBe(0);

      // CSS 双保险：即便有别的挂载路径仍把横幅放进 .bd-profile，Oncall 激活时也必须 display:none。
      const cssNet = await page.evaluate(() => {
        const profile = document.querySelector('.bd-profile')!;
        const probe = document.createElement('div');
        probe.className = 'bd-agent-linked';
        profile.appendChild(probe);
        const hidden = getComputedStyle(probe).display === 'none';
        probe.remove();
        return hidden;
      });
      expect(cssNet).toBe(true);

      // 横幅不占位：oc-top 顶边与滚动容器顶边重合，中间没有横幅高度；面包屑本身保留 20px 顶部呼吸留白。
      const headerSpacing = await page.evaluate(() => {
        const detail = document.querySelector('.bd-detail')!.getBoundingClientRect();
        const top = document.querySelector('.oc-top')!.getBoundingClientRect();
        const crumb = document.querySelector('.oc-crumb')!.getBoundingClientRect();
        return { topGap: Math.round(top.top - detail.top), crumbTopInset: Math.round(crumb.top - detail.top) };
      });
      expect(headerSpacing.topGap).toBeLessThanOrEqual(1);
      expect(headerSpacing.crumbTopInset).toBeGreaterThanOrEqual(18);

      // 经面包屑返回配置页，横幅恢复显示。
      await page.locator('.oc-crumb > button.oc-link').first().click();
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await expect.poll(() => page.locator('[data-agent-linked="agent-1"]').isVisible()).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe('Oncall workspace width parity', () => {
  it.each([1440, 1920])('aligns .bd-body and .oc-board with Bot config 1280px centered measure at %spx', async width => {
    const { page, errors } = await openOncallPage(width, 1000);
    try {
      const configMetrics = await page.evaluate(() => {
        const layout = document.querySelector('.page.bot-defaults-page .bd-layout')!.getBoundingClientRect();
        const tabBar = document.querySelector('.page.bot-defaults-page .bd-tab-bar')!.getBoundingClientRect();
        return { layoutWidth: layout.width, contentLeft: tabBar.left, contentRight: tabBar.right, contentWidth: tabBar.width };
      });
      await enterOncall(page);
      const oncallMetrics = await page.evaluate(() => {
        const layout = document.querySelector('.page.bot-defaults-page .bd-layout')!.getBoundingClientRect();
        const detail = document.querySelector('.page.bot-defaults-page .bd-detail')!.getBoundingClientRect();
        const body = document.querySelector('.page.bot-defaults-page .bd-body')!.getBoundingClientRect();
        const board = document.querySelector('#bd-panel-oncall .oc-board')!.getBoundingClientRect();
        return {
          layoutWidth: layout.width,
          bodyWidth: body.width,
          boardLeft: board.left,
          boardRight: board.right,
          boardWidth: board.width,
          leftInset: board.left - detail.left,
          rightInset: detail.right - board.right,
        };
      });
      expect(Math.abs(oncallMetrics.layoutWidth - configMetrics.layoutWidth)).toBeLessThanOrEqual(1);
      expect(Math.abs(oncallMetrics.boardLeft - configMetrics.contentLeft)).toBeLessThanOrEqual(1);
      expect(Math.abs(oncallMetrics.boardRight - configMetrics.contentRight)).toBeLessThanOrEqual(1);
      expect(Math.abs(oncallMetrics.boardWidth - configMetrics.contentWidth)).toBeLessThanOrEqual(1);
      expect(oncallMetrics.bodyWidth).toBeLessThanOrEqual(1281);
      expect(oncallMetrics.leftInset).toBeGreaterThanOrEqual(35);
      expect(oncallMetrics.rightInset).toBeGreaterThanOrEqual(35);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('keeps the wide automation form to a readable measure while traces fills the 1280px board width', async () => {
    const { page, errors } = await openOncallPage(1920, 1080);
    try {
      await enterOncall(page);
      await page.locator('nav button[data-oncall-page="automation"]').click();
      await page.waitForTimeout(200);
      const automationContent = await page.locator('.oc-board[data-oc-page="automation"] .oc-content').boundingBox();
      expect(automationContent).not.toBeNull();
      expect(automationContent!.width).toBeLessThanOrEqual(1081);

      // 轨迹页没有亚导航，占满居中后的 .oc-board 内容列（1280px 版心减去左右 36px 留白 = 1208px），不贴边也不撑满 1920px。
      await page.locator('nav button[data-oncall-page="traces"]').click();
      await page.waitForTimeout(200);
      const tracesBox = await page.evaluate(() => {
        const board = document.querySelector('#bd-panel-oncall .oc-board')!.getBoundingClientRect();
        const content = document.querySelector('.oc-board[data-oc-page="traces"] .oc-content')!.getBoundingClientRect();
        return { boardWidth: board.width, contentWidth: content.width };
      });
      expect(Math.abs(tracesBox.contentWidth - tracesBox.boardWidth)).toBeLessThanOrEqual(1);
      expect(tracesBox.contentWidth).toBeGreaterThan(automationContent!.width);
      expect(tracesBox.contentWidth).toBeLessThanOrEqual(1209);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each([860, 390])('has no horizontal overflow on a %spx viewport', async width => {
    const { page, errors } = await openOncallPage(width, 900);
    try {
      await enterOncall(page);
      const overflowHome = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflowHome).toBeLessThanOrEqual(1);
      if (width === 390) {
        // 窄屏主导航保持单行：高特异性的桌面间距不能把末位标签挤到第二行形成孤项。
        const navRowCount = await page.locator('#bd-panel-oncall .oc-top nav button[data-oncall-page]')
          .evaluateAll(buttons => new Set(buttons.map(b => Math.round(b.getBoundingClientRect().top))).size);
        expect(navRowCount).toBe(1);
      }
      await page.locator('nav button[data-oncall-page="traces"]').click();
      await page.waitForTimeout(150);
      const overflowTraces = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflowTraces).toBeLessThanOrEqual(1);
      expect(await page.locator('[data-agent-linked]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('keeps the narrow compact responsive values for find/metrics/reading-title/disabled-switch at 390px', async () => {
    const { page, errors } = await openOncallPage(390, 900);
    try {
      await enterOncall(page);
      const metrics = await page.evaluate(() => {
        const board = document.querySelector('.oc-board') as HTMLElement;
        const style = (el: Element) => getComputedStyle(el);
        const out: Record<string, string> = {};

        // 真实面包屑搜索按钮：窄屏应为 icon-only（font-size:0、6px 内边距）。
        const find = document.querySelector('.oc-crumb .oc-find') as HTMLElement;
        const findCs = style(find);
        out.findFontSize = findCs.fontSize;
        out.findPaddingTop = findCs.paddingTop;
        out.findPaddingLeft = findCs.paddingLeft;

        // 结构忠实的探针节点放进真实命名容器，验证样式表层叠（指标卡在 setup 态不渲染）。
        const probe = (html: string) => {
          const t = document.createElement('template');
          t.innerHTML = html;
          const node = t.content.firstElementChild as HTMLElement;
          board.appendChild(node);
          return node;
        };
        const metricsCard = probe('<section class="oc-card oc-metrics"><button type="button"><span>指标</span><strong>1</strong></button></section>');
        const metricsBtn = metricsCard.querySelector('button') as HTMLElement;
        out.metricsCardPaddingTop = style(metricsCard).paddingTop;
        out.metricsBtnPadding = style(metricsBtn).padding;
        metricsCard.remove();

        const reading = probe('<section class="oc-card oc-traces" data-reading="true"><div class="oc-reading"><header><div class="oc-subject"><h3>阅读标题</h3></div></header></div></section>');
        out.readingTitleSize = style(reading.querySelector('.oc-subject h3')!).fontSize;
        reading.remove();

        const toggle = probe('<div class="oc-trace-settings-group"><label class="toggle-row"><input type="checkbox" disabled /><span class="switch"></span></label></div>');
        const label = toggle.querySelector('label.toggle-row') as HTMLLabelElement;
        const switchEl = toggle.querySelector('.switch') as HTMLElement;
        out.disabledLabelCursor = style(label).cursor;
        out.disabledSwitchCursor = style(switchEl).cursor;
        toggle.remove();

        return out;
      });

      expect(metrics.findFontSize).toBe('0px');
      expect(parseFloat(metrics.findPaddingTop)).toBe(6);
      expect(parseFloat(metrics.findPaddingLeft)).toBe(6);
      expect(metrics.metricsCardPaddingTop).toBe('0px');
      expect(metrics.metricsBtnPadding).toBe('12px');
      expect(metrics.readingTitleSize).toBe('21px');
      expect(metrics.disabledLabelCursor).toBe('not-allowed');
      expect(metrics.disabledSwitchCursor).toBe('not-allowed');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

// 受阻 Bot 与健康 Bot 同时在 Oncall 下拉名册里：切换 Bot 不离开 Oncall 页签，
// 启动阻断告警必须仍在工作台内可见（Kimi P2：隐藏档案横幅后这条功能性提示不能丢）。
const blockedBots = [
  ...botDefaultsLayoutBots,
  { larkAppId: 'blocked_cycle', botName: '环路受阻 Bot', cliId: 'claude-code', online: false,
    startupBlocked: { reason: 'quota_fallback_cycle', cycle: ['claude-code', 'codex', 'claude-code'] } },
  { larkAppId: 'blocked_retired', botName: '退役 CLI Bot', cliId: 'gemini', online: false,
    startupBlocked: { reason: 'retired_cli', cliId: 'gemini', label: 'Gemini CLI', replacement: 'claude-code' } },
  { larkAppId: 'blocked_retired_no_replacement', botName: '无替代退役 Bot', cliId: 'mira', online: false,
    startupBlocked: { reason: 'retired_cli', cliId: 'mira', label: 'Mira App' } },
];

async function chooseOncallBot(page: Page, name: string) {
  await page.locator('#bd-menu-oncallBot .sect-sort-trigger').click();
  const item = page.locator('.sect-sort-pop .sect-sort-item').filter({ hasText: name });
  await item.first().waitFor({ state: 'visible' });
  await item.first().click();
}

describe('Oncall keeps startup-blocked guidance after switching bots', () => {
  it.each([
    ['quota_fallback_cycle', '环路受阻 Bot', 'claude-code → codex → claude-code'],
    ['retired_cli', '退役 CLI Bot', 'gemini'],
  ])('shows the %s alert inside the workbench', async (_reason, name, expectedText) => {
    const { page, errors } = await openOncallPage(1440, 900, blockedBots);
    try {
      await enterOncall(page);
      await chooseOncallBot(page, name);
      const alert = page.locator('.oc-board [data-startup-blocked]');
      await alert.waitFor({ state: 'visible' });
      expect(await alert.textContent()).toContain(expectedText);
      // 工作台内的告警不是 .bd-profile 的直接子级档案横幅，不会被 Oncall 隐藏规则收掉。
      expect(await page.locator('.bd-profile > [data-startup-blocked]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('shows actionable no-replacement guidance without leaking the Gemini template', async () => {
    const { page, errors } = await openOncallPage(1440, 900, blockedBots);
    try {
      await enterOncall(page);
      await chooseOncallBot(page, '无替代退役 Bot');
      const alert = page.locator('.oc-board [data-startup-blocked]');
      await alert.waitFor({ state: 'visible' });
      const text = await alert.textContent();
      expect(text).toContain('mira');
      expect(text).toContain('Mira App');
      expect(text).toContain('botmux setup');
      expect(text).not.toContain('Antigravity');
      expect(text).not.toContain('undefined');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
