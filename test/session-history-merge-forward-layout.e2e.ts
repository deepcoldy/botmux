import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { beforeAll, describe, expect, it } from 'vitest';

const longTitle = 'https://example.com/abcdefghijklm';
let entryJs = '';
let css = '';

beforeAll(async () => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { FeishuHistoryView } from './src/dashboard/web/session-history/FeishuHistoryView.tsx';
        const forward = (messageId, title) => ({ messageId, msgType: 'merge_forward', parts: [{ type: 'merge_forward', messageId, title }] });
        createRoot(document.getElementById('root')).render(React.createElement(FeishuHistoryView, {
          sessionId: 'probe', messages: [forward('outer', ${JSON.stringify(longTitle)})],
        }));
      `,
    },
    bundle: true,
    write: false,
    loader: { '.css': 'empty' },
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
  });
  entryJs = result.outputFiles[0]!.text;
  css = [
    'src/dashboard/web/design-tokens.css',
    'src/dashboard/web/style.css',
    'src/dashboard/web/session-history/session-history.css',
  ].map(path => readFileSync(path, 'utf8')).join('\n');
});

async function openHistoryPage(options: {
  mediaMode: 'delayed' | 'warm-cache';
  viewport: { width: number; height: number };
  run: (page: Page, imageRequests: Map<string, number>) => Promise<void>;
}): Promise<void> {
  const imageRequests = new Map<string, number>();
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (url.pathname === '/entry.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(entryJs);
        return;
      }
      if (url.pathname === '/style.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end(css);
        return;
      }
      if (url.pathname === '/api/sessions/probe/history/outer/merge-forward') {
        const images = Array.from({ length: 18 }, (_, index) => ({
          messageId: `image-${index}`,
          msgType: 'image',
          senderName: `sender-${index}`,
          parts: [{ type: 'image', imageKey: `key-${index}` }],
        }));
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, messages: [
          ...images.slice(0, 5),
          { messageId: 'inner', msgType: 'merge_forward', parts: [{ type: 'merge_forward', messageId: 'inner', title: longTitle }] },
          ...images.slice(5),
        ] }));
        return;
      }
      if (url.pathname === '/api/sessions/probe/history/inner/merge-forward') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, messages: [{ messageId: 'leaf', content: 'INNER_CONTENT' }] }));
        return;
      }
      if (url.pathname.startsWith('/api/sessions/probe/media/')) {
        const count = (imageRequests.get(url.href) ?? 0) + 1;
        imageRequests.set(url.href, count);
        if (options.mediaMode === 'delayed' && count > 1) await delay(250);
        res.writeHead(200, {
          'content-type': 'image/svg+xml',
          'cache-control': options.mediaMode === 'warm-cache' ? 'private, max-age=300' : 'no-store',
        });
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#789"/></svg>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>');
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback server did not expose a port');
  let browser: Browser | undefined;
  try {
    const systemChromium = '/usr/bin/chromium';
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
        ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE }
        : existsSync(systemChromium) ? { executablePath: systemChromium } : {}),
    });
    const page = await browser.newPage({ viewport: options.viewport });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(`http://127.0.0.1:${address.port}`);
    await options.run(page, imageRequests);
    expect(errors).toEqual([]);
  } finally {
    if (browser) await browser.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
}

async function openOuterAndInner(page: Page): Promise<void> {
  await page.locator('.fh-merge-forward-card').click();
  await page.locator('.fh-forward-item').first().waitFor();
  await page.locator('.fh-drawer-backdrop .fh-merge-forward-card').click();
  await page.getByText('INNER_CONTENT').waitFor();
}

async function readPosition(page: Page): Promise<{ scrollTop: number; anchorIndex: number; anchorOffset: number; loaded: number }> {
  return page.evaluate(() => {
    const body = document.querySelector<HTMLDivElement>('.fh-drawer-body')!;
    const bodyRect = body.getBoundingClientRect();
    const items = [...body.querySelectorAll<HTMLElement>('.fh-forward-item')];
    const anchorIndex = items.findIndex(item => item.getBoundingClientRect().bottom > bodyRect.top + 1);
    const anchor = items[anchorIndex];
    return {
      scrollTop: body.scrollTop,
      anchorIndex,
      anchorOffset: anchor ? anchor.getBoundingClientRect().top - bodyRect.top : 0,
      loaded: [...body.querySelectorAll<HTMLImageElement>('img')].filter(image => image.complete && image.naturalWidth > 0).length,
    };
  });
}

