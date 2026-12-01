import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildStructuredHistoryMessage } from '../src/dashboard/session-history-structured.js';

describe('Feishu history image recovery in Chromium', () => {
  let browser: Browser;
  let script: string;
  const types = ['image', 'post'] as const;
  const messages = types.map(msgType => buildStructuredHistoryMessage({
    message_id: 'om_' + msgType, msg_type: msgType, sender: { sender_type: 'user', id: 'ou_demo', name: '测试成员' },
    body: { content: JSON.stringify(msgType === 'image' ? { image_key: 'img_demo' } : {
      title: '上线检查截图', content: [[{ tag: 'img', image_key: 'img_inline' }]],
    }) },
  }));
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { FeishuHistoryView } from './src/dashboard/web/session-history/FeishuHistoryView.tsx';
        const root = createRoot(document.querySelector('main'));
        window.showSession = id => root.render(<FeishuHistoryView sessionId={id} messages={${JSON.stringify(messages)}} />);
        window.showSession('s-one');
      ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });

  it('retries only the chosen image, opens its preview and clears old errors on session switch', async () => {
    const page = await browser.newPage({ viewport: { width: 680, height: 420 } });
    const paths: string[] = [];
    try {
      await page.route('http://history.test/', route => route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><main></main></html>' }));
      await page.route('**/media/**', route => {
        const path = new URL(route.request().url()).pathname;
        paths.push(path);
        return path.includes('/s-one/') && paths.filter(item => item === path).length <= (path.includes('/om_image/') ? 2 : 1)
          ? route.fulfill({ status: 502, body: 'temporarily unavailable' })
          : route.fulfill({ contentType: 'image/gif', body: gif });
      });
      await page.goto('http://history.test/');
      // 非文本断言：生产样式表提供消息和图片的真实布局，验证实际资源请求与可点击的预览。
      for (const file of ['design-tokens.css', 'style.css', 'session-history/session-history.css']) {
        await page.addStyleTag({ content: readFileSync('src/dashboard/web/' + file, 'utf8') });
      }
      await page.addScriptTag({ content: script });
      const retry = page.getByRole('button', { name: /重试/ });
      await expect.poll(() => retry.count(), { timeout: 2400 }).toBe(2);
      const screenshot = process.env.BOTMUX_HISTORY_IMAGE_SCREENSHOT;
      if (screenshot) {
        mkdirSync(dirname(screenshot), { recursive: true });
        await page.locator('.fh-view').screenshot({ path: screenshot });
      }
      await retry.first().click();
      await expect.poll(() => paths.filter(path => path.includes('/om_image/')).length).toBe(2);
      await retry.first().waitFor();
      // A persistent upstream failure waits for another explicit click.
      await page.waitForTimeout(250);
      expect(paths.filter(path => path.includes('/om_image/'))).toHaveLength(2);
      expect(paths.filter(path => path.includes('/om_post/'))).toHaveLength(1);
      await retry.first().click();
      const preview = page.locator('button.fh-image-thumb');
      await preview.click();
      const lightbox = page.locator('.fh-lightbox');
      await lightbox.waitFor();
      expect(await lightbox.locator('a[download]').getAttribute('href')).toContain('/s-one/media/om_image/img_demo?');
      expect(paths.filter(path => path.includes('/om_post/'))).toHaveLength(1);
      await page.keyboard.press('Escape');
      await page.evaluate(() => (window as unknown as { showSession: (id: string) => void }).showSession('s-two'));
      await expect.poll(() => preview.count()).toBe(2);
      await expect.poll(() => paths.filter(path => path.includes('/s-two/')).length).toBe(2);
      expect(await retry.count()).toBe(0);
      await page.evaluate(() => (window as unknown as { showSession: (id: string) => void }).showSession('s-one'));
      await expect.poll(() => preview.count(), { timeout: 2000 }).toBe(2);
    } finally {
      await page.close();
    }
  });
});
