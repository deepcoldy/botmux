import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';

// 非文本断言：用生产 style.css + design-tokens.css 和真实 SettingsBody/卡片夹具，
// 在 Chromium 里量计算几何，不读源码文本。
//
// 守的回归：「系统与维护」组曾用两列 Grid + align-items:stretch 且
// .settings-block/.settings-card 强制 height:100%，右列「自动维护」最高，把同一
// 行左列的「开机自启」拉到与右列齐高，卡内留下数百 px 空白，「版本与更新」还被
// 挤到第二行。修法是显式 grid-areas：自启/更新在左列两行、维护跨右列两行，
// 第二行用 1fr 吸收右列更高的余量（落在更新卡下方而非两卡之间），左卡收回
// height:100% 按内容取高；窄屏取消命名区域按 DOM 顺序单列堆叠。DOM 顺序保持
// 自启→维护→更新，与 SETTINGS_SECTIONS / 导航一致。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

// 现状全页区块的卡内底部余量只有通用 .bd-card margin-bottom:14px（个别末元素带
// margin 到 ~27px）；旧回归里被拉伸的自启卡余量是 ~328px。取 60px 作「无异常
// 拉伸空白」的行为阈值，既容得下字体/末元素 margin 差异，又远小于回归量级。
const SLACK_MAX_PX = 60;
// 桌面左列「自启内容底 → 更新卡顶」：标准节奏 = 卡 margin 14 + 网格 row-gap 18 ≈ 32；
// 旧回归是 ~346px（更新被挤到维护卡下方的第二行）。
const STACK_GAP_MAX_PX = 60;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/dashboard-settings-ops-browser.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js'
      ? bundle.outputFiles[0].text
      : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // 与其它 Dashboard e2e 一致：优先 BOTMUX_TEST_BROWSER_EXECUTABLE，其次系统
  // Chromium/Chrome；都没有时传 undefined，回退 Playwright 自带缓存浏览器。
  // 否则只有系统浏览器、Playwright 缓存为空的机器会在 beforeAll 直接失败、用例全 skip。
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

async function openPage(width: number, height = 1000): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.locator('#settings-autostart').waitFor();
  await page.locator('#settings-maintenance').waitFor();
  await page.locator('#settings-update').waitFor();
  return { page, errors };
}

/** 自包含测量函数（会被序列化进浏览器，不能引用外层作用域）。 */
function measureOps() {
  const measureBlock = (sel: string) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const card = el.querySelector('.settings-card');
    const last = card?.lastElementChild as HTMLElement | null;
    const lr = last?.getBoundingClientRect();
    const cardCs = card ? getComputedStyle(card) : null;
    return {
      top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height,
      lastBottom: lr ? lr.bottom : null,
      slack: lr ? r.bottom - lr.bottom : null,
      // 组内卡片扁平化后的可见外观：更新卡若被多余包裹 div 隔开，就不会命中
      // `.settings-group-card > .settings-block > .settings-card` 重置，而保留
      // 一层嵌套边框/内边距。用兄弟卡做正对照，断言三者计算样式一致。
      chrome: cardCs ? {
        paddingTop: cardCs.paddingTop,
        paddingLeft: cardCs.paddingLeft,
        borderTopWidth: cardCs.borderTopWidth,
      } : null,
    };
  };
  const auto = measureBlock('#settings-autostart');
  const maint = measureBlock('#settings-maintenance');
  const upd = measureBlock('#settings-update');
  const group = document.querySelector('.settings-group-ops .settings-group-card') as HTMLElement;
  const gs = getComputedStyle(group);
  return {
    auto, maint, upd,
    contentGap: upd && auto?.lastBottom != null ? upd.top - auto.lastBottom : null,
    trackCount: gs.gridTemplateColumns.split(' ').filter(Boolean).length,
    docScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  };
}