// 非文本断言：把真实生产 React 组件和 CSS 交给 Chromium，检查媒体布局、滚动位置与窄屏控件边界。
describe('merge-forward drawer browser layout', () => {
  it.each(['delayed', 'warm-cache'] as const)('restores the original reading position with %s images', async mediaMode => {
    await openHistoryPage({ mediaMode, viewport: { width: 900, height: 650 }, run: async (page, imageRequests) => {
      await page.locator('.fh-merge-forward-card').click();
      await page.locator('.fh-forward-item').first().waitFor();
      for (let step = 0; step < 50; step++) {
        const atEnd = await page.evaluate(() => {
          const body = document.querySelector<HTMLDivElement>('.fh-drawer-body')!;
          body.scrollTop += 180;
          return body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
        });
        await page.waitForTimeout(40);
        if (atEnd) break;
      }
      await page.waitForFunction(() => {
        const images = [...document.querySelectorAll<HTMLImageElement>('.fh-forward-item img')];
        return images.length === 18 && images.every(image => image.complete && image.naturalWidth > 0);
      });
      await page.evaluate(() => { document.querySelector<HTMLDivElement>('.fh-drawer-body')!.scrollTop = 631; });
      await page.waitForTimeout(300);
      const before = await readPosition(page);
      expect(before.scrollTop).toBe(631);

      await page.locator('.fh-drawer-backdrop .fh-merge-forward-card').click();
      await page.getByText('INNER_CONTENT').waitFor();
      await page.locator('.fh-drawer-back').click();
      await page.locator('.fh-forward-item').first().waitFor();
      await expect.poll(() => readPosition(page), { timeout: 5000 }).toMatchObject({ loaded: 18, scrollTop: 631 });
      await page.waitForTimeout(300);
      const after = await readPosition(page);
      expect(after.scrollTop).toBe(631);
      expect(after.anchorIndex).toBe(before.anchorIndex);
      expect(after.anchorOffset).toBeCloseTo(before.anchorOffset, 0);
      if (mediaMode === 'warm-cache') {
        expect([...imageRequests.values()].every(count => count === 1)).toBe(true);
      } else {
        expect([...imageRequests.values()].some(count => count > 1)).toBe(true);
      }
    } });
  });

  it('keeps the close control inside a 320px nested drawer with a long title', async () => {
    await openHistoryPage({ mediaMode: 'warm-cache', viewport: { width: 320, height: 650 }, run: async page => {
      await openOuterAndInner(page);
      const metrics = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('.fh-drawer-panel')!.getBoundingClientRect();
        const close = document.querySelector<HTMLElement>('.fh-drawer-close')!.getBoundingClientRect();
        const title = document.querySelector<HTMLElement>('.fh-drawer-title')!;
        const head = document.querySelector<HTMLElement>('.fh-drawer-head')!;
        return {
          panelLeft: panel.left,
          panelRight: panel.right,
          closeLeft: close.left,
          closeRight: close.right,
          titleClientWidth: title.clientWidth,
          titleScrollWidth: title.scrollWidth,
          headClientWidth: head.clientWidth,
          headScrollWidth: head.scrollWidth,
        };
      });
      expect(metrics.closeLeft).toBeGreaterThanOrEqual(metrics.panelLeft);
      expect(metrics.closeRight).toBeLessThanOrEqual(metrics.panelRight);
      expect(metrics.headScrollWidth).toBeLessThanOrEqual(metrics.headClientWidth + 1);
      expect(metrics.titleScrollWidth).toBeGreaterThan(metrics.titleClientWidth);
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT) await page.screenshot({ path: process.env.BOTMUX_SCREENSHOT_OUTPUT });
    } });
  });
});
