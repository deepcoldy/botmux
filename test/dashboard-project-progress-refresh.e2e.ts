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

async function bundleGroupsPage(): Promise<string> {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { renderGroupsPage } from './src/dashboard/web/groups-page.tsx';
      renderGroupsPage(document.querySelector('main'));`, loader: 'tsx' },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', loader: { '.css': 'empty' },
  });
  return bundle.outputFiles[0].text;
}

function dashboardCss(): string {
  return ['design-tokens.css', 'style.css'].map(name => readFileSync('src/dashboard/web/' + name, 'utf8')).join('\n');
}

async function launchGroupsPage(routeHandler: (route: any) => Promise<void> | void) {
  const browser = await chromium.launch({ executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync) });
  const page = await browser.newPage({ viewport: { width: 1120, height: 820 } });
  page.setDefaultTimeout(4500);
  await page.route('http://project-progress.test/**', routeHandler);
  await page.goto('http://project-progress.test/');
  return { browser, page };
}

const E2E_BOTS = [{ larkAppId: 'cli_a', botName: 'Release' }, { larkAppId: 'cli_b', botName: 'QA' }];
const e2eGroup = (overrides: Record<string, unknown> = {}) => ({
  chatId: 'oc_case', chatMode: 'group', name: 'Case Room', collaborationMode: 'project',
  projectCoordinatorAppId: 'cli_a', projectWorkerAppIds: ['cli_b'],
  memberBots: E2E_BOTS.map(bot => ({ ...bot, inChat: true })), ...overrides,
});
const runtime = (complete: boolean) => ({
  status: complete ? 'completed' : 'active', phase: complete ? 'Released' : 'Review',
  workstreamCount: 4, completedWorkstreamCount: complete ? 4 : 0, blockerCount: complete ? 0 : 2,
  focus: '', remaining: '', progress: complete ? 100 : 0, cardPinned: false,
  updatedAt: complete ? '2026-12-01T10:00:00Z' : '2026-12-01T08:00:00Z',
});
const refreshButton = (panel: ReturnType<import('playwright').Page['locator']>) =>
  panel.locator('.g-project-runtime').getByRole('button', { name: /刷新项目进度|Refresh project progress/ });

// Kimi R2 第 2 项（整页接线回归）：强制刷新返回 200 但快照不含当前群时，
// DialogHost 置 available=false → ManageDialog 禁用写操作并显示不可用提示；
// 只读刷新按钮必须仍可点击重试，第二次快照重新包含本群后进度更新、alert 清除。
it('keeps the read-only refresh retry usable when the chat leaves the snapshot list', async () => {
  const bundleText = await bundleGroupsPage();
  const writes: string[] = [];
  let forceCalls = 0;
  const { browser, page } = await launchGroupsPage(async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main></main><script src=/app.js></script>' });
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundleText });
    if (url.pathname === '/style') return route.fulfill({ contentType: 'text/css', body: dashboardCss() });
    if (route.request().method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 405 }); }
    if (url.pathname === '/api/groups') {
      if (url.search.includes('refresh=1')) {
        forceCalls += 1;
        if (forceCalls === 1) return route.fulfill({ json: { bots: E2E_BOTS, chats: [] } });
        return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(true) })] } });
      }
      return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(false) })] } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.getByRole('button', { name: 'Case Room' }).click();
    await page.locator('#g-manage-tab-collab').click();
    const panel = page.locator('#g-manage-panel-collab');
    const progress = panel.locator('.g-project-runtime');
    expect(await progress.innerText()).toContain('0/4');
    const refresh = refreshButton(panel);
    await refresh.click();
    await panel.getByRole('alert').waitFor();
    expect(await page.locator('[data-chat-unavailable]').count()).toBe(1);
    expect(await refresh.isEnabled()).toBe(true);
    expect(await progress.innerText()).toContain('0/4');
    await refresh.click();
    await progress.getByText('Released').waitFor();
    expect(await progress.innerText()).toContain('4/4');
    expect(await panel.getByRole('alert').count()).toBe(0);
    expect(await refresh.isEnabled()).toBe(true);
    expect(writes).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);

// Kimi R2 第 3 项（整页回归）：标准群在抽屉内切到项目模式并保存，PUT 成功但
// project:null、跟随的强制快照读取 503 时，旧 props 仍是 standard、runtime 为 null；
// 刷新入口必须按已保存的 project mode 出现，点击重试拿到新快照后显示 4/4。
it('shows the refresh entry after a standard group saves project mode and the follow-up read fails', async () => {
  const bundleText = await bundleGroupsPage();
  const writes: string[] = [];
  let forceCalls = 0;
  const compactConfig = {
    schemaVersion: 1, templateId: 'compact-list',
    sections: ['goal', 'blockers', 'workstreams', 'milestones'], milestonesExpanded: false,
  };
  const { browser, page } = await launchGroupsPage(async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main></main><script src=/app.js></script>' });
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundleText });
    if (url.pathname === '/style') return route.fulfill({ contentType: 'text/css', body: dashboardCss() });
    if (url.pathname === '/api/groups/oc_std/collaboration-mode' && route.request().method() === 'PUT') {
      writes.push(url.pathname);
      return route.fulfill({ contentType: 'application/json', json: {
        ok: true,
        config: { chatId: 'oc_std', mode: 'project', coordinatorAppId: 'cli_a', workerAppIds: ['cli_b'],
          autoEnrollWorkers: true, importedSessionPolicy: 'ignore', progressCard: compactConfig },
        project: null,
      } });
    }
    if (route.request().method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 405 }); }
    if (url.pathname === '/api/groups') {
      if (url.search.includes('refresh=1')) {
        forceCalls += 1;
        if (forceCalls === 1) return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
        return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ chatId: 'oc_std', name: 'Standard Room', collaborationMode: 'project', projectRuntime: runtime(true) })] } });
      }
      return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ chatId: 'oc_std', name: 'Standard Room', collaborationMode: 'standard' })] } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.getByRole('button', { name: 'Standard Room' }).click();
    await page.locator('#g-manage-tab-collab').click();
    const panel = page.locator('#g-manage-panel-collab');
    const progress = panel.locator('.g-project-runtime');
    const refresh = refreshButton(panel);
    expect(await refresh.count()).toBe(0);
    await panel.locator('input[name="group-mode-oc_std"][value="project"]').check();
    await panel.locator('input[value="compact-list"]').check();
    await panel.locator('.g-project-mode-actions button.primary').click();
    await refresh.waitFor({ state: 'visible', timeout: 5000 });
    expect(await refresh.isEnabled()).toBe(true);
    await refresh.click();
    await progress.getByText('Released').waitFor();
    expect(await progress.innerText()).toContain('4/4');
    expect(await panel.getByRole('alert').count()).toBe(0);
    expect(writes).toEqual(['/api/groups/oc_std/collaboration-mode']);
  } finally { await browser.close(); }
}, 30_000);

// Kimi R2 第 4 项（A/B 交错整页回归）：协作面板的手动刷新 A 发出后，切到 Bot 页签
// 用置顶开关保存触发较新的名册 reload B；A 随后 503 时，默认代际归一会把 A 的失败
// 吞成旧快照。协作刷新走 strictStaleFailure，必须显示失败 alert；B 成功后进度更新、
// alert 被成功同步清除。
it('reports the collab refresh failure when an overlapping newer reload is in flight', async () => {
  const bundleText = await bundleGroupsPage();
  const writes: string[] = [];
  let forceCalls = 0;
  let releaseA: (() => void) | undefined;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });
  let releaseB: (() => void) | undefined;
  const gateB = new Promise<void>(resolve => { releaseB = resolve; });
  const { browser, page } = await launchGroupsPage(async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main></main><script src=/app.js></script>' });
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundleText });
    if (url.pathname === '/style') return route.fulfill({ contentType: 'text/css', body: dashboardCss() });
    if (url.pathname === '/api/role-profiles') return route.fulfill({ json: { profiles: [] } });
    if (url.pathname === '/api/groups/oc_case/pin-streaming-card/cli_a' && route.request().method() === 'PUT') {
      writes.push(url.pathname);
      return route.fulfill({ contentType: 'application/json', json: { ok: true } });
    }
    if (route.request().method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 405 }); }
    if (url.pathname === '/api/groups') {
      if (url.search.includes('refresh=1')) {
        forceCalls += 1;
        if (forceCalls === 1) { await gateA; return route.fulfill({ status: 503, json: { error: 'late_a_failure' } }); }
        if (forceCalls === 2) { await gateB; return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(true) })] } }); }
        return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(true) })] } });
      }
      return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(false) })] } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.getByRole('button', { name: 'Case Room' }).click();
    await page.locator('#g-manage-tab-collab').click();
    const panel = page.locator('#g-manage-panel-collab');
    const progress = panel.locator('.g-project-runtime');
    expect(await progress.innerText()).toContain('0/4');
    const refresh = refreshButton(panel);
    await refresh.click();
    await expect.poll(() => forceCalls).toBe(1);

    // 切到 Bot 页签，cli_a 是默认选中的在群 bot；置顶开关是自定义 switch，
    // 真实点击落在 label 上（input 被视觉开关覆盖），点 label 会切换 checkbox 并触发保存。
    await page.locator('#g-manage-tab-bots').click();
    const pinLabel = page.locator('.g-pin-row[data-bot="cli_a"] label.toggle-row');
    const putRequest = page.waitForRequest(req => req.method() === 'PUT' && req.url().includes('/pin-streaming-card/cli_a'));
    await pinLabel.click();
    await putRequest;
    await expect.poll(() => forceCalls, { timeout: 10_000 }).toBe(2);

    // 回到协作页签，释放 A 的 503：严格失败语义必须让协作面板出现 alert。
    await page.locator('#g-manage-tab-collab').click();
    releaseA!();
    await panel.getByRole('alert').waitFor();
    expect(await panel.getByRole('alert').first().innerText()).toMatch(/未能读取最新项目进度|Could not read the latest/);

    // 释放 B 的成功快照：进度更新为 4/4，成功同步清掉 alert。
    releaseB!();
    await progress.getByText('Released').waitFor();
    expect(await progress.innerText()).toContain('4/4');
    await expect.poll(() => panel.getByRole('alert').count()).toBe(0);
    expect(writes).toContain('/api/groups/oc_case/pin-streaming-card/cli_a');
  } finally { await browser.close(); }
}, 45_000);

// Kimi R3 剩余项（review 6204455271）整页回归：第一次刷新成功把 Review 0/4 更新为
// Released 4/4；第二次刷新返回 200 但 chats:[]，缺行逻辑设置 alert 后 DialogHost 回退到
// 打开抽屉时的 captured props 并再次触发同步 effect——此时 alert 必须保留，新进度由
// updatedAt 防护保住。
it('keeps the failure alert after a successful refresh is followed by an empty-snapshot fallback', async () => {
  const bundleText = await bundleGroupsPage();
  const writes: string[] = [];
  let forceCalls = 0;
  const { browser, page } = await launchGroupsPage(async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<meta charset=utf-8><link rel=stylesheet href=/style><main></main><script src=/app.js></script>' });
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundleText });
    if (url.pathname === '/style') return route.fulfill({ contentType: 'text/css', body: dashboardCss() });
    if (url.pathname === '/api/role-profiles') return route.fulfill({ json: { profiles: [] } });
    if (route.request().method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 405 }); }
    if (url.pathname === '/api/groups') {
      if (url.search.includes('refresh=1')) {
        forceCalls += 1;
        if (forceCalls === 1) return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(true) })] } });
        return route.fulfill({ json: { bots: E2E_BOTS, chats: [] } });
      }
      return route.fulfill({ json: { bots: E2E_BOTS, chats: [e2eGroup({ projectRuntime: runtime(false) })] } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.getByRole('button', { name: 'Case Room' }).click();
    await page.locator('#g-manage-tab-collab').click();
    const panel = page.locator('#g-manage-panel-collab');
    const progress = panel.locator('.g-project-runtime');
    expect(await progress.innerText()).toContain('0/4');
    const refresh = refreshButton(panel);

    // 第一次刷新成功：Review 0/4 → Released 4/4，无 alert。
    await refresh.click();
    await progress.getByText('Released').waitFor();
    expect(await progress.innerText()).toContain('4/4');
    expect(await panel.getByRole('alert').count()).toBe(0);

    // 第二次刷新：200 空 chats。最终态 alert 必须为 1（轮询等待缺行+回退链路落定）。
    await refresh.click();
    await expect.poll(async () => panel.getByRole('alert').count(), { timeout: 6000 }).toBe(1);
    expect(await panel.getByRole('alert').first().innerText()).toMatch(/未能读取最新项目进度|Could not read the latest/);
    // 时间防护保住第一次刷新得到的新进度；unavailable 回退接线出现；按钮仍可重试。
    expect(await progress.innerText()).toContain('4/4');
    expect(await progress.getByText('Released').count()).toBeGreaterThan(0);
    expect(await page.locator('[data-chat-unavailable]').count()).toBe(1);
    expect(await refresh.isEnabled()).toBe(true);
    expect(writes).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);