/** 全页每个设置区块的「区块底 − 末内容底」余量，用于审计其它 group 同类拉伸坑。 */
function measureAllSlack() {
  const out: Record<string, number> = {};
  document.querySelectorAll('.settings-group-card .settings-block').forEach(el => {
    const section = el as HTMLElement;
    const card = section.querySelector('.settings-card');
    const last = card?.lastElementChild as HTMLElement | null;
    if (last) out[section.id || '(no-id)'] = section.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
  });
  return out;
}

describe('settings 系统与维护组布局', () => {
  it('桌面宽度下开机自启卡紧凑、版本与更新紧贴其下、维护卡在右列顶对齐', async () => {
    const { page, errors } = await openPage(1440);
    try {
      const m = await page.evaluate(measureOps);
      expect(errors, errors.join('\n')).toEqual([]);
      expect(m.auto && m.maint && m.upd).not.toBeNull();

      // 桌面是两列：维护在右、自启/更新在左且左缘对齐。
      expect(m.trackCount).toBe(2);
      expect(m.maint!.left).toBeGreaterThan(m.auto!.left + 200);
      expect(Math.abs(m.upd!.left - m.auto!.left)).toBeLessThanOrEqual(1);
      // 右列维护与左列自启顶部对齐。
      expect(Math.abs(m.maint!.top - m.auto!.top)).toBeLessThanOrEqual(2);

      // 核心回归：自启卡没有被右列拉高，卡内无数百 px 死空白。
      expect(m.auto!.slack, `autostart slack=${m.auto!.slack}`).toBeLessThan(SLACK_MAX_PX);
      expect(m.auto!.height, `autostart height=${m.auto!.height}`).toBeLessThan(200);
      // 版本与更新紧贴自启下方（标准 ~32px 节奏），而不是被挤到维护卡之后。
      expect(m.contentGap, `contentGap=${m.contentGap}`).toBeGreaterThan(10);
      expect(m.contentGap, `contentGap=${m.contentGap}`).toBeLessThan(STACK_GAP_MAX_PX);
      // 更新卡自身也不被拉伸。
      expect(m.upd!.slack).toBeLessThan(SLACK_MAX_PX);
      // 三张卡同属一个组卡片，扁平化外观必须一致：更新卡不能因包裹层残留嵌套边框/内边距。
      expect(m.upd!.chrome).toEqual(m.auto!.chrome);
      expect(m.upd!.chrome).toEqual(m.maint!.chrome);
      expect(m.upd!.chrome?.borderTopWidth).toBe('0px');
      expect(m.upd!.chrome?.paddingTop).toBe('0px');
      // 桌面无横向溢出。
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth + 1);

      // 同页其它 settings-group-* 不存在同类「行高拉伸 → 卡内大片留白」。
      const slack = await page.evaluate(measureAllSlack);
      const offenders = Object.entries(slack).filter(([, v]) => v > SLACK_MAX_PX);
      expect(offenders, `stretched blocks: ${JSON.stringify(offenders)}`).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each([390, 320])('窄屏 %ipx 单列、顺序保持自启→维护→更新且无横向溢出', async width => {
    const { page, errors } = await openPage(width);
    try {
      await page.waitForTimeout(100);
      const m = await page.evaluate(measureOps);
      expect(errors, errors.join('\n')).toEqual([]);
      expect(m.trackCount, `tracks at ${width}`).toBe(1);
      // 拍平后仍保持改造前的视觉/锚点顺序：自启 → 维护 → 更新。
      expect(m.auto!.top).toBeLessThan(m.maint!.top);
      expect(m.maint!.top).toBeLessThan(m.upd!.top);
      // 三卡都在视口内，无横向滚动。
      expect(m.docScrollWidth).toBeLessThanOrEqual(width + 1);
      for (const b of [m.auto, m.maint, m.upd]) {
        expect(b!.left).toBeGreaterThanOrEqual(0);
        expect(b!.right).toBeLessThanOrEqual(width + 1);
      }
    } finally {
      await page.close();
    }
  });
});
