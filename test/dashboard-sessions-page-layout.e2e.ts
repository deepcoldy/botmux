/** Browser regression coverage for the full-height sessions page: optional bars keep their own height. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { selectSessionPage } from '../src/dashboard/session-pagination.js';

type Extra = 'none' | 'bulkBar' | 'docFailures';

interface LayoutBox {
  name: string;
  top: number;
  bottom: number;
  clientHeight: number;
  scrollHeight: number;
}

interface Layout {
  restoreFailedIds: Array<string | null>;
  /** 每个带恢复失败语义属性的卡片，其看板圆点当前的 data-task（只在看板视图有圆点）。 */
  restoreFailedDots: Array<{ id: string | null; task: string | null }>;
  children: LayoutBox[];
  pageBottom: number;
  pageClientHeight: number;
  pageScrollHeight: number;
  stageHeight: number;
  staleSessions: Array<string | null>;
  /** null 表示这次没有分页提示（没有更早的已关闭会话）。 */
  hintButtonHitsHint: boolean | null;
}

type Row = Record<string, unknown> & { sessionId: string };

// 非文本断言：生产会话页与 style.css 交给 Chromium，挂进生产外壳同一条容器链
// （.app-shell > .chrome-body > .workspace > main），量整页布局本身，不读样式文本。
describe('sessions page full-height layout in Chromium', () => {
  let browser: Browser;
  let script: string;
  let css: string;
  // 69 个未关闭 + 2029 个已关闭：首屏只带 50 个已关闭会话和游标，分页提示必然出现。
  // 前 3 个未关闭会话保持 working：普通 idle 会话默认不上班看板，bulkBar 用例需要
  // 仍在板上、复选框可用（closed 卡片的复选框禁用）的会话。
  const rows: Row[] = Array.from({ length: 2098 }, (_, index) => ({
    sessionId: `s-${String(index).padStart(4, '0')}`,
    larkAppId: 'cli_fixture', botName: 'Fixture bot', cliId: 'codex',
    chatId: `oc_${index}`, chatDisplayName: `Fixture chat ${index}`,
    title: `Fixture session ${index}`, status: index < 3 ? 'working' : index < 69 ? 'idle' : 'closed',
    lastMessageAt: 1700000000000 + index * 1000, spawnedAt: 1700000000000,
  }));

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { bootstrap } from './src/dashboard/web/store.ts';
        import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
        class Stream { addEventListener() {} close() {} }
        window.EventSource = Stream;
        renderSessionsPage(document.getElementById('root'));
        void bootstrap({ canReadSchedules: () => false });
      ` },
      bundle: true, write: false, loader: { '.css': 'empty' }, platform: 'browser', format: 'esm', target: 'es2022',
    });
    script = result.outputFiles[0].text;
    css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8');
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  afterAll(async () => { await browser?.close(); });

  async function openSessions(view: 'kanban' | 'table', extra: Extra, sessions: Row[], width = 1440, theme = 'dark') {
    // 入场动画带位移，关掉后量到的是静止布局。
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    try {
      await context.addInitScript(mode => { localStorage.setItem('botmux.dashboard.sessions.view', mode); }, view);
      await context.route('http://layout.test/**', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/') {
          return route.fulfill({
            contentType: 'text/html',
            body: `<html lang="zh" data-theme="${theme}"><head><link rel="stylesheet" href="/style.css"></head><body>`
              + '<div class="app-shell"><div class="chrome-body"><div class="workspace"><main id="root"></main></div></div></div>'
              + '<script type="module" src="/entry.js"></script></body></html>',
          });
        }
        if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: script });
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname === '/api/sessions') return route.fulfill({ json: selectSessionPage(sessions, url.searchParams) });
        // 读不到文档评论投递结果时，会话页顶部多出一块「不可用」提示（又一个可选子元素）。
        if (url.pathname === '/api/bots' && extra === 'docFailures') return route.fulfill({ status: 500, json: { error: 'fixture_unavailable' } });
        return route.fulfill({ json: { bots: [], groups: [], failures: [], sessions: [], schedules: [] } });
      });
      const page = await context.newPage();
      await page.goto('http://layout.test/#/sessions');
      await page.locator(view === 'kanban' ? '.kanban-column header' : '.sessions-view-stage table thead').first().waitFor({ state: 'attached' });
      return { context, page };
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  async function measure(view: 'kanban' | 'table', extra: Extra, sessions: Row[] = rows): Promise<Layout> {
    const { context, page } = await openSessions(view, extra, sessions);
    try {
      if (sessions.some(row => row.status === 'closed')) await page.locator('.sessions-history-pagination button').waitFor();
      if (extra === 'docFailures') await page.locator('.sessions-page > .doc-comment-failures').waitFor();
      if (extra === 'bulkBar') {
        const box = view === 'kanban' ? '.kanban-card input[type=checkbox]' : '.sessions-view-stage tbody input[type=checkbox]';
        await page.locator(box).first().check({ force: true });
        await page.locator('#bulk-bar:not([hidden])').waitFor();
      }
      return await page.evaluate(() => {
        const root = document.querySelector<HTMLElement>('.sessions-page')!;
        const stage = root.querySelector<HTMLElement>('.sessions-view-stage')!;
        const hint = root.querySelector<HTMLElement>('.sessions-history-pagination');
        const inFlow = [...root.children].filter((el): el is HTMLElement => {
          const style = getComputedStyle(el);
          return el instanceof HTMLElement && style.display !== 'none' && style.position !== 'fixed' && style.position !== 'absolute';
        });
        const button = hint?.querySelector('button')?.getBoundingClientRect();
        const hit = button ? document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2) : null;
        const pageBox = root.getBoundingClientRect();
        return {
          restoreFailedIds: [...stage.querySelectorAll('[data-restore-failed="true"]')]
            .map(el => el.closest('[data-id]')?.getAttribute('data-id'))
            .filter((id): id is string => Boolean(id)),
          restoreFailedDots: [...stage.querySelectorAll('[data-restore-failed="true"]')].map(el => {
            const card = el.closest('[data-id]');
            return {
              id: card?.getAttribute('data-id') ?? null,
              task: card?.querySelector('.kanban-card-dot')?.getAttribute('data-task') ?? null,
            };
          }),
          children: inFlow.map(el => {
            const box = el.getBoundingClientRect();
            return { name: el.id || el.className.split(' ')[0], top: box.top, bottom: box.bottom, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
          }),
          pageBottom: pageBox.bottom,
          pageClientHeight: root.clientHeight,
          pageScrollHeight: root.scrollHeight,
          stageHeight: stage.getBoundingClientRect().height,
          staleSessions: [...stage.querySelectorAll('[data-snapshot-stale]')].map(badge => badge.closest('[data-id]')?.getAttribute('data-id') ?? null),
          hintButtonHitsHint: hint ? !!hit && hint.contains(hit) : null,
        };
      });
    } finally {
      await context.close();
    }
  }

  for (const [width, theme] of [[1440, 'dark'], [1024, 'light']] as const) {
    it(`dismisses the table columns menu outside while preserving inner edits (${width}px, ${theme})`, async () => {
      const { context, page } = await openSessions('table', 'none', rows.slice(0, 8), width, theme);
      try {
        const menu = page.locator('.session-table-columns-menu');
        const trigger = menu.locator('summary');
        const dropdown = menu.getByRole('menu');
        const isOpen = () => menu.evaluate(element => (element as HTMLDetailsElement).open);
        await trigger.click();
        await dropdown.waitFor({ state: 'visible' });
        const checkboxes = dropdown.locator('input[type="checkbox"]');
        for (const [index, column] of ['botName', 'cliId'].entries()) {
          await checkboxes.nth(index).uncheck();
          await expect.poll(() => page.locator(`th[data-sort="${column}"]`).count()).toBe(0);
          expect(await isOpen()).toBe(true);
          expect(await checkboxes.nth(index).isChecked()).toBe(false);
        }
        await dropdown.locator('button').click();
        await expect.poll(() => page.locator('th[data-sort="botName"], th[data-sort="cliId"]').count()).toBe(2);
        expect(await isOpen()).toBe(true);
        if (process.env.BOTMUX_TEST_SCREENSHOT_DIR) {
          await trigger.scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(process.env.BOTMUX_TEST_SCREENSHOT_DIR, `session-columns-open-${width}.png`), animations: 'disabled' });
        }

        const stage = page.locator('.sessions-view-stage');
        const box = (await stage.boundingBox())!;
        await stage.click({ position: { x: 12, y: box.height - 12 } });
        await expect.poll(isOpen).toBe(false);
        await dropdown.waitFor({ state: 'hidden' });
        if (process.env.BOTMUX_TEST_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.BOTMUX_TEST_SCREENSHOT_DIR, `session-columns-closed-${width}.png`), animations: 'disabled' });
        }

        await trigger.click();
        await dropdown.waitFor({ state: 'visible' });
        await trigger.click();
        await expect.poll(isOpen).toBe(false);
        await trigger.click();
        await dropdown.waitFor({ state: 'visible' });
        await checkboxes.first().focus();
        await page.keyboard.press('Escape');
        await expect.poll(isOpen).toBe(false);
        expect(await trigger.evaluate(element => element === document.activeElement)).toBe(true);

        await trigger.click();
        await dropdown.waitFor({ state: 'visible' });
        await page.locator('.sessions-view-toggle button').first().click();
        await expect.poll(() => menu.count()).toBe(0);
        await page.locator('.sessions-view-toggle button').last().click();
        await menu.waitFor({ state: 'visible' });
        expect(await isOpen()).toBe(false);
      } finally { await context.close(); }
    });
  }

  it('closes the columns menu before keyboard-opened details drawer handles Escape', async () => {
    const { context, page } = await openSessions('table', 'none', rows.slice(0, 8), 1440, 'dark');
    try {
      const menu = page.locator('.session-table-columns-menu');
      const isOpen = () => menu.evaluate(element => (element as HTMLDetailsElement).open);
      await menu.locator('summary').click();
      await menu.getByRole('menu').waitFor({ state: 'visible' });

      const detailsButton = page.locator('#sessions-table tbody tr[data-id] button.open').first();
      await detailsButton.focus();
      expect(await isOpen()).toBe(false);

      await page.keyboard.press('Enter');
      const drawer = page.locator('#drawer');
      await drawer.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });
      expect(await isOpen()).toBe(false);
    } finally {
      await context.close();
    }
  });

  it('closes the columns menu when keyboard focus moves to the idle cleanup trigger', async () => {
    const { context, page } = await openSessions('table', 'none', rows.slice(0, 8), 1440, 'dark');
    try {
      const menu = page.locator('.session-table-columns-menu');
      const isOpen = () => menu.evaluate(element => (element as HTMLDetailsElement).open);
      await menu.locator('summary').click();
      await menu.getByRole('menu').waitFor({ state: 'visible' });

      await page.locator('#idle-cleanup-run').focus();
      expect(await isOpen()).toBe(false);

      await page.keyboard.press('Enter');
      const popover = page.locator('.idle-cleanup-pop[role="dialog"]');
      await popover.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'hidden' });
      expect(await isOpen()).toBe(false);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('idle-cleanup-run');
    } finally {
      await context.close();
    }
  });

  it('keeps the columns menu open when clicking non-focusable content inside it', async () => {
    const { context, page } = await openSessions('table', 'none', rows.slice(0, 8), 1440, 'dark');
    try {
      const menu = page.locator('.session-table-columns-menu');
      const isOpen = () => menu.evaluate(element => (element as HTMLDetailsElement).open);
      await menu.locator('summary').click();
      await menu.getByRole('menu').waitFor({ state: 'visible' });

      await menu.locator('.session-table-columns-header span').click();
      expect(await isOpen()).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('lets the higher idle cleanup overlay own Escape when the columns menu opens later', async () => {
    const { context, page } = await openSessions('table', 'none', rows.slice(0, 8), 1440, 'dark');
    try {
      const menu = page.locator('.session-table-columns-menu');
      const isOpen = () => menu.evaluate(element => (element as HTMLDetailsElement).open);
      const cleanup = page.locator('.idle-cleanup-pop[role="dialog"]');

      await page.locator('#idle-cleanup-run').focus();
      await page.keyboard.press('Enter');
      await cleanup.waitFor({ state: 'visible' });

      await menu.locator('summary').focus();
      await page.keyboard.press('Enter');
      await menu.getByRole('menu').waitFor({ state: 'visible' });
      expect(await isOpen()).toBe(true);

      await page.keyboard.press('Escape');
      await cleanup.waitFor({ state: 'hidden' });
      expect(await isOpen()).toBe(true);

      await page.keyboard.press('Escape');
      await expect.poll(isOpen).toBe(false);
    } finally {
      await context.close();
    }
  });

  for (const view of ['kanban', 'table'] as const) {
    it(`${view} combines independent scope and task choices, with linked chips and zero-result recovery`, async () => {
      const sample = [
        { ...rows[0], sessionId: 'fixture-idle', status: 'idle', workerPid: 101, cliId: 'claude-code', title: 'Alpha session' },
        { ...rows[1], sessionId: 'fixture-work', status: 'working', workerPid: 102, cliId: 'codex', title: 'Beta session' },
        { ...rows[2], sessionId: 'fixture-sleep', status: 'dormant', workerPid: null, title: 'Sleeping session' },
        { ...rows[3], sessionId: 'fixture-closed', status: 'closed', workerPid: 103, title: 'History session' },
      ];
      const { context, page } = await openSessions(view, 'none', sample);
      try {
        const chip = (kind: string) => page.locator(`[data-runtime-filter="${kind}"]`);
        const visibleIds = () => page.locator(view === 'table' ? '#sessions-table tbody tr[data-id]' : '.kanban-card[data-id]');
        await chip('resident').click();
        await expect.poll(() => visibleIds().count()).toBe(2);
        expect(await visibleIds().evaluateAll(elements => elements.map(el => el.getAttribute('data-id')))).toEqual(expect.arrayContaining(['fixture-idle', 'fixture-work']));
        expect(await chip('resident').getAttribute('aria-pressed')).toBe('true');
        expect(await chip('dormant').locator('b').textContent()).toBe('1');
        await page.locator('.sessions-status-filter .sect-sort-trigger').click();
        await page.getByRole('option', { name: '进行中', exact: true }).waitFor();
        expect(await page.getByRole('option', { name: '休眠', exact: true }).count()).toBe(0);
        expect(await page.getByRole('option', { name: '已关闭', exact: true }).count()).toBe(0);
        await page.getByRole('option', { name: '进行中', exact: true }).click();
        await expect.poll(() => visibleIds().count()).toBe(1);
        expect(await chip('resident').getAttribute('aria-pressed')).toBe('true');
        expect(await chip('logical').locator('b').textContent()).toBe('1');
        expect(await page.locator('.sessions-scope-filter .sect-sort-value, .sessions-status-filter .sect-sort-value')
          .evaluateAll(labels => labels.every(label => label.scrollWidth <= label.clientWidth))).toBe(true);
        if (view === 'table' && process.env.BOTMUX_TEST_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.BOTMUX_TEST_SCREENSHOT_DIR, 'session-scope-task-filters.png'), animations: 'disabled' });
        }

        await page.locator('.sessions-scope-filter .sect-sort-trigger').click();
        await page.getByRole('option', { name: '休眠', exact: true }).waitFor();
        expect(await page.getByRole('option', { name: '进行中', exact: true }).count()).toBe(0);
        await page.getByRole('option', { name: '休眠', exact: true }).click();
        await page.locator('.sessions-filter-empty').waitFor();
        expect(await chip('dormant').getAttribute('aria-pressed')).toBe('true');
        expect(await page.locator('.sessions-status-filter .sect-sort-trigger').textContent()).toContain('进行中');
        await page.getByRole('button', { name: '清除任务状态筛选', exact: true }).click();
        await expect.poll(() => visibleIds().getAttribute('data-id')).toBe('fixture-sleep');
        await chip('resident').click();

        await chip('dormant').click();
        await expect.poll(() => visibleIds().getAttribute('data-id')).toBe('fixture-sleep');
        await chip('dormant').click();
        await expect.poll(() => visibleIds().count()).toBe(3);
        await page.locator('#filters input[name="q"]').fill('Beta session');
        await chip('resident').click();
        await expect.poll(() => visibleIds().getAttribute('data-id')).toBe('fixture-work');
        expect(await chip('dormant').locator('b').textContent()).toBe('0');
        if (view === 'table' && process.env.BOTMUX_TEST_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.BOTMUX_TEST_SCREENSHOT_DIR, 'session-status-resident.png'), animations: 'disabled' });
        }
        await chip('dormant').click();
        await page.locator('.sessions-filter-empty').waitFor();
        expect(await chip('dormant').getAttribute('aria-pressed')).toBe('true');
        if (view === 'table' && process.env.BOTMUX_TEST_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.BOTMUX_TEST_SCREENSHOT_DIR, 'session-status-empty.png'), animations: 'disabled' });
        }
        await page.getByRole('button', { name: '查看可继续会话', exact: true }).click();
        await expect.poll(() => visibleIds().count()).toBe(1);
        expect(await page.locator('#filters input[name="q"]').inputValue()).toBe('Beta session');
        await page.locator('#filters input[name="q"]').fill('no matching title');
        await page.getByRole('button', { name: '清除搜索和筛选', exact: true }).click();
        await expect.poll(() => visibleIds().count()).toBe(view === 'table' ? 3 : 2);
        expect(await page.locator('#filters input[name="q"]').inputValue()).toBe('');

        await page.locator('.sessions-scope-filter .sect-sort-trigger').click();
        await page.getByRole('option', { name: '已关闭', exact: true }).click();
        await expect.poll(() => visibleIds().getAttribute('data-id')).toBe('fixture-closed');
        await chip('resident').click();
        await page.locator('.sessions-status-filter .sect-sort-trigger').click();
        await page.getByRole('option', { name: '进行中', exact: true }).click();
        await page.locator('.sessions-view-toggle button').filter({ hasText: view === 'table' ? '看板' : '表格' }).click();
        const nextIds = page.locator(view === 'table' ? '.kanban-card[data-id]' : '#sessions-table tbody tr[data-id]');
        await expect.poll(() => nextIds.getAttribute('data-id')).toBe('fixture-work');
        expect(await chip('resident').getAttribute('aria-pressed')).toBe('true');
        expect(await page.locator('.sessions-status-filter .sect-sort-trigger').textContent()).toContain('进行中');
        // Other shared dropdown consumers keep their flat menus and selection behavior.
        await page.locator('.sessions-filter-chips .sect-sort-trigger').filter({ hasText: 'CLI' }).click();
        await page.getByRole('option', { name: 'claude-code', exact: true }).click();
        await page.locator('.sessions-filter-empty').waitFor();
        await page.getByRole('button', { name: '清除任务状态筛选', exact: true }).click();
        await expect.poll(() => nextIds.getAttribute('data-id')).toBe('fixture-idle');
      } finally { await context.close(); }
    });
  }

  it('keeps zero-count chips keyboard accessible and clickable in a narrow viewport', async () => {
    const { context, page } = await openSessions('table', 'none', [{ ...rows[0], workerPid: 101 }], 375, 'light');
    try {
      const dormant = page.locator('[data-runtime-filter="dormant"]');
      await dormant.focus();
      await page.keyboard.press('Space');
      await page.locator('.sessions-filter-empty').waitFor();
      expect(await dormant.getAttribute('aria-pressed')).toBe('true');
      const accessible = await dormant.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return rect.left >= 0 && rect.right <= window.innerWidth && !!hit && el.contains(hit);
      });
      expect(accessible).toBe(true);
      await page.keyboard.press('Enter');
      await page.locator('#sessions-table tbody tr[data-id]').waitFor();
    } finally { await context.close(); }
  });

  it('keeps table paging, sorting and select-all bounded when the runtime scope changes', async () => {
    const sample = Array.from({ length: 1000 }, (_, index) => ({
      ...rows[0], sessionId: `paged-${index}`, workerPid: index + 100,
      title: `Scoped session ${String(index).padStart(4, '0')}`, lastMessageAt: 1700000000000 + index,
    }));
    const { context, page } = await openSessions('table', 'none', sample);
    try {
      await page.locator('[data-runtime-filter="resident"]').click();
      const tableRows = page.locator('#sessions-table tbody tr[data-id]');
      const initialCount = await tableRows.count();
      expect(initialCount).toBeGreaterThan(0);
      expect(initialCount).toBeLessThan(sample.length);
      await page.locator('#select-all').check();
      expect(await tableRows.locator('input:checked').count()).toBe(initialCount);
      await page.locator('.sessions-table-more').click();
      await expect.poll(() => tableRows.count()).toBeGreaterThan(initialCount);
      expect(await tableRows.locator('input:checked').count()).toBe(initialCount);
      expect(await tableRows.locator('input:not(:checked)').count()).toBe((await tableRows.count()) - initialCount);
      await page.locator('th[data-sort="title"]').click();
      await expect.poll(() => tableRows.first().getAttribute('data-id')).toBe('paged-0');
      expect(await tableRows.count()).toBe(initialCount);
      await page.locator('[data-runtime-filter="dormant"]').click();
      await page.locator('.sessions-filter-empty').waitFor();
      expect(await page.locator('#bulk-count').textContent()).toContain(String(initialCount));
      await page.locator('[data-runtime-filter="resident"]').click();
      await expect.poll(() => tableRows.count()).toBe(initialCount);
      expect(await tableRows.first().getAttribute('data-id')).toBe('paged-0');
    } finally { await context.close(); }
  });

  it('keeps every session on the kanban for an explicit "all incl. closed" scope and across the table-to-kanban switch', async () => {
    const sample = [
      { ...rows[0], sessionId: 'p2-idle', status: 'idle', workerPid: 101, cliId: 'claude-code', title: 'P2 idle session' },
      { ...rows[1], sessionId: 'p2-work', status: 'working', workerPid: 102, cliId: 'codex', title: 'P2 work session' },
      { ...rows[2], sessionId: 'p2-sleep', status: 'dormant', workerPid: null, title: 'P2 sleeping session' },
      { ...rows[3], sessionId: 'p2-closed', status: 'closed', workerPid: 103, title: 'P2 history session' },
    ];
    const { context, page } = await openSessions('kanban', 'none', sample);
    try {
      const cards = page.locator('.kanban-card[data-id]');
      const cardIds = () => cards.evaluateAll(elements => elements.map(el => el.getAttribute('data-id')).sort());
      // 默认看板（空 scope）保留收起：无待办的空闲行与长期休眠行离板，只剩 working 与 closed。
      await expect.poll(() => cards.count()).toBe(2);
      expect(await cardIds()).toEqual(['p2-closed', 'p2-work']);

      // 显式选择「全部（含已关闭）」：看板必须展示全部四条，不再套用默认收起。
      await page.locator('.sessions-scope-filter .sect-sort-trigger').click();
      await page.getByRole('option', { name: '全部（含已关闭）', exact: true }).click();
      await expect.poll(() => cards.count()).toBe(4);
      expect(await cardIds()).toEqual(['p2-closed', 'p2-idle', 'p2-sleep', 'p2-work']);

      // 表格下显式「全部」四行可见；切回看板后显式 scope 仍不得触发收起。
      await page.locator('.sessions-view-toggle button').filter({ hasText: '表格' }).click();
      const tableRows = page.locator('#sessions-table tbody tr[data-id]');
      await expect.poll(() => tableRows.count()).toBe(4);
      await page.locator('.sessions-view-toggle button').filter({ hasText: '看板' }).click();
      await expect.poll(() => cards.count()).toBe(4);
      expect(await cardIds()).toEqual(['p2-closed', 'p2-idle', 'p2-sleep', 'p2-work']);
    } finally { await context.close(); }
  });

  for (const view of ['kanban', 'table'] as const) {
    it(`${view} distinguishes cached sessions from fresh sessions`, async () => {
      const sample = [{ ...rows[0], snapshotStale: true }, rows[1]];
      expect((await measure(view, 'none', sample)).staleSessions).toEqual([rows[0].sessionId]);
    });

    for (const extra of ['none', 'bulkBar', 'docFailures'] as const) {
      it(`${view} view with the history banner${extra === 'none' ? '' : ` and ${extra}`} stacks every bar at its own height`, async () => {
        const layout = await measure(view, extra);
        const names = layout.children.map(child => child.name);
        expect(names).toContain('sessions-history-pagination');
        if (extra === 'bulkBar') expect(names).toContain('bulk-bar');
        if (extra === 'docFailures') expect(names).toContain('doc-comment-failures');

        // 用户能点到「加载更早的已关闭会话」：按钮中心点上最上层的是它自己，不是看板列头 / 表头。
        expect(layout.hintButtonHitsHint).toBe(true);
        for (const child of layout.children) {
          if (child.name === 'sessions-view-stage') continue;
          // 没被压扁：盒子装得下自己的内容（塌成 0 高时内容会溢出到下一块上）。
          expect(child.scrollHeight, `${child.name} is squeezed`).toBeLessThanOrEqual(child.clientHeight + 1);
        }
        for (let index = 1; index < layout.children.length; index += 1) {
          const [prev, next] = [layout.children[index - 1], layout.children[index]];
          expect(next.top, `${next.name} overlaps ${prev.name}`).toBeGreaterThanOrEqual(prev.bottom - 0.5);
        }
        // 视图舞台仍占满剩余高度：整页不溢出，最后一块贴着页面底边。
        expect(layout.stageHeight).toBeGreaterThan(200);
        expect(layout.pageScrollHeight).toBeLessThanOrEqual(layout.pageClientHeight + 1);
        expect(Math.abs(layout.pageBottom - layout.children[layout.children.length - 1].bottom)).toBeLessThanOrEqual(1);
      });
    }

    it(`${view} view with a short list keeps the bars above it at their content height`, async () => {
      // 只有 3 个会话时舞台内容远矮于视口：剩余高度要整块给舞台，不能平摊到标题 / 统计 / 筛选栏上把它们拉高。
      const [short, full] = [await measure(view, 'none', rows.slice(0, 3)), await measure(view, 'none')];
      const heightOf = (layout: Layout, name: string) => {
        const child = layout.children.find(entry => entry.name === name);
        expect(child, name).toBeDefined();
        return child!.bottom - child!.top;
      };
      for (const name of ['page-heading', 'session-runtime-stats', 'filters']) {
        expect(heightOf(short, name), name).toBeCloseTo(heightOf(full, name), 0);
      }
      expect(Math.abs(short.pageBottom - short.children[short.children.length - 1].bottom)).toBeLessThanOrEqual(1);
    });

    it(`${view} shows startup failures on otherwise dormant rows and clears the indication on closed rows`, async () => {
      const fixture = [
        // 带一条刚交付的 lastTurn：旧任务态推导会把它算成 delivered（圆点绿色 done），
        // 只有圆点接线复用展示态推导后才应是恢复失败的 need 色。
        { ...rows[0], status: 'dormant', restoreFailed: true, lastTurn: { turnId: 'restore-failed-delivered', outcome: 'delivered', at: Date.now() - 60 * 60 * 1000 } },
        { ...rows[1], status: 'dormant' },
        ...rows.slice(-52, -1),
        { ...rows[rows.length - 1], restoreFailed: true },
      ];
      const layout = await measure(view, 'none', fixture);
      expect(layout.restoreFailedIds).toEqual([fixture[0].sessionId]);
      if (view === 'kanban') {
        // 这处 JSX 接线（.kanban-card-dot 的 data-task）曾仍走原始任务态，
        // 语义属性与纯函数测试都覆盖不到，必须在真实 Chromium 里量圆点。
        const dot = layout.restoreFailedDots.find(entry => entry.id === fixture[0].sessionId);
        expect(dot?.task, 'restore-failed card dot should use the attention tone').toBe('need');
      }
    });
  }
});
