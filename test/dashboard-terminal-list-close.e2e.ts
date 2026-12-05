import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Route } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const info = (id: string, createdAt: number) => ({
  id, label: id, target: { kind: 'tmux', session: id }, createdAt, cols: 80, rows: 24, clients: 1,
});
const original = [info('build', 1), info('logs', 2)];
const incoming = info('review', 3);

describe('synchronizing the host terminal tab list', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderTerminalPage } from './src/dashboard/web/terminal-page.tsx';
        import { ui } from './src/dashboard/web/ui.ts';
        ui.hostTerminal = true; ui.setLocale('zh');
        renderTerminalPage(document.querySelector('main'));
      ` }, bundle: true, write: false, platform: 'browser', format: 'iife',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  // 非文本断言：把真实 Dashboard CSS 交给 Chromium 渲染，不断言其文本
  it.each([1, 2])('keeps a closed tab retired across %i pending inventories and imports other terminals', async pendingReads => {
    const page = await browser.newPage();
    const sockets: string[] = [];
    const closes: string[] = [];
    let reads = 0;
    const held: Route[] = [];
    const labels = page.locator('.terminal-tab-label');
    try {
      await page.routeWebSocket('**/host-terminal/*/ws', socket => {
        const id = new URL(socket.url()).pathname.split('/')[2]!;
        sockets.push(id);
        socket.send(Buffer.from('Attached to ' + id + '\r\n'));
      });
      await page.route('**/*', route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main style="height:80vh"></main>' });
        if (pathname.endsWith('/close') && route.request().method() === 'POST') {
          closes.push(pathname);
          return route.fulfill({ json: { ok: true } });
        }
        if (pathname === '/api/host-terminal') {
          reads += 1;
          if (reads > 1 && reads <= pendingReads + 1) { held.push(route); return; }
          return route.fulfill({ json: { terminals: original } });
        }
        if (pathname.endsWith('/targets')) return route.fulfill({ json: {
          targets: { shell: { name: 'shell' }, tmux: { available: true, sessions: [] }, herdr: { available: false, sessions: [] } },
        } });
        return route.fulfill({ status: 404 });
      });
      await page.goto('http://terminal.test');
      for (const name of ['design-tokens.css', 'style.css']) {
        await page.addStyleTag({ content: readFileSync('src/dashboard/web/' + name, 'utf8') });
      }
      await page.addScriptTag({ content: script });
      await expect.poll(() => labels.allTextContents()).toEqual(['build', 'logs']);
      for (let i = 1; i <= pendingReads; i++) {
        await page.getByRole('button', { name: '连接', exact: true }).click();
        await expect.poll(() => held.length).toBe(i);
        await page.keyboard.press('Escape');
      }
      await page.getByRole('tab').filter({ hasText: 'build' }).locator('.terminal-tab-close').click();
      await expect.poll(() => closes).toEqual(['/api/host-terminal/build/close']);
      await expect.poll(() => labels.allTextContents()).toEqual(['logs']);
      await held[pendingReads - 1].fulfill({ json: { terminals: [...original, incoming] } });
      await page.getByRole('tab').filter({ hasText: 'review' }).waitFor();
      if (pendingReads === 1 && process.env.BOTMUX_TERMINAL_LIST_SCREENSHOT) {
        await page.locator('.terminal-page').screenshot({ path: process.env.BOTMUX_TERMINAL_LIST_SCREENSHOT });
      }
      expect(await labels.allTextContents()).toEqual(['logs', 'review']);
      expect(await page.locator('[aria-selected=true] .terminal-tab-label').innerText()).toBe('logs');
      if (pendingReads === 2) {
        const replacement = { ...info('replacement', 4), target: original[0].target, label: 'build' };
        await held[0].fulfill({ json: { terminals: [...original, incoming, replacement] } });
        await expect.poll(() => sockets.includes('replacement')).toBe(true);
        expect(await labels.allTextContents()).toEqual(['logs', 'review', 'build']);
        expect(await page.locator('[aria-selected=true] .terminal-tab-label').innerText()).toBe('logs');
      }
      expect(sockets.filter(id => id === 'build')).toHaveLength(1);
    } finally { await page.close(); }
  });
});
