import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { botDefaultsLayoutApi } from './fixtures/bot-defaults-layout-api.js';

// 非文本断言：用生产 style.css + design-tokens.css 和真实 React 页面夹具，
// 在 Chromium 里量滚动几何与交互行为，不读源码文本。
//
// 守的两处 v3.83 滚动回归：
// 1. 全局设置 .settings-nav 被错误叠加 --topbar-height 的 sticky 偏移（初始位置
//    就下沉 ~64px），且 27 个导航项没有限高/滚动，末项「版本更新」不可达；
// 2. Bot 配置页按位置枚举的 grid-template-rows 在 fusedHeading（无 page-heading）
//    / 可选横幅场景把主区域放进 auto 行，长 Bot 目录被 overflow:hidden 裁断。
// 截图走 BOTMUX_SCROLL_FIX_SHOT_DIR（G8 证据门禁，合成数据）。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
const SHOT_DIR = process.env.BOTMUX_SCROLL_FIX_SHOT_DIR;

let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const [settingsBundle, botBundle] = await Promise.all([
    build({ entryPoints: ['test/fixtures/settings-nav-scroll-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' }),
    build({ entryPoints: ['test/fixtures/bot-defaults-layout-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' }),
  ]);
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/settings-fixture.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(settingsBundle.outputFiles[0].text);
      return;
    }
    if (url === '/bot-fixture.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(botBundle.outputFiles[0].text);
      return;
    }
    const which = url.startsWith('/bot') ? 'bot' : 'settings';
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="botmux-csrf" content="fixture-csrf">
<style>${css}
@media(max-width:980px){.fixture-sidebar{display:none}}</style>
</head><body><div id="app-root"></div><script src="/${which}-fixture.js"></script></body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    ...(executablePath ? { executablePath } : {}),
  });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function newPage(width = 1440, height = 900): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
  return page;
}

async function openSettings(page: Page): Promise<void> {
  await page.goto(`${origin}/settings`);
  await page.locator('.settings-nav-link[data-section="settings-update"]').waitFor();
}

function syntheticBots(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    larkAppId: `synth_bot_${String(i + 1).padStart(2, '0')}`,
    botName: `合成机器人 ${String(i + 1).padStart(2, '0')}`,
    cliId: i % 2 === 0 ? 'claude-code' : 'codex',
    online: true,
    defaultWorkingDir: `/workspace/synth-bot-${i + 1}`,
  }));
}

async function openBotPage(page: Page, hash: string, botCount?: number): Promise<void> {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/api/bots' && botCount
      ? { bots: syntheticBots(botCount) }
      : botDefaultsLayoutApi(path);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  await page.goto(`${origin}/bot#/bot-defaults${hash}`);
}

