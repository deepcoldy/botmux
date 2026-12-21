import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';

// 非文本断言：挂载真实 SettingsPage（含生产 .page-heading 与真实 hash 深链
// effect）+ 生产 style.css，在 Chromium 里量几何与高亮，专门守住两类夹具失真：
// 1) 漏掉 .page-heading 会让导航限高公式少算高度、首屏末项被裁；
// 2) 深链 intent 不走导航点击锁，多列瀑布下被其他列抢走高亮。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');

let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: [join(process.cwd(), 'test/fixtures/settings-page-full-browser.tsx')],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/full.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(bundle.outputFiles[0].text);
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style></head><body><div id="app-root"></div><script src="/full.js"></script></body></html>`);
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

async function openSettings(page: Page, hash = ''): Promise<void> {
  await page.goto(`${origin}/${hash}`);
  await page.locator('.settings-nav-link[data-section="settings-update"]').waitFor({ timeout: 15_000 });
}

describe('完整生产 SettingsPage 导航几何', () => {
  it.each([[1440, 900], [1280, 600], [1366, 768]])(
    '%dx%d 首屏（含 page-heading）导航自身滚到底，末项完整落在 main 可视底边内',
    async (width, height) => {
      const page = await newPage(width, height);
      try {
        await openSettings(page);
        const geom = await page.evaluate(() => {
          const main = document.querySelector('main') as HTMLElement;
          const nav = document.querySelector('.settings-nav') as HTMLElement;
          const last = document.querySelector('.settings-nav-link[data-section="settings-update"]') as HTMLElement;
          const mr = main.getBoundingClientRect();
          const padBottom = Number.parseFloat(getComputedStyle(main).paddingBottom) || 0;
          const visibleBottom = mr.bottom - padBottom;
          nav.scrollTop = nav.scrollHeight;
          const lr = last.getBoundingClientRect();
          const nr = nav.getBoundingClientRect();
          return {
            visibleBottom, lastTop: lr.top, lastBottom: lr.bottom,
            navBottom: nr.bottom, navMaxHeight: getComputedStyle(nav).maxHeight,
          };
        });
        expect(geom.lastTop).toBeGreaterThanOrEqual(0);
        expect(geom.lastBottom).toBeLessThanOrEqual(geom.visibleBottom + 2);
        expect(geom.navBottom).toBeLessThanOrEqual(geom.visibleBottom + 2);
        expect(geom.navMaxHeight).not.toBe('none');
        await page.close();
      } finally {
        if (!page.isClosed()) await page.close();
      }
    },
  );
});

describe('导航限高随滚动/视口稳定', () => {
  it('吸顶后 inline max-height 不随 scrollTop 缩小，回顶保持一致', async () => {
    const page = await newPage(1440, 900);
    try {
      await openSettings(page);
      const read = () => page.evaluate(() => {
        const nav = document.querySelector('.settings-nav') as HTMLElement;
        const main = document.querySelector('main') as HTMLElement;
        return {
          maxHeight: getComputedStyle(nav).maxHeight,
          inline: nav.style.maxHeight,
          clientH: nav.clientHeight,
          scrollTop: main.scrollTop,
        };
      });
      await page.waitForTimeout(200);
      const atTop = await read();
      const topPx = Number.parseFloat(atTop.maxHeight);
      expect(topPx).toBeGreaterThan(300);

      for (const y of [100, 400, 800, 2000]) {
        await page.evaluate((yy) => { (document.querySelector('main') as HTMLElement).scrollTop = yy; }, y);
        await page.waitForTimeout(160);
        const mid = await read();
        // 关键：不能把 sticky 位移重复计入自然顶边，导致高度随滚动单调缩到最小值。
        expect(Number.parseFloat(mid.maxHeight)).toBeCloseTo(topPx, 1);
        expect(mid.clientH).toBeGreaterThan(300);
      }

      await page.evaluate(() => { (document.querySelector('main') as HTMLElement).scrollTop = 0; });
      await page.waitForTimeout(160);
      const back = await read();
      expect(Number.parseFloat(back.maxHeight)).toBeCloseTo(topPx, 1);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }, 60_000);

  it('极矮桌面视口（1280×320）下限不突破滚动口，末项仍可达可见', async () => {
    const page = await newPage(1280, 320);
    try {
      await openSettings(page);
      await page.evaluate(() => { (document.querySelector('main') as HTMLElement).scrollTop = 0; });
      await page.waitForTimeout(200);
      const geom = await page.evaluate(() => {
        const main = document.querySelector('main') as HTMLElement;
        const nav = document.querySelector('.settings-nav') as HTMLElement;
        const last = document.querySelector('.settings-nav-link[data-section="settings-update"]') as HTMLElement;
        const mr = main.getBoundingClientRect();
        const padBottom = Number.parseFloat(getComputedStyle(main).paddingBottom) || 0;
        const visibleBottom = mr.bottom - padBottom;
        nav.scrollTop = nav.scrollHeight;
        const lr = last.getBoundingClientRect();
        return { visibleBottom, lastBottom: lr.bottom, navBottom: nav.getBoundingClientRect().bottom, maxH: getComputedStyle(nav).maxHeight };
      });
      expect(geom.lastBottom).toBeLessThanOrEqual(geom.visibleBottom + 2);
      expect(geom.navBottom).toBeLessThanOrEqual(geom.visibleBottom + 2);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }, 60_000);
});

describe('完整生产 SettingsPage 真实 hash 深链', () => {
  it.each([
    [1440, 900, 'settings-repo-picker'],
    [1440, 900, 'settings-cards'],
    [1440, 900, 'settings-session-temp'],
    [1366, 768, 'settings-repo-picker'],
    [1366, 768, 'settings-cards'],
    [1920, 1080, 'settings-session-temp'],
  ])('%dx%d section=%s 收敛后高亮必须是深链目标', async (width, height, section) => {
    const page = await newPage(width, height);
    try {
      await openSettings(page, `#/settings?section=${section}`);
      // 深链滚动 + 点击锁定收敛后，激活项必须稳定等于目标。
      await expect
        .poll(() => page.locator('.settings-nav-link.is-active').getAttribute('data-section'), { timeout: 10_000 })
        .toBe(section);
      await page.waitForTimeout(700);
      const active = await page.locator('.settings-nav-link.is-active').getAttribute('data-section');
      expect(active).toBe(section);
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }, 120_000);
});

describe('点击锁定在连续手动滚动后释放', () => {
  it('大步手动滚动使离屏 pin 立即释放，而不是冻结到手势结束后', async () => {
    const page = await newPage(1440, 900);
    try {
      await openSettings(page);
      await page.locator('.settings-nav-link[data-section="settings-access"]').click();
      // 等点击的平滑滚动抑制窗口完全结束（旧实现 settle 为 160ms）。
      await page.waitForTimeout(420);
      // 一次大步滚动把顶部「访问权限」移出滚动口；只等一帧多、短于旧实现的
      // 160ms settle 重武装窗口，此时旧实现仍冻结在 access，新实现应已释放。
      await page.evaluate(() => {
        const main = document.querySelector('main') as HTMLElement;
        main.scrollTop += 1400;
      });
      await page.waitForTimeout(90);
      const activeDuringGesture = await page.locator('.settings-nav-link.is-active').getAttribute('data-section');
      expect(activeDuringGesture).not.toBe('settings-access');
      await page.waitForTimeout(300);
      const activeAfterSettle = await page.locator('.settings-nav-link.is-active').getAttribute('data-section');
      expect(activeAfterSettle).not.toBe('settings-access');
      await page.close();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }, 60_000);
});
