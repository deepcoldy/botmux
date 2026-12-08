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
    await page.locator('[data-steward-card-settings]').waitFor();
  });
  afterEach(async () => { await page?.close(); });

  async function choose(key: string, option: string): Promise<void> {
    await page.locator(`#bd-menu-${key} [role="combobox"]`).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  }

  it.each([1080, 400])('edits, saves and reopens card settings without overflow at %ipx', async width => {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.locator('[data-input="boardCardThreadJumpMode"]').inputValue()).toBe('top');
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
    await page.evaluate(() => (window as any).__remount());
    await expect.poll(() => page.locator('[data-input="boardCard-headerTip"]').inputValue()).toBe('<literal header>');
    expect(await page.locator('[data-input="boardCardSort"]').inputValue()).toBe('createdAsc');
    expect(await page.locator('[data-board-card-collapse="active"]').isChecked()).toBe(false);
    expect(await page.locator('[data-action="toggle-board-card-all"]').isChecked()).toBe(false);
    const settings = page.locator('[data-steward-card-settings]');
    expect(await settings.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await settings.locator('.bd-steward-mode label').evaluateAll(nodes => nodes.every(node => {
      const box = node.querySelector('input')!.getBoundingClientRect();
      const text = node.querySelector('span')!.getBoundingClientRect();
      return box.right <= text.left && Math.abs((box.top + box.bottom - text.top - text.bottom) / 2) < 2;
    }))).toBe(true);
    if (process.env.BOARD_CARD_SETTINGS_SCREENSHOT) {
      await settings.screenshot({ path: `${process.env.BOARD_CARD_SETTINGS_SCREENSHOT}-${width}.png`, animations: 'disabled' });
    }
    await header.fill('x'.repeat(BOARD_CARD_TIP_MAX_LENGTH));
    await header.press('End');
    await header.press('x');
    expect((await header.inputValue()).length).toBe(BOARD_CARD_TIP_MAX_LENGTH);
  });
});
