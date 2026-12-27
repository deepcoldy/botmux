import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';

// 非文本断言：生产 CSS 供真实浏览器渲染，只验证可见性、交互与布局。
const css = readFileSync(new URL('../src/dashboard/web/style.css', import.meta.url), 'utf8');
let server: Server;
let browser: Browser;
let origin: string;
beforeAll(async () => {
  const bundle = await build({ entryPoints: ['test/fixtures/auto-worktree-notify-browser.tsx'], bundle: true, write: false,
    format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  browser = await chromium.launch({ headless: true, ...(!existsSync(chromium.executablePath()) && existsSync(chrome) ? { executablePath: chrome } : {}) });
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
});

describe('automatic worktree notices in the Dashboard', () => {
  it.each([1000, 390])('saves the notice preference and hides it while auto-worktree is off at %i px', async width => {
    const page = await browser.newPage({ viewport: { width, height: 1050 } });
    try {
      const errors: string[] = [];
      const writes: Record<string, unknown>[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/**', async route => {
        const body = route.request().postDataJSON() ?? {};
        writes.push(body);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true,
          defaultWorkingDir: body.workingDir, defaultWorkingDirAutoWorktree: body.autoWorktree,
          defaultWorkingDirAutoWorktreeNotify: body.autoWorktreeNotify }) });
      });
      await page.goto(origin);
      const row = page.locator('[data-wd-worktree-notify-row]');
      const notice = page.locator('[data-input="autoWorktreeNotify"]');
      await row.waitFor({ state: 'visible' });
      expect(await notice.isChecked()).toBe(true);
      await row.locator('.switch').click();
      expect(await notice.isChecked()).toBe(false);
      const auto = page.locator('[data-wd-worktree-row] .switch');
      await auto.click();
      expect(await row.isVisible()).toBe(false);
      await auto.click();
      expect(await row.isVisible()).toBe(true);
      expect(await notice.isChecked()).toBe(false);
      await page.locator('[data-action="save-working-dir"]').click();
      await page.waitForFunction(() => document.querySelector('[data-action="save-working-dir"]')?.hasAttribute('disabled') === false);
      expect(writes).toEqual([{ mode: 'default', workingDir: '/workspace/project', autoWorktree: true, autoWorktreeNotify: false, autoWorktreeFailClosed: false }]);
      const geometry = await row.evaluate(element => {
        const box = element.getBoundingClientRect();
        return { right: box.right, left: box.left, overflow: element.scrollWidth - element.clientWidth };
      });
      expect(geometry.left).toBeGreaterThanOrEqual(0);
      expect(geometry.right).toBeLessThanOrEqual(width);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      expect(errors).toEqual([]);
      const screenshots = process.env.BOTMUX_WORKTREE_NOTIFY_SCREENSHOT_DIR;
      if (screenshots) {
        mkdirSync(screenshots, { recursive: true });
        await page.locator('main').screenshot({ path: join(screenshots, `dashboard-notify-off-${width}.png`) });
      }
    } finally { await page.close(); }
  });
});
