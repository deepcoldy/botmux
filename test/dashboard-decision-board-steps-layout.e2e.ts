import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP = 'cli_board';
const NOW = Date.UTC(2026, 11, 7, 8);
const steward = { enabled: true, ready: true, chatId: 'oc_steward' };
const children = [
  { seq: 201, title: '需求与边界确认', state: 'done', stage: '已确认' },
  { seq: 202, title: '开发实现与双引擎测试', state: 'active', stage: '补测试' },
  { seq: 203, title: '等待联调环境', state: 'waiting', stage: '等环境' },
];
const explicitSteps = [
  { id: 'scope', label: '需求与边界确认', status: 'done', note: '范围已确认' },
  { id: 'impl', label: '开发实现', status: 'active', note: '正在补齐测试' },
  { id: 'integration', label: '联调验证', status: 'blocked', note: '等待测试环境' },
  { id: 'accept', label: '验收与收尾', status: 'pending' },
  { id: 'legacy', label: '旧方案（不再采用）', status: 'skipped' },
];
const item = (seq: number, patch: Record<string, unknown> = {}) => ({
  seq, title: `看板任务 ${seq}`, state: 'active', stage: '实现中', options: [], rev: 3,
  createdAt: NOW - 86_400_000, updatedAt: NOW - 1_500_000, stateAt: NOW - 1_500_000, ...patch,
});
const items = [
  item(101, {
    title: '看板一键关闭与分步骤进度', steps: explicitSteps, children,
    childStats: { total: 3, done: 1, closed: 0 },
  }),
  item(102, {
    title: '由直接子任务自动派生进度', state: 'waiting', stage: '等待联调', steps: undefined,
    children, childStats: { total: 3, done: 1, closed: 0 },
  }),
  item(103, { title: '所有步骤均已完成', state: 'done', steps: explicitSteps.map(step => ({ ...step, status: 'done', note: undefined })) }),
];
const summaryFor = (seq: number) => items.find(item => item.seq === seq)!;
const list = {
  ok: true, view: 'all', steward, counts: { decide: 0, active: 2, all: 3 }, drafts: [], batches: [],
  items: items.map(item => ({ ...item, links: [], hasDraft: false, pendingDecisions: 0, unseen: false })),
};
const detail = (seq: number) => ({
  ok: true, item: summaryFor(seq), links: [], events: [], files: [], pendingDecisions: [], steward, drafts: [],
  children: summaryFor(seq).children,
  childStats: summaryFor(seq).childStats,
});

