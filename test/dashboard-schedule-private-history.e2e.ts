import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

// 非文本断言：生产样式只作为 Chromium 夹具，断言真实历史弹窗的展示和交互。
it('renders private scheduled execution history and a local miss in the real Dashboard modal', async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import { HistoryModal } from './src/dashboard/web/sessions-page.tsx';
      import { historyStateFromPage } from './src/dashboard/web/session-history/history-client.ts';
      import { store } from './src/dashboard/web/store.ts';
      import { ui } from './src/dashboard/web/ui.ts';
      ui.setLocale('zh');
      const sid = 'schedule-private-fixture';
      store.sessions.set(sid, { sessionId: sid, status: 'active', title: '[定时] 更新仓库',
        chatId: 'schedule-private:abcdef12:run', larkAppId: 'cli_fixture', cliId: 'codex' });
      const root = createRoot(document.getElementById('root'));
      const render = empty => root.render(<HistoryModal onClose={() => {}} state={historyStateFromPage(sid, {
        ok: true, source: 'local', scope: 'chat', hasMore: false,
        ...(empty ? { hint: 'local_history_unavailable', messages: [] } : { messages: [
          { messageId: 'local:input', senderType: 'user', senderName: '任务输入', msgType: 'text',
            content: '同步仓库并汇报执行结果', parts: [{ type: 'markdown', text: '同步仓库并汇报执行结果' }], reactions: [] },
          { messageId: 'local:output', senderType: 'app', senderName: 'CLI', msgType: 'text',
            content: '已完成：23 个仓库检查通过。', parts: [{ type: 'markdown', text: '已完成：23 个仓库检查通过。' }], reactions: [] },
          { messageId: 'local:delivery', senderType: 'system', senderName: '执行状态', msgType: 'text',
            content: '结果投递：未确认（静默任务）', parts: [{ type: 'markdown', text: '结果投递：未确认（静默任务）' }], reactions: [] },
        ] }),
      })} />);
      window.renderLocalHistory = render; render(false);
    ` },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', loader: { '.css': 'empty' },
  });
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    const requests: string[] = [];
    await page.route('http://local-history.test/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0]!.text });
      if (path === '/style') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css', 'session-history/session-history.css']
          .map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      if (path.startsWith('/api/')) {
        requests.push(path);
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, bots: [], reactionsByMessageId: {} }) });
      }
      return route.fulfill({ contentType: 'text/html', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main id="root"></main><script src=/app.js></script>' });
    });
    await page.goto('http://local-history.test/');
    const modal = page.locator('#history-modal');
    await modal.waitFor({ state: 'visible', timeout: 5000 });
    expect(await modal.locator('.history-scope-tag').textContent()).toBe('本地执行记录');
    expect(await modal.innerText()).toContain('23 个仓库检查通过');
    expect(await modal.innerText()).toContain('静默任务');
    expect(requests.some(path => /\/history\/(cards|reactions)/.test(path))).toBe(false);
    if (process.env.BOTMUX_PRIVATE_HISTORY_SCREENSHOT) await modal.screenshot({ path: process.env.BOTMUX_PRIVATE_HISTORY_SCREENSHOT });
    await page.evaluate(() => (window as any).renderLocalHistory(true));
    await expect.poll(() => modal.innerText()).toContain('暂无可读取的本地执行记录');
    expect(await modal.locator('.history-scope-tag').textContent()).toBe('本地执行记录');
  } finally { await browser.close(); }
}, 20_000);
