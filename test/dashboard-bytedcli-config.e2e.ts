import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import type { BytedcliCommandRegistry } from '../src/core/bytedcli-config-types.js';

export function bytedcliConfigBrowserFixture(): BytedcliCommandRegistry {
  return {
    schema: 'botmux.bytedcli-command-registry.v3', cliVersion: '0.199.0', catalogVersion: 'fixture-2026.12',
    grammar: { schema: 'botmux.bytedcli-operation-catalog.v1', cliVersion: '0.199.0', catalogVersion: 'fixture-2026.12',
      validators: {}, commonFlags: [], entries: [
        { id: 'base.status', path: ['base', 'status'], aliases: [], effect: 'read', flags: [] },
        { id: 'auth.status', path: ['auth', 'status'], aliases: [], effect: 'auth', flags: [] },
        { id: 'help.root', path: [], aliases: [], effect: 'help', flags: [] },
      ], adapters: [{ id: 'git.push', path: ['git', 'push'], aliases: [], effect: 'write', execution: 'host-git', allowedFlags: [] }] },
    business: [{ id: 'slardar.web.data.get', path: ['slardar', 'web', 'data', 'get'], aliases: [], effect: 'read', execution: 'isolated-native',
      flags: { '--ev-type': { type: 'string', enum: ['view'], minLength: 1, maxLength: 256 }, '--page-size': { type: 'integer', minimum: 1, maximum: 100 } },
      required: ['--ev-type'], positional: [], condition: 'Fixture event query', inputFlags: [] }],
    apis: [{ id: 'fixture.api.read', effect: 'read', realm: 'bytecloud', input: { type: 'object', properties: {}, additionalProperties: false }, request: {}, invocations: [] }],
    custom: [{ id: 'custom.fixture.inspect', botAppId: 'cli_fixture', declaration: { path: ['fixture', 'inspect'], rule: 'actor', effect: 'unknown' } }],
    unmatched: { effect: 'unknown', identity: 'actor' },
  } as BytedcliCommandRegistry;
}

