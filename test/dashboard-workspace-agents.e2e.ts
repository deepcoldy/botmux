import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

// 非文本断言：读取真实 Dashboard CSS 交给 Chromium，验证编辑、保存、关闭保护与响应式布局，不断言源码文本。
describe('workspace AGENTS.md editor', () => {
  let browser: Browser;
  let script: string;
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8');
  beforeAll(async () => {
    const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {WorkspaceAgentsEditor, WorkspaceAgentsDialogHost} from './src/dashboard/web/workspace-agents-editor.tsx';
      import {BotDefaultsPage} from './src/dashboard/web/bot-defaults-page.tsx';
      import {store} from './src/dashboard/web/store.ts';
      import {ConfirmModalRoot} from './src/dashboard/web/confirm-modal.tsx';
      import {ui} from './src/dashboard/web/ui.ts';
      ui.setLocale('zh');
      window.workspaceStore = store;
      createRoot(document.querySelector('main')).render(<>{window.workspaceProfile
        ? <BotDefaultsPage/>
        : <WorkspaceAgentsDialogHost><WorkspaceAgentsEditor appId="cli_test" autoWorktree/></WorkspaceAgentsDialogHost>}<ConfirmModalRoot/></>);
    ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });

  async function setup(page: Page, options: { exists?: boolean; fail?: boolean; content?: string; profile?: boolean } = {}) {
    const calls: Array<{ method: string; body?: Record<string, unknown>; csrf?: string }> = [];
    let content = options.content ?? '# 项目约定\n\n- 使用 bun 构建与运行测试\n- 修改前评估跨 CLI 和跨平台影响\n';
    let exists = options.exists ?? true;
    let revision = 'v1';
    await page.route('http://workspace-agents.test/', route => route.fulfill({ contentType: 'text/html',
      body: '<html lang="zh" data-theme="dark"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"></head><body><main class="bot-defaults-page"></main></body></html>' }));
    await page.route('http://workspace-agents.test/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/bots') return route.fulfill({ json: { bots: [{ larkAppId: 'cli_test', botName: 'Fixture', cliId: 'codex', defaultWorkingDir: '/srv/project' }] } });
      if (path === '/api/agents') return route.fulfill({ json: { agents: [], links: {} } });
      if (path.endsWith('/session-env')) return route.fulfill({ json: { ok: true, scope: path === '/api/session-env' ? 'global' : 'bot',
        rows: [], conflicts: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [] } });
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/bots/cli_test/workspace-agents', route => {
      const request = route.request();
      const call = { method: request.method(), body: request.method() === 'PUT' ? request.postDataJSON() : undefined,
        csrf: request.headers()['x-botmux-csrf'] };
      calls.push(call);
      if (request.method() === 'PUT') {
        if (options.fail) return route.fulfill({ status: 409, json: { ok: false, error: 'agents_changed' } });
        content = call.body!.content;
        exists = true;
        revision = 'v2';
      }
      return route.fulfill({ json: { ok: true, path: '/srv/project/AGENTS.md', directoryRevision: 'directory',
        revision, exists, content: exists ? content : '', maxBytes: 256 * 1024 } });
    });
    await page.goto('http://workspace-agents.test/');
    await page.evaluate(profile => { (window as any).workspaceProfile = profile; }, options.profile === true);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    return calls;
  }

  it('loads only when opened, previews Markdown and writes the exact edited text with concurrency tokens and CSRF', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      const calls = await setup(page);
      expect(calls).toHaveLength(0);
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.locator('[data-workspace-agents-preview] h1').waitFor();
      expect(calls.map(call => call.method)).toEqual(['GET']);
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      const content = '# 项目约定\n\n- 使用 bun run build\n- 变更后运行相关测试\n';
      await source.fill(content);
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1]).toEqual({ method: 'PUT', csrf: 'fixture-csrf', body: { content, expectedContent: content, revision: 'v1', directoryRevision: 'directory' } });
      expect(await page.locator('[data-action="save-workspace-agents"]').isDisabled()).toBe(true);
      mkdirSync('docs/assets/workspace-agents', { recursive: true });
      if (process.env.BOTMUX_WORKSPACE_AGENTS_SCREENSHOTS === '1') await page.screenshot({ path: 'docs/assets/workspace-agents/desktop.png' });
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      expect(await page.locator('dialog.workspace-agents-dialog').count()).toBe(0);
    } finally { await page.close(); }
  });

  it('preserves a conflicted draft, asks before reloading or closing, and fits a narrow viewport', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 640 }, isMobile: true, hasTouch: true });
    try {
      const calls = await setup(page, { fail: true });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.fill('draft kept');
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('alert').filter({ hasText: '草稿已保留' }).waitFor();
      expect(await source.inputValue()).toBe('draft kept');
      await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
      await page.locator('#confirm-modal-message').waitFor();
      await page.locator('.confirm-modal-footer .btn-cancel').click();
      expect(calls.map(call => call.method)).toEqual(['GET', 'PUT']);
      expect(await source.inputValue()).toBe('draft kept');
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.locator('#confirm-modal-message').waitFor();
      await page.locator('.confirm-modal-footer .btn-cancel').click();
      expect(await source.inputValue()).toBe('draft kept');
      const box = await page.locator('dialog.workspace-agents-dialog').boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);
      expect(box!.y + box!.height).toBeLessThanOrEqual(640);
      const saveBox = await page.locator('[data-action="save-workspace-agents"]').boundingBox();
      expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(640);
      if (process.env.BOTMUX_WORKSPACE_AGENTS_SCREENSHOTS === '1') await page.screenshot({ path: 'docs/assets/workspace-agents/mobile.png' });
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.locator('.confirm-modal-footer .btn-danger').click();
      expect(await page.locator('dialog.workspace-agents-dialog').count()).toBe(0);
    } finally { await page.close(); }
  });

  it('creates a missing file and never loads Markdown images or raw HTML', async () => {
    const page = await browser.newPage();
    try {
      const calls = await setup(page, { exists: false });
      const resources: string[] = [];
      page.on('request', request => { if (request.url().includes('tracking.test')) resources.push(request.url()); });
      await page.locator('[data-action="open-workspace-agents"]').click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.waitFor();
      expect(await source.inputValue()).toBe('');
      await source.fill('![image](https://tracking.test/x)\n<script>window.pwned=true</script>');
      await page.getByRole('button', { name: '预览', exact: true }).click();
      expect(await page.locator('[data-workspace-agents-preview] img').count()).toBe(0);
      expect(await page.locator('[data-workspace-agents-preview] script').count()).toBe(0);
      expect(resources).toEqual([]);
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1].body?.content).toContain('<script>');
      expect(await page.locator('[data-action="save-workspace-agents"]').isDisabled()).toBe(true);
    } finally { await page.close(); }
  });

  it('keeps the native editor and draft mounted across a real profile SSE refresh', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      const calls = await setup(page, { profile: true });
      await page.locator('#bd-tab-common[aria-selected="true"]').waitFor();
      expect(await page.locator('[data-action="open-workspace-agents"]').count()).toBe(0);
      await page.locator('#bd-tab-advanced').click();
      await page.locator('[data-action="open-workspace-agents"]').waitFor();
      if (process.env.BOTMUX_WORKSPACE_AGENTS_SCREENSHOTS === '1') {
        await page.locator('#bd-section-workspace-agents').screenshot({ path: 'docs/assets/workspace-agents/advanced-section.png' });
      }
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.fill('draft survives profile refresh');
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/bots');
      await page.evaluate(() => (window as any).workspaceStore.applySse('bots.changed', {}));
      await refreshed;
      expect(await source.inputValue()).toBe('draft survives profile refresh');
      expect(await page.locator('dialog.workspace-agents-dialog').isVisible()).toBe(true);
      expect(calls.map(call => call.method)).toEqual(['GET']);
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1].body?.content).toBe('draft survives profile refresh');
    } finally { await page.close(); }
  });
});
