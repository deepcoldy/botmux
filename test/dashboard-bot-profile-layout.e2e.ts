import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {build} from 'esbuild';
import {createServer, type Server} from 'node:http';
import {readFileSync} from 'node:fs';
import {chromium, type Browser, type Page} from 'playwright';

// 非文本断言：生产 CSS 与真实 BotProfileLayout 作为浏览器夹具，只断言无导航形态的
// 结构与计算样式（空 chrome 残条、概览卡片底边/圆角），不断言源码文本。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({entryPoints: ['test/fixtures/bot-profile-layout-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: {'.css': 'empty'}, logLevel: 'silent'});
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  browser = await chromium.launch({headless: true});
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openCase(id: string): Promise<Page> {
  const page = await browser.newPage({viewport: {width: 1280, height: 720}});
  await page.goto(origin);
  await page.locator(id).waitFor();
  return page;
}

describe('BotProfileLayout navigation split', () => {
  it('does not render an empty sticky chrome when tabs are absent and keeps the overview a complete card', async () => {
    const page = await openCase('#case-no-nav');
    try {
      expect(await page.locator('#case-no-nav .bd-profile-chrome').count()).toBe(0);
      const box = await page.locator('#case-no-nav .bd-profile-overview').evaluate(element => {
        const style = getComputedStyle(element);
        return {
          borderBottomWidth: style.borderBottomWidth,
          radiusBottomLeft: parseFloat(style.borderBottomLeftRadius),
          radiusBottomRight: parseFloat(style.borderBottomRightRadius),
        };
      });
      expect(box.borderBottomWidth).toBe('1px');
      expect(box.radiusBottomLeft).toBeGreaterThanOrEqual(12);
      expect(box.radiusBottomRight).toBeGreaterThanOrEqual(12);
    } finally {
      await page.close();
    }
  });

  it('keeps the sticky chrome for the tabs-present shape (positive control)', async () => {
    const page = await openCase('#case-with-nav');
    try {
      expect(await page.locator('#case-with-nav .bd-profile-chrome').count()).toBe(1);
      expect(await page.locator('#case-with-nav .bd-tabs').count()).toBe(1);
    } finally {
      await page.close();
    }
  });
});