describe('全局设置导航滚动', () => {
  it('桌面端导航顶部不再叠加顶栏偏移，且 27 项可在导航内部滚到末项', async () => {
    const page = await newPage();
    try {
      await openSettings(page);
      const geom = await page.evaluate(() => {
        const nav = document.querySelector('.settings-nav') as HTMLElement;
        const main = document.querySelector('main') as HTMLElement;
        const cs = getComputedStyle(nav);
        const nr = nav.getBoundingClientRect();
        const mr = main.getBoundingClientRect();
        return {
          navTop: nr.top, mainTop: mr.top, topOffset: nr.top - mr.top,
          navBottom: nr.bottom, viewportH: innerHeight,
          clientH: nav.clientHeight, scrollH: nav.scrollHeight,
          overflowY: cs.overflowY, maxHeight: cs.maxHeight, position: cs.position,
          docOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      // 旧值：topOffset ≈ 64（topbar 52 + 12，且 sticky 把首屏导航下推）；
      // 修复后只应是 main 上内边距 12 + sticky 12 ≈ 24。
      expect(geom.topOffset).toBeLessThanOrEqual(32);
      expect(geom.navBottom).toBeLessThanOrEqual(geom.viewportH - 8);
      expect(geom.overflowY).toBe('auto');
      expect(geom.maxHeight).not.toBe('none');
      expect(geom.scrollH).toBeGreaterThan(geom.clientH + 40);
      expect(geom.docOverflow).toBeLessThanOrEqual(1);

      // 导航自身滚到底：末项「版本更新」必须真正进入导航可视区。
      const scroll = await page.locator('.settings-nav').evaluate(nav => {
        nav.scrollTop = nav.scrollHeight;
        return { top: nav.scrollTop, max: nav.scrollHeight - nav.clientHeight };
      });
      expect(scroll.top).toBeGreaterThan(0);
      expect(scroll.top).toBeGreaterThanOrEqual(scroll.max - 2);
      const lastVisible = await page.locator('.settings-nav-link[data-section="settings-update"]')
        .evaluate(el => {
          const nav = el.closest('.settings-nav')!.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          return r.top >= nav.top - 1 && r.bottom <= nav.bottom + 1;
        });
      expect(lastVisible).toBe(true);
      expect(geom.docOverflow).toBeLessThanOrEqual(1);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('点击首/末导航项落点不被遮挡，滚动联动 is-active 准确', async () => {
    const page = await newPage();
    try {
      await openSettings(page);
      const main = page.locator('main');

      // 滚到页面底部：spy 必须高亮末项。
      await page.evaluate(() => { const m = document.querySelector('main')!; m.scrollTop = m.scrollHeight; });
      await expect.poll(() => page.locator('.settings-nav-link.is-active').getAttribute('data-section')).toBe('settings-update');

      // 点击末项：平滑滚动收敛后，区块标题落在滚动口顶部合理间距内、完整可见。
      await page.locator('.settings-nav-link[data-section="settings-update"]').click();
      await expect.poll(() => page.locator('.settings-nav-link.is-active').getAttribute('data-section'), { timeout: 10_000 }).toBe('settings-update');
      const updateAnchor = await page.evaluate(() => {
        const section = document.getElementById('settings-update')!.getBoundingClientRect();
        const main = document.querySelector('main')!.getBoundingClientRect();
        return {
          relTop: section.top - main.top,
          relBottom: section.bottom - main.top,
          mainHeight: main.height,
        };
      });
      // 末区块后面没有足够内容把它顶到滚动口顶部（浏览器已滚到最大），
      // 正确标准是整个区块完整落在 main 可视区内、不被裁切。
      expect(updateAnchor.relTop).toBeGreaterThanOrEqual(-2);
      expect(updateAnchor.relBottom).toBeLessThanOrEqual(updateAnchor.mainHeight + 1);

      // 回到顶部：高亮首项；点击首项同样不被遮挡。
      await page.evaluate(() => { const m = document.querySelector('main')!; m.scrollTop = 0; });
      await expect.poll(() => page.locator('.settings-nav-link.is-active').getAttribute('data-section')).toBe('settings-access');
      await page.locator('.settings-nav-link[data-section="settings-access"]').click();
      await expect.poll(() => page.locator('.settings-nav-link.is-active').getAttribute('data-section')).toBe('settings-access');
      const firstTop = await page.evaluate(() => {
        const s = document.getElementById('settings-access')!.getBoundingClientRect();
        const m = document.querySelector('main')!.getBoundingClientRect();
        return s.top - m.top;
      });
      // scroll-margin-top 16 + main 内边距，落点应在滚动口顶部 8~60px 区间。
      expect(firstTop).toBeGreaterThanOrEqual(0);
      expect(firstTop).toBeLessThan(80);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('矮桌面视口（1280×600）下导航框仍完整落在 main 可视区内且可滚到末项', async () => {
    const page = await newPage(1280, 600);
    try {
      await openSettings(page);
      const fit = await page.evaluate(() => {
        const nav = document.querySelector('.settings-nav') as HTMLElement;
        const main = document.querySelector('main') as HTMLElement;
        const nr = nav.getBoundingClientRect();
        const mr = main.getBoundingClientRect();
        return { navTop: nr.top, navBottom: nr.bottom, mainBottom: mr.bottom, mainTop: mr.top };
      });
      expect(fit.navTop).toBeGreaterThanOrEqual(fit.mainTop);
      expect(fit.navBottom).toBeLessThanOrEqual(fit.mainBottom + 1);
      await page.locator('.settings-nav').evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
      const lastVisible = await page.locator('.settings-nav-link[data-section="settings-update"]')
        .evaluate(el => {
          const nav = el.closest('.settings-nav')!.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          return r.top >= nav.top - 1 && r.bottom <= nav.bottom + 1;
        });
      expect(lastVisible).toBe(true);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('960px 以下导航保持横向折行且不出现内部滚动条', async () => {
    const page = await newPage(390, 844);
    try {
      await openSettings(page);
      const mobile = await page.evaluate(() => {
        const nav = document.querySelector('.settings-nav') as HTMLElement;
        const cs = getComputedStyle(nav);
        return {
          position: cs.position, overflowY: cs.overflowY, maxHeight: cs.maxHeight,
          docOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      expect(mobile.position).toBe('static');
      expect(mobile.maxHeight).toBe('none');
      expect(mobile.docOverflow).toBeLessThanOrEqual(1);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('961–980px 过渡带与外壳断点对齐：横向折行且末项不被裁在视口外', async () => {
    const page = await newPage(970, 800);
    try {
      await openSettings(page);
      const band = await page.evaluate(() => {
        const nav = document.querySelector('.settings-nav') as HTMLElement;
        const cs = getComputedStyle(nav);
        const last = document.querySelector('.settings-nav-link[data-section="settings-update"]') as HTMLElement;
        const r = last.getBoundingClientRect();
        return { position: cs.position, overflowY: cs.overflowY, maxHeight: cs.maxHeight, lastTop: r.top, lastBottom: r.bottom, vh: innerHeight };
      });
      expect(band.position).toBe('static');
      expect(band.maxHeight).toBe('none');
      expect(band.overflowY).toBe('visible');
      expect(band.lastTop).toBeGreaterThanOrEqual(0);
      expect(band.lastBottom).toBeLessThanOrEqual(band.vh + 1);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('1440 宽多列瀑布布局下逐一点击全部导航项，收敛后高亮必须等于所点项', async () => {
    const page = await newPage(1440, 900);
    try {
      await openSettings(page);
      const ids = await page.locator('.settings-nav-link').evaluateAll(els =>
        els.map(el => el.getAttribute('data-section')).filter((x): x is string => Boolean(x)));
      const mismatches: Array<{ clicked: string; active: string | null }> = [];
      for (const id of ids) {
        await page.locator(`.settings-nav-link[data-section="${id}"]`).click();
        // 等待 smooth scroll 收敛与 spy 的收敛对账（160ms settle + 余量）。
        await page.waitForTimeout(650);
        const active = await page.locator('.settings-nav-link.is-active').getAttribute('data-section');
        if (active !== id) mismatches.push({ clicked: id, active });
      }
      expect(mismatches).toEqual([]);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }, 120_000);
});

describe('Bot 配置列表滚动', () => {
  it('45 个 Bot 的目录长列表在 .bd-dir-body 内可滚到最后一行且无横向溢出', async () => {
    const page = await newPage();
    try {
      await openBotPage(page, '', 45);
      await page.locator('[data-bot-list]').waitFor();
      const before = await page.evaluate(() => {
        const body = document.querySelector('.bd-dir-body') as HTMLElement;
        const section = document.querySelector('.page.bot-defaults-page') as HTMLElement;
        const cs = getComputedStyle(body);
        return {
          clientH: body.clientHeight, scrollH: body.scrollHeight, overflowY: cs.overflowY,
          sectionScrollH: section.scrollHeight, sectionClientH: section.clientHeight,
          rows: document.querySelectorAll('[data-bot-list-row]').length,
          docOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      expect(before.rows).toBe(45);
      expect(before.overflowY).toBe('auto');
      expect(before.scrollH).toBeGreaterThan(before.clientH + 200);
      // 页面根不再整体溢出（滚动收在目录主体内）。
      expect(before.sectionScrollH).toBeLessThanOrEqual(before.sectionClientH + 2);
      expect(before.docOverflow).toBeLessThanOrEqual(1);

      const reached = await page.locator('.bd-dir-body').evaluate(body => {
        body.scrollTop = body.scrollHeight;
        return { top: body.scrollTop, max: body.scrollHeight - body.clientHeight };
      });
      expect(reached.top).toBeGreaterThan(0);
      expect(reached.top).toBeGreaterThanOrEqual(reached.max - 2);
      const lastRowVisible = await page.locator('[data-bot-list-row]').last().evaluate(el => {
        const body = el.closest('.bd-dir-body')!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return r.top >= body.top - 1 && r.bottom <= body.bottom + 1;
      });
      expect(lastRowVisible).toBe(true);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('单个 Bot 详情 .bd-detail 仍可滚到底，左轻目录保持吸顶', async () => {
    const page = await newPage(1440, 800);
    try {
      await openBotPage(page, '?bot=local_assistant&tab=common');
      await page.locator('#bd-panel-common .bd-tile').first().waitFor();
      const detail = page.locator('.bd-detail');
      const metrics = await detail.evaluate(el => ({ clientH: el.clientHeight, scrollH: el.scrollHeight }));
      expect(metrics.scrollH).toBeGreaterThan(metrics.clientH + 200);
      await detail.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect.poll(() => detail.evaluate(el => el.scrollTop)).toBeGreaterThan(100);

      // 滚回顶部再向下，左轻目录 rail 应粘在滚动口内。
      await detail.evaluate(el => { el.scrollTop = 0; });
      const rail = page.locator('.bd-section-rail').first();
      await rail.waitFor({ state: 'visible' });
      const railBox0 = await rail.boundingBox();
      expect(railBox0).not.toBeNull();
      await detail.evaluate(el => { el.scrollTop = 420; });
      await page.waitForTimeout(120);
      const railStuck = await rail.evaluate(el => {
        const pane = el.closest('.bd-detail')!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return { top: r.top, paneTop: pane.top, visible: r.top >= pane.top - 2 && r.bottom <= pane.bottom + 2 };
      });
      expect(railStuck.visible).toBe(true);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });

  it('出现 .bd-page-utilities 横幅时主区域仍吃满剩余高度且可滚动', async () => {
    const page = await newPage();
    try {
      await openBotPage(page, '?bot=local_assistant&tab=common');
      await page.locator('#bd-panel-common .bd-tile').first().waitFor();
      // 真实错误横幅由 dingtalk.error 驱动；这里直接挂同构可选子节点，
      // 专门钉死 flex 布局对「多一个可选块」的容纳（旧 grid 按位置数行会放错行）。
      await page.evaluate(() => {
        const section = document.querySelector('.page.bot-defaults-page')!;
        const banner = document.createElement('div');
        banner.className = 'bd-page-utilities';
        banner.innerHTML = '<p role="alert" class="hint-warn">合成错误横幅：平台连接暂时不可用</p>';
        section.insertBefore(banner, section.querySelector('.bd-layout'));
      });
      const layout = await page.evaluate(() => {
        const section = document.querySelector('.page.bot-defaults-page') as HTMLElement;
        const banner = section.querySelector('.bd-page-utilities') as HTMLElement;
        const bd = section.querySelector('.bd-layout') as HTMLElement;
        const detail = section.querySelector('.bd-detail') as HTMLElement;
        const sr = section.getBoundingClientRect();
        const br = banner.getBoundingClientRect();
        const dr = bd.getBoundingClientRect();
        const cs = getComputedStyle(section);
        return {
          display: cs.display,
          bannerBottom: br.bottom,
          layoutTop: dr.top,
          layoutFits: dr.bottom <= sr.bottom + 1,
          detailScrollable: detail.scrollHeight > detail.clientHeight + 100,
          detailMax: detail.scrollHeight - detail.clientHeight,
        };
      });
      expect(layout.display).toBe('flex');
      expect(layout.layoutTop).toBeGreaterThanOrEqual(layout.bannerBottom - 2);
      expect(layout.layoutFits).toBe(true);
      expect(layout.detailScrollable).toBe(true);
      await page.locator('.bd-detail').evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect.poll(() => page.locator('.bd-detail').evaluate(el => el.scrollTop)).toBeGreaterThan(100);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  });
});

describe('G8 脱敏证据截图（BOTMUX_SCROLL_FIX_SHOT_DIR）', () => {
  it('导出浅色/深色设置导航与 Bot 长列表截图', async () => {
    if (!SHOT_DIR) return;
    mkdirSync(SHOT_DIR, { recursive: true });
    const shot = async (page: Page, name: string) => {
      await page.screenshot({ path: join(SHOT_DIR!, name) });
    };

    const settings = await newPage();
    try {
      await openSettings(settings);
      for (const theme of ['light', 'dark'] as const) {
        await settings.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await settings.evaluate(() => { document.querySelector('main')!.scrollTop = 0; });
        await settings.waitForTimeout(150);
        await shot(settings, `settings-nav-top-${theme}.png`);
        await settings.locator('.settings-nav').evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
        await settings.waitForTimeout(150);
        await shot(settings, `settings-nav-bottom-${theme}.png`);
        await settings.locator('.settings-nav').evaluate(nav => { nav.scrollTop = 0; });
      }
    } finally {
      await settings.close();
    }

    const directory = await newPage();
    try {
      await openBotPage(directory, '', 45);
      await directory.locator('[data-bot-list]').waitFor();
      for (const theme of ['light', 'dark'] as const) {
        await directory.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await directory.locator('.bd-dir-body').evaluate(body => { body.scrollTop = body.scrollHeight; });
        await directory.waitForTimeout(150);
        await shot(directory, `bot-directory-bottom-${theme}.png`);
        await directory.locator('.bd-dir-body').evaluate(body => { body.scrollTop = 1400; });
        await directory.waitForTimeout(150);
        await shot(directory, `bot-directory-mid-${theme}.png`);
      }
    } finally {
      await directory.close();
    }

    const detail = await newPage();
    try {
      await openBotPage(detail, '?bot=local_assistant&tab=common');
      await detail.locator('#bd-panel-common .bd-tile').first().waitFor();
      await detail.locator('.bd-detail').evaluate(el => { el.scrollTop = 260; });
      await detail.waitForTimeout(200);
      for (const theme of ['light', 'dark'] as const) {
        await detail.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await detail.waitForTimeout(120);
        await shot(detail, `bot-detail-rail-${theme}.png`);
      }
    } finally {
      await detail.close();
    }
  });
});
