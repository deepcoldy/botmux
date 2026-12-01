import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Route, type WebSocketRoute } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const origin = 'http://terminal.test';
const info = (id: string, label: string, createdAt: number) => ({
  id, label, target: { kind: 'tmux', session: label }, createdAt, cols: 80, rows: 24, clients: 1,
});
const original = [info('old', 'build', 1), info('logs', 'logs', 2), info('review', 'review', 3)];
const reopened = info('new', 'build', 4);

describe('reopening a host terminal tab', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderTerminalPage } from './src/dashboard/web/terminal-page.tsx';
        import { ui } from './src/dashboard/web/ui.ts';
        ui.hostTerminal = true; ui.setLocale('zh');
        renderTerminalPage(document.querySelector('main'));
      ` }, bundle: true, write: false, format: 'iife', platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  // 非文本断言：把真实 Dashboard CSS 交给 Chromium 渲染，不断言其文本
  it.each(['success', 'failure', 'already discovered', 'selected twin', 'existing target'] as const)(
    'preserves the reopened slot and the user’s newer selection after a slow %s',
    async outcome => {
      const page = await browser.newPage();
      const sockets = new Map<string, WebSocketRoute>();
      const writes: string[] = [];
      let create: Route | undefined;
      await page.routeWebSocket('**/host-terminal/*/ws', socket => {
        const id = new URL(socket.url()).pathname.split('/')[2]!;
        sockets.set(id, socket);
        socket.send(Buffer.from('Connected to ' + id + '\r\n$ '));
      });
      try {
        await page.route('**/*', route => {
          const request = route.request();
          const { pathname } = new URL(request.url());
          if (request.method() === 'POST') {
            writes.push(pathname);
            if (pathname === '/api/host-terminal') { create = route; return; }
          }
          if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<main style="height:80vh"></main>' });
          if (pathname === '/api/host-terminal') return route.fulfill({ json: {
            terminals: create ? [...original.slice(1), reopened] :
              outcome === 'existing target' ? [...original, reopened] : original,
          } });
          if (pathname === '/api/host-terminal/targets') return route.fulfill({ json: {
            targets: { shell: { name: 'shell' }, tmux: { available: true, sessions: [] }, herdr: { available: false, sessions: [] } },
          } });
          return route.fulfill({ status: 404 });
        });
        await page.goto(origin);
        for (const name of ['design-tokens.css', 'style.css']) {
          await page.addStyleTag({ content: readFileSync('src/dashboard/web/' + name, 'utf8') });
        }
        await page.addScriptTag({ content: script });
        await expect.poll(() => sockets.has('old')).toBe(true);
        sockets.get('old')!.send(JSON.stringify({ t: 'exit', code: 0 }));
        await page.locator('.terminal-exit-overlay .page-primary-action').click();
        if (outcome === 'existing target') {
          await expect.poll(() => page.locator('.terminal-tab-label').allTextContents()).toEqual(['logs', 'review', 'build']);
          expect(await page.locator('.terminal-tab.is-active .terminal-tab-label').innerText()).toBe('build');
          expect(writes).toEqual([]);
          return;
        }
        await expect.poll(() => !!create).toBe(true);
        const tabs = page.getByRole('tab');
        await tabs.filter({ hasText: 'review' }).click();
        if (outcome === 'already discovered' || outcome === 'selected twin') {
          await page.getByRole('button', { name: '连接', exact: true }).click();
          await expect.poll(() => sockets.has('new')).toBe(true);
          await page.keyboard.press('Escape');
          if (outcome === 'selected twin') await tabs.filter({ hasText: 'build' }).last().click();
        }
        await create!.fulfill(outcome === 'failure'
          ? { status: 503, json: { error: 'temporarily_unavailable' } }
          : { json: { terminal: reopened } });
        await expect.poll(() => page.locator('.terminal-tab.is-starting').count()).toBe(0);
        expect(await page.locator('.terminal-tab-label').allTextContents()).toEqual(['build', 'logs', 'review']);
        expect(await page.locator('.terminal-tab.is-active .terminal-tab-label').innerText()).toBe(outcome === 'selected twin' ? 'build' : 'review');
        expect(writes).toEqual(['/api/host-terminal']);
        if (outcome === 'failure') {
          await tabs.filter({ hasText: 'build' }).click();
          await page.locator('.terminal-exit-overlay .page-primary-action').waitFor();
        } else if (outcome === 'success' && process.env.BOTMUX_TERMINAL_REOPEN_SCREENSHOT) {
          await page.locator('.terminal-page').screenshot({ path: process.env.BOTMUX_TERMINAL_REOPEN_SCREENSHOT });
        }
      } finally { await page.close(); }
    },
  );
});