// 非文本断言：把真实 React 页面与 CSS 交给浏览器，验证宿主配置请求、草稿、冲突、导入导出和窄屏布局。
it('edits all registry sources, preserves drafts on conflict, imports/exports and restores versions on desktop and mobile', async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { renderBytedcliConfigPage } from './src/dashboard/web/bytedcli-config-page.tsx';
    renderBytedcliConfigPage(document.getElementById('root'));
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' },
    // 非文本断言：变异只改变交给浏览器的模块，仍由真实交互断言守卫行为；不改共享工作区。
    plugins: process.env.BOTMUX_TEST_CONFIG_MUTATION === 'drop-validation' ? [{ name: 'config-save-mutation', setup(builder) {
      builder.onLoad({ filter: /bytedcli-config-page\.tsx$/ }, args => ({ loader: 'tsx',
        contents: readFileSync(args.path, 'utf8').replace('disabled={busy || !dirty || validation?.draft !== draft || !registry}',
          'disabled={busy || !dirty || !registry}'), }));
    } }] : [],
  });
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8')
    + readFileSync('src/dashboard/web/bytedcli-config.css', 'utf8');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      await context.addInitScript(() => localStorage.setItem('botmux.dashboard.locale', 'zh'));
      const original = bytedcliConfigBrowserFixture();
      let registry = structuredClone(original), revision = 'control-1', storeRevision = 'store-1', failedRead = true, conflict = true, forbidden = false;
      const saved: any[] = [], restored: any[] = [], validated: any[] = [], csrfHeaders: string[] = [];
      // The control CAS revision and the raw content revision are distinct
      // namespaces in the real API; history rows are keyed by the latter.
      const snapshot = () => ({ registry, revision, storeRevision, migration: { state: 'migrated' }, history: [
        { revision: storeRevision, createdAt: '2026-12-17T08:00:00.000Z' }, { revision: 'store-0', createdAt: '2026-12-16T08:00:00.000Z' },
        { revision: 'store-incompatible', createdAt: '2026-12-15T08:00:00.000Z', valid: false },
      ] });
      await context.route('http://bytedcli-config.test/**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (request.method() !== 'GET' && path.startsWith('/api/bytedcli-config')) {
          csrfHeaders.push(request.headers()['x-botmux-csrf'] ?? '');
        }
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="test-csrf-token"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>' });
        if (path === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
        if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (path === '/api/bytedcli-config/validate') {
          const payload = request.postDataJSON();
          validated.push(payload);
          const candidate = payload.registry;
          return route.fulfill({ json: { valid: true, registry: candidate,
            changes: JSON.stringify(candidate) === JSON.stringify(registry) ? [] : [{ kind: 'modified', id: 'slardar.web.data.get', detail: 'event values changed' }] } });
        }
        if (path === '/api/bytedcli-config/rollback') {
          restored.push(request.postDataJSON()); registry = structuredClone(original); revision = 'revision-restored';
          return route.fulfill({ json: snapshot() });
        }
        if (path === '/api/bytedcli-config') {
          if (forbidden) return route.fulfill({ status: 403, json: { error: 'admin_required' } });
          if (request.method() === 'PUT') {
            saved.push(request.postDataJSON());
            if (conflict) { conflict = false; revision = 'revision-2'; return route.fulfill({ status: 409, json: { error: 'config_changed' } }); }
            registry = request.postDataJSON().registry; revision = 'revision-3';
            return route.fulfill({ json: snapshot() });
          }
          if (failedRead) { failedRead = false; return route.fulfill({ status: 503, json: { error: 'fixture_unavailable' } }); }
          return route.fulfill({ json: snapshot() });
        }
        return route.fulfill({ status: 404 });
      });
      const page = await context.newPage(), errors: string[] = [];
      async function screenshot(name: string): Promise<void> {
        if (!process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) return;
        mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
        const height = await page.locator('.bytedcli-config-page').evaluate(element => element.scrollHeight);
        await page.setViewportSize({ width, height: Math.ceil(height) + 30 });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `${name}-${width}.png`), fullPage: true });
        await page.setViewportSize({ width, height: 900 });
      }
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('http://bytedcli-config.test/#/bytedcli-config');
      await page.getByRole('alert').waitFor();
      await page.getByRole('button', { name: '重新读取', exact: true }).click();
      await expect.poll(() => page.locator('tbody tr').count()).toBe(7);
      const scope = page.getByRole('note', { name: '生效范围', exact: true });
      const bounds = await scope.boundingBox();
      expect(bounds).not.toBeNull(); expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(900);
      const apiExecution = await page.locator('tr[data-command-id="fixture.api.read"] td').nth(3).innerText();
      for (const id of ['auth.status', 'help.root']) {
        expect(await page.locator(`tr[data-command-id="${id}"] td`).nth(3).innerText()).toBe(apiExecution);
      }
      const nativeExecution = await page.locator('tr[data-command-id="base.status"] td').nth(3).innerText();
      const gitExecution = await page.locator('tr[data-command-id="git.push"] td').nth(3).innerText();
      expect(nativeExecution).not.toBe(apiExecution); expect(gitExecution).not.toBe(apiExecution); expect(gitExecution).not.toBe(nativeExecution);
      expect(await page.locator('textarea:visible').count()).toBe(0);
      expect(await page.locator('tbody tr[data-source="custom"]').innerText()).toContain('cli_fixture');
      expect(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled()).toBe(true);
      // Control CAS revision (control-1) and raw content revision (store-1) are
      // different namespaces; the active HISTORY row is keyed by the latter and
      // must show 当前 with no rollback action, while the older row offers one.
      const currentHistoryRow = page.locator('.bytedcli-config-history-row', { hasText: 'store-1' });
      await currentHistoryRow.getByText('当前', { exact: true }).waitFor();
      expect(await currentHistoryRow.getByRole('button', { name: '恢复此版本: store-1' }).count()).toBe(0);
      await page.getByRole('button', { name: '恢复此版本: store-0', exact: true }).waitFor();
      const invalidHistoryRow = page.locator('.bytedcli-config-history-row', { hasText: 'store-incompatible' });
      expect(await invalidHistoryRow.getByRole('button', { name: '恢复此版本: store-incompatible', exact: true }).isDisabled()).toBe(true);
      expect(await page.getByRole('button', { name: '恢复此版本: store-0', exact: true }).isEnabled()).toBe(true);
      expect(restored).toHaveLength(0);
      const geometry = await page.locator('.bytedcli-config-filters').evaluate(element => ({
        width: document.documentElement.scrollWidth, viewport: innerWidth,
        clipped: [...element.querySelectorAll('input,select')].some(field => field.getBoundingClientRect().right > innerWidth),
      }));
      expect(geometry.clipped).toBe(false); expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
      await screenshot('bytedcli-config-list');
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: '导出 JSON', exact: true }).click();
      const download = await downloadPromise;
      expect(JSON.parse(readFileSync((await download.path())!, 'utf8'))).toEqual(original);
      await page.getByRole('button', { name: '查看 / 编辑: slardar.web.data.get', exact: true }).click();
      const choices = page.getByLabel('--ev-type: 允许的值（逗号分隔，留空允许自由字符串）');
      await choices.fill('view, http,');
      expect(await choices.inputValue()).toBe('view, http,');
      await choices.fill('');
      await page.getByRole('button', { name: '校验并比较', exact: true }).click();
      await page.getByText('校验通过', { exact: true }).waitFor();
      expect(await page.getByRole('region', { name: '配置差异', exact: true }).innerText()).toContain('event values changed');
      await screenshot('bytedcli-config-edit');
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await page.getByRole('alert').waitFor();
      expect(await choices.inputValue()).toBe('');
      expect(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled()).toBe(true);
      await page.getByRole('button', { name: '重新读取', exact: true }).click();
      await page.getByText('已读取最新版本，保留了页面草稿。请重新校验差异。', { exact: true }).waitFor();
      expect(await choices.inputValue()).toBe('');
      await page.getByRole('button', { name: '校验并比较', exact: true }).click();
      await page.getByText('校验通过', { exact: true }).waitFor();
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await page.getByText('配置已保存并生效。', { exact: true }).waitFor();
      expect(saved).toHaveLength(2); expect(saved[1].expectedRevision).toBe('revision-2');
      // Every mutating request must carry the CSRF ticket the SPA shell minted;
      // the host rejects missing tokens with control_csrf_invalid.
      expect(csrfHeaders.length).toBeGreaterThan(0);
      expect(csrfHeaders.every(header => header === 'test-csrf-token')).toBe(true);
      expect(saved[1].registry.business[0].flags['--ev-type']).toEqual({ type: 'string', minLength: 1, maxLength: 256 });
      expect(saved[1].registry.apis).toEqual(original.apis); expect(saved[1].registry.custom).toEqual((original as any).custom);
      await page.getByLabel('导入 JSON', { exact: true }).setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{broken') });
      await page.getByText('配置 JSON 无效，请修正后再校验。', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: '校验并比较', exact: true }).isDisabled()).toBe(true);
      const imported = structuredClone(original); (imported as any).business[0].effect = 'write';
      await page.getByLabel('导入 JSON', { exact: true }).setInputFiles({ name: 'registry.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)) });
      await expect.poll(() => page.locator('tbody tr[data-command-id="slardar.web.data.get"]').innerText()).toContain('写入');
      await page.getByRole('button', { name: '恢复此版本: store-0', exact: true }).click();
      await page.getByRole('button', { name: '确认恢复', exact: true }).click();
      await page.getByText('历史版本已恢复。', { exact: true }).waitFor();
      expect(restored).toEqual([{ revision: 'store-0', expectedRevision: 'revision-3' }]);
      await page.getByLabel('声明类型', { exact: true }).selectOption('custom');
      await page.getByRole('button', { name: '新增命令', exact: true }).click();
      await page.getByLabel('命令 ID', { exact: true }).fill('custom.new-inspect');
      await page.getByLabel('命令路径', { exact: true }).fill('new-service inspect');
      await page.getByRole('button', { name: '校验并比较', exact: true }).click();
      await page.getByText('校验通过', { exact: true }).waitFor();
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await page.getByText('配置已保存并生效。', { exact: true }).waitFor();
      expect(saved[2].registry.custom[1]).toMatchObject({ id: 'custom.new-inspect', declaration: { path: ['new-service', 'inspect'], rule: 'actor', effect: 'unknown' } });
      // Switching a managed API's effect must sync request.effect; otherwise the
      // host's assertConfiguredSkillApiDefinitions rejects the draft.
      await page.getByLabel('声明类型', { exact: true }).selectOption('apis');
      await page.getByRole('button', { name: '查看 / 编辑: fixture.api.read', exact: true }).click();
      const apiPanel = page.locator('.bytedcli-config-details');
      await apiPanel.locator('select[aria-label="读写效果"]').selectOption('write');
      await page.getByRole('button', { name: '校验并比较', exact: true }).click();
      await page.getByText('校验通过', { exact: true }).waitFor();
      const apiPayload = validated.at(-1)!.registry.apis.find((api: any) => api.id === 'fixture.api.read');
      expect(apiPayload.effect).toBe('write');
      expect(apiPayload.request.effect).toBe('write');
      forbidden = true;
      await page.getByRole('button', { name: '重新读取', exact: true }).click();
      await page.getByRole('alert').waitFor();
      expect(await page.locator('tbody tr').count()).toBe(0);
      expect(await page.getByRole('button', { name: '导出 JSON', exact: true }).count()).toBe(0);
      expect(errors).toEqual([]); await context.close();
    }
  } finally { await browser.close(); }
}, 60_000);