// 非文本断言：真实看板组件与真实 dashboard CSS 交给 Chromium 排版，检查布局并截图，不断言源码文本。
describe('decision board step progress and close dialog layouts', () => {
  let browser: Browser;
  let script: string;
  let page: Page | undefined;
  const pages: Page[] = [];
  const screenshotDir = process.env.BOTMUX_BOARD_STEPS_SCREENSHOT_DIR;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { BoardSummaryView, ItemDetailView } from './src/dashboard/web/decision-board-page.tsx';
          const list = ${JSON.stringify(list)};
          const details = ${JSON.stringify(Object.fromEntries(items.map(item => [item.seq, detail(item.seq)])))};
          const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
          window.fetch = async (input, init = {}) => {
            const path = new URL(String(input), location.href).pathname;
            const base = '/api/decision-board/${APP}';
            if (path === '/api/decision-board/boards') return json({ ok: true, boards: [{ larkAppId: '${APP}', botName: 'Steward', online: true, steward: list.steward, counts: list.counts }] });
            if (path === base + '/items') return json(list);
            const rest = path.startsWith(base + '/items/') ? path.slice(base.length + '/items/'.length).split('/') : [];
            if (rest.length === 1 && details[rest[0]]) return json(details[rest[0]]);
            if (rest.length > 1 && (init.method ?? 'GET') !== 'GET') return json({ ok: true });
            return json({ ok: false, error: 'not_found' }, 404);
          };
          const seq = Number(new URLSearchParams(location.search).get('seq'));
          createRoot(document.getElementById('root')).render(seq
            ? <ItemDetailView appId="${APP}" seq={seq} />
            : <BoardSummaryView route={{ appId: '${APP}', view: 'all' }} />);
        `,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0]!.text;
    const systemChromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync);
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || systemChromium,
      args: ['--no-sandbox'],
    });
    if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  });

  afterAll(async () => {
    for (const open of pages) await open.close();
    await browser?.close();
  });

  async function open(width: number, theme: 'light' | 'dark', seq?: number): Promise<Page> {
    page = await browser.newPage({ viewport: { width, height: 960 }, reducedMotion: 'reduce', colorScheme: theme });
    pages.push(page);
    const css = ['style.css', 'design-tokens.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n');
    const html = `<!doctype html><html lang="zh" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style>`
      + '<style>body{margin:0;padding:12px}</style></head><body><div id="root"></div></body></html>';
    await page.route('http://board.test/**', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto(`http://board.test/${seq ? `?seq=${seq}` : ''}`);
    await page.addScriptTag({ content: script });
    await page.locator(seq ? '.dboard-detail-head' : '.dboard-step-mini >> nth=0').waitFor();
    return page;
  }

  async function expectNoPageOverflow(target: Page): Promise<void> {
    const overflow = await target.evaluate(() => {
      const page = document.querySelector('.dboard-page')!;
      const right = page.getBoundingClientRect().right;
      return Array.from(document.querySelectorAll<HTMLElement>('.dboard-page *'))
        .filter(el => !el.closest('.dboard-tabs') && el.getBoundingClientRect().right > right + 1)
        .map(el => `${el.tagName.toLowerCase()}.${Array.from(el.classList).join('.')}`)
        .concat(document.documentElement.scrollWidth > window.innerWidth + 1 ? [`document ${document.documentElement.scrollWidth} > ${window.innerWidth}`] : []);
    });
    expect(overflow).toEqual([]);
  }

  // 关闭弹窗里表单行（原因标签/输入框/子任务复选框）必须与标题、说明共用同一
  // 水平留白（.confirm-modal-* 的 var(--sp-5)），右缘与「确认关闭」按钮对齐。
  async function expectCloseDialogAligned(target: Page): Promise<void> {
    const geometry = await target.evaluate(() => {
      const dialog = document.querySelector('dialog[open]')!;
      const left = (el: Element) => el.getBoundingClientRect().left
        + parseFloat(getComputedStyle(el as HTMLElement).paddingLeft);
      const title = dialog.querySelector('.confirm-modal-title')!;
      const message = dialog.querySelector('.confirm-modal-message')!;
      const label = dialog.querySelector('.dboard-close-reason > span')!;
      const input = dialog.querySelector('input[data-action="close-reason"]')!;
      const checkbox = dialog.querySelector('input[data-action="close-children"]');
      const confirm = dialog.querySelector('button[data-action="confirm-close-in-chat"]')!;
      const inputRect = input.getBoundingClientRect();
      const confirmRect = confirm.getBoundingClientRect();
      return {
        lefts: [left(title), left(message), label.getBoundingClientRect().left, inputRect.left,
          ...(checkbox ? [checkbox.getBoundingClientRect().left] : [])],
        inputRight: inputRect.right,
        confirmRight: confirmRect.right,
      };
    });
    const leftSpread = Math.max(...geometry.lefts) - Math.min(...geometry.lefts);
    expect(leftSpread).toBeLessThanOrEqual(1.5);
    expect(Math.abs(geometry.inputRight - geometry.confirmRight)).toBeLessThanOrEqual(1.5);
  }

  async function shot(target: Page, name: string): Promise<void> {
    if (!screenshotDir) return;
    // PR 附件只保留有效区域：列表整页、详情 Stepper、关闭弹窗；布局溢出仍由上面的整页断言守。
    const locator = name.startsWith('close-') ? target.locator('dialog[open]')
      : name.startsWith('detail-') ? target.locator('.dboard-steps')
        : target.locator('.dboard-page');
    await locator.screenshot({ path: join(screenshotDir, `${name}.png`), animations: 'disabled' });
  }

  it('350px light/dark: list segments, detail vertical Stepper and active close dialog stay inside the sidebar', async () => {
    for (const theme of ['light', 'dark'] as const) {
      const summary = await open(350, theme);
      expect(await summary.locator('.dboard-step-mini').count()).toBe(3);
      expect(await summary.locator('.dboard-step-segment.is-blocked').count()).toBe(2);
      await expectNoPageOverflow(summary);
      await shot(summary, `list-350-${theme}`);

      const detailPage = await open(350, theme, 101);
      expect(await detailPage.locator('.dboard-steps .dboard-step-node').count()).toBe(5);
      expect(await detailPage.locator('.dboard-steps-list').evaluate(el => getComputedStyle(el).gridTemplateColumns)).toMatch(/^\d+(?:\.\d+)?px$/);
      await expectNoPageOverflow(detailPage);
      await shot(detailPage, `detail-350-${theme}`);

      await detailPage.locator('button[data-action="close-in-chat"]').click();
      await detailPage.locator('input[data-action="close-reason"]').waitFor();
      expect(await detailPage.locator('input[data-action="close-children"]').isChecked()).toBe(true);
      await expectCloseDialogAligned(detailPage);
      await expectNoPageOverflow(detailPage);
      await shot(detailPage, `close-active-350-${theme}`);
    }
  });

  it('derived detail steps are child links; desktop uses multiple Stepper columns without overflow', async () => {
    const derived = await open(350, 'light', 102);
    expect(await derived.locator('a[data-child-step]').count()).toBe(3);
    expect(await derived.locator('a[data-child-step="202"]').getAttribute('href')).toBe('#/board/cli_board/202');
    await shot(derived, 'detail-derived-350-light');

    const desktop = await open(1100, 'dark');
    await expectNoPageOverflow(desktop);
    await shot(desktop, 'list-desktop-dark');
    const detailPage = await open(1100, 'light', 101);
    const columns = await detailPage.locator('.dboard-steps-list').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    expect(columns).toBeGreaterThan(1);
    await expectNoPageOverflow(detailPage);
    await shot(detailPage, 'detail-desktop-light');
  });
});
