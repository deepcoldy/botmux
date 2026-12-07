import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 非文本断言：用与 app.tsx 一致的 <main id="root"> 挂载真实 SchedulesPage，
// 在宽屏三行 grid（main:has(.schedules-page) .schedules-page）下复现
// 「插入批量栏后 grid 行轨错位、批量按钮被列表覆盖」的布局回归。
const ROW_COUNT = 12;

const FIXTURE = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SchedulesPage } from './src/dashboard/web/schedules-page.tsx';
import { store } from './src/dashboard/web/store.ts';

(window as any).__batchCalls = [];
window.fetch = async (input: any, init?: any) => {
  const url = String(input);
  if (url === '/api/bots') {
    return new Response(JSON.stringify({ bots: [
      { larkAppId: 'cli_bot_a', botName: 'Bot A' },
      { larkAppId: 'cli_bot_b', botName: 'Bot B' },
    ] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (/\\/api\\/schedules\\/[^/]+\\/(pause|resume)$/.test(url) || (init?.method === 'DELETE' && url.startsWith('/api/schedules/'))) {
    (window as any).__batchCalls.push({ url, method: init?.method ?? 'POST' });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
};

const rows = Array.from({ length: ${ROW_COUNT} }, (_, i) => {
  const n = i + 1;
  const next = new Date(Date.UTC(2026, 11, 20, 1, i * 5)).toISOString();
  return {
    id: 'batch-' + n,
    name: 'Batch Task ' + n,
    prompt: 'prompt ' + n,
    schedule: '0 9 * * *',
    parsed: { kind: 'cron', display: '0 9 * * *' },
    enabled: true,
    lastStatus: 'ok',
    larkAppId: 'cli_bot_a',
    chatIds: ['oc_shared'],
    nextRunAt: next,
  };
});
store.replaceSnapshot([], rows, 'Asia/Shanghai');
createRoot(document.getElementById('root')!).render(<SchedulesPage />);
`;

describe('schedule batch bar layout under the wide-screen grid', () => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: FIXTURE },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0]!.text;
    const systemChromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || systemChromium,
      args: ['--no-sandbox'],
    });
  }, 360_000);

  afterAll(async () => { await browser?.close(); });

  it('keeps batch action buttons hit-testable and clickable with many rows selected', async () => {
    const page: Page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      await page.setContent('<main id="root"></main>');
      await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
      await page.addStyleTag({ content: readFileSync('src/dashboard/web/design-tokens.css', 'utf8') });
      await page.addScriptTag({ content: script });

      await page.locator('.schedule-list-row').first().waitFor();
      expect(await page.locator('.schedule-list-row').count()).toBe(ROW_COUNT);

      await page.locator('.schedule-row-select input').nth(0).check();
      await page.locator('.schedule-row-select input').nth(1).check();
      await page.locator('.schedules-batch-bar').waitFor();

      const barBox = await page.locator('.schedules-batch-bar').boundingBox();
      expect(barBox).not.toBeNull();
      expect(barBox!.height).toBeGreaterThan(30);

      // Hit-test the pause button center exactly like a real pointer.
      const hit = await page.locator('[data-batch-op="pause"]').evaluate(btn => {
        const r = btn.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          hitTag: el?.tagName ?? null,
          hitClass: typeof el?.className === 'string' ? el.className : '',
          inside: Boolean(el && (el === btn || btn.contains(el))),
        };
      });
      expect(hit.inside, `pause button center hit ${hit.hitTag}.${hit.hitClass}`).toBe(true);

      // Real Playwright click performs actionability + hit testing.
      await page.locator('[data-batch-op="pause"]').click({ timeout: 8000 });

      await expect.poll(async () => page.evaluate(() => (window as any).__batchCalls.length), {
        timeout: 10_000,
      }).toBe(2);
      const calls = await page.evaluate(() => (window as any).__batchCalls as Array<{ url: string }>);
      const urls = calls.map(c => c.url).sort();
      expect(urls).toEqual([
        '/api/schedules/batch-1/pause',
        '/api/schedules/batch-2/pause',
      ]);
    } finally {
      await page.close();
    }
  }, 120_000);
});
