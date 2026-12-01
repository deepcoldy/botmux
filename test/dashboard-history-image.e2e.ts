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

      // 每条消息行带 data-message-id；重试控件按消息容器限定，
      // 避免两张图的错误按钮在时序交叠时被 retry.first() 误选。
      const omImageRow = page.locator('[data-message-id="om_image"]');
      const omPostRow = page.locator('[data-message-id="om_post"]');
      const retryButtons = page.locator('button.fh-media-error');
      const omImageRetry = omImageRow.locator('button.fh-media-error');
      const omPostRetry = omPostRow.locator('button.fh-media-error');
      const thumbButtons = page.locator('button.fh-image-thumb');

      await expect.poll(() => retryButtons.count(), { timeout: 2400 }).toBe(2);
      await expect.poll(() => omImageRetry.count(), { timeout: 2400 }).toBe(1);
      await expect.poll(() => omPostRetry.count(), { timeout: 2400 }).toBe(1);

      const screenshot = process.env.BOTMUX_HISTORY_IMAGE_SCREENSHOT;
      if (screenshot) {
        mkdirSync(dirname(screenshot), { recursive: true });
        await page.locator('.fh-view').screenshot({ path: screenshot });
      }

      // 第一次点击 om_image 的重试：第二次请求仍按路由约定返回 502。
      await omImageRetry.click();
      await expect.poll(() => paths.filter(path => path.includes('/om_image/')).length).toBe(2);
      // 状态同步点：等待 om_image 自己的错误按钮在第二次失败后重新挂载，
      // 不能用全局 first() + 固定等待（om_post 的错误按钮一直存在，会提前满足）。
      await expect.poll(() => omImageRetry.count(), { timeout: 10_000 }).toBe(1);

      // 固定等待只用于观察“不会自动重发”：请求数不再增长，且 om_post 从未被点到。
      await page.waitForTimeout(250);
      expect(paths.filter(path => path.includes('/om_image/'))).toHaveLength(2);
      expect(paths.filter(path => path.includes('/om_post/'))).toHaveLength(1);
      expect(await omPostRetry.count()).toBe(1);

      // 第二次点击 om_image 的重试：第三次请求成功，该消息行内恢复缩略图。
      await omImageRetry.click();
      const omImagePreview = omImageRow.locator('button.fh-image-thumb');
      await expect.poll(() => omImagePreview.count(), { timeout: 5000 }).toBe(1);
      await omImagePreview.click();
      const lightbox = page.locator('.fh-lightbox');
      await lightbox.waitFor();
      expect(await lightbox.locator('a[download]').getAttribute('href')).toContain('/s-one/media/om_image/img_demo?');
      expect(paths.filter(path => path.includes('/om_post/'))).toHaveLength(1);
      await page.keyboard.press('Escape');
      await expect.poll(() => lightbox.count(), { timeout: 5000 }).toBe(0);

      // 切换会话：媒体 URL 身份变化触发内部组件重挂载，两张图独立加载、旧错误态清空。
      await page.evaluate(() => (window as unknown as { showSession: (id: string) => void }).showSession('s-two'));
      await expect.poll(() => thumbButtons.count(), { timeout: 5000 }).toBe(2);
      await expect.poll(() => paths.filter(path => path.includes('/s-two/')).length, { timeout: 5000 }).toBe(2);
      expect(await retryButtons.count()).toBe(0);

      // 切回原会话：两张图都应独立恢复。
      await page.evaluate(() => (window as unknown as { showSession: (id: string) => void }).showSession('s-one'));
      await expect.poll(() => thumbButtons.count(), { timeout: 5000 }).toBe(2);
    } finally {
      await page.close();
    }
  });
});
