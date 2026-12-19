import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime } from '../src/services/bytedcli-daily-runtime.js';
import { handleBytedcliDailyApi } from '../src/dashboard/bytedcli-daily-api.js';
import { DEFAULT_BYTEDCLI_DAILY_SETTINGS } from '../src/core/bytedcli-daily-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { buildBytedcliDailyCard } from '../src/im/lark/bytedcli-daily-card.js';

// 非文本断言：真实调用记录页面和 CSS 交给浏览器，生成请求经过实际 API、存储和报告运行时。
it('generates and delivers reports from the current audit filters on desktop and mobile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'filtered-report-ui-')), store = new BytedcliDailyStore(root), now = Date.parse('2026-12-19T01:00Z');
  const bot = 'cli_fixture', initial = store.settings(bot); store.saveSettings(bot, { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, initial.revision);
  const base: BytedcliInvocationView = { schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: bot, sessionId: 'session-A', requestId: 'no-identity', timestamp: '2026-12-18T10:00Z',
    command: ['--site', 'cn', 'codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture'], operationId: 'codebase.mr.create', effect: 'write', executionMode: 'mixed', executionIdentity: 'none', success: false, errorCode: 'actor_auth_required' };
  const rows = [base, { ...base, requestId: 'machine-failed', executionIdentity: 'machine' as const }, { ...base, requestId: 'user-success', executionIdentity: 'actor' as const, success: true, errorCode: undefined }, { ...base, requestId: 'other-session', sessionId: 'session-B' }];
  const delivered: any[] = []; const runtime = new BytedcliDailyRuntime({ botAppId: bot, store, now: () => now, scan: () => rows,
    policy: () => ({ registry: createBytedcliRegistrySeed(), revision: 'config-A', mixed: true }), apply: async () => { throw new Error('unexpected-approval'); },
    scenario: () => ({ text: '核对发布需求的执行结果' }), ownerStatus: () => 'valid', resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }),
    send: async (_, report) => { delivered.push(report); return 'om_filtered_' + delivered.length; } });
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `import {renderBytedcliAuditPage} from './src/dashboard/web/bytedcli-audit-page.tsx';renderBytedcliAuditPage(document.getElementById('root'));` },
    bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' } });
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8') + readFileSync('src/dashboard/web/bytedcli-audit.css', 'utf8');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 1100 } }); const writes: any[] = [], errors: string[] = [];
      await context.route('http://filtered-report.test/**', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>' });
        if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname === '/api/bots') return route.fulfill({ json: { bots: [{ larkAppId: bot, botName: '示例机器人' }] } });
        if (url.pathname === '/api/bytedcli-audit') return route.fulfill({ json: { records: rows.filter(row => (!url.searchParams.get('session') || row.sessionId === url.searchParams.get('session'))
          && (!url.searchParams.get('identity') || row.executionIdentity === (url.searchParams.get('identity') === 'user' ? 'actor' : url.searchParams.get('identity')))
          && (!url.searchParams.get('result') || row.success === (url.searchParams.get('result') === 'success'))) } });
        if (url.pathname.startsWith('/api/bytedcli-daily')) {
          if (request.method() !== 'GET') { expect(request.headers()['x-botmux-csrf']).toBe('fixture-csrf'); writes.push(request.postDataJSON()); }
          let status = 0, body = '';
          await handleBytedcliDailyApi({ method: request.method() } as never, { writeHead: (code: number) => { status = code; }, end: (value: string) => { body = value; } } as never,
            url, { hostAdmin: true, csrfValid: true, dataDir: root, store, validateBot: () => {}, now: () => now,
              readAdmins: () => ({ complete: true, admins: [{ unionId: 'on_owner', label: '示例管理员' }] }), readBody: async () => request.postDataJSON() });
          if (url.pathname.endsWith('/generate') && status === 202) await runtime.tick();
          return route.fulfill({ status, contentType: 'application/json', body });
        }
        return route.fulfill({ status: 404 });
      });
      const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message)); await page.goto('http://filtered-report.test/#/bytedcli-audit');
      await page.getByLabel('机器人 App ID', { exact: true }).selectOption(bot); await page.getByText('定时失败报告与 owner 审批', { exact: true }).click();
      await page.getByRole('button', { name: '生成并投递', exact: true }).waitFor();
      for (const [identity, result, id] of [['none', 'failure', 'no-identity'], ['machine', 'failure', 'machine-failed'], ['user', 'success', 'user-success']]) {
        await page.getByLabel('会话 ID', { exact: true }).fill('session-A'); await page.getByLabel('执行身份', { exact: true }).selectOption(identity); await page.getByLabel('调用结果', { exact: true }).selectOption(result);
        const start = delivered.length; await page.getByRole('button', { name: '生成并投递', exact: true }).click();
        await expect.poll(() => delivered.length).toBe(start + 1); const report = delivered.at(-1);
        expect(writes.at(-1).filters).toEqual({ session: 'session-A', identity, result });
        expect(report.filters).toEqual(writes.at(-1).filters); expect(report.items.flatMap((i: any) => i.invocations.map((v: any) => v.requestId))).toEqual([id]);
        const card = buildBytedcliDailyCard(report, 0), form = card.body.elements.find(e => e.tag === 'form') as any;
        expect(!!form).toBe(identity === 'none' && result === 'failure');
        await expect.poll(() => page.locator('.bytedcli-daily-generate').getAttribute('aria-busy'), { timeout: 10000 }).toBe('false');
        expect(await page.locator('.bytedcli-daily-generate').getByRole('alert').count()).toBe(0);
      }
      await page.getByLabel('执行身份', { exact: true }).selectOption('none'); await page.getByLabel('调用结果', { exact: true }).selectOption('failure');
      await page.getByRole('button', { name: '保存报告设置', exact: true }).click();
      await expect.poll(() => store.settings(bot).settings.filters).toEqual({ session: 'session-A', identity: 'none', result: 'failure' });
      expect(errors).toEqual([]);
      if (process.env.BOTMUX_TEST_WRITE_SCREENSHOTS === '1') { const directory = join(process.cwd(), 'docs/assets/bytedcli-daily'); mkdirSync(directory, { recursive: true });
        const height = await page.locator('.bytedcli-audit-page').evaluate(element => element.scrollHeight);
        await page.setViewportSize({ width, height: Math.ceil(height) + 30 });
        await page.screenshot({ path: join(directory, `filtered-${width}.png`), fullPage: true }); }
      await context.close();
    }
  } finally { await browser.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
}, 90_000);
