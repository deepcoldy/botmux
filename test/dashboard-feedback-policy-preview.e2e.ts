import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('chat feedback policy preview in Chromium', () => {
  const origin = 'http://feedback-policy.test';
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let reads: Route[];
  let writes: Route[];
  let errors: string[];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import React from 'react'; import { createRoot } from 'react-dom/client';
        import { BOT_PROFILE_SHARED_PARTS } from './src/dashboard/web/bot-defaults-page.tsx';
        const Section = BOT_PROFILE_SHARED_PARTS.FeedbackSettingsSection;
        createRoot(document.querySelector('main')).render(<Section active bot={{ larkAppId: 'cli_feedback', feedback: { enabled: true } }} patchBot={() => {}} />);` },
      bundle: true, write: false, platform: 'browser', format: 'esm', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });

  beforeEach(async () => {
    reads = []; writes = []; errors = [];
    page = await browser.newPage({ viewport: { width: 1050, height: 670 } });
    page.setDefaultTimeout(2500);
    page.on('pageerror', error => errors.push(error.message));
    await page.route(origin + '/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<meta charset=utf-8><link rel=stylesheet href=/style.css><main></main><script type="module" src="/app.js"></script>' });
      // 非文本断言：加载产品样式，供 Chromium 渲染真实设置区。
      if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body:
        ['design-tokens.css', 'style.css'].map(file => readFileSync('src/dashboard/web/' + file, 'utf8')).join('\n') });
      if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundle });
      if (url.pathname === '/api/groups') return route.fulfill({ json: {
        bots: [{ larkAppId: 'cli_feedback' }], chats: ['Alpha', 'Beta'].map(name => ({
          name, chatId: 'oc_' + name, memberBots: [{ larkAppId: 'cli_feedback', inChat: true }],
        })),
      } });
      if (url.pathname.endsWith('/feedback/effective')) { reads.push(route); return; }
      if (route.request().method() === 'PUT') { writes.push(route); return; }
      return route.fulfill({ json: {} });
    });
    await page.goto(origin);
    await page.getByText('高级配置（JSON 与聊天覆盖）', { exact: true }).click();
    await choose('Alpha');
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  const panel = () => page.locator('.bd-feedback-chat-override');
  const choose = (name: string) => panel().getByRole('combobox').selectOption('oc_' + name);
  async function preview(count: number) {
    await panel().getByRole('button', { name: '生效预览' }).click();
    await expect.poll(() => reads.length).toBe(count);
  }
  async function respond(route: Route, reason: 'disabled' | 'api_only' | 'ambiguous_team') {
    await route.fulfill({ json: { ok: true, trace: { teamId: null, layers: {}, effective: null, sources: {}, reason } } });
  }
  async function frame() { await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); }

  it('shows only the current chat’s most recently requested policy across A, B, and A again', async () => {
    await preview(1); await choose('Beta'); await preview(2);
    await respond(reads[1], 'disabled');
    await panel().getByText(/"disabled"/).waitFor();
    await choose('Alpha'); await preview(3);
    await respond(reads[2], 'ambiguous_team');
    await panel().getByText(/"ambiguous_team"/).waitFor();
    await respond(reads[0], 'disabled'); await frame();
    expect(await panel().locator('pre').textContent()).toContain('ambiguous_team');
    expect(reads.map(route => new URL(route.request().url()).searchParams.get('chatId'))).toEqual(['oc_Alpha', 'oc_Beta', 'oc_Alpha']);
    expect(writes).toHaveLength(0);
  });

  it.each(['unavailable', 'false_ok', 'html'])('shows a retryable read failure for %s and accepts an effective null policy', async failure => {
    await preview(1);
    if (failure === 'unavailable') await reads[0].fulfill({ status: 503, json: { error: 'not ready' } });
    else if (failure === 'false_ok') await reads[0].fulfill({ json: { ok: false, trace: { reason: 'disabled' } } });
    else await reads[0].fulfill({ contentType: 'text/html', body: '<p>waiting</p>' });
    await panel().getByRole('alert').waitFor();
    expect(await panel().locator('pre').count()).toBe(0);
    await preview(2); await respond(reads[1], 'disabled');
    await panel().getByText(/"disabled"/).waitFor();
    expect(await panel().getByRole('alert').count()).toBe(0);
    expect(errors).toEqual([]);
    expect(writes).toHaveLength(0);
  });

  it('keeps a confirmed save when its follow-up read fails and retries only the read', async () => {
    await panel().getByRole('button', { name: '保存聊天覆盖' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: { ok: true } });
    await expect.poll(() => reads.length).toBe(1);
    await reads[0].fulfill({ status: 503, json: { error: 'temporary' } });
    await panel().getByRole('alert').waitFor();
    await page.getByText('✓ 聊天覆盖已保存', { exact: true }).waitFor();
    if (process.env.BOTMUX_FEEDBACK_POLICY_SCREENSHOT) await panel().screenshot({ path: process.env.BOTMUX_FEEDBACK_POLICY_SCREENSHOT });
    await preview(2); await respond(reads[1], 'disabled');
    await panel().getByText(/"disabled"/).waitFor();
    expect(writes).toHaveLength(1);
    expect(writes[0].request().postDataJSON()).toEqual({ feedback: { enabled: true } });
  });

  it('does not start an old save read in a different chat', async () => {
    await panel().getByRole('button', { name: '保存聊天覆盖' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await choose('Beta');
    await writes[0].fulfill({ json: { ok: true } }); await frame();
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(1);
    expect(await page.getByText('✓ 聊天覆盖已保存', { exact: true }).count()).toBe(0);
  });
  it('does not confirm a chat save or start a preview after a successful HTTP response without an acknowledgement', async () => {
    await panel().getByRole('button', { name: '保存聊天覆盖' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ contentType: 'text/html', body: '<p>unavailable</p>' });
    await panel().getByText(/未确认聊天覆盖已保存/).waitFor();
    expect(await page.getByText('✓ 聊天覆盖已保存', { exact: true }).count()).toBe(0);
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(1);
  });

  it('retires a pending chat read when feedback is turned off then on', async () => {
    await preview(1);
    const toggle = page.locator('.bd-section > div > .toggle-row').first();
    await toggle.click(); await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: { ok: true, feedback: { enabled: false } } });
    await respond(reads[0], 'ambiguous_team');
    await toggle.click(); await expect.poll(() => writes.length).toBe(2);
    await writes[1].fulfill({ json: { ok: true, feedback: { enabled: true } } });
    await page.getByText('高级配置（JSON 与聊天覆盖）', { exact: true }).click();
    expect(await panel().getByRole('combobox').inputValue()).toBe('oc_Alpha');
    expect(await panel().locator('pre').count()).toBe(0);
    expect(await panel().getByRole('alert').count()).toBe(0);
  });

});
