import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { appendBytedcliInvocation, bytedcliInvocationRoot, type BytedcliInvocationRecord } from '../src/core/bytedcli-invocation-audit.js';
import { readDashboardBytedcliAudit } from '../src/dashboard/bytedcli-audit-api.js';
import { selectSessionPage } from '../src/dashboard/session-pagination.js';

// 非文本断言：真实组件和 CSS 交给浏览器，断言查询、导出、失败恢复和窄屏几何行为。
it('queries and exports invocation rows, opens archived session details, and recovers from failures on desktop and mobile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-bytedcli-audit-'));
  const base: BytedcliInvocationRecord = { schema: 'botmux.bytedcli-invocation.v1', phase: 'result', requestId: 'call-1',
    sessionId: 'session-001', botAppId: 'cli_demo', timestamp: '2026-12-17T06:00:00.000Z', command: ['codebase', 'repo', 'get', 'demo/service'],
    executionIdentity: 'machine', executionMode: 'mixed', accountUsername: 'service.account', accountEmail: 'service@example.test',
    success: true, exitCode: 0, durationMs: 132, source: 'machine', outcome: 'completed' };
  const rows: BytedcliInvocationRecord[] = [base,
    { ...base, requestId: 'call-2', timestamp: '2026-12-17T06:02:00.000Z', executionIdentity: 'actor',
      actorOpenId: 'ou_demo_user', accountUsername: 'demo.user', accountEmail: 'user@example.test', source: 'platform',
      command: ['codebase', 'mr', 'create', '--repo', 'demo/service', '--body', '[REDACTED]'], success: false, exitCode: 77, errorCode: 'permission_denied' },
    { ...base, requestId: 'call-3', timestamp: '2026-12-17T06:03:00.000Z', sessionId: 'session-002', executionIdentity: 'actor',
      actorOpenId: 'ou_demo_user', accountUsername: 'demo.user', accountEmail: 'user@example.test', source: 'local',
      command: ['codebase', 'mr', 'close', '42', '--repo', 'demo/service'], success: null, outcome: 'write_outcome_unknown', errorCode: 'write_outcome_unknown', exitCode: 77 },
  ];
  for (const row of rows) {
    mkdirSync(bytedcliInvocationRoot(root, row.sessionId), { recursive: true, mode: 0o700 });
    appendBytedcliInvocation(bytedcliInvocationRoot(root, row.sessionId), row);
  }
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { renderBytedcliAuditPage } from './src/dashboard/web/bytedcli-audit-page.tsx';
    import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
    import { bootstrap } from './src/dashboard/web/store.ts';
    class Stream { addEventListener() {} close() {} }
    window.EventSource = Stream;
    let dispose;
    function render() {
      dispose?.();
      const root = document.getElementById('root');
      if (location.hash.startsWith('#/sessions')) {
        dispose = renderSessionsPage(root);
        void bootstrap({canReadSchedules:()=>false});
      } else dispose = renderBytedcliAuditPage(root);
    }
    window.addEventListener('hashchange',render); render();
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' } });
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8')
    + readFileSync('src/dashboard/web/bytedcli-audit.css', 'utf8');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 850 }, reducedMotion: 'reduce', timezoneId: 'Asia/Shanghai' });
      await context.addInitScript(() => { Date.now = () => Date.parse('2026-12-17T12:00:00Z'); });
      let fail = true, forbidden = false;
      const sessionReads: string[] = [];
      const auditReads: Array<string | null> = [], dailyReads: string[] = [];
      const initialBots = [{ larkAppId: 'cli_demo', botName: 'Fixture bot', status: 'online' },
        { larkAppId: 'cli_offline', botName: 'Offline fixture', status: 'offline' }];
      let bots = initialBots, botsFail = false;
      await context.route('http://bytedcli-audit.test/**', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>' });
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname === '/api/bots') return route.fulfill(botsFail
          ? { status: 503, json: { error: 'unavailable' } } : { json: { bots } });
        if (url.pathname.startsWith('/api/bytedcli-failure-reports')) {
          const bot = url.searchParams.get('bot') ?? ''; dailyReads.push(bot);
          return route.fulfill({ json: {botAppId:bot,query:{ranges:[],timezone:'Asia/Shanghai',filters:{}},policyRevision:bot,
            failures:0,unknown:0,successes:0,items:[]} });
        }
        if (url.pathname === '/api/bytedcli-audit') {
          auditReads.push(url.searchParams.get('bot'));
          if (forbidden) return route.fulfill({ status: 403, json: { error: 'bytedcli_audit_admin_required' } });
          if (fail) { fail = false; return route.fulfill({ status: 503, json: { error: 'bytedcli_audit_unavailable' } }); }
          return route.fulfill({ json: readDashboardBytedcliAudit(url, root, join(root, 'missing-broker')) });
        }
        if (url.pathname === '/api/sessions') {
          const single = url.searchParams.get('view') === 'single';
          if (single) sessionReads.push(url.searchParams.get('sessionId') ?? '');
          const sessions = single ? [{ sessionId: 'session-001', larkAppId: 'cli_demo', botName: 'Fixture bot', cliId: 'codex',
            chatId: 'oc_fixture', chatDisplayName: 'Fixture chat', title: 'Audit target session', status: 'closed',
            lastMessageAt: 1700000000000, spawnedAt: 1700000000000 }] : [];
          return route.fulfill({ json: selectSessionPage(sessions, url.searchParams) });
        }
        if (url.pathname.endsWith('/private-guidance')) return route.fulfill({ json: { title: 'Fixture guidance', question: '', turns: [], revision: 'fixture', busy: false } });
        if (url.pathname.endsWith('/turns')) return route.fulfill({ json: { turns: [], next: '0' } });
        if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { bots: [], groups: [], failures: [], sessions: [], schedules: [] } });
        return route.fulfill({ status: 404 });
      });
      const page = await context.newPage(), errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('http://bytedcli-audit.test/#/bytedcli-audit');
      await page.getByRole('alert').waitFor();
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await expect.poll(() => page.locator('tbody tr').count()).toBe(3);
      const botPicker = page.getByRole('combobox', { name: '机器人 App ID', exact: true });
      expect(await botPicker.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)))
        .toEqual(['', 'cli_demo', 'cli_offline']);
      expect(await botPicker.locator('option[value="cli_demo"]').innerText()).toContain('Fixture bot');
      expect(await botPicker.locator('option[value="cli_demo"]').innerText()).toContain('cli_demo');
      expect(await botPicker.inputValue()).toBe('');
      expect(await page.getByText('机器身份', { exact: true }).count()).toBeGreaterThan(0);
      expect(await page.getByText('用户身份', { exact: true }).count()).toBeGreaterThan(0);
      const geometry = await page.locator('.bytedcli-audit-filters').evaluate(element => ({
        width: document.documentElement.scrollWidth, viewport: innerWidth,
        clipped: [...element.querySelectorAll('input,select')].some(field => field.getBoundingClientRect().right > innerWidth),
      }));
      expect(geometry.clipped).toBe(false); expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
        mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `bytedcli-audit-${width}.png`), fullPage: true });
      }
      await page.getByText('命令聚合报告', { exact: true }).click();
      await botPicker.selectOption('cli_offline');
      await page.getByText('没有匹配的调用记录。新调用完成后可刷新查看。', { exact: true }).waitFor();
      await expect.poll(() => auditReads.at(-1)).toBe('cli_offline');
      await page.getByRole('button',{name:'查询报告',exact:true}).click();
      await expect.poll(() => dailyReads.at(-1)).toBe('cli_offline');
      await botPicker.selectOption('cli_demo');
      await expect.poll(() => page.locator('tbody tr').count()).toBe(3);
      await expect.poll(() => auditReads.at(-1)).toBe('cli_demo');
      await page.getByRole('button',{name:'查询报告',exact:true}).click();
      await expect.poll(() => dailyReads.at(-1)).toBe('cli_demo');
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) await page.locator('.bytedcli-audit-filters').screenshot({
        path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `bytedcli-audit-bot-picker-${width}.png`) });
      bots = [initialBots[1]];
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await expect.poll(() => botPicker.inputValue()).toBe('');
      await expect.poll(() => botPicker.locator('option').count()).toBe(2);
      await expect.poll(() => auditReads.at(-1)).toBe(null);
      expect(await page.getByLabel('审批 owner（管理员）').count()).toBe(0);
      bots = initialBots; botsFail = true;
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByRole('alert').waitFor();
      await expect.poll(() => page.locator('tbody tr').count()).toBe(3);
      expect(await botPicker.locator('option').count()).toBe(2);
      botsFail = false;
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await expect.poll(() => botPicker.locator('option').count()).toBe(3);
      await expect.poll(() => page.getByRole('alert').count()).toBe(0);
      await page.getByText('命令聚合报告', { exact: true }).click();
      await page.getByRole('group', { name: '执行身份', exact: true }).getByRole('checkbox', { name: '用户身份', exact: true }).check();
      await expect.poll(() => page.locator('tbody tr').count()).toBe(2);
      await page.getByRole('group', { name: '调用结果', exact: true }).getByRole('checkbox', { name: '失败', exact: true }).check();
      await expect.poll(() => page.locator('tbody tr').count()).toBe(1);
      await page.getByLabel('会话 ID', { exact: true }).fill('session-001');
      await expect.poll(() => page.getByRole('button', { name: '导出 JSON' }).isEnabled()).toBe(true);
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: '导出 JSON' }).click();
      const download = await downloadPromise;
      const exported = JSON.parse(readFileSync((await download.path())!, 'utf8'));
      expect(exported).toHaveLength(1); expect(exported[0]).toMatchObject({ actorOpenId: 'ou_demo_user', sessionId: 'session-001', success: false });
      const sessionLink = page.getByRole('link', { name: 'session-001', exact: true });
      await sessionLink.focus();
      if (width === 390) await sessionLink.press('Enter'); else await sessionLink.click();
      await page.locator('#drawer').getByRole('heading', { name: 'Audit target session', exact: true }).waitFor();
      expect(new URL(page.url()).hash).toBe('#/sessions?session=session-001');
      expect(sessionReads).toEqual(['session-001']);
      await page.goto('http://bytedcli-audit.test/#/bytedcli-audit');
      await expect.poll(() => page.locator('.bytedcli-audit-page tbody tr').count()).toBe(3);
      forbidden = true; await page.getByRole('button', { name: '刷新', exact: true }).click(); await page.getByRole('alert').waitFor();
      expect(await page.locator('tbody tr').count()).toBe(0);
      expect(await page.getByRole('button', { name: '导出 JSON' }).isDisabled()).toBe(true);
      expect(errors).toEqual([]); await context.close();
    }
  } finally { await browser.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