// 非文本断言：将真实页面与 CSS 交给浏览器，验证长列表点击后的可见反馈与键盘焦点。
it.each([1280, 390])('reveals and focuses command details from a long list at viewport width %s', async width => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { renderBytedcliConfigPage } from './src/dashboard/web/bytedcli-config-page.tsx';
    renderBytedcliConfigPage(document.getElementById('root'));
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' } });
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8')
    + readFileSync('src/dashboard/web/bytedcli-config.css', 'utf8');
  const registry: BytedcliCommandRegistry = { ...bytedcliConfigBrowserFixture(), business: Array.from({ length: 60 }, (_, index) => ({ id: `fixture.read.${index}`, path: ['fixture', 'read', String(index)],
    aliases: [], effect: 'read', execution: 'isolated-native', flags: {}, required: [], positional: [], condition: 'Fixture command', inputFlags: [] })) };
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    await context.addInitScript(() => localStorage.setItem('botmux.dashboard.locale', 'zh'));
    let writes = 0;
    await context.route('http://bytedcli-config.test/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><main id="root" style="height:900px;overflow:auto"></main><script type="module" src="/entry.js"></script></body></html>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (path === '/api/bytedcli-config' && request.method() === 'GET') return route.fulfill({ json: {
        registry, revision: 'long-list', migration: { state: 'configured' }, history: [] } });
      writes++; return route.fulfill({ status: 405 });
    });
    const page = await context.newPage(), errors: string[] = [];
    page.setDefaultTimeout(5_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://bytedcli-config.test/#/bytedcli-config');
    await expect.poll(() => page.locator('tbody tr[data-command-id]').count()).toBe(50);
    const first = page.getByRole('button', { name: '查看 / 编辑: fixture.read.0', exact: true });
    const panel = page.locator('.bytedcli-config-details');
    const assertEditorVisible = async () => {
      await expect.poll(() => panel.evaluate(element => {
        const heading = element.querySelector('h3')!.getBoundingClientRect();
        return heading.top >= 0 && heading.bottom <= innerHeight && element.contains(document.activeElement);
      })).toBe(true);
    };
    await first.click();
    await assertEditorVisible();
    expect(await panel.getByRole('heading').innerText()).toBe('fixture read 0');
    if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
      mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
      await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `command-details-open-${width}.png`) });
    }

    // Clicking the same command again after scrolling back to the list must
    // produce visible feedback even while its editor is already selected.
    await first.click();
    await assertEditorVisible();
    await panel.getByRole('button', { name: '关闭详情', exact: true }).click();
    await expect.poll(() => panel.count()).toBe(0);
    await expect.poll(() => first.evaluate(element => document.activeElement === element)).toBe(true);
    await page.getByRole('button', { name: '查看 / 编辑: fixture.read.1', exact: true }).click();
    await assertEditorVisible();
    expect(await panel.getByRole('heading').innerText()).toBe('fixture read 1');
    await panel.getByRole('button', { name: '关闭详情', exact: true }).click();
    await page.getByRole('button', { name: '新增命令', exact: true }).click();
    await assertEditorVisible();
    expect(await panel.getByLabel('命令 ID', { exact: true }).inputValue()).toBe('new.command');
    expect(writes).toBe(0); expect(errors).toEqual([]);
    if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
      mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
      await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `command-details-long-list-${width}.png`) });
    }
    await context.close();
  } finally { await browser.close(); }
}, 30_000);
