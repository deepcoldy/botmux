import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { describe, it, expect } from 'vitest';
import { selectSessionPage } from '../src/dashboard/session-pagination.js';

// 非文本断言：生产 React 会话页和样式交给浏览器，检查可见数据及生成审阅截图。
describe('waiting reasons in the real table', () => {
  it('shows observed wait reasons and keeps unknown execution honest', async () => {
    const result = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { bootstrap } from './src/dashboard/web/store.ts';
      import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
      window.EventSource = class { addEventListener() {} close() {} };
      renderSessionsPage(document.getElementById('root'));
      void bootstrap({ canReadSchedules: () => false });
    ` }, bundle: true, write: false, loader: { '.css': 'empty' }, platform: 'browser', format: 'esm', target: 'es2022' });
    const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8');
    const now = Date.now();
    const phases = [
      { title: '等待资源的请求', reason: 'host_memory', status: 'dormant' },
      { title: '正在准备运行环境', reason: 'cli_start', status: 'starting' },
      { title: '待发送的后续请求', reason: 'previous_turn', dispatch: { state: 'pending', cliId: 'traex' } },
      { title: 'Steer 送达的后续请求', reason: 'previous_turn', dispatch: { state: 'steer', cliId: 'codex' } },
      { title: 'CLI 队列中的后续请求', reason: 'previous_turn', dispatch: { state: 'queued', cliId: 'doubao' } },
      { title: '旧版投影的后续请求', reason: 'previous_turn' },
      { title: '等待交互选择', reason: 'user_input', status: 'idle', tuiPromptActive: true },
      { title: '等待查询完成', reason: 'tool' },
      { title: '等待模型服务容量', reason: 'model_capacity' },
    ];
    const rows = phases.map((value, index) => ({ sessionId: `fixture-${index}`, title: value.title, status: value.status ?? 'working', tuiPromptActive: value.tuiPromptActive ?? false,
      larkAppId: 'cli_fixture', botName: 'Support bot', cliId: 'traex', chatId: `oc_fixture_${index}`, chatType: 'group',
      chatDisplayName: '服务支持群', spawnedAt: now - 300000, lastMessageAt: now - 10000,
      waiting: { reason: value.reason, sinceMs: now - 12000, observedAtMs: now, elapsedSeconds: 12,
        ...('dispatch' in value && value.dispatch ? { dispatch: value.dispatch } : {}) } }));
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'],
      ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
    try {
      const context = await browser.newContext({ viewport: { width: 1600, height: 850 }, reducedMotion: 'reduce' });
      await context.addInitScript(() => { localStorage.setItem('botmux.dashboard.sessions.view', 'table'); localStorage.setItem('botmux.dashboard.locale', 'zh'); });
      await context.route('http://support.test/**', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html><head><link rel="stylesheet" href="/style.css"></head><body><div class="app-shell"><div class="chrome-body"><div class="workspace"><main id="root"></main></div></div></div><script type="module" src="/entry.js"></script></body></html>' });
        if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: result.outputFiles[0].text });
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname === '/api/sessions') return route.fulfill({ json: selectSessionPage(rows, url.searchParams) });
        return route.fulfill({ json: { bots: [], groups: [], failures: [], sessions: [], schedules: [] } });
      });
      const page = await context.newPage();
      await page.goto('http://support.test/#/sessions');
      await page.locator('#sessions-table tbody tr').first().waitFor();
      const statuses = await page.locator('#sessions-table tbody tr').allTextContents();
      for (const expected of ['等待主机资源', '等待 CLI 启动', '待发送（Pending）', '已送达 CLI（Steer）', '已送达 CLI（Queued）', '等待上一轮结束', '等待你的选择', '等待工具执行完成', '等待模型容量']) {
        expect(statuses.some(text => text.includes(expected))).toBe(true);
      }
      expect(statuses.every(text => text.includes('已等待 '))).toBe(true);
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT) await page.screenshot({ path: process.env.BOTMUX_SCREENSHOT_OUTPUT, fullPage: true });

      // No session event follows this snapshot: the mounted view itself must tick.
      const hostRow = page.locator('#sessions-table tbody tr').filter({ hasText: '等待主机资源' });
      const initialText = await hostRow.textContent();
      const initialSeconds = Number(initialText?.match(/已等待 (\d+) 秒/)?.[1]);
      expect(Number.isFinite(initialSeconds)).toBe(true);
      await expect.poll(async () => Number((await hostRow.textContent())?.match(/已等待 (\d+) 秒/)?.[1]),
        { timeout: 6000 }).toBeGreaterThan(initialSeconds);

      // Table → kanban replaces every subscribed row without stopping the clock.
      await page.locator('button[data-view="kanban"]').click();
      const toolCard = page.locator('.kanban-card').filter({ hasText: '等待工具执行完成' }).first();
      await toolCard.waitFor();
      const cardText = await toolCard.textContent();
      const cardSeconds = Number(cardText?.match(/已等待 (\d+) 秒/)?.[1]);
      expect(Number.isFinite(cardSeconds)).toBe(true);
      await expect.poll(async () => Number((await toolCard.textContent())?.match(/已等待 (\d+) 秒/)?.[1]),
        { timeout: 6000 }).toBeGreaterThan(cardSeconds);
      await context.close();
    } finally { await browser.close(); }
  });
});
