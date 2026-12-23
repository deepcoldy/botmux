import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('workbench-layout-leave', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const origin = 'http://workbench.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, { StrictMode } from 'react';
      import { createRoot } from 'react-dom/client';
      import { AgentWorkbenchView } from './src/dashboard/web/agent-workbench-view.tsx';
      import { saveWorkbenchSeenLedger } from './src/dashboard/web/agent-workbench-storage.ts';
      const rows = ['Alpha', 'Beta'].map((title, index) => ({
        sessionId: title, title, scope: 'thread', chatId: 'oc_' + title, status: 'working',
        cliId: 'codex', lastMessageAt: 1_800_000_000_000 - index, feishuThreadLink: '/thread/' + title,
      }));
      const root = createRoot(document.querySelector('#mount'));
      if (!localStorage.getItem('botmux.agent-workbench.seen.v1')) {
        saveWorkbenchSeenLedger(localStorage, { seen: {}, unread: { Beta: Date.now() } });
      }
      function mount() {
        root.render(<StrictMode><AgentWorkbenchView sessions={rows} authenticated={false} capabilities={{canLocate:false,canControl:false,canInteract:false}}
          initialSessionId="Alpha" viewportWidth={1440} h5Context={null} online onRouteChange={()=>{}} /></StrictMode>);
      }
      document.querySelector('#leave').onclick = () => root.render(null);
      document.querySelector('#return').onclick = mount;
      mount();
      ` },
      bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await page.route(origin + '/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/module.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><button id="leave">打开设置</button><button id="return">回到工作台</button><main id="mount"></main><script type="module" src="/module.js"></script>' });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it('keeps an explicit sidebar preference when navigating away inside its debounce window', async () => {
    await page.clock.install();
    await page.goto(origin);
    const collapse = page.getByRole('button', { name: '收起会话列表' });
    await collapse.waitFor();
    await page.clock.fastForward(300);
    await collapse.click();
    await page.locator('#leave').click();
    await page.locator('#return').click();
    expect(await page.getByRole('button', { name: '展开会话列表' }).isVisible()).toBe(true);
  });

  it('flushes the last choice on pagehide and does not overwrite later storage after a clean flush', async () => {
    await page.clock.install();
    await page.goto(origin);
    const collapse = page.getByRole('button', { name: '收起会话列表' });
    await collapse.waitFor();
    await page.clock.fastForward(300);
    await collapse.click();
    const prefs = await page.evaluate(() => {
      window.dispatchEvent(new Event('pagehide'));
      const key = 'botmux.agent-workbench.rail.v1';
      const saved = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key, JSON.stringify({ ...saved, railCollapsed: false }));
      window.dispatchEvent(new Event('pagehide'));
      return [saved.railCollapsed, JSON.parse(localStorage.getItem(key)!).railCollapsed];
    });
    expect(prefs).toEqual([true, false]);
  });

  it('flushes the departing layout under its own key on a fast session switch', async () => {
    await page.clock.install();
    await page.addInitScript(() => {
      localStorage.setItem('botmux.agent-workbench.layout.v1:Beta', JSON.stringify({ focus: 'web', railWidth: 280 }));
    });
    await page.goto(origin);
    const openTerminal = page.getByRole('button', { name: '打开只读终端 — Alpha' });
    await openTerminal.focus();
    await openTerminal.click();
    const divider = page.getByRole('separator', { name: '调整列表宽度' });
    await divider.waitFor();
    await page.clock.fastForward(300);
    const width = Number(await divider.getAttribute('aria-valuenow'));
    await divider.press('ArrowRight');
    await divider.press('ArrowRight');
    await divider.press('ArrowLeft');
    await page.getByRole('option').filter({ hasText: 'Beta' }).click();
    const saved = await page.evaluate(() => {
      window.dispatchEvent(new Event('pagehide'));
      return ['Alpha', 'Beta'].map(id => JSON.parse(localStorage.getItem('botmux.agent-workbench.layout.v1:' + id)!));
    });
    expect(saved[0]).toMatchObject({ railWidth: width + 8, focus: 'terminal' });
    expect(saved[1]).toMatchObject({ railWidth: width + 8, focus: 'web' });
  });

  it('does not mark a conversation unread again after visiting it and immediately leaving', async () => {
    await page.clock.install();
    await page.goto(origin);
    const badge = page.getByRole('option').filter({ hasText: 'Beta' }).getByRole('img', { name: '有新回复' });
    await badge.waitFor();
    await page.clock.fastForward(300);
    const row = page.getByRole('option').filter({ hasText: 'Beta' });
    await row.click();
    expect(await badge.count()).toBe(0);
    await page.locator('#leave').click();
    await page.locator('#return').click();
    await row.waitFor();
    expect(await badge.count()).toBe(0);
    if (process.env.BOTMUX_WORKBENCH_LAYOUT_SCREENSHOT) {
      await page.locator('.wb-session-rail').screenshot({ path: process.env.BOTMUX_WORKBENCH_LAYOUT_SCREENSHOT });
    }
  });
});
