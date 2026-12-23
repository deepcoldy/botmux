import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('workbench-row-keys', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const origin = 'http://workbench.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { WorkbenchSessionList } from './src/dashboard/web/agent-workbench-session-list.tsx';
      const rows = ['Alpha', 'Beta'].map((title, index) => ({
        sessionId: title, title, scope: 'thread', chatId: 'oc_' + title, status: 'working',
        cliId: 'codex', lastMessageAt: 1_800_000_000_000 - index, feishuThreadLink: '/thread/' + title,
      }));
      function Screen() {
        const [selected, setSelected] = useState('Alpha');
        const [last, setLast] = useState('');
        return <><WorkbenchSessionList sessions={rows} online selectedSessionId={selected} chatFollowNavigates
          onSelect={id => { setSelected(id); setLast('select ' + id); }}
          onOpenTerminal={id => setLast('terminal ' + id)} onLocate={async id => setLast('locate ' + id)} />
          <output>{last}</output></>;
      }
      createRoot(document.querySelector('#mount')).render(<Screen />);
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
      // 非文本断言：CSS 仅作为浏览器夹具加载，不断言其文本。
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><style>#mount .wb-session-rail{width:min(480px,100vw);height:540px}</style><main id="mount"></main><script type="module" src="/module.js"></script>' });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it('lets a focused action on an unselected row receive a trusted Enter', async () => {
    await page.goto(origin);
    const terminal = page.getByRole('button', { name: '打开只读终端 — Beta' });
    await page.getByRole('link', { name: '跳转到原话题 — Beta' }).focus();
    await page.keyboard.press('Tab');
    expect(await terminal.evaluate(button => document.activeElement === button)).toBe(true);
    await page.keyboard.press('Enter');
    expect(await page.locator('output').textContent()).toBe('terminal Beta');
    await page.getByRole('button', { name: '在话题里 @ 我定位 — Beta' }).focus();
    await page.keyboard.press('Enter');
    expect(await page.locator('output').textContent()).toBe('locate Beta');
  });

  it('keeps the native Space action and list navigation available at a narrow viewport', async () => {
    await page.setViewportSize({ width: 390, height: 740 });
    await page.goto(origin);
    const terminal = page.getByRole('button', { name: '打开只读终端 — Beta' });
    await terminal.focus();
    await page.keyboard.press('Space');
    expect(await page.locator('output').textContent()).toBe('terminal Beta');
    const list = page.getByRole('listbox');
    await list.focus();
    await page.keyboard.press('ArrowDown');
    expect(await page.locator('output').textContent()).toBe('select Beta');
  });

  it('keeps Space on a group header native without selecting a session', async () => {
    await page.goto(origin);
    const group = page.locator('.wb-session-group-toggle').first();
    await group.focus();
    await page.keyboard.press('Space');
    expect(await group.getAttribute('aria-expanded')).toBe('false');
    expect(await page.locator('output').textContent()).toBe('');
    await page.keyboard.press('Enter');
    expect(await group.getAttribute('aria-expanded')).toBe('true');
    expect(await page.locator('output').textContent()).toBe('');
  });

  it('uses native activation for the selected chat link and the original thread link', async () => {
    await page.goto(origin);
    await page.evaluate(() => {
      document.addEventListener('click', event => {
        const anchor = (event.target as Element).closest('a');
        if (!anchor) return;
        event.preventDefault();
        document.body.dataset.clicked = anchor.getAttribute('href') + ' ' + event.isTrusted;
      }, true);
    });
    const list = page.getByRole('listbox');
    await list.focus();
    await page.keyboard.press('Enter');
    const chat = page.getByRole('link', { name: '选中并打开飞书聊天 — Alpha' });
    expect(await chat.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    expect(await page.locator('body').getAttribute('data-clicked')).toContain('oc_Alpha true');
    const thread = page.getByRole('link', { name: '跳转到原话题 — Beta' });
    await thread.focus();
    await page.keyboard.press('Enter');
    expect(await page.locator('body').getAttribute('data-clicked')).toBe('/thread/Beta true');
    if (process.env.BOTMUX_WORKBENCH_KEYS_SCREENSHOT) {
      await page.locator('.wb-session-rail').screenshot({ path: process.env.BOTMUX_WORKBENCH_KEYS_SCREENSHOT });
    }
  });
});
