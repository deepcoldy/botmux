import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 非文本断言：真实生产 src/dashboard/web/style.css 只作为 Chromium 样式夹具注入，
// 用例断言的是三个选择框的几何等宽、计算颜色/高度与 chevron 可见性，不断言 CSS 文本。
describe('steward picker presentation', () => {
  let browser: Browser;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx', contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { StewardSection } from './src/dashboard/web/bot-defaults-page.tsx';
          const config = { enabled: true, taskBoardCard: true, dispatchChatId: 'oc_team', workerBot: 'cli_worker' };
          const bot = { larkAppId: 'cli_steward', botName: '管家', steward: config };
          const bots = [bot, { larkAppId: 'cli_worker', botName: 'Codex Air' }];
          window.fetch = async (url) => {
            const path = String(url);
            const payload = path.includes('/api/groups')
              ? { bots: [], chats: [{ chatId: 'oc_team', name: '开发群', memberBots: [{ larkAppId: 'cli_steward', inChat: true }] }] }
              : path.endsWith('/boards')
                ? { ok: true, boards: [{ larkAppId: 'cli_steward', online: true, steward: { enabled: true, ready: true, chatId: 'oc_owner' } }] }
                : { ok: true, preset: '预置规则', effective: '生效规则' };
            return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
          };
          createRoot(document.getElementById('root')).render(
            <div className="bot-defaults-page"><div className="bd-body">
              <StewardSection bot={bot} bots={bots} active={true} patchBot={() => {}} />
            </div></div>
          );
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
    await page.setContent('<html lang="zh"><body><main id="root" style="padding:24px"></main></body></html>');
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    await page.locator('.bd-steward-worker select').waitFor();
    await expect.poll(async () => page.locator('.bd-steward-chat .connector-group-picker-trigger').textContent()).toContain('oc_owner');
  });
  afterEach(async () => { await page?.close(); });

  it.each([1080, 400])('aligns the three pickers and uses a visible worker chevron at %ipx', async width => {
    await page.setViewportSize({ width, height: 1000 });
    const controls = page.locator('.bd-steward-chat .connector-group-picker-trigger, .bd-steward-dispatch .connector-group-picker-trigger, .bd-steward-worker .connector-group-picker-trigger');
    expect(await controls.count()).toBe(3);
    const boxes = await controls.evaluateAll(nodes => nodes.map(node => {
      const css = getComputedStyle(node);
      return { width: node.getBoundingClientRect().width, color: css.color, height: node.getBoundingClientRect().height };
    }));
    expect(Math.max(...boxes.map(box => box.width)) - Math.min(...boxes.map(box => box.width))).toBeLessThan(1);
    expect(boxes[2]!.color).toBe(boxes[0]!.color);
    expect(boxes[2]!.height).toBe(boxes[0]!.height);
    const worker = page.locator('.bd-steward-worker select');
    expect(await worker.isDisabled()).toBe(false);
    expect(await worker.inputValue()).toBe('cli_worker');
    const arrow = page.locator('.bd-steward-worker .connector-group-picker-chevron');
    expect(await arrow.isVisible()).toBe(true);
    expect(await arrow.evaluate(node => getComputedStyle(node).pointerEvents)).toBe('none');
    if (width === 1080 && process.env.STEWARD_PICKER_SCREENSHOT) {
      await page.screenshot({ path: process.env.STEWARD_PICKER_SCREENSHOT, animations: 'disabled' });
    }
    await worker.selectOption('');
    expect(await worker.inputValue()).toBe('');
    expect(await worker.evaluate(node => getComputedStyle(node).color)).toBe(boxes[0]!.color);
  });
});
