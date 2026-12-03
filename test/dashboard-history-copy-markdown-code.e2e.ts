import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('copies just the chosen Markdown fence from a card, post, or localized card block and never confirms a denied copy', async () => {
  const code = 'def greet():\n    return "<发布>"\n\n';
  const cardMarkdown = ['Before the code block', '```python', code + '```', '`inline`', '```sql', 'SELECT 2;', '```', '```python', '```'].join('\n');
  const postMarkdown = ['Release note', '~~~text', 'line $1', '  indented', '~~~'].join('\n');
  // #4238 的多语言卡片走 card.localizedText.default.blocks；其 Markdown 分支
  // 必须同样经过 MarkdownBlock，否则围栏没有逐块复制按钮。
  const localizedCode = 'print("localized")\n';
  const rows = [
    { id: 'om_card', msgType: 'interactive', card: { schema: '2.0', elements: [{ tag: 'markdown', content: cardMarkdown }] }, parts: [] },
    { id: 'om_post', msgType: 'post', parts: [{ type: 'markdown', text: postMarkdown }] },
    { id: 'om_localized', msgType: 'interactive', card: { schema: '2.0', elements: [], localizedText: { default: { blocks: [{ kind: 'markdown', text: '```python\n' + localizedCode + '```' }] } } }, parts: [] },
  ];
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import { FeishuHistoryView } from './src/dashboard/web/session-history/FeishuHistoryView.tsx';
      const rows = ${JSON.stringify(rows)}.map(row => ({ ...row, messageId: row.id, senderType:'user', senderName:'Release', createTime:'1796112000000' }));
      createRoot(document.getElementById('root')).render(<FeishuHistoryView sessionId="review" messages={rows} />);` },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', loader: { '.css': 'empty' },
  });
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium','/usr/bin/google-chrome'].find(existsSync);
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 620 } });
    await page.route('http://history-copy.test/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (path === '/style') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css', 'session-history/session-history.css']
          .map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      return route.fulfill({ contentType: 'text/html', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main id="root"></main><script src=/app.js></script>' });
    });
    await page.addInitScript(() => {
      const copied: string[] = [];
      Object.assign(window, { copied });
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
        if (text === 'SELECT 2;\n') throw new Error('Denied');
        copied.push(text);
      } } });
      document.execCommand = () => false;
    });
    await page.goto('http://history-copy.test/');
    const blocks = page.locator('.fh-markdown pre > code');
    await blocks.nth(3).waitFor({ timeout: 4500 });
    expect(await blocks.allTextContents()).toEqual([code, 'SELECT 2;\n', '', 'line $1\n  indented\n', localizedCode]);
    const buttons = page.locator('.fh-markdown button');
    expect(await buttons.count()).toBe(5);
    // 每个围栏复用 .fh-code-block 外壳；内部 <pre> 不得再带独立边框/背景，
    // 否则同一块代码会画出内外两层框（与原生 code_block 外观不一致）。
    const innerPres = page.locator('.fh-markdown .fh-code-block > pre');
    expect(await innerPres.count()).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(await innerPres.nth(i).evaluate(el => getComputedStyle(el).borderTopWidth)).toBe('0px');
    }
    if (process.env.BOTMUX_HISTORY_CODE_SCREENSHOT) await page.locator('.fh-list').screenshot({ path: process.env.BOTMUX_HISTORY_CODE_SCREENSHOT });
    const label = await buttons.first().innerText();
    await buttons.first().click();
    await buttons.nth(3).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => (window as any).copied)).toEqual([code, 'line $1\n  indented\n']);
    expect(await buttons.first().innerText()).not.toBe(label);
    await buttons.nth(1).click();
    expect(await buttons.nth(1).innerText()).toBe(label);
    await buttons.nth(2).click();
    await expect.poll(() => page.evaluate(() => (window as any).copied)).toEqual([code, 'line $1\n  indented\n', '']);
    // 多语言卡片的 localized.blocks Markdown 分支经 MarkdownBlock 渲染后，
    // 其围栏同样有独立复制按钮，且复制内容保留尾换行。
    const localizedBlock = page.locator('.fh-markdown pre > code', { hasText: 'print("localized")' });
    await localizedBlock.waitFor({ timeout: 4500 });
    const localizedButton = localizedBlock.locator('xpath=ancestor::div[contains(@class,"fh-code-block")]//button[@data-fh-copy-fence]');
    expect(await localizedButton.count()).toBe(1);
    await localizedButton.click();
    await expect.poll(() => page.evaluate(() => (window as any).copied)).toContain(localizedCode);
  } finally { await browser.close(); }
}, 20_000);
