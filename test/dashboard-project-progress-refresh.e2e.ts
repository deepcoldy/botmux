import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

// 非文本断言：路由夹具把仓库真实的 design-tokens.css / style.css 读入后交给 Chromium 渲染，
// 用例不断言这两个 CSS 文件的文本，只验证刷新行为、提示与请求序列。
it('refreshes project progress in the open group without saving or resetting the edited card template', async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { renderGroupsPage } from './src/dashboard/web/groups-page.tsx';
      renderGroupsPage(document.querySelector('main'));`, loader: 'tsx' },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', loader: { '.css': 'empty' },
  });
  const browser = await chromium.launch({ executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync) });
  try {
    const page = await browser.newPage({ viewport: { width: 1120, height: 820 } });
    page.setDefaultTimeout(4500);
    const writes: string[] = [];
    const queries: string[] = [];
    let releaseRead!: () => void;
    const delayedResponse = new Promise<void>(resolve => { releaseRead = resolve; });
    const bots = [{ larkAppId: 'cli_release', botName: 'Release' }, { larkAppId: 'cli_test', botName: 'QA' }];
    const group = { chatId: 'oc_release', chatMode: 'group', name: 'Release planning', collaborationMode: 'project',
      projectCoordinatorAppId: bots[0].larkAppId, projectWorkerAppIds: [bots[1].larkAppId], memberBots: bots.map(bot => ({ ...bot, inChat: true })) };
    await page.route('http://project-progress.test/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main></main><script src=/app.js></script>' });
      if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundle.outputFiles[0].text });
      if (url.pathname === '/style') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n') });
      if (route.request().method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 405 }); }
      if (url.pathname === '/api/groups') {
        queries.push(url.search);
        if (queries.length === 2) return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
        if (queries.length === 4) {
          await delayedResponse;
          return route.fulfill({ status: 503, json: { error: 'late_release_error' } });
        }
        const complete = queries.length > 2;
        return route.fulfill({ json: { bots, chats: [{ ...group, projectRuntime: {
          status: complete ? 'completed' : 'active', phase: complete ? 'Released' : 'Review',
          workstreamCount: 4, completedWorkstreamCount: complete ? 4 : 0, blockerCount: complete ? 0 : 2,
          focus: '', remaining: '', progress: complete ? 100 : 0, cardPinned: false,
          updatedAt: complete ? '2026-12-01T10:00:00Z' : '2026-12-01T08:00:00Z',
        } }, { ...group, chatId: 'oc_review', name: 'Quality planning' }] } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('http://project-progress.test/');
    await page.getByRole('button', { name: 'Release planning' }).click();
    await page.locator('#g-manage-tab-collab').click();
    const panel = page.locator('#g-manage-panel-collab');
    const draft = panel.locator('input[value="compact-list"]');
    await draft.check();
    const progress = panel.locator('.g-project-runtime');
    expect(await progress.innerText()).toContain('0/4');
    const refresh = progress.getByRole('button', { name: /刷新项目进度|Refresh project progress/ });
    await refresh.click();
    await panel.getByRole('alert').waitFor();
    expect(await progress.innerText()).toContain('0/4');
    await refresh.click();
    await progress.getByText('Released').waitFor();
    expect(await progress.innerText()).toContain('4/4');
    expect(await draft.isChecked()).toBe(true);
    expect(queries).toHaveLength(3);
    expect(writes).toEqual([]);
    if (process.env.BOTMUX_PROJECT_PROGRESS_SCREENSHOT) await progress.screenshot({ path: process.env.BOTMUX_PROJECT_PROGRESS_SCREENSHOT });
    await refresh.click();
    await expect.poll(() => queries.length).toBe(4);
    expect(await panel.locator('.g-project-mode-actions button').isDisabled()).toBe(true);
    await page.locator('.g-manage-close').click();
    await page.getByRole('button', { name: 'Quality planning' }).click();
    await page.locator('#g-manage-tab-collab').click();
    const late = page.waitForResponse(response => response.status() === 503 && response.url().includes('/api/groups?refresh=1'));
    releaseRead();
    await late;
    await page.getByText(/尚未从群聊初始化项目内容|No project content initialized/).waitFor();
    expect(await panel.getByRole('alert').count()).toBe(0);
    expect(await panel.locator('input[value="compact-list"]').isChecked()).toBe(false);
    expect(writes).toEqual([]);
  } finally { await browser.close(); }
}, 20_000);
