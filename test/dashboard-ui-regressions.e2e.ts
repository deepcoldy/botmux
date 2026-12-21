import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { botDefaultsLayoutApi } from './fixtures/bot-defaults-layout-api.js';

// 非文本断言：生产 React 页面、生产 CSS 与 Dashboard 外壳交给真实 Chromium，
// 只断言计算样式、几何、主题一致性和交互，不读取源码文本做断言。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
const screenshotDir = process.env.BOTMUX_UI_REGRESSION_SCREENSHOT_DIR;
const agent = {
  id: 'ag_demo', name: '示例 Agent', description: '用于界面回归的匿名配置',
  createdAt: 1700000000000, updatedAt: 1700000000000,
  exec: { cliId: 'claude-code', model: '', reasoningEffort: '', configDir: '' },
  workspace: { mode: 'default', workingDir: '/workspace/demo', autoWorktree: true, autoWorktreeNotify: true },
  sandbox: { mode: 'oncall' }, backend: { backendType: 'pty' },
  startup: { commands: ['bun run demo'] }, promptInjection: { mode: 'default' },
};
const agents = { agents: [agent], links: { local_assistant: agent.id } };

let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/dashboard-ui-regressions-browser.tsx'], bundle: true, write: false,
    format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0]!.text : `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openPage(hash: string, width = 1440, height = 960): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/api/agents' ? agents : botDefaultsLayoutApi(path);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  page.setDefaultTimeout(10_000);
  await page.goto(`${origin}/${hash}`);
  await page.locator(hash.startsWith('#/agents') ? '.ag-editor .bd-tab-grid > .bd-tile' : '.page.bot-defaults-page').first().waitFor({ state: 'visible' });
  return { page, errors };
}

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function capture(page: Page, name: string): Promise<void> {
  if (!screenshotDir) return;
  if (name.startsWith('agent-editor-narrow-')) {
    // The app shell deliberately scrolls <main> within 100dvh. Expand only the
    // evidence viewport so the narrow screenshot shows the whole editor rather
    // than a misleading crop through the next card.
    const contentHeight = await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>('.agents-page')!;
      return Math.ceil(root.getBoundingClientRect().top + root.scrollHeight + 24);
    });
    const viewport = page.viewportSize();
    if (viewport && contentHeight > viewport.height) {
      await page.setViewportSize({ width: viewport.width, height: contentHeight });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    }
  }
  await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true, animations: 'disabled' });
}

describe('Dashboard v3.83 UI regressions', () => {
  it('keeps the bot switcher compact and controls usable while renaming in both themes', async () => {
    const { page, errors } = await openPage('#/bot-defaults?bot=local_assistant&tab=common');
    try {
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      await page.locator('[data-action="edit-bot-name"]').click();
      await page.locator('[data-name-editor]').waitFor({ state: 'visible' });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const geometry = await page.evaluate(() => {
          const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
          const selector = rect('#bd-bot-selector');
          const profile = rect('.bd-profile-main');
          const save = rect('[data-action="save-bot-name"]');
          const cancel = rect('[data-action="cancel-bot-name"]');
          const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
          return {
            selectorWidth: selector.width, profileWidth: profile.width,
            selectorInside: selector.left >= profile.left && selector.right <= profile.right + 1,
            saveVisible: save.width > 0 && save.height > 0, cancelVisible: cancel.width > 0 && cancel.height > 0,
            selectorOverlapsSave: intersects(selector, save), selectorOverlapsCancel: intersects(selector, cancel),
          };
        });
        expect(geometry.selectorWidth).toBeGreaterThan(0);
        expect(geometry.selectorWidth).toBeLessThan(180);
        expect(geometry.selectorWidth).toBeLessThan(geometry.profileWidth / 2);
        expect(geometry.selectorInside).toBe(true);
        expect(geometry.saveVisible).toBe(true);
        expect(geometry.cancelVisible).toBe(true);
        expect(geometry.selectorOverlapsSave).toBe(false);
        expect(geometry.selectorOverlapsCancel).toBe(false);
        await capture(page, `bot-rename-${theme}`);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps directory search text clear of its icon and its divider below both controls in both themes', async () => {
    const { page, errors } = await openPage('#/bot-defaults');
    try {
      await page.locator('.bd-dir-search > input').waitFor({ state: 'visible' });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const geometry = await page.evaluate(() => {
          const input = document.querySelector<HTMLInputElement>('.bd-dir-search > input')!;
          const inputRect = input.getBoundingClientRect();
          const iconRect = document.querySelector<SVGElement>('.bd-dir-search > svg')!.getBoundingClientRect();
          const addRect = document.querySelector('.add-bot-btn')!.getBoundingClientRect();
          const heading = document.querySelector('.bd-dir-head')!;
          const headingRect = heading.getBoundingClientRect();
          const divider = getComputedStyle(heading, '::after');
          const dividerTop = headingRect.bottom - Number.parseFloat(divider.height);
          return {
            paddingLeft: Number.parseFloat(getComputedStyle(input).paddingLeft),
            iconTextGap: inputRect.left + Number.parseFloat(getComputedStyle(input).paddingLeft) - iconRect.right,
            dividerGap: dividerTop - Math.max(inputRect.bottom, addRect.bottom),
          };
        });
        expect(geometry.paddingLeft).toBeGreaterThanOrEqual(30);
        expect(geometry.iconTextGap).toBeGreaterThanOrEqual(6);
        expect(geometry.dividerGap).toBeGreaterThanOrEqual(8);
        await capture(page, `bot-directory-${theme}`);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps the Oncall workspace inside the same centered measure as Bot configuration in both themes', async () => {
    const { page, errors } = await openPage('#/bot-defaults?bot=cli_project', 1600, 1000);
    try {
      await page.locator('#bd-panel-overview [data-bd-overview]').waitFor({ state: 'visible' });
      await page.locator('#bd-tab-oncall').click();
      await page.locator('#bd-panel-oncall .oc-board').waitFor({ state: 'visible' });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const geometry = await page.evaluate(() => {
          const detail = document.querySelector('.bd-detail')!.getBoundingClientRect();
          const body = document.querySelector('.bd-body')!.getBoundingClientRect();
          const board = document.querySelector('#bd-panel-oncall .oc-board')!.getBoundingClientRect();
          const crumb = document.querySelector('#bd-panel-oncall .oc-crumb')!.getBoundingClientRect();
          return {
            leftInset: board.left - detail.left, rightInset: detail.right - board.right,
            bodyWidth: body.width, viewportWidth: innerWidth, topInset: crumb.top - detail.top,
          };
        });
        expect(geometry.leftInset).toBeGreaterThan(12);
        expect(geometry.rightInset).toBeGreaterThan(12);
        expect(geometry.bodyWidth).toBeLessThanOrEqual(1281);
        expect(geometry.bodyWidth).toBeLessThan(geometry.viewportWidth - 24);
        expect(geometry.topInset).toBeGreaterThanOrEqual(18);
        await capture(page, `oncall-${theme}`);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('uses the global dark blue-gray surfaces, materials and brand accent on Bot configuration', async () => {
    const { page, errors } = await openPage('#/bot-defaults?bot=local_assistant&tab=common');
    try {
      await page.locator('#bd-panel-common .bd-tile').first().waitFor({ state: 'visible' });
      await setTheme(page, 'dark');
      const palette = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const shell = getComputedStyle(document.querySelector('.app-shell')!);
        const pageStyle = getComputedStyle(document.querySelector('.page.bot-defaults-page')!);
        const token = (style: CSSStyleDeclaration, name: string) => style.getPropertyValue(name).trim();
        return {
          canvas: token(shell, '--p-canvas'), globalBg: token(root, '--bg'),
          pageSurface: token(pageStyle, '--p-surface'), globalSurface: token(root, '--surface'),
          pageLine: token(pageStyle, '--p-line'), globalBorder: token(root, '--border-soft'),
          pageAccent: token(pageStyle, '--p-accent'), globalAccent: token(root, '--accent'),
          pageInk: token(pageStyle, '--p-ink'), globalInk: token(root, '--fg'),
          shellChrome: token(shell, '--mat-chrome-bg'), globalChrome: token(root, '--mat-chrome-bg'),
          shellSidebar: token(shell, '--mat-sidebar-bg'), globalSidebar: token(root, '--mat-sidebar-bg'),
          shellBackground: shell.backgroundColor,
        };
      });
      expect(palette.canvas).toBe(palette.globalBg);
      expect(palette.pageSurface).toBe(palette.globalSurface);
      expect(palette.pageLine).toBe(palette.globalBorder);
      expect(palette.pageAccent).toBe(palette.globalAccent);
      expect(palette.pageInk).toBe(palette.globalInk);
      expect(palette.shellChrome).toBe(palette.globalChrome);
      expect(palette.shellSidebar).toBe(palette.globalSidebar);
      expect(palette.shellBackground).not.toBe('rgb(11, 11, 12)');
      await capture(page, 'bot-config-dark-global-shell');
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it.each([
    { label: 'wide', width: 1920, height: 1400 },
    { label: 'narrow', width: 390, height: 1000 },
  ])('lays out every Agent editor tile without squeezing or overlap on $label viewports', async ({ label, width, height }) => {
    const { page, errors } = await openPage('#/agents?agent=ag_demo', width, height);
    try {
      await expect.poll(() => page.locator('.ag-editor .bd-tab-grid > .bd-tile').count()).toBeGreaterThan(2);
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const geometry = await page.evaluate(() => {
          const grid = document.querySelector<HTMLElement>('.ag-editor .bd-tab-grid')!;
          const tiles = [...grid.querySelectorAll<HTMLElement>(':scope > .bd-tile')]
            .filter(tile => !tile.hidden).map(tile => {
              const box = tile.getBoundingClientRect();
              return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width };
            });
          const overlaps: Array<[number, number]> = [];
          for (let a = 0; a < tiles.length; a++) for (let b = a + 1; b < tiles.length; b++) {
            const first = tiles[a]!; const second = tiles[b]!;
            if (first.left < second.right - 0.5 && first.right > second.left + 0.5
              && first.top < second.bottom - 0.5 && first.bottom > second.top + 0.5) overlaps.push([a, b]);
          }
          // Pin the claimed responsive structure itself: the wide editor is a
          // real two-track masonry, the narrow one a single column. Without this,
          // a missing container query degrades wide screens to one column while
          // the width/overlap assertions still pass.
          const columnCount = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length;
          return { tiles, overlaps, columnCount, horizontalOverflow: document.documentElement.scrollWidth - innerWidth };
        });
        expect(geometry.tiles.length).toBeGreaterThan(2);
        expect(geometry.columnCount).toBe(label === 'wide' ? 2 : 1);
        for (const tile of geometry.tiles) expect(tile.width).toBeGreaterThanOrEqual(300);
        expect(geometry.overlaps).toEqual([]);
        expect(geometry.horizontalOverflow).toBeLessThanOrEqual(1);
        await capture(page, `agent-editor-${label}-${theme}`);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps dark tertiary text at AA contrast and the keyboard focus ring visible', async () => {
    const { page, errors } = await openPage('#/bot-defaults');
    try {
      await page.locator('.bd-dir-row-sub').first().waitFor({ state: 'visible' });
      await setTheme(page, 'dark');
      const textContrast = await page.evaluate(() => {
        const parse = (s: string): [number, number, number, number] => {
          const hex = s.trim().match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
          if (hex) {
            let h = hex[1]!;
            if (h.length === 3) h = h.split('').map(c => c + c).join('');
            return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
          }
          const m = s.match(/rgba?\(([^)]+)\)/)!;
          const p = m[1]!.split(',').map(x => Number.parseFloat(x.trim()));
          return [p[0]!, p[1]!, p[2]!, p[3] === undefined ? 1 : p[3]!];
        };
        const blend = (fg: number[], bg: number[]): [number, number, number] => {
          const a = fg[3]!;
          return [0, 1, 2].map(i => Math.round(fg[i]! * a + bg[i]! * (1 - a))) as [number, number, number];
        };
        const lum = ([r, g, b]: number[]) => {
          const f = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (a: number[], b: number[]) => {
          const la = lum(a); const lb = lum(b);
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
        };
        // Composite every ancestor background over the root --bg token so the
        // measured color matches what the eye sees on the real surface stack.
        const rootBg = parse(getComputedStyle(document.documentElement).getPropertyValue('--bg') || '#0a0d14');
        const effectiveBg = (el: Element): number[] => {
          const chain: Element[] = [];
          let cur: Element | null = el;
          while (cur) { chain.push(cur); cur = cur.parentElement; }
          let acc: number[] = [rootBg[0]!, rootBg[1]!, rootBg[2]!];
          for (const node of chain.reverse()) {
            const bg = parse(getComputedStyle(node).backgroundColor);
            if (bg[3]! > 0) acc = blend(bg, acc);
          }
          return acc;
        };
        const sub = document.querySelector<HTMLElement>('.bd-dir-row-sub')!;
        const fg = parse(getComputedStyle(sub).color);
        const bg = effectiveBg(sub);
        return { ratio: ratio(blend(fg, bg), bg), color: getComputedStyle(sub).color, bg: `rgb(${bg.join(',')})` };
      });
      // 12px/400 tertiary subtitle must clear WCAG AA 4.5:1.
      expect(textContrast.ratio).toBeGreaterThanOrEqual(4.5);

      await page.locator('.bd-dir-search > input').click();
      await page.waitForTimeout(120);
      const ringContrast = await page.evaluate(() => {
        const parse = (s: string): [number, number, number, number] => {
          const hex = s.trim().match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
          if (hex) {
            let h = hex[1]!;
            if (h.length === 3) h = h.split('').map(c => c + c).join('');
            return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
          }
          const m = s.match(/rgba?\(([^)]+)\)/);
          if (!m) return [0, 0, 0, 0];
          const p = m[1]!.split(',').map(x => Number.parseFloat(x.trim()));
          return [p[0]!, p[1]!, p[2]!, p[3] === undefined ? 1 : p[3]!];
        };
        const blend = (fg: number[], bg: number[]): [number, number, number] => {
          const a = fg[3]!;
          return [0, 1, 2].map(i => Math.round(fg[i]! * a + bg[i]! * (1 - a))) as [number, number, number];
        };
        const lum = ([r, g, b]: number[]) => {
          const f = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (a: number[], b: number[]) => {
          const la = lum(a); const lb = lum(b);
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
        };
        const input = document.activeElement as HTMLElement;
        const shadow = getComputedStyle(input).boxShadow;
        const colors = shadow.match(/rgba?\([^)]+\)/g) ?? [];
        const ringColor = colors.map(parse).find(c => c[3]! > 0) ?? [0, 0, 0, 0];
        const rootBg = parse(getComputedStyle(document.documentElement).getPropertyValue('--bg') || '#0a0d14');
        const chain: Element[] = [];
        let cur: Element | null = input;
        while (cur) { chain.push(cur); cur = cur.parentElement; }
        let acc: number[] = [rootBg[0]!, rootBg[1]!, rootBg[2]!];
        for (const node of chain.reverse()) {
          const bg = parse(getComputedStyle(node).backgroundColor);
          if (bg[3]! > 0) acc = blend(bg, acc);
        }
        const ringOver = blend(ringColor, acc);
        return { ratio: ratio(ringOver, acc), shadow };
      });
      // Focus indicator must clear 3:1 against its adjacent surface.
      expect(ringContrast.ratio).toBeGreaterThanOrEqual(3);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });
});
