import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 非文本断言：加载 Dashboard 生产样式供真实浏览器布局和截图。
const css = readFileSync(new URL('../src/dashboard/web/style.css', import.meta.url), 'utf8');

const snapshot = { enabled: true, fragments: [], skills: [], history: [
  { id: 'snapshot-7', at: '2026-11-01T12:00:00Z', label: '发布前', summary: { promptKeys: 2, skills: 0, enabled: true } },
] };

describe('Dashboard customization importpreview', () => {
  let browser: Browser;
  let page: Page;
  let entry: string;
  let writes: Route[];
  const origin = 'http://customization.test';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import React from 'react'; import { createRoot } from 'react-dom/client';
        import { CustomizationPage } from './src/dashboard/web/customization-page.tsx';
        import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
        createRoot(document.querySelector('main')).render(<><CustomizationPage /><ConfirmModalRoot /></>);` },
      bundle: true, write: false, platform: 'browser', format: 'esm', loader: { '.css': 'empty' },
    });
    entry = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  beforeEach(async () => {
    writes = [];
    page = await browser.newPage({ viewport: { width: 1040, height: 780 } });
    page.setDefaultTimeout(2400);
    await page.route(origin + '/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang=zh data-theme=light><link rel=stylesheet href=/style.css><main></main><script type="module" src="/entry.js"></script>' });
      if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: entry });
      if (route.request().method() !== 'GET') { writes.push(route); return; }
      return route.fulfill({ json: url.pathname === '/api/customization' ? snapshot : { bots: [] } });
    });
    await page.goto(origin);
    await page.getByRole('button', { name: '全部恢复出厂' }).waitFor();
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  const summary = { adds: 1, replaces: 0, disables: 0, removes: 0, unchanged: 0 };
  function preview(after: string) {
    return { ok: true, applied: false, preview: { summary, diff: [{ kind: 'prompt', id: 'ai.routing.intro', locale: 'zh', action: 'add', after }] } };
  }
  const input = () => page.getByPlaceholder('或直接粘贴 bundle JSON…');
  const confirmImport = () => page.getByRole('button', { name: '确认导入（先存快照）' });
  const source = (name: string) => JSON.stringify({ schemaVersion: 1, kind: 'botmux-customization-bundle', name, promptOverrides: { zh: { 'ai.routing.intro': name } } });

  it('requires the edited bundle to be previewed before allowing it to be applied', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Alpha'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await input().fill(source('Beta'));
    await writes[0].fulfill({ json: preview('Alpha') });
    await page.getByRole('button', { name: '预览差异' }).waitFor();
    expect(await page.locator('.cz-diff').count()).toBe(0);
    expect(await confirmImport().count()).toBe(0);
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(2);
    await writes[1].fulfill({ json: preview('Beta') });
    await page.locator('.cz-diff-after', { hasText: 'Beta' }).waitFor();
    if (process.env.BOTMUX_CUSTOMIZATION_IMPORT_SCREENSHOT) await page.locator('.cz-modal').screenshot({ path: process.env.BOTMUX_CUSTOMIZATION_IMPORT_SCREENSHOT });
    await confirmImport().click();
    await expect.poll(() => writes.length).toBe(3);
    expect(writes.map(route => route.request().postDataJSON())).toEqual([
      { json: source('Alpha'), apply: false }, { json: source('Beta'), apply: false }, { json: source('Beta'), apply: true },
    ]);
    await writes[2].fulfill({ json: { ok: true, applied: true, snapshot, preview: preview('Beta').preview } });
    await page.locator('.cz-modal').waitFor({ state: 'detached' });
  });
  it('does not accept an earlier preview or error when identical text is entered again', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Alpha'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await input().fill(source('Beta'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(2);
    await input().fill(source('Alpha'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(3);
    await writes[2].fulfill({ json: preview('current') });
    await page.locator('.cz-diff-after', { hasText: 'current' }).waitFor();
    await writes[0].fulfill({ json: preview('old') });
    await writes[1].fulfill({ status: 503, json: { error: 'older_error' } });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await page.locator('.cz-diff-after').textContent()).toBe('current');
    expect(await page.locator('.cz-toast').count()).toBe(0);
    expect(writes.every(route => route.request().postDataJSON().apply === false)).toBe(true);
  });

  it('invalidates the preview when the user selects another file', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Alpha'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await page.locator('.cz-drop input[type=file]').setInputFiles({ name: 'Beta.json', mimeType: 'application/json', buffer: Buffer.from(source('Beta')) });
    await expect.poll(() => input().inputValue()).toBe(source('Beta'));
    await writes[0].fulfill({ json: preview('Alpha') });
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1].request().postDataJSON()).toEqual({ json: source('Beta'), apply: false });
    await writes[1].fulfill({ json: preview('Beta') });
    await page.locator('.cz-diff-after', { hasText: 'Beta' }).waitFor();
  });

  it('retains the reviewed diff when an apply response does not confirm the write', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Beta'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: preview('Beta') });
    await confirmImport().click();
    await expect.poll(() => writes.length).toBe(2);
    await writes[1].fulfill({ json: { ok: true } });
    // 行为断言：缺少确认时页面必须给出错误提示（不钉具体文案），弹窗保留原文与已审差异。
    await page.locator('.cz-toast').waitFor();
    expect(await page.locator('.cz-diff-after').textContent()).toBe('Beta');
    expect(await input().inputValue()).toBe(source('Beta'));
    expect(await confirmImport().isEnabled()).toBe(true);
    expect(writes.filter(route => route.request().postDataJSON().apply)).toHaveLength(1);
  });

  it('still reports an apply failure when the modal is closed before the response arrives', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Beta'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: preview('Beta') });
    await page.locator('.cz-diff-after', { hasText: 'Beta' }).waitFor();
    await confirmImport().click();
    await expect.poll(() => writes.length).toBe(2);
    // 确认请求在途时取消按钮仍可点；关窗触发卸载代际递增，但已发出的 apply 失败必须上报。
    await page.locator('.cz-modal').getByRole('button', { name: '取消' }).click();
    await page.locator('.cz-modal').waitFor({ state: 'detached' });
    await writes[1].fulfill({ status: 503, json: { error: 'apply_read_failed' } });
    const toast = page.locator('.cz-toast');
    await toast.waitFor();
    expect(await toast.textContent()).toContain('apply_read_failed');
    expect(writes.filter(route => route.request().postDataJSON().apply)).toHaveLength(1);
  });

  it('keeps the pasted bundle and reviewed diff when reading a selected file fails', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Alpha'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: preview('Alpha') });
    await page.locator('.cz-diff-after', { hasText: 'Alpha' }).waitFor();
    // 把 FileReader.readAsText 换成异步失败，走真实的 onerror 路径模拟不可读文件。
    await page.evaluate(() => {
      const proto = FileReader.prototype as any;
      proto.readAsText = function (this: any) {
        const reader = this;
        window.setTimeout(() => { if (typeof reader.onerror === 'function') reader.onerror(); }, 0);
      };
    });
    await page.locator('.cz-drop input[type=file]').setInputFiles({
      name: 'Beta.json', mimeType: 'application/json', buffer: Buffer.from(source('Beta')),
    });
    await page.locator('.cz-toast').waitFor();
    expect(await input().inputValue()).toBe(source('Alpha'));
    await page.locator('.cz-diff-after', { hasText: 'Alpha' }).waitFor();
    expect(await confirmImport().isEnabled()).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it('blocks preview and apply while a selected file is still being read', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(source('Alpha'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: preview('Alpha') });
    await page.locator('.cz-diff-after', { hasText: 'Alpha' }).waitFor();
    // 可控延迟 FileReader：选中 Beta 文件后读取保持未完成，由测试放行 onload。
    await page.evaluate(() => {
      const proto = FileReader.prototype as any;
      proto.readAsText = function (this: any) {
        const reader = this;
        (window as any).__m4274ReleaseFile = (content: string) => {
          Object.defineProperty(reader, 'result', { configurable: true, value: content });
          reader.onload?.();
        };
      };
    });
    await page.locator('.cz-drop input[type=file]').setInputFiles({
      name: 'Beta.json', mimeType: 'application/json', buffer: Buffer.from(source('Beta')),
    });
    // 读取在途：旧 Alpha 文本保留，但旧差异已撤，预览/确认入口被 file-read pending 锁住，
    // 因此无法在文件读取完成前对保留的 Alpha 发起第二个写请求。
    await expect.poll(() => input().inputValue()).toBe(source('Alpha'));
    await expect.poll(() => page.getByRole('button', { name: '预览差异' }).isDisabled()).toBe(true);
    expect(await confirmImport().count()).toBe(0);
    expect(writes).toHaveLength(1);
    // 放行读取：Beta 替换输入并解除锁定，之后正常预览并确认 Beta，请求序列单一。
    await page.evaluate((content: string) => (window as any).__m4274ReleaseFile(content), source('Beta'));
    await expect.poll(() => input().inputValue()).toBe(source('Beta'));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1].request().postDataJSON()).toEqual({ json: source('Beta'), apply: false });
    await writes[1].fulfill({ json: preview('Beta') });
    await page.locator('.cz-diff-after', { hasText: 'Beta' }).waitFor();
    await confirmImport().click();
    await expect.poll(() => writes.length).toBe(3);
    expect(writes.map(route => route.request().postDataJSON())).toEqual([
      { json: source('Alpha'), apply: false },
      { json: source('Beta'), apply: false },
      { json: source('Beta'), apply: true },
    ]);
    await writes[2].fulfill({ json: { ok: true, applied: true, snapshot, preview: preview('Beta').preview } });
    await page.locator('.cz-modal').waitFor({ state: 'detached' });
  });


  it('shows the overrides a replace-import would remove with their current value', async () => {
    await page.getByRole('button', { name: '导入 bundle' }).click();
    await input().fill(JSON.stringify({ schemaVersion: 1, kind: 'botmux-customization-bundle' }));
    await page.getByRole('button', { name: '预览差异' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: { ok: true, applied: false, preview: {
      summary: { adds: 0, replaces: 0, disables: 0, removes: 1, unchanged: 0 },
      diff: [{ kind: 'skill', id: 'botmux-send', action: 'remove', before: 'CURRENT-BODY' }],
    } } });
    const row = page.locator('.cz-diff-remove');
    await row.waitFor();
    expect(await row.locator('.cz-diff-after').textContent()).toBe('CURRENT-BODY');
  });
});
