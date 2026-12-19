import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { handleBytedcliDailyApi } from '../src/dashboard/bytedcli-daily-api.js';
import { buildBytedcliDailyReport, dailyReportId, DEFAULT_BYTEDCLI_DAILY_SETTINGS } from '../src/core/bytedcli-daily-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';

// 非文本断言：真实 React 页面/CSS 交给浏览器，验证管理员设置 CAS、完整报告明细、JSON 导出和窄屏布局。
it('configures daily approval, preserves a conflicted draft and reads full reports on desktop and mobile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bytedcli-daily-ui-'));
  const store = new BytedcliDailyStore(root);
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { BytedcliDailyPanel } from './src/dashboard/web/bytedcli-daily-panel.tsx';
    createRoot(document.getElementById('root')).render(<section className="bytedcli-audit-page"><BytedcliDailyPanel bot="cli_fixture" locale="zh" /></section>);
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' } });
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8')
    + readFileSync('src/dashboard/web/bytedcli-audit.css', 'utf8');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [1280, 390]) {
      const initial = store.settings('cli_fixture'); store.saveSettings('cli_fixture', DEFAULT_BYTEDCLI_DAILY_SETTINGS, initial.revision);
      const snapshot = store.settings('cli_fixture');
      const raw = buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-18', settings: { ...snapshot.settings, ownerUnionId: 'on_owner', allowWrite: true },
        settingsRevision: snapshot.revision, snapshot: { registry: createBytedcliRegistrySeed(), revision: 'config-A', mixed: true }, now: Date.parse('2026-12-19T01:00Z'),
        rows: [{ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture', sessionId: 'session-fixture', requestId: 'request-fixture',
          turnId: 'turn-fixture', timestamp: '2026-12-18T10:00Z', command: ['codebase', 'mr', 'create', '--repo', 'demo/service'],
          executionMode: 'mixed', executionIdentity: 'none', operationId: 'codebase.mr.create', effect: 'write', success: false, errorCode: 'actor_auth_required' }],
        scenario: () => ({ text: '创建发布需求 MR', source: 'lark 消息 turn-fixture' }) });
      const report = store.saveReport(raw); store.delivery(report, { page: 0, state: 'sent', messageId: 'om_fixture' });
      const context = await browser.newContext({ viewport: { width, height: 1000 }, reducedMotion: 'reduce' });
      let conflict = true; const writes: string[] = [];
      await context.route('http://bytedcli-daily.test/**', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="daily-csrf"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>' });
        if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname.startsWith('/api/bytedcli-daily')) {
          if (req.method() !== 'GET') writes.push(req.headers()['x-botmux-csrf'] ?? '');
          if (req.method() === 'PUT' && conflict) { conflict = false; const settings = store.settings('cli_fixture');
            store.saveSettings('cli_fixture', settings.settings, settings.revision); return route.fulfill({ status: 409, json: { error: 'settings_changed' } }); }
          let status = 0, body = '';
          await handleBytedcliDailyApi({ method: req.method() } as never, { writeHead: (code: number) => { status = code; }, end: (data: string) => { body = data; } } as never,
            url, { hostAdmin: true, csrfValid: true, dataDir: root, store, validateBot: () => {},
              readAdmins: () => ({ complete: true, admins: [{ unionId: 'on_owner', label: 'Fixture administrator' }, { unionId: 'on_second', label: 'Second administrator' }] }),
              now: () => Date.parse('2026-12-19T01:00Z'), readBody: async () => req.postDataJSON() });
          return route.fulfill({ status, contentType: 'application/json', body });
        }
        return route.fulfill({ status: 404 });
      });
      const page = await context.newPage(), errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message)); await page.goto('http://bytedcli-daily.test/');
      await page.getByText('定时失败报告与 owner 审批', { exact: true }).click();
      await page.getByLabel('审批 owner（管理员）').selectOption('on_owner');
      await page.getByLabel('定时发送 cron').fill('0 9 * * 1-5');
      await page.getByLabel('定时统计期间', { exact: true }).selectOption('days:3');
      await page.getByLabel('启用定时报告及读取命令审批').check();
      await page.getByLabel('允许 owner 审批写入命令使用机器身份').check();
      await page.getByRole('button', { name: '保存报告设置', exact: true }).click(); await page.getByRole('alert').waitFor();
      expect(await page.getByLabel('审批 owner（管理员）').inputValue()).toBe('on_owner');
      expect(await page.getByLabel('允许 owner 审批写入命令使用机器身份').isChecked()).toBe(true);
      await page.getByRole('button', { name: '刷新报告', exact: true }).click();
      await expect.poll(async () => page.getByLabel('审批 owner（管理员）').inputValue()).toBe('');
      await page.getByLabel('审批 owner（管理员）').selectOption('on_owner'); await page.getByLabel('启用定时报告及读取命令审批').check();
      await page.getByLabel('定时发送 cron').fill('0 9 * * 1-5'); await page.getByLabel('定时统计期间', { exact: true }).selectOption('days:3');
      await page.getByLabel('允许 owner 审批写入命令使用机器身份').check(); await page.getByRole('button', { name: '保存报告设置', exact: true }).click();
      await page.getByText('报告设置已保存。', { exact: true }).waitFor(); expect(store.settings('cli_fixture').settings).toMatchObject({ enabled: true, ownerUnionId: 'on_owner', allowWrite: true,
        cron: '0 9 * * 1-5', period: { kind: 'recent-days', days: 3 } });
      await page.getByLabel('定时统计期间', { exact: true }).selectOption('previous-month');
      await page.getByRole('button', { name: '保存报告设置', exact: true }).click();
      await expect.poll(() => store.settings('cli_fixture').settings.period).toEqual({ kind: 'previous-month' });
      await page.getByLabel('定时统计期间', { exact: true }).selectOption('days:30');
      await page.getByRole('button', { name: '保存报告设置', exact: true }).click();
      await expect.poll(() => store.settings('cli_fixture').settings.period).toEqual({ kind: 'recent-days', days: 30 });
      await page.getByLabel('定时统计期间', { exact: true }).selectOption('days:custom');
      await page.getByLabel('定时统计期间: 天数', { exact: true }).fill('32');
      await page.getByRole('button', { name: '保存报告设置', exact: true }).click();
      await expect.poll(() => store.settings('cli_fixture').settings.period).toEqual({ kind: 'recent-days', days: 32 });
      await page.getByRole('row', { name: /^2026-12-18 / }).getByRole('button', { name: '查看明细', exact: true }).click(); await page.getByText('2026-12-18 报告明细', { exact: true }).waitFor();
      await page.locator('.bytedcli-daily-detail summary').click(); await page.getByText('创建发布需求 MR', { exact: true }).waitFor();
      expect(await page.getByRole('link', { name: 'session-fixture' }).getAttribute('href')).toBe('#/sessions?session=session-fixture');
      const download = page.waitForEvent('download'); await page.getByRole('button', { name: '导出完整报告 JSON', exact: true }).click();
      const artifact = await download; const downloaded = JSON.parse(readFileSync((await artifact.path())!, 'utf8'));
      expect(downloaded.report.items[0].invocations[0]).toMatchObject({ requestId: 'request-fixture', turnId: 'turn-fixture', scenario: '创建发布需求 MR' });
      await page.getByLabel('本次报告期间', { exact: true }).selectOption('custom');
      await page.getByLabel('本次报告期间: 开始日期 1').fill('2026-12-16'); await page.getByLabel('本次报告期间: 结束日期 1').fill('2026-12-18');
      await page.getByRole('button', { name: '本次报告期间: 添加日期段', exact: true }).click();
      await page.getByLabel('本次报告期间: 开始日期 2').fill('2026-12-17'); await page.getByLabel('本次报告期间: 结束日期 2').fill('2026-12-18');
      await page.getByLabel('定时发送 cron').fill('0 8 * * *');
      await page.getByRole('button', { name: '生成并投递', exact: true }).click();
      await expect.poll(() => store.requestedReport('cli_fixture')?.ranges).toEqual([{ start: '2026-12-16', end: '2026-12-18' }]);
      const generation = page.locator('.bytedcli-daily-generate');
      await generation.getByRole('status').waitFor();
      expect(await generation.getAttribute('aria-busy')).toBe('true');
      const queuedText = await generation.getByRole('status').textContent();
      const request = store.requestedReport('cli_fixture')!, current = store.settings('cli_fixture');
      const generated = store.saveReport({ ...raw, id: dailyReportId('cli_fixture', request.ranges, current.settings.timezone, request.filters), filters: request.filters,
        ranges: request.ranges, settingsRevision: current.revision, ownerUnionId: current.settings.ownerUnionId, generatedAt: Date.now(),
        items: Array.from({ length: 13 }, (_, i) => ({ ...raw.items[0], id: `fixture-command-${i}`, path: ['fixture', `command-${i}`] })) }, true);
      store.delivery(generated, { page: 0, state: 'sent', messageId: 'om_generated' });
      await expect.poll(() => generation.getAttribute('aria-busy')).toBe('false');
      expect(await generation.getByRole('status').textContent()).not.toBe(queuedText);
      expect(await page.locator('.bytedcli-audit-table-wrap').textContent()).toContain('2026-12-16 ~ 2026-12-18');
      expect(await page.getByLabel('定时发送 cron').inputValue()).toBe('0 8 * * *');
      await page.getByRole('button', { name: '生成并投递', exact: true }).click();
      await expect.poll(() => generation.getAttribute('aria-busy')).toBe('true');
      const rejected = store.saveReport({ ...raw, id: generated.id, filters: request.filters, ranges: request.ranges, settingsRevision: current.revision,
        ownerUnionId: current.settings.ownerUnionId, generatedAt: Date.now() }, true);
      store.delivery(rejected, { page: 0, state: 'unknown', error: 'card_content_rejected' });
      await generation.getByRole('alert').waitFor();
      expect(await generation.getAttribute('aria-busy')).toBe('false');
      expect(await page.locator('.bytedcli-audit-table-wrap').textContent()).toContain('card_content_rejected');
      const geometry = await page.locator('.bytedcli-daily-fields').evaluate(element => ({ width: document.documentElement.scrollWidth, viewport: innerWidth,
        clipped: [...element.querySelectorAll('input')].some(field => field.getBoundingClientRect().right > innerWidth) }));
      expect(geometry.clipped).toBe(false); expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
      expect(writes.every(value => value === 'daily-csrf')).toBe(true); expect(errors).toEqual([]);
      if (process.env.BOTMUX_TEST_WRITE_SCREENSHOTS === '1') { const directory = join(process.cwd(), 'docs/assets/bytedcli-daily'); mkdirSync(directory, { recursive: true });
        const height = await page.locator('.bytedcli-audit-page').evaluate(element => element.scrollHeight);
        await page.setViewportSize({ width, height: Math.ceil(height) + 30 });
        await page.screenshot({ path: join(directory, `daily-${width}.png`), fullPage: true }); }
      await context.close();
    }
  } finally { await browser.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
