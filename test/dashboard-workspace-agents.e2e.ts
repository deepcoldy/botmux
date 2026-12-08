import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Locator, type Page } from 'playwright';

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
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'], ignoreDefaultArgs: ['--hide-scrollbars'] });
  });
  afterAll(async () => { await browser?.close(); });

  async function setup(page: Page, options: { exists?: boolean; fail?: boolean; content?: string; profile?: boolean;
    readGate?: Promise<void>; gatedRead?: number } = {}) {
    const calls: Array<{ method: string; body?: Record<string, unknown>; csrf?: string }> = [];
    let content = options.content ?? '# 项目约定\n\n- 使用 bun 构建与运行测试\n- 修改前评估跨 CLI 和跨平台影响\n';
    let exists = options.exists ?? true;
    let revision = 'v1';
    let readCount = 0;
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
    await page.route('**/api/bots/cli_test/workspace-agents', async route => {
      const request = route.request();
      const call = { method: request.method(), body: request.method() === 'PUT' ? request.postDataJSON() : undefined,
        csrf: request.headers()['x-botmux-csrf'] };
      calls.push(call);
      if (request.method() === 'GET' && ++readCount === (options.gatedRead ?? 1)) await options.readGate;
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

  async function settleScroll(source: Locator): Promise<void> {
    // Keyboard scrolling may emit intermediate scrollend events. Wait for
    // actual scroll activity to stop, including any correction after restore.
    await source.evaluate(el => new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => { el.removeEventListener('scroll', schedule); resolve(); };
      const schedule = () => { clearTimeout(timer); timer = setTimeout(finish, 180); };
      el.addEventListener('scroll', schedule); schedule();
    }));
  }

  async function expectCaretVisible(source: Locator): Promise<void> {
    const caret = await source.evaluate(el => {
      const field = el as HTMLTextAreaElement;
      const style = getComputedStyle(field);
      const edge = field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd;
      const y = parseFloat(style.paddingTop) + (field.value.slice(0, edge).split('\n').length - 1) * parseFloat(style.lineHeight) - field.scrollTop;
      return { y, bottom: y + parseFloat(style.lineHeight), height: field.clientHeight };
    });
    expect(caret.y).toBeGreaterThanOrEqual(0); expect(caret.bottom).toBeLessThanOrEqual(caret.height);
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

  it('maximizes the same source editor while preserving draft, selection, scroll and undo history', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    try {
      const original = Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n');
      const calls = await setup(page, { content: original });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      const dialog = page.locator('dialog.workspace-agents-dialog');
      const normalBox = await dialog.boundingBox();
      await source.press('ControlOrMeta+End');
      await source.press('Enter');
      await source.pressSequentially('new rule');
      const draft = await source.inputValue();
      await source.evaluate(el => {
        (window as any).originalAgentsSource = el;
        el.setSelectionRange(100, 140, 'backward');
        el.scrollTop = 600;
      });
      for (let i = 0; i < 2; i++) {
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        const fullBox = await dialog.boundingBox();
        expect(fullBox).toMatchObject({ x: 0, y: 0, width: 1280, height: 900 });
        expect(await source.evaluate(el => ({ same: el === (window as any).originalAgentsSource,
          start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection,
          scroll: el.scrollTop, focused: el === document.activeElement })))
          .toEqual({ same: true, start: 100, end: 140, direction: 'backward', scroll: 600, focused: true });
        expect(await source.inputValue()).toBe(draft);
        expect(await source.evaluate(el => getComputedStyle(el).resize)).toBe('none');
        if (i === 0 && process.env.BOTMUX_WORKSPACE_AGENTS_SCREENSHOTS === '1') {
          await page.screenshot({ path: 'docs/assets/workspace-agents/desktop-fullscreen.png' });
        }
        await page.getByRole('button', { name: '还原', exact: true }).click();
        expect(await dialog.boundingBox()).toEqual(normalBox);
        expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop })))
          .toEqual({ start: 100, end: 140, scroll: 600 });
      }
      expect(calls.map(call => call.method)).toEqual(['GET']);
      await source.press('ControlOrMeta+z');
      expect(await source.inputValue()).not.toBe(draft);
      await source.press('ControlOrMeta+Shift+z');
      expect(await source.inputValue()).toBe(draft);
      await source.press('ControlOrMeta+s');
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1].body?.content).toBe(draft);
    } finally { await page.close(); }
  });

  it.each(['source', 'preview'] as const)('restores a clamped bottom position in %s and respects scrolling in fullscreen', async view => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      const calls = await setup(page, { content: Array.from({ length: 45 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.locator('[data-workspace-agents-preview]').waitFor();
      if (view === 'source') await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const scroller = page.locator(view === 'source' ? '[data-workspace-agents-source]' : '.workspace-agents-body');
      await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const originalTop = await scroller.evaluate(el => el.scrollTop);
      expect(originalTop).toBeGreaterThan(0);
      for (let i = 0; i < 2; i++) {
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        expect(await scroller.evaluate(el => el.scrollTop)).toBeLessThan(originalTop);
        if (i === 0) await page.getByRole('button', { name: '还原', exact: true }).click();
        else {
          // Additional viewport changes must not replace the unclamped bookmark.
          await page.setViewportSize({ width: 1100, height: 900 });
          await page.waitForFunction(() => document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().height === 900);
          await page.setViewportSize({ width: 1100, height: 800 });
          await page.waitForFunction(() => document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().height === 800);
          await page.keyboard.press('Escape');
        }
        expect(await scroller.evaluate(el => el.scrollTop)).toBe(originalTop);
      }
      // Explicit reading changes in fullscreen must take precedence over the bookmark.
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const fullTop = await scroller.evaluate(el => el.scrollTop);
      await scroller.hover();
      await page.mouse.wheel(0, -100);
      await page.waitForFunction(({ selector, top }) => document.querySelector(selector)!.scrollTop < top,
        { selector: view === 'source' ? '[data-workspace-agents-source]' : '.workspace-agents-body', top: fullTop });
      const changedTop = await scroller.evaluate(el => el.scrollTop);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(changedTop);
      expect(calls.map(call => call.method)).toEqual(['GET']);
    } finally { await page.close(); }
  });

  it('preserves the source bookmark across horizontal reflow and subsequent reading changes', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 45 }, (_, i) => `- row ${i} ${'word '.repeat(55)}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.evaluate(el => { el.scrollTop = el.scrollHeight; });
      let desiredTop = await source.evaluate(el => el.scrollTop);
      for (let i = 0; i < 2; i++) {
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        if (i === 0) await page.getByRole('button', { name: '编辑源码', exact: true }).click();
        else {
          const beforeWheel = await source.evaluate(el => el.scrollTop);
          await source.hover();
          await page.mouse.wheel(0, -180);
          await page.waitForFunction(top => document.querySelector('[data-workspace-agents-source]')!.scrollTop < top, beforeWheel);
          desiredTop = await source.evaluate(el => el.scrollTop);
        }
        const fullTop = await source.evaluate(el => el.scrollTop);
        await page.setViewportSize({ width: 1600, height: 800 });
        await page.waitForFunction(top => document.querySelector('[data-workspace-agents-source]')!.scrollTop < top, fullTop);
        await page.setViewportSize({ width: 1100, height: 800 });
        await page.waitForFunction(() => document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().width === 1100);
        await page.getByRole('button', { name: '还原', exact: true }).click();
        expect(await source.evaluate(el => el.scrollTop)).toBe(desiredTop);
      }
    } finally { await page.close(); }
  });

  it.each(['restore', 'resize', 'read', 'scrollbar', 'reload', 'view', 'reopen'] as const)('preserves independent preview code-block bookmarks: %s', async action => {
    const page = await browser.newPage({ viewport: { width: 1600, height: 800 } });
    try {
      const content = `\`\`\`text\n${'abcdefghijklmnop'.repeat(12)}\n\`\`\`\n\n\`\`\`text\n${'abcdefghijklmnop'.repeat(40)}\n\`\`\``;
      await setup(page, { content });
      await page.locator('[data-action="open-workspace-agents"]').click();
      const blocks = page.locator('[data-workspace-agents-preview] pre');
      await blocks.first().waitFor();
      await blocks.evaluateAll(elements => elements.forEach(el => { el.scrollLeft = el.scrollWidth; }));
      await blocks.evaluateAll(elements => { (window as any).originalPreviewBlocks = elements; });
      const original = await blocks.evaluateAll(elements => elements.map(el => el.scrollLeft));
      expect(original.every(left => left > 0)).toBe(true);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      expect(await blocks.evaluateAll(elements => elements.every((el, index) => el === (window as any).originalPreviewBlocks[index]))).toBe(true);
      expect(await blocks.first().evaluate(el => el.scrollLeft)).toBe(0);
      let expected = [...original];
      if (action === 'read') {
        const block = blocks.nth(1);
        const before = await block.evaluate(el => el.scrollLeft);
        await block.hover(); await page.mouse.wheel(-300, 0);
        await page.waitForFunction(top => document.querySelectorAll('[data-workspace-agents-preview] pre')[1].scrollLeft < top, before);
        expected[1] = await block.evaluate(el => el.scrollLeft);
      } else if (action === 'scrollbar') {
        expected[1] = await blocks.nth(1).evaluate(el => {
          const box = el.getBoundingClientRect();
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse',
            clientX: box.left + 20, clientY: box.bottom - 2 }));
          el.scrollLeft -= 300;
          window.dispatchEvent(new PointerEvent('pointerup'));
          return el.scrollLeft;
        });
      } else if (action === 'resize') {
        await page.setViewportSize({ width: 2000, height: 900 });
        await page.waitForFunction(() => document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().width === 2000);
        await page.setViewportSize({ width: 1600, height: 800 });
      } else if (action === 'reload') {
        await page.route('**/api/bots/cli_test/workspace-agents', route => route.fulfill({ json: { ok: true,
          path: '/srv/project/AGENTS.md', directoryRevision: 'directory', revision: 'v2', exists: true,
          content: `\`\`\`text\nNEW ${'long-code '.repeat(250)}\n\`\`\``, maxBytes: 256 * 1024 } }));
        await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('[data-workspace-agents-preview] pre')?.textContent?.startsWith('NEW'));
        expected = [0];
      } else if (action === 'view') {
        await page.getByRole('button', { name: '编辑源码', exact: true }).click();
        await page.getByRole('button', { name: '预览', exact: true }).click(); expected = [0, 0];
      } else if (action === 'reopen') {
        await page.getByRole('button', { name: '关闭', exact: true }).click();
        await page.locator('[data-action="open-workspace-agents"]').click();
        await blocks.first().waitFor(); expected = [0, 0];
      }
      if (action !== 'reopen') await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await blocks.evaluateAll(elements => elements.map(el => el.scrollLeft))).toEqual(expected);
    } finally { await page.close(); }
  });

  it.each(['initial', 'reload'] as const)('rebuilds the fullscreen bookmark after %s loading replaces its contents', async phase => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    let release!: () => void;
    const readGate = new Promise<void>(resolve => { release = resolve; });
    try {
      const content = Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n');
      await setup(page, { content, exists: phase !== 'initial', readGate, gatedRead: phase === 'reload' ? 2 : 1 });
      await page.locator('[data-action="open-workspace-agents"]').click();
      if (phase === 'reload') {
        await page.getByRole('button', { name: '编辑源码', exact: true }).click();
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
        await page.locator('[data-workspace-agents-source]').waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '还原', exact: true }).click();
      }
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      release();
      const source = page.locator('[data-workspace-agents-source]');
      await source.waitFor();
      await source.fill(`${content}\nEDIT`);
      await source.evaluate(el => { el.scrollTop = 0; });
      await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      const readingTop = await source.evaluate(el => el.scrollTop);
      const draft = await source.inputValue();
      const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }));
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => el.scrollTop)).toBe(readingTop);
      expect(await source.inputValue()).toBe(draft);
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }))).toEqual(selection);
    } finally { release(); await page.close(); }
  });

  it.each(['initial', 'reload'] as const)('rebuilds the fullscreen preview bookmark after %s loading', async phase => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    let release!: () => void;
    const readGate = new Promise<void>(resolve => { release = resolve; });
    try {
      const content = Array.from({ length: 150 }, (_, i) => `## Rule ${i}\n\nText\n`).join('\n');
      await setup(page, { content, readGate, gatedRead: phase === 'reload' ? 2 : 1 });
      await page.locator('[data-action="open-workspace-agents"]').click();
      if (phase === 'reload') {
        await page.locator('[data-workspace-agents-preview]').waitFor();
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
        await page.locator('[data-workspace-agents-preview]').waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '还原', exact: true }).click();
      }
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      release();
      await page.locator('[data-workspace-agents-preview]').waitFor();
      const body = page.locator('.workspace-agents-body');
      await body.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('.workspace-agents-body')!.scrollTop >= 999);
      const readingTop = await body.evaluate(el => el.scrollTop);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await body.evaluate(el => el.scrollTop)).toBe(readingTop);
    } finally { release(); await page.close(); }
  });

  it('keeps reading position when a context click leaves the selection unchanged', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.press('ControlOrMeta+a');
      await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      const before = await source.evaluate(el => ({ top: el.scrollTop, start: el.selectionStart, end: el.selectionEnd }));
      await page.evaluate(() => document.addEventListener('contextmenu', event => event.preventDefault()));
      await source.click({ button: 'right', position: { x: 50, y: 70 } });
      expect(await source.evaluate(el => ({ top: el.scrollTop, start: el.selectionStart, end: el.selectionEnd }))).toEqual(before);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => ({ top: el.scrollTop, start: el.selectionStart, end: el.selectionEnd }))).toEqual(before);
    } finally { await page.close(); }
  });

  it('does not let a context click revive a native scroll tail after editing', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.pressSequentially('Z'); await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      await source.press('PageDown'); await source.pressSequentially('Q');
      await page.evaluate(() => document.addEventListener('contextmenu', event => event.preventDefault()));
      await source.click({ button: 'right', position: { x: 50, y: 70 } });
      await settleScroll(source);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      await settleScroll(source); await expectCaretVisible(source);
    } finally { await page.close(); }
  });

  it('ignores wheel input over a non-scrollable header while native source scrolling finishes', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.pressSequentially('Z'); await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      await source.press('PageDown'); await source.pressSequentially('Q');
      await page.locator('.workspace-agents-header').hover(); await page.mouse.wheel(0, 500);
      await settleScroll(source);
      const draft = await source.inputValue();
      const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }));
      await page.getByRole('button', { name: '还原', exact: true }).click();
      await settleScroll(source); await expectCaretVisible(source);
      expect(await source.inputValue()).toBe(draft);
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }))).toEqual(selection);
    } finally { await page.close(); }
  });

  const interactionSequences = [
    ['edit', 'read'], ['select', 'read'], ['read', 'edit'], ['read', 'select'],
    ['edit', 'read', 'resize'], ['read', 'edit', 'resize'], ['select', 'read', 'resize'], ['read', 'select', 'resize'],
    ['edit', 'read', 'save'], ['select', 'read', 'save-fail'], ['read', 'edit', 'save'], ['read', 'select', 'save-fail'],
    ['edit', 'read', 'cancel-reload'], ['select', 'read', 'cancel-reload'],
    ['edit', 'read', 'reload', 'read'], ['edit', 'read', 'reload', 'select'],
    ['edit', 'read', 'reload-fail', 'read'], ['select', 'read', 'view', 'read'],
    ['read', 'edit', 'read'], ['edit', 'read', 'edit'], ['read', 'select', 'read'], ['select', 'read', 'select'],
  ];
  it.each(interactionSequences.map(actions => [actions.join(' → '), actions] as const))('honors the latest source interaction: %s', async (_label, actions) => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.pressSequentially('P'); // Make save/reload meaningful without an interaction in fullscreen yet.
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      let last: 'preserve' | 'caret' | 'reading' = 'preserve';
      let readingTop = 0;
      for (const action of actions) {
        if (action === 'edit') {
          await source.evaluate(el => { el.focus(); el.setSelectionRange(0, 0); el.scrollTop = 0; });
          await source.pressSequentially('Z'); last = 'caret';
        } else if (action === 'select') {
          await source.press('Shift+ArrowRight'); last = 'caret';
        } else if (action === 'read') {
          await source.hover();
          const top = await source.evaluate(el => el.scrollTop);
          await page.mouse.wheel(0, 1000 - top);
          await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
          readingTop = await source.evaluate(el => el.scrollTop); last = 'reading';
        } else if (action === 'resize') {
          await page.setViewportSize({ width: 1600, height: 900 });
          await page.waitForFunction(() => document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().height === 900);
          await page.setViewportSize({ width: 1100, height: 800 });
          await page.waitForFunction(() => document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().width === 1100);
        } else if (action === 'save' || action === 'save-fail') {
          if (action === 'save-fail') await page.route('**/api/bots/cli_test/workspace-agents', route => route.request().method() === 'PUT'
            ? route.fulfill({ status: 409, json: { ok: false, error: 'agents_changed' } }) : route.fallback());
          await page.locator('[data-action="save-workspace-agents"]').click();
          await page.getByRole(action === 'save' ? 'status' : 'alert').filter({ hasText: action === 'save' ? 'AGENTS.md 已保存' : '草稿已保留' }).waitFor();
        } else if (action === 'cancel-reload' || action === 'reload' || action === 'reload-fail') {
          if (action !== 'cancel-reload') await page.route('**/api/bots/cli_test/workspace-agents', route => route.request().method() === 'GET'
            ? action === 'reload-fail' ? route.fulfill({ status: 503, json: { ok: false, error: 'workspace_unavailable' } })
              : route.fulfill({ json: { ok: true, path: '/srv/project/AGENTS.md', directoryRevision: 'directory', revision: 'v2', exists: true,
                content: Array.from({ length: 200 }, (_, i) => `NEW rule ${i}`).join('\n'), maxBytes: 256 * 1024 } })
            : route.fallback());
          await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
          await page.locator('#confirm-modal-message').waitFor();
          await page.locator(action === 'cancel-reload' ? '.confirm-modal-footer .btn-cancel' : '.confirm-modal-footer .btn-danger').click();
          if (action !== 'cancel-reload') {
            if (action === 'reload-fail') await page.getByRole('alert').waitFor();
            else await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-workspace-agents-source]')?.value.startsWith('NEW'));
            await source.waitFor(); last = 'preserve';
          }
        } else if (action === 'view') {
          await page.getByRole('button', { name: '预览', exact: true }).click();
          await page.getByRole('button', { name: '编辑源码', exact: true }).click(); last = 'preserve';
        }
      }
      const draft = await source.inputValue();
      const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }));
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.inputValue()).toBe(draft);
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }))).toEqual(selection);
      if (last === 'reading') expect(await source.evaluate(el => el.scrollTop)).toBe(readingTop);
      else if (last === 'caret') {
        const caret = await source.evaluate(el => {
          const style = getComputedStyle(el);
          const edge = el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd;
          const line = el.value.slice(0, edge).split('\n').length - 1;
          return { y: parseFloat(style.paddingTop) + line * parseFloat(style.lineHeight) - el.scrollTop, height: el.clientHeight };
        });
        expect(caret.y).toBeGreaterThanOrEqual(0); expect(caret.y).toBeLessThan(caret.height);
      }
    } finally { await page.close(); }
  });

  it('keeps scrollbar reading after editing as the latest interaction', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.addStyleTag({ content: '.workspace-agents-body textarea { scrollbar-width: auto; --scrollbar-size: 14px; }' });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      // Reveal macOS's fading overlay scrollbar before the editing interaction.
      await source.evaluate(el => { el.scrollTop = 1; });
      await source.pressSequentially('Z');
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const geometry = await source.evaluate(el => {
        const box = el.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height, border: el.clientLeft, clientWidth: el.clientWidth,
          nativeBarWidth: parseFloat(getComputedStyle(el, '::-webkit-scrollbar').width) || 0 };
      });
      const bar = Math.max(geometry.width - geometry.clientWidth - geometry.border * 2, geometry.nativeBarWidth);
      expect(bar).toBeGreaterThan(0);
      const x = geometry.x + geometry.width - geometry.border - bar / 2;
      await page.mouse.move(x, geometry.y + 20);
      await page.mouse.down(); await page.mouse.move(x, geometry.y + 140, { steps: 8 }); await page.mouse.up();
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop > 500);
      const top = await source.evaluate(el => el.scrollTop);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => el.scrollTop)).toBe(top);
    } finally { await page.close(); }
  });

  it('keeps touch reading after editing as the latest interaction', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 800 }, isMobile: true, hasTouch: true });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.pressSequentially('Z');
      const box = (await source.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.synthesizeScrollGesture', { x: box.x + 60, y: box.y + box.height / 2, yDistance: -900, gestureSourceType: 'touch', speed: 1000 });
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop > 500);
      const top = await source.evaluate(el => el.scrollTop);
      await page.getByRole('button', { name: '还原', exact: true }).tap();
      expect(await source.evaluate(el => el.scrollTop)).toBe(top);
    } finally { await page.close(); }
  });

  it.each(['pointercancel', 'blur', 'touchcancel'] as const)('clears a reading gesture when it ends outside the dialog: %s', async endEvent => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 45 }, (_, i) => `- row ${i} ${'word '.repeat(55)}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.pressSequentially('Z');
      await source.evaluate((el, touch) => {
        const box = el.getBoundingClientRect();
        if (touch) el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [new Touch({ identifier: 1, target: el, clientX: box.left + 20, clientY: box.top + 20 })] }));
        else el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', clientX: box.right - 2, clientY: box.top + 20 }));
        el.scrollTop = 2000;
      }, endEvent === 'touchcancel');
      if (endEvent === 'touchcancel') await source.evaluate(el => el.dispatchEvent(new TouchEvent('touchcancel', { bubbles: true })));
      else await page.evaluate(event => window.dispatchEvent(event === 'blur' ? new Event('blur') : new PointerEvent('pointercancel')), endEvent);
      const readingTop = await source.evaluate(el => el.scrollTop);
      await page.setViewportSize({ width: 1600, height: 800 });
      await page.waitForFunction(top => document.querySelector('[data-workspace-agents-source]')!.scrollTop < top, readingTop);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => el.scrollTop)).toBe(readingTop);
    } finally { await page.close(); }
  });

  it.each([false, true])('honors keyboard caret navigation and later reading: read again=%s', async readAgain => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      await source.press('ArrowDown');
      // ArrowDown moves the caret on macOS and Linux; PageDown may only scroll.
      await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-workspace-agents-source]')!.selectionEnd > 0);
      let readingTop = 0;
      if (readAgain) {
        const top = await source.evaluate(el => el.scrollTop);
        await source.hover(); await page.mouse.wheel(0, 2000 - top);
        await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 1999);
        readingTop = await source.evaluate(el => el.scrollTop);
      }
      await page.getByRole('button', { name: '还原', exact: true }).click();
      if (readAgain) expect(await source.evaluate(el => el.scrollTop)).toBe(readingTop);
      else {
        const caret = await source.evaluate(el => {
          const style = getComputedStyle(el);
          const line = el.value.slice(0, el.selectionEnd).split('\n').length - 1;
          return { y: parseFloat(style.paddingTop) + line * parseFloat(style.lineHeight) - el.scrollTop, height: el.clientHeight };
        });
        expect(caret.y).toBeGreaterThanOrEqual(0); expect(caret.y).toBeLessThan(caret.height);
      }
    } finally { await page.close(); }
  });

  it.each([false, true])('honors native page navigation and later reading: read again=%s', async readAgain => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.pressSequentially('Z');
      await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      const previousSelection = await source.evaluate(el => el.selectionEnd);
      await source.press('PageDown');
      // Native PageDown may animate and ignore wheel input until that animation
      // finishes. Observe settled browser behavior rather than a fixed offset.
      await settleScroll(source);
      const caretMoved = await source.evaluate((el, previous) => el.selectionEnd !== previous, previousSelection);
      if (readAgain) { await source.hover(); await page.mouse.wheel(0, 400); await settleScroll(source); }
      const readingTop = await source.evaluate(el => el.scrollTop);
      const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }));
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }))).toEqual(selection);
      if (readAgain || !caretMoved) expect(await source.evaluate(el => el.scrollTop)).toBe(readingTop);
      else {
        const caret = await source.evaluate(el => ({
          y: parseFloat(getComputedStyle(el).paddingTop) + (el.value.slice(0, el.selectionEnd).split('\n').length - 1) * parseFloat(getComputedStyle(el).lineHeight) - el.scrollTop,
          height: el.clientHeight,
        }));
        expect(caret.y).toBeGreaterThanOrEqual(0); expect(caret.y).toBeLessThan(caret.height);
      }
    } finally { await page.close(); }
  });

  const animationRestores = ['edit', 'select'].flatMap(action => ['immediate', 'settled'].flatMap(timing =>
    ['button', 'escape'].map(restore => [action, timing, restore] as const)));
  it.each(animationRestores)('keeps the latest caret visible across native scroll tails: %s / %s / %s', async (action, timing, restore) => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.pressSequentially('Z'); await source.hover(); await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
      await source.press('PageDown');
      if (action === 'edit') await source.pressSequentially('Q'); else await source.press('Shift+ArrowRight');
      if (timing === 'settled') await settleScroll(source);
      const draft = await source.inputValue();
      const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }));
      if (restore === 'button') await page.getByRole('button', { name: '还原', exact: true }).click();
      else await source.press('Escape');
      await expectCaretVisible(source);
      await settleScroll(source);
      await expectCaretVisible(source);
      expect(await source.inputValue()).toBe(draft);
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }))).toEqual(selection);
      if (action === 'edit') {
        await source.press('ControlOrMeta+z'); expect(await source.inputValue()).not.toBe(draft);
        await source.press('ControlOrMeta+Shift+z'); expect(await source.inputValue()).toBe(draft);
      }
      // Once native scroll activity settles, later accessibility/programmatic
      // reading is no longer kept at the restored caret.
      await source.evaluate(el => { el.scrollTop = 1000; });
      await settleScroll(source);
      expect(await source.evaluate(el => el.scrollTop)).toBe(1000);
    } finally { await page.close(); }
  });

  it.each(['read-before', 'read-after', 'edit-again', 'navigate-again', 'save-button', 'save-shortcut', 'reload', 'view', 'reopen'] as const)(
    'lets later operations take over while a restore has native scroll tails: %s', async action => {
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
      try {
        const calls = await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
        await page.locator('[data-action="open-workspace-agents"]').click();
        await page.getByRole('button', { name: '编辑源码', exact: true }).click();
        const source = page.locator('[data-workspace-agents-source]');
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        await source.pressSequentially('Z'); await source.hover(); await page.mouse.wheel(0, 1000);
        await page.waitForFunction(() => document.querySelector('[data-workspace-agents-source]')!.scrollTop >= 999);
        await source.press('PageDown'); await source.pressSequentially('Q');
        const draft = await source.inputValue();
        let expectedDraft = draft;
        let readingTop = 0;
        if (action === 'read-before') {
          await source.hover(); await page.mouse.wheel(0, 1500); await settleScroll(source);
          readingTop = await source.evaluate(el => el.scrollTop);
        }
        await page.getByRole('button', { name: '还原', exact: true }).click();
        if (action === 'read-after') { await source.hover(); await page.mouse.wheel(0, 1500); }
        else if (action === 'edit-again') {
          const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd }));
          expectedDraft = `${draft.slice(0, selection.start)}R${draft.slice(selection.end)}`;
          await source.pressSequentially('R');
        }
        else if (action === 'navigate-again') await source.press('ArrowRight');
        else if (action.startsWith('save')) {
          if (action === 'save-button') await page.locator('[data-action="save-workspace-agents"]').click();
          else await source.press('ControlOrMeta+s');
          await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
          expect(calls.find(call => call.method === 'PUT')?.body?.content).toBe(draft);
        } else if (action === 'reload' || action === 'reopen') {
          await page.getByRole('button', { name: action === 'reload' ? '重新读取文件' : '关闭', exact: true }).click();
          await page.locator('#confirm-modal-message').waitFor();
          await page.locator('.confirm-modal-footer .btn-danger').click();
          if (action === 'reopen') {
            await page.locator('[data-action="open-workspace-agents"]').click();
            await page.getByRole('button', { name: '编辑源码', exact: true }).click();
          }
          await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-workspace-agents-source]')?.value.startsWith('- rule 0'));
        } else if (action === 'view') {
          await page.getByRole('button', { name: '预览', exact: true }).click();
          await page.getByRole('button', { name: '编辑源码', exact: true }).click();
        }
        await settleScroll(source);
        if (action === 'read-before') expect(await source.evaluate(el => el.scrollTop)).toBe(readingTop);
        else if (action === 'read-after') expect(await source.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
        else if (action === 'reload' || action === 'view' || action === 'reopen') expect(await source.evaluate(el => el.scrollTop)).toBe(0);
        else await expectCaretVisible(source);
        if (!['reload', 'reopen'].includes(action)) expect(await source.inputValue()).toBe(expectedDraft);
      } finally { await page.close(); }
    });

  it('preserves the new editing position when typing grows the source scroll contents in fullscreen', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 200 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.evaluate(el => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); el.scrollTop = el.scrollHeight; });
      const oldTop = await source.evaluate(el => el.scrollTop);
      expect(oldTop).toBeGreaterThan(0);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.evaluate(el => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); el.scrollTop = el.scrollHeight; });
      for (let i = 0; i < 15; i++) {
        await source.press('Enter');
        await source.pressSequentially(`new rule ${i}`);
      }
      const editedTop = await source.evaluate(el => el.scrollTop);
      const draft = await source.inputValue();
      expect(editedTop).toBeGreaterThan(oldTop);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => el.scrollTop)).toBeGreaterThanOrEqual(editedTop);
      const caretY = await source.evaluate(el => {
        const style = getComputedStyle(el);
        const line = el.value.slice(0, el.selectionStart).split('\n').length - 1;
        return parseFloat(style.paddingTop) + line * parseFloat(style.lineHeight) - el.scrollTop;
      });
      expect(caretY).toBeGreaterThanOrEqual(0);
      expect(caretY).toBeLessThan(await source.evaluate(el => el.clientHeight));
      expect(await source.inputValue()).toBe(draft);
    } finally { await page.close(); }
  });

  it.each(['top', 'bottom', 'wrapped'] as const)('reveals the active editing point after restoring from fullscreen: %s', async target => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
    try {
      const content = target === 'wrapped'
        ? `${Array.from({ length: 20 }, (_, i) => `- rule ${i} ${'word '.repeat(20)}`).join('\n')}\nEND`
        : Array.from({ length: 40 }, (_, i) => `OLD line ${i}`).join('\n');
      await setup(page, { content });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      if (target === 'top') await source.evaluate(el => {
        el.focus(); el.setSelectionRange(el.value.length, el.value.length); el.scrollTop = el.scrollHeight;
      });
      const oldTop = await source.evaluate(el => el.scrollTop);
      if (target === 'top') expect(oldTop).toBeGreaterThan(0);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      expect(await source.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
      if (target === 'top') await source.click({ position: { x: 24, y: 16 } });
      else await source.evaluate(el => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
      await source.pressSequentially('Z');
      const draft = await source.inputValue();
      const selection = await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }));
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.inputValue()).toBe(draft);
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }))).toEqual(selection);
      const restoredTop = await source.evaluate(el => el.scrollTop);
      if (target === 'top') expect(restoredTop).toBeLessThan(oldTop);
      else expect(restoredTop).toBeGreaterThan(oldTop);
      // A one-character caret move must not trigger a viewport jump to a previously hidden caret.
      await source.press('ArrowLeft');
      expect(await source.evaluate(el => el.scrollTop)).toBe(restoredTop);
      if (target !== 'wrapped') {
        const caret = await source.evaluate(el => {
          const style = getComputedStyle(el);
          const line = el.value.slice(0, el.selectionStart).split('\n').length - 1;
          return { y: parseFloat(style.paddingTop) + line * parseFloat(style.lineHeight) - el.scrollTop, height: el.clientHeight };
        });
        expect(caret.y).toBeGreaterThanOrEqual(0);
        expect(caret.y).toBeLessThan(caret.height);
      }
      await source.press('ControlOrMeta+z');
      expect(await source.inputValue()).toBe(content);
    } finally { await page.close(); }
  });

  it('reveals the caret through the body and dialog scroll containers after restoring a manually resized editor', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 260 } });
    try {
      await setup(page, { content: Array.from({ length: 40 }, (_, i) => `OLD line ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      // Native textarea resizing stores its requested dimensions as inline styles.
      await source.evaluate(el => {
        el.style.height = '300px'; el.focus(); el.setSelectionRange(el.value.length, el.value.length); el.scrollTop = el.scrollHeight;
        const body = el.parentElement!; body.scrollTop = body.scrollHeight;
        const dialog = el.closest('dialog')!; dialog.scrollTop = dialog.scrollHeight;
      });
      expect(await page.locator('.workspace-agents-body').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.evaluate(el => { el.focus(); el.setSelectionRange(0, 0); el.scrollTop = 0; });
      await source.pressSequentially('Z');
      await page.getByRole('button', { name: '还原', exact: true }).click();
      const caret = await source.evaluate(el => {
        const field = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const top = field.top + el.clientTop + parseFloat(style.paddingTop) - el.scrollTop;
        const body = el.parentElement!;
        const dialog = el.closest('dialog')!;
        const bodyBounds = body.getBoundingClientRect();
        const dialogBounds = dialog.getBoundingClientRect();
        return { top, bottom: top + parseFloat(style.lineHeight),
          visibleTop: Math.max(bodyBounds.top + body.clientTop, dialogBounds.top + dialog.clientTop, 0),
          visibleBottom: Math.min(bodyBounds.top + body.clientTop + body.clientHeight, dialogBounds.top + dialog.clientTop + dialog.clientHeight, 260) };
      });
      expect(caret.top).toBeGreaterThanOrEqual(caret.visibleTop - 1);
      expect(caret.bottom).toBeLessThanOrEqual(caret.visibleBottom + 1);
      expect(await source.inputValue()).toMatch(/^ZOLD line 0/);
    } finally { await page.close(); }
  });

  it('reveals the active selection edge when only the caret is moved in fullscreen', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
    try {
      await setup(page, { content: Array.from({ length: 40 }, (_, i) => `OLD line ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.evaluate(el => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); el.scrollTop = el.scrollHeight; });
      const oldTop = await source.evaluate(el => el.scrollTop);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await source.evaluate(el => { el.focus(); el.setSelectionRange(0, 8, 'backward'); });
      await page.keyboard.press('Escape');
      expect(await source.evaluate(el => el.scrollTop)).toBeLessThan(oldTop);
      expect(await source.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection })))
        .toEqual({ start: 0, end: 8, direction: 'backward' });
    } finally { await page.close(); }
  });

  it('keeps fullscreen and draft when Escape cancels an active IME composition', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 60 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.waitFor();
      await source.fill('draft before ime');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const dialog = page.locator('dialog.workspace-agents-dialog');
      await source.focus();
      // Record the trusted Escape keydown while a CDP IME composition is active.
      await page.evaluate(() => {
        (window as any).__imeEscape = null;
        window.addEventListener('keydown', event => {
          if (event.key === 'Escape') {
            (window as any).__imeEscape = { isComposing: (event as KeyboardEvent).isComposing, keyCode: event.keyCode };
          }
        }, true);
      });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
      await page.keyboard.press('Escape');
      // Positive control: the injected composition really marks this Escape as
      // an IME composition-cancel (otherwise the assertions below would be vacuous).
      const flag = await page.evaluate(() => (window as any).__imeEscape);
      expect(flag).toMatchObject({ isComposing: true, keyCode: 27 });
      // The IME-cancel Escape must only reach the input method: stay fullscreen,
      // keep the dialog open, and never open the unsaved-changes guard.
      expect(await page.getByRole('button', { name: '还原', exact: true }).isVisible()).toBe(true);
      expect(await dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1100, height: 800 });
      expect(await page.locator('#confirm-modal-message').count()).toBe(0);
      expect(await page.locator('dialog.workspace-agents-dialog').count()).toBe(1);
      // The CDP composition is simulated without a real IME service, so its
      // composition string can linger in the raw DOM value; ending the
      // simulated composition (as an IME cancel would settle it) leaves the
      // committed draft exactly as it was before the composition.
      expect(await source.inputValue()).toContain('draft before ime');
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
      await page.waitForTimeout(100);
      expect(await source.inputValue()).toBe('draft before ime');
    } finally {
      await page.close();
    }
  });

  it('keeps fullscreen when an Escape carries the legacy IME keyCode 229 shape', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page, { content: Array.from({ length: 60 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.waitFor();
      await source.fill('draft before 229');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const dialog = page.locator('dialog.workspace-agents-dialog');
      await source.focus();
      // Positive control: dispatch the legacy IME Escape shape and record the
      // exact event the editor handler receives (some platforms report the
      // composition-cancel Escape as keyCode 229 with isComposing=false).
      const shape = await source.evaluate(el => new Promise<{ key: string; keyCode: number; isComposing: boolean } | null>(resolve => {
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            resolve({ key: event.key, keyCode: event.keyCode, isComposing: event.isComposing });
            el.removeEventListener('keydown', onKey, true);
          }
        };
        el.addEventListener('keydown', onKey, true);
        const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
        Object.defineProperty(event, 'keyCode', { get: () => 229 });
        Object.defineProperty(event, 'which', { get: () => 229 });
        el.dispatchEvent(event);
        setTimeout(() => resolve(null), 1000);
      }));
      expect(shape).toEqual({ key: 'Escape', keyCode: 229, isComposing: false });
      // The legacy IME process-code Escape must not restore fullscreen or open the guard.
      expect(await page.getByRole('button', { name: '还原', exact: true }).isVisible()).toBe(true);
      expect(await dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1100, height: 800 });
      expect(await page.locator('#confirm-modal-message').count()).toBe(0);
      // The guard is specific to IME shapes: a normal Escape still restores.
      await page.waitForTimeout(50);
      await source.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })));
      expect(await page.getByRole('button', { name: '全屏', exact: true }).isVisible()).toBe(true);
      expect(await page.locator('#confirm-modal-message').count()).toBe(0);
      expect(await source.inputValue()).toBe('draft before 229');
    } finally {
      await page.close();
    }
  });

  it.each(['source', 'preview'] as const)('invalidates the old %s bookmark when reloading file contents', async view => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
    try {
      const content = view === 'source' ? Array.from({ length: 40 }, (_, i) => `OLD line ${i}`).join('\n') : 'word '.repeat(1200);
      await setup(page, { content });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.locator('[data-workspace-agents-preview]').waitFor();
      if (view === 'source') await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const scroller = page.locator(view === 'source' ? '[data-workspace-agents-source]' : '.workspace-agents-body');
      await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const oldTop = await scroller.evaluate(el => el.scrollTop);
      expect(oldTop).toBeGreaterThan(0);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      expect(await scroller.evaluate(el => el.scrollTop)).toBeLessThan(oldTop);
      const next = view === 'source' ? Array.from({ length: 60 }, (_, i) => `NEW line ${i}`).join('\n') : `NEW ${'word '.repeat(1800)}`;
      await page.route('**/api/bots/cli_test/workspace-agents', route => route.fulfill({ json: {
        ok: true, path: '/srv/project/AGENTS.md', directoryRevision: 'directory', revision: 'v2', exists: true, content: next, maxBytes: 256 * 1024,
      } }));
      await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
      await page.waitForFunction(view => view === 'source'
        ? document.querySelector<HTMLTextAreaElement>('[data-workspace-agents-source]')?.value.startsWith('NEW')
        : document.querySelector('[data-workspace-agents-preview]')?.textContent?.startsWith('NEW'), view);
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(0);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(0);
    } finally { await page.close(); }
  });

  it('invalidates a source bookmark after switching away and rebuilding the source view', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
    try {
      await setup(page, { content: Array.from({ length: 40 }, (_, i) => `- rule ${i}`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.evaluate(el => { el.scrollTop = el.scrollHeight; });
      expect(await source.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await page.getByRole('button', { name: '预览', exact: true }).click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      expect(await source.evaluate(el => el.scrollTop)).toBe(0);
      await page.getByRole('button', { name: '还原', exact: true }).click();
      expect(await source.evaluate(el => el.scrollTop)).toBe(0);
    } finally { await page.close(); }
  });

  it('keeps the ordinary editor usable and its save action reachable in a very short viewport', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 260 } });
    try {
      const calls = await setup(page);
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      expect(await page.locator('.workspace-agents-body').evaluate(el => el.clientHeight)).toBeGreaterThan(0);
      await source.click();
      await source.press('ControlOrMeta+a');
      await source.pressSequentially('short viewport draft');
      expect(await source.inputValue()).toBe('short viewport draft');
      const visibleHeight = await source.evaluate(el => {
        const field = el.getBoundingClientRect();
        const dialog = el.closest('dialog')!.getBoundingClientRect();
        return Math.min(field.bottom, dialog.bottom) - Math.max(field.top, dialog.top);
      });
      expect(visibleHeight).toBeGreaterThan(0);
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1].body?.content).toBe('short viewport draft');
    } finally { await page.close(); }
  });

  it('keeps an editable area and sticky controls reachable when a keyboard leaves a very short viewport', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 640 }, isMobile: true, hasTouch: true });
    try {
      const calls = await setup(page);
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      await page.evaluate(() => {
        Object.defineProperty(window, 'visualViewport', { configurable: true,
          value: Object.assign(new EventTarget(), { height: 240, offsetTop: 25 }) });
      });
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      const dialog = page.locator('dialog.workspace-agents-dialog');
      expect(await dialog.boundingBox()).toMatchObject({ y: 25, height: 240 });
      expect(await page.locator('.workspace-agents-body').evaluate(el => el.clientHeight)).toBeGreaterThan(0);
      // The modal can scroll in this fallback; the editor can fit between its sticky tools.
      await source.evaluate(el => el.scrollIntoView({ block: 'center' }));
      const sourceBox = (await source.boundingBox())!;
      const headerBox = (await page.locator('.workspace-agents-header').boundingBox())!;
      const footerBox = (await page.locator('.workspace-agents-actions').boundingBox())!;
      expect(sourceBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
      expect(sourceBox.y + sourceBox.height).toBeLessThanOrEqual(footerBox.y);
      expect(headerBox.y).toBeGreaterThanOrEqual(25);
      expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(265);
      await source.click();
      await source.press('ControlOrMeta+a');
      await source.pressSequentially('keyboard viewport draft');
      expect(await source.inputValue()).toBe('keyboard viewport draft');
      if (process.env.BOTMUX_WORKSPACE_AGENTS_SCREENSHOTS === '1') {
        await page.screenshot({ path: 'docs/assets/workspace-agents/mobile-short-fullscreen.png' });
      }
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1].body?.content).toBe('keyboard viewport draft');
    } finally { await page.close(); }
  });

  it('preserves preview scroll and handles Escape, close confirmation, keyboard toggling and a fresh open', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      const calls = await setup(page, { content: Array.from({ length: 150 }, (_, i) => `## Rule ${i}\n\nText\n`).join('\n') });
      await page.locator('[data-action="open-workspace-agents"]').click();
      const body = page.locator('.workspace-agents-body');
      await page.locator('[data-workspace-agents-preview] h2').first().waitFor();
      await body.evaluate(el => { el.scrollTop = 500; });
      const maximize = page.getByRole('button', { name: '全屏', exact: true });
      await maximize.focus();
      await maximize.press('Enter');
      expect(await body.evaluate(el => el.scrollTop)).toBe(500);
      expect(await page.getByRole('button', { name: '还原', exact: true }).evaluate(el => el === document.activeElement)).toBe(true);
      await page.locator('.workspace-agents-header h3').getByRole('button').click();
      await page.locator('.ui-info-pop:not(.ui-overflow-popover)').waitFor();
      await page.keyboard.press('Escape');
      expect(await page.getByRole('button', { name: '还原', exact: true }).isVisible()).toBe(true);
      await page.keyboard.press('Escape');
      expect(await page.getByRole('button', { name: '全屏', exact: true }).isVisible()).toBe(true);
      expect(await body.evaluate(el => el.scrollTop)).toBe(500);
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      await page.locator('[data-workspace-agents-source]').fill('unsaved draft');
      await maximize.click();
      await page.keyboard.press('Escape');
      expect(await page.locator('dialog.workspace-agents-dialog').isVisible()).toBe(true);
      expect(await page.locator('#confirm-modal-message').isVisible()).toBe(false);
      await page.keyboard.press('Escape');
      await page.locator('#confirm-modal-message').waitFor();
      await page.locator('.confirm-modal-footer .btn-cancel').click();
      await maximize.click();
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.locator('#confirm-modal-message').waitFor();
      await page.keyboard.press('Escape');
      expect(await page.getByRole('button', { name: '还原', exact: true }).isVisible()).toBe(true);
      expect(await page.locator('[data-workspace-agents-source]').inputValue()).toBe('unsaved draft');
      await page.getByRole('button', { name: '关闭', exact: true }).click();
      await page.locator('.confirm-modal-footer .btn-danger').click();
      await page.locator('[data-action="open-workspace-agents"]').click();
      expect(await maximize.isVisible()).toBe(true);
      await page.locator('[data-workspace-agents-preview] h2').first().waitFor();
      expect(calls.map(call => call.method)).toEqual(['GET', 'GET']);
    } finally { await page.close(); }
  });

  it('keeps controls visible on narrow and short viewports and follows visual viewport changes', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 640 }, isMobile: true, hasTouch: true });
    try {
      await setup(page);
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.fill('mobile draft');
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const dialog = page.locator('dialog.workspace-agents-dialog');
      for (const viewport of [{ width: 375, height: 640 }, { width: 375, height: 420 }, { width: 900, height: 420 }]) {
        await page.setViewportSize(viewport);
        await page.waitForFunction(({ width, height }) => {
          const bounds = document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect();
          return bounds.width === width && bounds.height === height;
        }, viewport);
        const box = await dialog.boundingBox();
        expect(box).toMatchObject({ x: 0, y: 0, ...viewport });
        for (const element of [source, page.locator('[data-action="save-workspace-agents"]'), page.getByRole('button', { name: '还原', exact: true })]) {
          const bounds = await element.boundingBox();
          expect(bounds!.height).toBeGreaterThan(0);
          expect(bounds!.x).toBeGreaterThanOrEqual(0);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
          expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
        }
        expect(await source.inputValue()).toBe('mobile draft');
        if (viewport.width === 375 && viewport.height === 640 && process.env.BOTMUX_WORKSPACE_AGENTS_SCREENSHOTS === '1') {
          await page.screenshot({ path: 'docs/assets/workspace-agents/mobile-fullscreen.png' });
        }
      }
      // Model iOS keyboard panning/shrinking without changing the layout viewport.
      await page.getByRole('button', { name: '还原', exact: true }).click();
      await page.evaluate(() => {
        const viewport = Object.assign(new EventTarget(), { width: 340, height: 360, offsetLeft: 35, offsetTop: 25 });
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
      });
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      expect(await dialog.boundingBox()).toMatchObject({ x: 35, y: 25, width: 340, height: 360 });
      await page.evaluate(() => {
        Object.assign(window.visualViewport!, { width: 390, height: 390, offsetLeft: 0, offsetTop: 0 });
        window.visualViewport!.dispatchEvent(new Event('resize'));
      });
      expect(await dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 390 });
      const saveBounds = await page.locator('[data-action="save-workspace-agents"]').boundingBox();
      expect(saveBounds!.x + saveBounds!.width).toBeLessThanOrEqual(390);
      expect(saveBounds!.y + saveBounds!.height).toBeLessThanOrEqual(390);
    } finally { await page.close(); }
  });

  it('keeps fullscreen controls inside the real visual viewport while the page is zoomed', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 640 } });
    try {
      await setup(page);
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 });
      await page.waitForFunction(() => window.visualViewport!.scale === 1.5
        && Math.abs(document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect().width - window.visualViewport!.width) < 1);
      const layout = await page.evaluate(() => {
        const viewport = window.visualViewport!;
        const dialog = document.querySelector('dialog.workspace-agents-dialog')!.getBoundingClientRect();
        const controls = [...document.querySelectorAll<HTMLElement>('.workspace-agents-header button,.workspace-agents-actions button')]
          .map(element => element.getBoundingClientRect());
        return { viewport: { left: viewport.offsetLeft, top: viewport.offsetTop, right: viewport.offsetLeft + viewport.width,
          bottom: viewport.offsetTop + viewport.height }, dialog, controls };
      });
      expect(layout.dialog.left).toBeCloseTo(layout.viewport.left, 0);
      expect(layout.dialog.right).toBeCloseTo(layout.viewport.right, 0);
      expect(layout.dialog.top).toBeCloseTo(layout.viewport.top, 0);
      expect(layout.dialog.bottom).toBeCloseTo(layout.viewport.bottom, 0);
      for (const control of layout.controls) {
        expect(control.left).toBeGreaterThanOrEqual(layout.viewport.left);
        expect(control.right).toBeLessThanOrEqual(layout.viewport.right);
        expect(control.top).toBeGreaterThanOrEqual(layout.viewport.top);
        expect(control.bottom).toBeLessThanOrEqual(layout.viewport.bottom);
      }
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    } finally { await page.close(); }
  });

  it('allows maximizing and restoring during a save and keeps a rejected draft in fullscreen', async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await setup(page);
      let rejectSave!: () => void;
      const pending = new Promise<void>(resolve => { rejectSave = resolve; });
      await page.route('**/api/bots/cli_test/workspace-agents', async route => {
        if (route.request().method() !== 'PUT') return route.fallback();
        await pending;
        await route.fulfill({ status: 409, json: { ok: false, error: 'agents_changed' } });
      });
      await page.locator('[data-action="open-workspace-agents"]').click();
      await page.getByRole('button', { name: '编辑源码', exact: true }).click();
      const source = page.locator('[data-workspace-agents-source]');
      await source.fill('save in flight');
      const requested = page.waitForRequest(request => request.method() === 'PUT');
      await source.press('ControlOrMeta+s');
      await requested;
      expect(await source.isDisabled()).toBe(true);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      expect(await page.locator('dialog.workspace-agents-dialog').isVisible()).toBe(true);
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      rejectSave();
      await page.getByRole('alert').filter({ hasText: '草稿已保留' }).waitFor();
      expect(await source.inputValue()).toBe('save in flight');
      expect(await page.getByRole('button', { name: '还原', exact: true }).isVisible()).toBe(true);
      expect(await page.locator('[data-action="save-workspace-agents"]').isEnabled()).toBe(true);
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
      await page.getByRole('button', { name: '全屏', exact: true }).click();
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/bots');
      await page.evaluate(() => (window as any).workspaceStore.applySse('bots.changed', {}));
      await refreshed;
      expect(await source.inputValue()).toBe('draft survives profile refresh');
      expect(await page.locator('dialog.workspace-agents-dialog').isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: '还原', exact: true }).isVisible()).toBe(true);
      expect(calls.map(call => call.method)).toEqual(['GET']);
      await page.locator('[data-action="save-workspace-agents"]').click();
      await page.getByRole('status').filter({ hasText: 'AGENTS.md 已保存' }).waitFor();
      expect(calls[1].body?.content).toBe('draft survives profile refresh');
    } finally { await page.close(); }
  });
});
