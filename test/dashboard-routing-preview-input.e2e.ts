import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 非文本断言：读取真实 design-tokens.css / style.css 仅作为浏览器样式夹具交给页面渲染，
// 测试不断言 CSS 文本；断言的是试算结果与错误是否按提交时的表单条件和已加载路由配置关联。
describe('dashboard-routing-preview-input', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  const origin = 'http://dashboard.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { TaskRoutingPage } from './src/dashboard/web/task-routing-page.tsx';
      createRoot(document.getElementById('root')).render(<TaskRoutingPage
        initialStatus={{ ok: true, enabled: true, matcherMode: 'rule', eligible: [], excluded: [], matcherTimeoutMs: 5000 }}
        initialHistory={{ ok: true, records: [] }} />);
      ` },
      bundle: true, write: false, loader: { '.css': 'empty' }, platform: 'browser', format: 'esm', target: 'es2022',
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1100, height: 750 } });
    await page.route(origin + '/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(file => readFileSync('src/dashboard/web/' + file, 'utf8')).join('\n') });
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><main id="root"></main><script type="module" src="/entry.js"></script>' });

      return route.fulfill({ json: { ok: true } });
    });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  it.each([false, true])('associates the preview with the submitted task after an edit (pending %s)', async pending => {
    let release!: () => void;
    const tasks: string[] = [];
    await page.route('**/api/task-routing/recommend', async route => {
      const task = route.request().postDataJSON().task;
      tasks.push(task);
      if (pending && tasks.length === 1) await new Promise<void>(resolve => { release = resolve; });
      return route.fulfill({ json: { ok: true, constraints: {}, decision: {
        selectedAppId: 'cli_review', selectedName: 'Review bot', confidence: 'high', matcherKind: 'rule',
        fallbackOrder: [], candidates: [], excluded: [], reason: 'Recommendation for ' + task,
      } } });
    });
    await page.goto(origin);
    const input = page.locator('[data-input="dry-run-task"]');
    const submit = page.locator('[data-action="dry-run-submit"]');
    await input.fill('First request');
    await submit.click();
    await expect.poll(() => tasks.length).toBe(1);
    const result = page.locator('[data-dry-run-result]');
    if (!pending) await result.waitFor();
    await input.fill('Second request');
    await input.fill('First request');
    await input.fill('Second request');
    if (pending) {
      const done = page.waitForResponse(r => r.url().endsWith('/recommend'));
      release();
      await done;
      await expect.poll(() => submit.isEnabled()).toBe(true);
    }
    expect(await result.count()).toBe(0);
    await submit.click();
    await page.getByText('Recommendation for Second request').waitFor();
    expect(tasks).toEqual(['First request', 'Second request']);
    await page.locator('[data-dry-run-section] input[type="checkbox"]').check();
    expect(await result.count()).toBe(0);
    await page.locator('[data-dry-run-section] input[type="checkbox"]').uncheck();
    await result.waitFor();
    await page.route('**/api/task-routing/status', route => route.fulfill({ json: {
      ok: true, enabled: true, matcherMode: 'rule', eligible: [], excluded: [], matcherTimeoutMs: 5000, policy: 'Use the second reviewer',
    } }));
    await page.route('**/api/task-routing/history?**', route => route.fulfill({ json: { records: [] } }));
    if (!pending && process.env.BOTMUX_ROUTING_PREVIEW_SCREENSHOT) await page.locator('[data-dry-run-section]').screenshot({ path: process.env.BOTMUX_ROUTING_PREVIEW_SCREENSHOT });
    await page.getByRole('button', { name: /刷新|refresh/i }).first().click();
    await expect.poll(() => result.count()).toBe(0);
    expect(tasks).toHaveLength(2);
  });
});
