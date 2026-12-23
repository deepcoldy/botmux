import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { BOARD_CARD_TIP_MAX_LENGTH } from '../src/core/decision-board/task-board-config.js';

const tr = createDashboardTranslator('zh');

// 非文本断言：生产 CSS 作为 Chromium 样式夹具，验证控件交互、持久载荷和布局，不断言源码文本。
describe('task board card settings in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx', contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { StewardSection } from './src/dashboard/web/bot-defaults-page.tsx';
          let saved = { enabled: true, taskBoardCard: true, guideText: 'Keep the saved rules', vars: { team: 'oc_team' } };
          window.fetch = async (url, init = {}) => {
            const path = String(url);
            let payload;
            if (init.method === 'PUT') {
              const body = JSON.parse(init.body);
              window.__lastPut = { path, body };
              saved = body.steward;
              payload = { ok: true, steward: saved };
            } else if (path.includes('/api/groups')) {
              payload = { bots: [], chats: [{ chatId: 'oc_team', name: 'Development', memberBots: [{ larkAppId: 'cli_steward', inChat: true }] }] };
            } else if (path.endsWith('/boards')) {
              payload = { ok: true, boards: [{ larkAppId: 'cli_steward', online: true, steward: { enabled: true, ready: true, chatId: 'oc_owner' } }] };
            } else {
              payload = { ok: true, preset: 'Built-in rules', effective: saved.guideText };
            }
            return Response.json(payload);
          };
          function App() {
            const [bot, setBot] = useState({ larkAppId: 'cli_steward', botName: 'Steward', steward: saved });
            return <div className="bot-defaults-page"><article className="bd-card"><div className="bd-body">
              <StewardSection bot={bot} active={true} patchBot={(_id, patch) => setBot(current => ({ ...current, ...patch }))} />
            </div></article></div>;
          }
          let root;
          window.__remount = () => { root?.unmount(); root = createRoot(document.getElementById('root')); root.render(<App />); };
          window.__remount();
        `,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0]!.text;
    browser = await chromium.launch({ headless: true, executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1080, height: 1000 }, deviceScaleFactor: 1 });
    await page.setContent('<html lang="zh" data-theme="light"><body><main id="root" style="padding:24px;max-width:900px;margin:auto"></main></body></html>');
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    await page.locator('[data-action="open-board-card"]').waitFor();
  });
  afterEach(async () => { await page?.close(); });

  async function choose(key: string, option: string): Promise<void> {
    await page.locator(`#bd-menu-${key} [role="combobox"]`).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  }

  it.each([1080, 400])('edits, saves and reopens card settings without overflow at %ipx', async width => {
    await page.setViewportSize({ width, height: 1000 });
    const entry = page.locator('[data-action="open-board-card"]');
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await entry.innerText()).toContain(tr('botDefaults.boardCardDefault'));
    const autoJoinToggle = page.locator('label.toggle-row:has([data-action="toggle-steward-auto-join"])');
    expect(await autoJoinToggle.evaluate((node, previous) => node.getBoundingClientRect().top - document.querySelector(previous)!.getBoundingClientRect().bottom,
      'label.toggle-row:has([data-action="toggle-steward-task-board-card"])')).toBeLessThan(120);
    await entry.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: tr('botDefaults.boardCardSettings'), exact: true });
    await dialog.waitFor();
    expect(await dialog.locator('[data-action="back-board-card"]').isVisible()).toBe(true);
    expect(await page.locator('[data-input="boardCardThreadJumpMode"]').inputValue()).toBe('top');
    await page.locator('[data-input="boardCard-headerTip"]').fill('Unsaved draft');
    await page.locator('[data-action="back-board-card"]').click();
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await entry.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => (window as any).__lastPut)).toBeUndefined();
    await entry.click();
    expect(await page.locator('[data-input="boardCard-headerTip"]').inputValue()).toBe('');
    await choose('boardCardLayout', tr('botDefaults.boardCardLayout.table'));
    expect(await page.locator('[data-input="boardCardThreadJumpMode"]').inputValue()).toBe('latest');
    expect(await page.locator('[data-action="toggle-board-card-stats"]').isChecked()).toBe(true);

    for (const name of ['status', 'time', 'threads', 'done']) await page.locator(`[data-board-card-column="${name}"]`).uncheck();
    expect(await page.locator('[data-board-card-column="task"]').isDisabled()).toBe(true);
    await page.locator('[data-board-card-column="threads"]').check();
    await page.locator('[data-board-card-collapse="active"]').uncheck();
    await page.locator('[data-board-card-collapse="waiting"]').uncheck();
    await choose('boardCardSort', tr('botDefaults.boardCardSort.createdAsc'));
    await page.locator('label.toggle-row:has([data-action="toggle-board-card-all"]) .toggle-tx').click();
    const header = page.locator('[data-input="boardCard-headerTip"]');
    await header.fill('<literal header>');
    await page.locator('[data-input="boardCard-footerTip"]').fill('Return here for the next update');
    await page.locator('[data-action="save-board-card"]').click();
    await expect.poll(async () => page.locator('[data-action="save-board-card"]').isDisabled()).toBe(true);
    expect(await page.evaluate(() => (window as any).__lastPut)).toMatchObject({
      path: '/api/bots/cli_steward/steward', body: { steward: { guideText: 'Keep the saved rules', vars: { team: 'oc_team' }, boardCard: {
        layout: 'table', columns: ['task', 'threads'], collapsedStates: [], sort: 'createdAsc', showAll: false, headerTip: '<literal header>',
      } } },
    });
    await page.locator('[data-action="back-board-card"]').click();
    expect(await entry.innerText()).toContain(tr('botDefaults.boardCardLayout.table'));
    expect(await entry.innerText()).toContain(tr('botDefaults.boardCardSummaryColumns', { count: 2 }));
    expect(await entry.innerText()).toContain(tr('botDefaults.boardCardThreadJump.latest'));
    if (process.env.BOARD_CARD_SETTINGS_SCREENSHOT) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${process.env.BOARD_CARD_SETTINGS_SCREENSHOT}-main-${width}.png`, animations: 'disabled' });
    }
    await page.locator('label.toggle-row:has([data-action="toggle-steward-task-hints"]) .toggle-tx').click();
    await expect.poll(() => page.evaluate(() => (window as any).__lastPut.body.steward.taskHints)).toBe(true);
    expect(await page.evaluate(() => (window as any).__lastPut.body.steward.boardCard.headerTip)).toBe('<literal header>');
    await page.evaluate(() => (window as any).__remount());
    await page.locator('[data-action="open-board-card"]').click();
    await expect.poll(() => page.locator('[data-input="boardCard-headerTip"]').inputValue()).toBe('<literal header>');
    expect(await page.locator('[data-input="boardCardSort"]').inputValue()).toBe('createdAsc');
    expect(await page.locator('[data-board-card-collapse="active"]').isChecked()).toBe(false);
    expect(await page.locator('[data-action="toggle-board-card-all"]').isChecked()).toBe(false);
    const settings = page.locator('[data-steward-card-settings]');
    expect(await settings.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await dialog.evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= window.innerHeight;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await settings.locator('.bd-steward-mode label').evaluateAll(nodes => nodes.every(node => {
      const box = node.querySelector('input')!.getBoundingClientRect();
      const text = node.querySelector('span')!.getBoundingClientRect();
      return box.right <= text.left && Math.abs((box.top + box.bottom - text.top - text.bottom) / 2) < 2;
    }))).toBe(true);
    if (process.env.BOARD_CARD_SETTINGS_SCREENSHOT) {
      await dialog.evaluate(node => { node.scrollTop = 0; });
      await dialog.screenshot({ path: `${process.env.BOARD_CARD_SETTINGS_SCREENSHOT}-panel-${width}.png`, animations: 'disabled' });
    }
    await header.fill('x'.repeat(BOARD_CARD_TIP_MAX_LENGTH));
    await header.press('End');
    await header.press('x');
    expect((await header.inputValue()).length).toBe(BOARD_CARD_TIP_MAX_LENGTH);
    await page.locator('[data-action="reset-board-card"]').click();
    await expect.poll(() => page.locator('[data-input="boardCardLayout"]').inputValue()).toBe('compact');
    expect(await page.evaluate(() => Object.hasOwn((window as any).__lastPut.body.steward, 'boardCard'))).toBe(false);
    expect(await page.evaluate(() => (window as any).__lastPut.body.steward)).toMatchObject({
      enabled: true, taskBoardCard: true, guideText: 'Keep the saved rules', vars: { team: 'oc_team' }, taskHints: true,
    });
    expect(await page.locator('[data-action="save-board-card"]').isDisabled()).toBe(true);
    await page.keyboard.press('Escape');
    expect(await page.getByRole('dialog').count()).toBe(0);
    await page.evaluate(() => (window as any).__remount());
    await page.locator('[data-action="open-board-card"]').click();
    expect(await page.locator('[data-input="boardCardLayout"]').inputValue()).toBe('compact');
    expect(await page.locator('[data-input="boardCard-headerTip"]').inputValue()).toBe('');
  });
});
