import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { botDefaultsLayoutApi } from './fixtures/bot-defaults-layout-api.js';

// 非文本断言：用真实 Chromium + 生产 CSS 验证窄窗 Tab 栏没有独立纵向滚动、Oncall 入口的
// 新位置/ARIA 结构，以及点击进入工作台后浏览器 Back 回到原配置页。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');

let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({ entryPoints: ['test/fixtures/bot-defaults-layout-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}\n@media(max-width:980px){.fixture-sidebar{display:none}}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openPage(width = 1280, height = 800): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  await page.route('**/api/**', async route => {
    const body = botDefaultsLayoutApi(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  // cli_project 是支持 Oncall 工作台的飞书 Bot（非 apiOnly、国内品牌）。
  await page.goto(`${origin}/#/bot-defaults?bot=cli_project`);
  await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
  return page;
}

describe('Bot defaults tab bar geometry and Oncall entry placement', () => {
  it.each([390, 860])('has zero vertical scrollable overflow at %spx width', async width => {
    const page = await openPage(width, 844);
    try {
      const geometry = await page.locator('.bd-tab-bar').evaluate(element => {
        const el = element as HTMLElement;
        const before = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
        el.scrollTop = 120;
        return {
          ...before,
          afterScrollTop: el.scrollTop,
          overflowY: getComputedStyle(el).overflowY,
          overflowX: getComputedStyle(el).overflowX,
          canScrollY: el.scrollHeight - el.clientHeight,
        };
      });
      expect(geometry.overflowY).toBe('hidden');
      expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight);
      expect(geometry.canScrollY).toBeLessThanOrEqual(0);
      expect(geometry.afterScrollTop).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps the config tablist to seven categories and places Oncall as the last action entry outside it', async () => {
    const page = await openPage(1280, 800);
    try {
      const structure = await page.evaluate(() => {
        const nav = document.querySelector<HTMLElement>('.bd-tab-bar')!;
        const tablist = nav.querySelector<HTMLElement>('[role="tablist"]')!;
        const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(button => button.id);
        const oncall = document.getElementById('bd-tab-oncall')!;
        const navButtons = [...nav.querySelectorAll('button')];
        return {
          tabs,
          oncallInTablist: tablist.contains(oncall),
          oncallRole: oncall.getAttribute('role'),
          oncallAriaCurrent: oncall.getAttribute('aria-current'),
          oncallIsLastButton: navButtons[navButtons.length - 1] === oncall,
          oncallLabel: oncall.querySelector('.bd-oncall-entry-label')?.textContent ?? '',
          hasArrow: Boolean(oncall.querySelector('.bd-oncall-entry-arrow')),
          hasDivider: Boolean(nav.querySelector('.bd-oncall-divider')),
          dotTone: oncall.querySelector('.oncall-v2-dot')?.className ?? null,
          endClusterIsLastChild: nav.lastElementChild?.classList.contains('bd-tab-bar-end') ?? false,
        };
      });
      expect(structure.tabs).toEqual([
        'bd-tab-overview', 'bd-tab-common', 'bd-tab-memory', 'bd-tab-sessions', 'bd-tab-security', 'bd-tab-cards', 'bd-tab-advanced',
      ]);
      expect(structure.oncallInTablist).toBe(false);
      expect(structure.oncallRole).toBeNull();
      expect(structure.oncallIsLastButton).toBe(true);
      expect(structure.endClusterIsLastChild).toBe(true);
      expect(structure.oncallLabel).toContain('Oncall');
      expect(structure.hasArrow).toBe(true);
      expect(structure.hasDivider).toBe(true);
      // 状态圆点在 summary 到达后以既有 oncall-v2-dot + tone class 出现。
      if (structure.dotTone) expect(structure.dotTone).toMatch(/oncall-v2-dot is-(ready|warn)/);
    } finally {
      await page.close();
    }
  });

  it('cycles arrow keys only inside the seven config tabs, never onto the Oncall entry', async () => {
    const page = await openPage(1280, 800);
    try {
      const overview = page.locator('#bd-tab-overview');
      await overview.focus();
      await overview.press('ArrowLeft');
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('bd-tab-advanced');
      await page.locator('#bd-tab-advanced').press('ArrowRight');
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('bd-tab-overview');
      await page.locator('#bd-tab-security').press('End');
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('bd-tab-advanced');
    } finally {
      await page.close();
    }
  });

  it('opens the Oncall workbench from the entry and browser Back returns to the config page', async () => {
    const page = await openPage(1280, 900);
    try {
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project&tab=oncall');
      // 工作台顶栏返回按钮仍然存在且可用。
      await page.locator('.oc-crumb > button.oc-link').first().waitFor({ state: 'visible' });

      await page.goBack();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project');
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await expect.poll(() => page.locator('#bd-panel-oncall').evaluate(node => node.hidden)).toBe(true);
      await expect.poll(() => page.locator('#bd-tab-overview').getAttribute('aria-selected')).toBe('true');
    } finally {
      await page.close();
    }
  });

  it('gives the Oncall workbench region semantics instead of an orphaned tabpanel', async () => {
    // Oncall 入口移出 tablist 后，面板不能再是关联不到任何 tab 的 tabpanel；
    // 它是独立工作台，应为有名称的 region，五个配置面板仍保持 tabpanel。
    const page = await openPage(1280, 900);
    try {
      await page.locator('#bd-tab-oncall').click();
      const panel = page.locator('#bd-panel-oncall');
      await panel.locator('.oc-board').waitFor({ state: 'visible' });
      expect(await panel.getAttribute('role')).toBe('region');
      expect(await panel.getAttribute('aria-label')).toContain('Oncall');
      expect(await page.locator('[role="tabpanel"][aria-labelledby="bd-tab-oncall"]').count()).toBe(0);
      for (const id of ['overview', 'common', 'memory', 'sessions', 'security', 'cards', 'advanced']) {
        expect(await page.locator(`#bd-panel-${id}`).getAttribute('role')).toBe('tabpanel');
        expect(await page.locator(`#bd-panel-${id}`).getAttribute('aria-labelledby')).toBe(`bd-tab-${id}`);
      }
    } finally {
      await page.close();
    }
  });

  it('passes vertical wheel gestures through the tab bar to the page scroller', async () => {
    // .bd-detail 是 ≥981px 时的真实纵向滚动容器（窄窗由壳层滚动，夹具未复刻）；
    // 滚轮落在不能纵向滚动的 Tab 栏上时必须链接到它，而不是被栏吃掉。
    const page = await openPage(1280, 700);
    try {
      await page.locator('.bd-detail').evaluate(el => { el.scrollTop = 0; });
      const bar = page.locator('.bd-tab-bar');
      await bar.hover();
      await page.mouse.wheel(0, 420);
      await expect.poll(() => page.locator('.bd-detail').evaluate(el => el.scrollTop), { timeout: 5000 })
        .toBeGreaterThan(0);
      expect(await bar.evaluate(el => el.scrollTop)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps the Oncall entry reachable and vertically contained at 390px after horizontal scroll', async () => {
    const page = await openPage(390, 844);
    try {
      const entry = page.locator('#bd-tab-oncall');
      await entry.scrollIntoViewIfNeeded();
      await entry.waitFor({ state: 'visible' });
      const box = await entry.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390 + 1);
      // 入口自身不换行、不增高导航条。
      const navHeight = await page.locator('.bd-tab-bar').evaluate(el => el.getBoundingClientRect().height);
      expect(navHeight).toBeLessThanOrEqual(64);
    } finally {
      await page.close();
    }
  });
});
