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
        function Fixture() {
          const [bot, setBot] = React.useState({ larkAppId: 'cli_feedback', feedback: { enabled: true } });
          return <Section active supportsExtensions={false} bot={bot}
            patchBot={(_, patch) => setBot(current => ({ ...current, ...patch }))} />;
        }
        createRoot(document.querySelector('main')).render(<Fixture />);` },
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
        body: '<meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><link rel=stylesheet href=/style.css><div class="page bot-defaults-page"><main class="bd-tile"></main></div><script type="module" src="/app.js"></script>' });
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
    await choose('Alpha');
    await expect.poll(() => reads.length).toBe(1);
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser?.close(); });

  const panel = () => page.getByRole('region', { name: '每聊天覆盖' });
  const saveChat = () => panel().locator('[data-action="save-chat-feedback"]').click();
  const chatStatus = (text: string) => panel().getByRole('status').filter({ hasText: text });
  const effective = () => panel().locator('.bd-feedback-effective');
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
    await choose('Beta');
    await expect.poll(() => reads.length).toBe(2);
    await respond(reads[1], 'disabled');
    await effective().getByText(/未启用/).waitFor();
    await choose('Alpha');
    await expect.poll(() => reads.length).toBe(3);
    await respond(reads[2], 'ambiguous_team');
    await effective().getByText(/归属多个团队/).waitFor();
    await respond(reads[0], 'disabled');
    await frame();
    expect(await effective().textContent()).toContain('归属多个团队');
    expect(reads.map(route => new URL(route.request().url()).searchParams.get('chatId'))).toEqual(['oc_Alpha', 'oc_Beta', 'oc_Alpha']);
    expect(writes).toHaveLength(0);
  });

  it.each(['unavailable', 'false_ok', 'html'])('shows a retryable read failure for %s and accepts an effective null policy', async failure => {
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
    await respond(reads[0], 'disabled');
    await panel().locator('[data-input="feedback-chat-json"]').fill('{"enabled":true}');
    await saveChat();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ json: { ok: true } });
    await expect.poll(() => reads.length).toBe(2);
    await reads[1].fulfill({ status: 503, json: { error: 'temporary' } });
    await panel().getByRole('alert').waitFor();
    await chatStatus('聊天覆盖已保存').waitFor();
    if (process.env.BOTMUX_FEEDBACK_POLICY_SCREENSHOT) await panel().screenshot({ path: process.env.BOTMUX_FEEDBACK_POLICY_SCREENSHOT });
    await preview(3); await respond(reads[2], 'disabled');
    await panel().getByText(/"disabled"/).waitFor();
    expect(writes).toHaveLength(1);
    expect(writes[0].request().postDataJSON()).toEqual({ feedback: { enabled: true } });
  });

  it('does not start an old save read in a different chat', async () => {
    await respond(reads[0], 'disabled');
    await saveChat();
    await expect.poll(() => writes.length).toBe(1);
    await choose('Beta');
    await expect.poll(() => reads.length).toBe(2);
    await writes[0].fulfill({ json: { ok: true } });
    await frame();
    expect(reads).toHaveLength(2);
    expect(writes).toHaveLength(1);
    expect(await chatStatus('聊天覆盖已保存').count()).toBe(0);
  });

  it('requires server acknowledgement before confirming a chat save or refreshing the preview', async () => {
    await respond(reads[0], 'disabled');
    await saveChat();
    await expect.poll(() => writes.length).toBe(1);
    await writes[0].fulfill({ contentType: 'text/html', body: '<p>unavailable</p>' });
    await chatStatus('未确认聊天覆盖已保存').waitFor();
    expect(await chatStatus('聊天覆盖已保存').filter({ hasNotText: '未确认' }).count()).toBe(0);
    expect(reads).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });

  it('refreshes the effective policy after a confirmed default save and preserves the chat draft', async () => {
    await respond(reads[0], 'disabled');
    const chatJson = panel().locator('[data-input="feedback-chat-json"]');
    await chatJson.fill('{"allowReselect":true}');
    await panel().locator('[data-action="preview-chat-feedback"]').click();
    await expect.poll(() => reads.length).toBe(2);
    await page.locator('.bd-feedback-toggle').click();
    await page.locator('[data-action="save-feedback-policy"]').click();
    await expect.poll(() => writes.length).toBe(1);
    expect(JSON.parse(writes[0].request().postDataJSON().feedback)).toEqual({ enabled: false });
    await writes[0].fulfill({ json: { ok: true, feedback: { enabled: false } } });
    await expect.poll(() => reads.length).toBe(3);
    await respond(reads[2], 'disabled');
    await effective().getByText(/未启用/).waitFor();
    await respond(reads[1], 'ambiguous_team');
    await frame();
    expect(await effective().textContent()).toContain('未启用');
    expect(await chatJson.inputValue()).toBe('{"allowReselect":true}');
  });

  it('fits the visual editor in light desktop and dark mobile layouts', async () => {
    await respond(reads[0], 'disabled');
    await panel().getByRole('combobox').selectOption('');
    await page.locator('.bd-feedback-toggle').click();
    expect(await page.locator('.bd-feedback-fields.is-disabled-preview').isVisible()).toBe(true);
    await page.locator('[data-field="feedback-audience"]').getByText('指定评审人', { exact: true }).click();
    expect(await page.locator('[data-action="toggle-feedback"]').isChecked()).toBe(true);
    const reviewer = page.locator('[data-input="feedback-reviewer"]');
    const email = 'reviewer-with-a-long-email-address-to-test-wrapping@example.com';
    await reviewer.fill(email);
    await reviewer.press('Enter');
    await page.getByRole('button', { name: '根因不对' }).click();
    await page.getByRole('button', { name: '漏了真实问题' }).click();
    await page.locator('[data-action="save-feedback-policy"]').click();
    await expect.poll(() => writes.length).toBe(1);
    const feedback = JSON.parse(writes[0].request().postDataJSON().feedback);
    await writes[0].fulfill({ json: { ok: true, feedback, reviewerWarnings: { unresolved: [email], transient: [] } } });
    const editor = page.locator('.bd-feedback-editor');
    await editor.getByRole('alert').filter({ hasText: email }).waitFor();
    expect(await editor.locator('.bd-feedback-chips .is-warning').textContent()).toContain(email);
    for (const { viewport, theme } of [
      { viewport: { width: 1050, height: 760 }, theme: 'light' },
      { viewport: { width: 360, height: 960 }, theme: 'dark' },
    ]) {
      await page.setViewportSize(viewport);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await frame();
      expect(await editor.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if (process.env.BOTMUX_FEEDBACK_EDITOR_SCREENSHOTS) {
        await editor.screenshot({ path: `${process.env.BOTMUX_FEEDBACK_EDITOR_SCREENSHOTS}/oncall-feedback-${theme}.png` });
      }
    }
    expect(errors).toEqual([]);
  });
});
