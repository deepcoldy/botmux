import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { HostTerminalTarget, HostTerminalTargets } from '../src/dashboard/host-terminal-protocol.js';

const targets: HostTerminalTargets = {
  shell: { name: 'sh', path: '/bin/sh' },
  tmux: { available: true, sessions: [{ name: 'bmx-build', title: 'Build monitor', windows: 1, attached: 0, activity: 0, managed: true }] },
  herdr: { available: true, sessions: [{ name: 'default', running: true, isDefault: true }] },
};
const herdrTarget: HostTerminalTarget = { kind: 'herdr', session: 'default' };
let browser: Browser;
let page: Page;
let script: string;
let opens: HostTerminalTarget[];
const dialog = () => page.getByRole('dialog', { name: '连接' });
const search = () => dialog().getByRole('textbox');
const shell = () => dialog().getByRole('button', { name: /登录 shell/ });
const herdr = () => dialog().getByRole('button', { name: /default/ });
const expand = () => dialog().getByRole('button', { name: /展开/ });

beforeAll(async () => {
  const compiled = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { renderTerminalPage } from './src/dashboard/web/terminal-page.tsx';
    import { ui } from './src/dashboard/web/ui.ts';
    ui.hostTerminal = true; ui.setLocale('zh');
    renderTerminalPage(document.querySelector('main'));
  ` }, bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"production"' } });
  script = compiled.outputFiles[0].text;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ executablePath });
});

afterAll(async () => { await browser?.close(); });
afterEach(async () => { await page?.close(); });

beforeEach(async () => {
  opens = [];
  page = await browser.newPage();
  await page.route('**/*', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    if (pathname === '/api/host-terminal/targets') return route.fulfill({ json: { targets } });
    if (pathname === '/api/host-terminal') {
      if (request.method() === 'GET') return route.fulfill({ json: { terminals: [] } });
      if (request.method() === 'POST') opens.push(request.postDataJSON().target);
    }
    // 只记录打开请求；不建立 WebSocket，也不连接真实终端。
    return route.fulfill({ status: 404 });
  });
  await page.goto('http://terminal.test/');
  await page.addScriptTag({ content: script });
  await page.getByRole('button', { name: '连接', exact: true }).first().click();
  await herdr().waitFor();
});

it('expands managed targets with Enter without opening a terminal', async () => {
  const managed = dialog().getByRole('button', { name: /Build monitor/ });
  expect(await managed.count()).toBe(0);
  expect(await search().evaluate(node => document.activeElement === node)).toBe(true);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  expect(await expand().evaluate(node => document.activeElement === node)).toBe(true);
  await page.keyboard.press('Enter');
  expect(await managed.isVisible()).toBe(true);
  expect(opens).toEqual([]);
  await page.keyboard.press('Space');
  expect(await managed.count()).toBe(0);
  expect(await dialog().isVisible()).toBe(true);
  expect(opens).toEqual([]);
});

async function pressEnterToOpen(): Promise<void> {
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/host-terminal') && response.request().method() === 'POST'),
    page.keyboard.press('Enter'),
  ]);
  expect(opens).toEqual([herdrTarget]);
  expect(await dialog().count()).toBe(0);
}

it('opens the focused row rather than the search cursor with Enter', async () => {
  await shell().focus();
  await page.keyboard.press('Tab');
  expect(await herdr().evaluate(node => document.activeElement === node)).toBe(true);
  await pressEnterToOpen();
});

it('opens the search cursor after ArrowDown and Enter on the search box', async () => {
  expect(await search().evaluate(node => document.activeElement === node)).toBe(true);
  await page.keyboard.press('ArrowDown');
  await pressEnterToOpen();
});

it('closes with Escape from a focused picker button without opening a terminal', async () => {
  await expand().focus();
  await page.keyboard.press('Escape');
  expect(await dialog().count()).toBe(0);
  expect(opens).toEqual([]);
});
