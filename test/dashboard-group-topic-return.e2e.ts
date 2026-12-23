import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

// 非文本断言：读取 src/dashboard/web/design-tokens.css 与 style.css 作为真实样式夹具交给 Chromium 渲染，用例不断言 CSS 文本。
it('returns keyboard focus to the same topic, clears selection and never shares its cursor with another bot', async () => {
  const compiled = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import { GroupMessageRecall } from './src/dashboard/web/group-message-recall.tsx';
      createRoot(document.querySelector('main')).render(<GroupMessageRecall chatId="oc_release" active
        bots={[{ larkAppId:'cli_a',botName:'Release' },{ larkAppId:'cli_b',botName:'Review' }]} />);` },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', loader: { '.css': 'empty' },
  });
  const browser = await chromium.launch({ executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync) });
  const reads: string[] = [];
  const writes: string[] = [];
  const row = (id: string, title: string, hasThread = false) => ({
    messageId: id, senderName: 'Release', createTime: '1796112000000', preview: title, canRecall: true, hasThread,
  });
  let expired = false;
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 540 } });
    await page.route('http://group-recall.test/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<link rel=stylesheet href=/style><main></main><script src=/app.js></script>' });
      if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: compiled.outputFiles[0].text });
      if (url.pathname === '/style') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css','style.css'].map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      if (route.request().method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 400 }); }
      reads.push(url.pathname + url.search);
      if (url.searchParams.has('threadRootId')) return route.fulfill({ json: { ok: true, messages: [row('om_reply', 'Reply from the team')] } });
      if (url.searchParams.has('pageToken')) return expired
        ? route.fulfill({ status: 400, json: { ok: false, error: 'expired_page_token' } })
        : route.fulfill({ json: { ok: true, messages: [row('om_root', 'Release checkpoint', true)] } });
      return route.fulfill({ json: { ok: true, messages: [row('om_recent', 'Latest message')], hasMore: true, pageToken: 'older+/=' } });
    });
    await page.goto('http://group-recall.test/');
    await page.locator('button').filter({ hasText: /加载更早消息|Load earlier messages/ }).click();
    const topic = page.locator('.group-recall-thread');
    await topic.click();
    await page.locator('.group-recall-list li').filter({ hasText: 'Reply from the team' }).locator('input').check();
    const back = page.getByRole('button', { name: /返回群消息|Back to group messages/ });
    await back.click();
    await topic.waitFor({ timeout: 3500 });
    await expect.poll(() => topic.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await page.locator('.group-recall-submit').isDisabled()).toBe(true);
    if (process.env.BOTMUX_GROUP_TOPIC_SCREENSHOT) await page.locator('.group-message-recall').screenshot({ path: process.env.BOTMUX_GROUP_TOPIC_SCREENSHOT });
    await topic.click();
    expired = true;
    await back.click();
    await page.getByText('expired_page_token').waitFor();
    await page.locator('.group-recall-refresh').click();
    await page.getByText('Latest message').waitFor();
    await page.locator('select').selectOption('cli_b');
    await expect.poll(() => reads.at(-1)).toBe('/api/groups/oc_release/messages/cli_b');
    await page.locator('select').selectOption('cli_a');
    await expect.poll(() => reads.at(-1)).toBe('/api/groups/oc_release/messages/cli_a');
    expect(writes).toEqual([]);
  } finally { await browser.close(); }
}, 20_000);
