import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TurnReplyCardStore, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('message card examples in Bot Defaults', () => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { BotDefaultsPage, CardBehaviorSection } from './src/dashboard/web/bot-defaults-page.tsx';
      import { ui } from './src/dashboard/web/ui.ts';
      ui.init();
      const root = createRoot(document.getElementById('root'));
      window.writes = [];
      window.setLocale = locale => ui.setLocale(locale);
      window.render = bot => root.render(<CardBehaviorSection bot={{larkAppId:'cli_demo', ...bot}}
        putCardPref={async patch => { window.writes.push(patch); return {ok:true, status:200, body:{ok:true}}; }} />);
      window.renderPage = () => root.render(<BotDefaultsPage />);
      window.render({});
    ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });

  async function open(locale: 'zh' | 'en' = 'en', touch = false): Promise<Page> {
    const page = await browser.newPage({ locale: locale === 'zh' ? 'zh-CN' : 'en-US', hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1080, height: 820 } });
    await page.route('http://cards.test/', route => route.fulfill({ contentType: 'text/html',
      body: '<html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main id="root" class="bot-defaults-page"></main></body></html>' }));
    await page.goto('http://cards.test/');
    // 非文本断言：style.css 仅作为真实样式表注入 Chromium 夹具，本测试不断言其源码文本；窄屏不溢出、元素显隐与计数均由 Playwright 行为断言。
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    return page;
  }

  async function selectBot(page: Page, appId: string) {
    await page.locator('#bd-bot-selector .sect-sort-trigger').click();
    await page.locator('.sect-sort-pop[data-menu~="bd-bot-selector"] .sect-sort-item')
      .filter({ hasText: appId }).click();
  }

  it.each(['zh', 'en'] as const)('saves Mermaid settings and checks the renderer (%s)', async locale => {
    const page = await open(locale);
    const bot = { larkAppId: 'cli_demo', cliId: 'codex', replyCardMermaid: false,
      replyCardMermaidMaxDiagrams: 4, replyCardMermaidTimeoutSeconds: 10, replyCardMermaidCacheHours: 168 };
    const other = { ...bot, larkAppId: 'cli_other' };
    const writes: unknown[] = [];
    let checks = 0;
    await page.route('http://cards.test/api/**', async route => {
      const req = route.request();
      switch (new URL(req.url()).pathname) {
        case '/api/bots': return route.fulfill({ json: { bots: [bot, other] } });
        case '/api/bots/cli_demo/card-prefs': {
          const patch = req.postDataJSON();
          writes.push(patch);
          Object.assign(bot, patch);
          // A lost acknowledgement must trigger a read-back, not another write.
          if (writes.length === 1) return route.fulfill({ status: 502, json: {} });
          return route.fulfill({ json: { ok: true, ...bot } });
        }
        case '/api/bots/cli_demo/mermaid-check':
          if (req.method() !== 'POST' || req.postData()) return route.abort();
          return route.fulfill({ json: ++checks === 1
            ? { ok: true, status: 'missing', missing: ['Mermaid CLI'] }
            : { ok: true, status: 'ready', missing: [] } });
        default: return route.fulfill({ status: 404, json: {} });
      }
    });
    try {
      await page.evaluate(locale => { (window as any).setLocale(locale); (window as any).renderPage(); }, locale);
      await page.locator('#bd-tab-cards').click();
      const group = page.locator('[data-card-mermaid-group]');
      const toggle = group.locator('[data-action="toggle-reply-card-mermaid"]');
      const check = group.locator('[data-action="check-mermaid"]');
      const save = group.locator('[data-action="save-mermaid"]');
      const count = group.locator('[data-input="replyCardMermaidMaxDiagrams"]');
      await check.click();
      await group.locator('[data-result=missing]').waitFor();
      expect(await group.innerText()).toContain('Mermaid CLI');
      expect(writes).toEqual([]);
      await toggle.locator('..').locator('.switch').click();
      await expect.poll(() => toggle.isChecked()).toBe(true);
      await check.click();
      await group.locator('[data-result=ready]').waitFor();
      const width = group.locator('[data-input="replyCardMermaidMaxWidth"]');
      expect(await width.inputValue()).toBe('360');
      for (const invalid of ['277', '581', '320.5']) {
        await width.fill(invalid);
        expect(await save.isDisabled()).toBe(true);
      }
      await width.fill('0');
      await count.fill('33');
      expect(await save.isDisabled()).toBe(true);
      await count.fill('8');
      await group.locator('[data-input="replyCardMermaidTimeoutSeconds"]').fill('20');
      await group.locator('[data-input="replyCardMermaidCacheHours"]').fill('0');
      await save.click();
      await expect.poll(() => writes).toEqual([{ replyCardMermaid: true }, {
        replyCardMermaidMaxDiagrams: 8, replyCardMermaidTimeoutSeconds: 20, replyCardMermaidCacheHours: 0, replyCardMermaidMaxWidth: 0,
      }]);
      await expect.poll(() => count.isEnabled()).toBe(true);
      expect(await count.inputValue()).toBe('8');
      expect(await save.isDisabled()).toBe(true);
      const capture = async (name: string) => {
        if (!process.env.BOTMUX_TEST_ARTIFACT_DIR) return;
        mkdirSync(process.env.BOTMUX_TEST_ARTIFACT_DIR, { recursive: true });
        await group.screenshot({ path: join(process.env.BOTMUX_TEST_ARTIFACT_DIR, name + '-' + locale + '.png') });
      };
      expect(await width.inputValue()).toBe('0');
      await capture('mermaid');
      await count.fill('12');
      await selectBot(page, 'cli_other');
      await expect.poll(() => count.inputValue()).toBe('4');
      expect(await width.inputValue()).toBe('360');
      expect(await toggle.isChecked()).toBe(false);
      expect(await group.locator('[data-result]').count()).toBe(0);
      await selectBot(page, 'cli_demo');
      await expect.poll(() => count.inputValue()).toBe('8');
      expect(await width.inputValue()).toBe('0');
      await width.fill('420');
      await save.click();
      await expect.poll(() => writes[2]).toEqual({ replyCardMermaidMaxWidth: 420 });
      await expect.poll(() => width.isEnabled()).toBe(true);
      expect(await width.inputValue()).toBe('420');
      expect(await toggle.isChecked()).toBe(true);
      await check.click();
      await group.locator('[data-result=ready]').waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await capture('mermaid-mobile');
      await expect.poll(() => group.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    } finally { await page.close(); }
  });

  it.each(['zh', 'en'] as const)('saves the compact footer independently from reply timing (%s)', async locale => {
    const page = await open(locale);
    try {
      await page.evaluate(locale => {
        (window as any).setLocale(locale);
        (window as any).render({ cliId: 'codex-app', showReplyTiming: true });
      }, locale);
      const group = page.locator('[data-reply-footer-group]');
      const compact = group.locator('[data-action="toggle-replyFooterCompact"]');
      const timing = group.locator('[data-action="toggle-showReplyTiming"]');
      await expect.poll(() => timing.isChecked()).toBe(true);
      expect(await compact.isChecked()).toBe(false);
      for (const checked of [true, false]) {
        await compact.locator('..').locator('.switch').click();
        await expect.poll(() => page.evaluate(() => (window as any).writes.at(-1))).toEqual({ replyFooterCompact: checked });
        expect(await compact.isChecked()).toBe(checked);
        expect(await timing.isChecked()).toBe(true);
        if (checked && process.env.BOTMUX_TEST_ARTIFACT_DIR) {
          mkdirSync(process.env.BOTMUX_TEST_ARTIFACT_DIR, { recursive: true });
          await group.screenshot({ path: join(process.env.BOTMUX_TEST_ARTIFACT_DIR, `compact-footer-${locale}.png`) });
        }
      }
    } finally { await page.close(); }
  });

  it.each(['zh', 'en'] as const)('shows reasoning effort examples only in help and saves the independent switch (%s)', async locale => {
    const page = await open(locale);
    try {
      await page.evaluate(locale => { (window as any).setLocale(locale); (window as any).render({ cliId: 'codex' }); }, locale);
      const group = page.locator('[data-reply-footer-group]');
      const toggle = page.locator('[data-action="toggle-replyFooterEffortSource"]');
      const tip = toggle.locator('..').locator('.ui-info-tip[tabindex="0"]');
      const popup = page.locator('.ui-info-pop');
      await expect.poll(() => toggle.isChecked()).toBe(true);
      expect(await group.innerText()).not.toContain('GPT-6.1-Sol');
      await tip.hover();
      await expect.poll(() => popup.isVisible()).toBe(true);
      expect((await popup.innerText()).match(/GPT-6\.1-Sol/g)).toHaveLength(2);
      expect(await popup.innerText()).toContain('/ ');
      if (process.env.BOTMUX_TEST_ARTIFACT_DIR && locale === 'zh') {
        mkdirSync(process.env.BOTMUX_TEST_ARTIFACT_DIR, { recursive: true });
        await popup.screenshot({ path: join(process.env.BOTMUX_TEST_ARTIFACT_DIR, 'effort-source-help.png') });
      }
      await page.mouse.move(1070, 10);
      await tip.focus();
      await page.keyboard.press('Escape');
      await expect.poll(() => popup.isVisible()).toBe(false);
      await page.keyboard.press('Enter');
      await expect.poll(() => popup.isVisible()).toBe(true);
      expect(await toggle.isChecked()).toBe(true);
      await page.keyboard.press('Escape');
      await expect.poll(() => popup.isVisible()).toBe(false);
      if (process.env.BOTMUX_TEST_ARTIFACT_DIR && locale === 'zh') {
        await group.screenshot({ path: join(process.env.BOTMUX_TEST_ARTIFACT_DIR, 'effort-source-on.png') });
      }
      await toggle.locator('..').locator('.switch').click();
      await expect.poll(() => toggle.isChecked()).toBe(false);
      await expect.poll(() => page.evaluate(() => (window as any).writes.at(-1))).toEqual({ replyFooterEffortSource: false });
      expect(await group.innerText()).not.toContain('GPT-6.1-Sol');
      if (process.env.BOTMUX_TEST_ARTIFACT_DIR && locale === 'zh') {
        await group.screenshot({ path: join(process.env.BOTMUX_TEST_ARTIFACT_DIR, 'effort-source-off.png') });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.evaluate(() => (window as any).render({ cliId: 'codex', replyFooterEffortSource: false, replyFooterModel: false }));
      expect(await group.innerText()).not.toContain('GPT-6.1-Sol');
      expect(await toggle.isChecked()).toBe(false);
    } finally { await page.close(); }
  });

  it('opens reasoning effort help by touch without changing the switch', async () => {
    const page = await open('zh', true);
    try {
      await page.evaluate(() => { (window as any).setLocale('zh'); (window as any).render({ cliId: 'codex' }); });
      const toggle = page.locator('[data-action="toggle-replyFooterEffortSource"]');
      const tip = toggle.locator('..').locator('.ui-info-tip[tabindex="0"]');
      const popup = page.locator('.ui-info-pop');
      await tip.tap();
      await expect.poll(() => popup.isVisible()).toBe(true);
      expect(await toggle.isChecked()).toBe(true);
      expect((await popup.innerText()).match(/GPT-6\.1-Sol/g)).toHaveLength(2);
      expect(await page.evaluate(() => innerWidth)).toBe(390);
      expect(await popup.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth;
      })).toBe(true);
      if (process.env.BOTMUX_TEST_ARTIFACT_DIR) {
        mkdirSync(process.env.BOTMUX_TEST_ARTIFACT_DIR, { recursive: true });
        await popup.screenshot({ path: join(process.env.BOTMUX_TEST_ARTIFACT_DIR, 'effort-source-help-mobile.png') });
      }
    } finally { await page.close(); }
  });

  it.each(['success', 'lost-response'] as const)('%s privacy save keeps an unsaved signature without reloading the editor', async outcome => {
    const page = await open();
    let bot = { larkAppId: 'cli_demo', cliId: 'codex', brandLabel: 'Saved label',
      disableStreamingCard: false, hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false, cardVisibilityWritePending: false };
    let reads = 0;
    let captured!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { captured = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    await page.route('http://cards.test/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/bots') {
        reads++;
        await route.fulfill({ json: { bots: [bot] } });
      } else if (path === '/api/bots/cli_demo/card-prefs') {
        bot = { ...bot, ...route.request().postDataJSON() };
        captured(); await blocked;
        if (outcome === 'lost-response') await route.fulfill({ status: 500, json: { error: 'fixture lost response' } });
        else await route.fulfill({ json: { ok: true, ...bot } });
      } else await route.fulfill({ status: 404, json: {} });
    });
    try {
      await page.evaluate(() => (window as any).renderPage());
      await page.locator('#bd-tab-cards').click();
      const draft = page.locator('[data-input="brandLabel"]');
      await draft.fill('Unsaved label');
      const toggle = page.locator('[data-action="toggle-hide-closed-card-working-dir"]');
      await toggle.locator('..').locator('.switch').click();
      await reached;
      expect(await draft.inputValue()).toBe('Unsaved label');
      expect(reads).toBe(1);
      release();
      await expect.poll(() => toggle.isDisabled()).toBe(false);
      expect(await toggle.isChecked()).toBe(true);
      expect(await draft.inputValue()).toBe('Unsaved label');
      expect(reads).toBe(outcome === 'success' ? 1 : 2);
    } finally { release(); await page.close(); }
  });

  it('keeps a Bot visibility save disabled when navigating away and back', async () => {
    const page = await open();
    let bot = { larkAppId: 'cli_demo', cliId: 'codex', hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false, disableStreamingCard: false, cardVisibilityWritePending: false };
    let writes = 0;
    let reads = 0;
    let captured!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { captured = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    await page.route('http://cards.test/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/bots') {
        reads++;
        await route.fulfill({ json: { bots: [bot, { ...bot, larkAppId: 'cli_other' }] } });
      } else if (path === '/api/bots/cli_demo/card-prefs') {
        bot = { ...bot, ...route.request().postDataJSON() };
        const response = { ...bot };
        if (++writes === 1) { captured(); await blocked; }
        await route.fulfill({ json: { ok: true, ...response } });
      } else await route.fulfill({ status: 404, json: {} });
    });
    try {
      await page.evaluate(() => (window as any).renderPage());
      await page.locator('#bd-tab-cards').click();
      const toggle = page.locator('[data-action="toggle-hide-closed-card-working-dir"]');
      await toggle.locator('..').locator('.switch').click();
      await reached;
      await selectBot(page, 'cli_other');
      await selectBot(page, 'cli_demo');
      expect(await toggle.isDisabled()).toBe(true);
      expect(writes).toBe(1);
      release();
      await expect.poll(() => toggle.isDisabled()).toBe(false);
      expect(await toggle.isChecked()).toBe(true);
      await toggle.locator('..').locator('.switch').click();
      await expect.poll(() => toggle.isDisabled()).toBe(false);
      expect(await toggle.isChecked()).toBe(false);
      expect(writes).toBe(2);
      expect(reads).toBe(1);
    } finally { release(); await page.close(); }
  });

  it('treats an external pending snapshot as a hint without locking card controls', async () => {
    const page = await open();
    let bot = { larkAppId: 'cli_demo', cliId: 'codex', disableStreamingCard: false,
      hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false, cardVisibilityWritePending: true };
    let reads = 0;
    let writes = 0;
    await page.route('http://cards.test/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/bots') { reads++; await route.fulfill({ json: { bots: [bot] } }); }
      else if (path === '/api/bots/cli_demo/card-prefs') {
        writes++;
        bot = { ...bot, ...route.request().postDataJSON(), cardVisibilityWritePending: false };
        await route.fulfill({ json: { ok: true, ...bot } });
      } else await route.fulfill({ status: 404, json: {} });
    });
    try {
      await page.evaluate(() => (window as any).renderPage());
      await page.locator('#bd-tab-cards').click();
      const hint = page.locator('[data-card-visibility-external-pending]');
      await hint.waitFor();
      for (const action of ['toggle-disable-streaming', 'toggle-hide-closed-card-working-dir', 'toggle-hide-closed-card-resume-command']) {
        expect(await page.locator(`[data-action="${action}"]`).isDisabled()).toBe(false);
      }
      const toggle = page.locator('[data-action="toggle-hide-closed-card-working-dir"]');
      await toggle.locator('..').locator('.switch').click();
      await expect.poll(() => toggle.isDisabled()).toBe(false);
      expect(await toggle.isChecked()).toBe(true);
      await hint.waitFor({ state: 'detached' });
      expect(writes).toBe(1);
      expect(reads).toBe(1);
    } finally { await page.close(); }
  });

  it.each(['zh', 'en'] as const)('%s: shows closed-card privacy options only with separate status enabled and keeps the saved choices', async locale => {
    const page = await open(locale);
    const privacy = page.locator('[data-closed-card-options]');
    const status = page.locator('[data-action="toggle-disable-streaming"]');
    try {
      await privacy.waitFor();
      await page.locator('[data-action="toggle-hide-closed-card-working-dir"]').locator('..').locator('.switch').click({ timeout: 2000 });
      await page.locator('[data-action="toggle-hide-closed-card-resume-command"]').locator('..').locator('.switch').click({ timeout: 2000 });
      expect(await page.evaluate(() => (window as any).writes)).toEqual([
        { hideClosedCardWorkingDir: true }, { hideClosedCardResumeCommand: true },
      ]);
      await expect.poll(() => page.locator('[data-action="toggle-hide-closed-card-working-dir"]').isChecked()).toBe(true);
      await expect.poll(() => page.locator('[data-action="toggle-hide-closed-card-resume-command"]').isChecked()).toBe(true);
      await expect.poll(() => privacy.locator('input:disabled').count()).toBe(0);
      if (process.env.BOTMUX_CLOSED_CARD_SCREENSHOT) {
        await status.locator('..').scrollIntoViewIfNeeded();
        const statusBox = (await status.locator('..').boundingBox())!;
        const privacyBox = (await privacy.boundingBox())!;
        await page.screenshot({ path: process.env.BOTMUX_CLOSED_CARD_SCREENSHOT.replace('.png', `-${locale}.png`),
          animations: 'disabled', clip: { x: 0, y: Math.max(0, statusBox.y - 10), width: 1080,
            height: privacyBox.y + privacyBox.height - Math.max(0, statusBox.y - 10) + 10 } });
      }
      await page.setViewportSize({ width: 375, height: 820 });
      expect(await privacy.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await status.locator('..').locator('.switch').click({ timeout: 2000 });
      await privacy.waitFor({ state: 'detached' });
      await status.locator('..').locator('.switch').click({ timeout: 2000 });
      await privacy.waitFor();
      expect(await page.locator('[data-action="toggle-hide-closed-card-working-dir"]').isChecked()).toBe(true);
      expect(await page.locator('[data-action="toggle-hide-closed-card-resume-command"]').isChecked()).toBe(true);
    } finally { await page.close(); }
  });

  it('compares split, unified, reactions and quiet examples without changing the bot', async () => {
    const page = await open();
    try {
      const example = page.locator('[data-card-example]');
      await example.locator('summary').click({ timeout: 2000 });
      await page.setViewportSize({ width: 375, height: 800 });
      const choose = example.getByRole('combobox');
      expect(await example.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await choose.selectOption('split');
      expect(await example.locator('[data-example-status]').count()).toBe(1);
      expect(await example.locator('[data-example-native]').count()).toBe(1);
      expect(await example.locator('[data-example-reply="new"]').count()).toBe(1);
      await choose.selectOption('unified');
      expect(await example.locator('[data-example-reply="updated"]').count()).toBe(1);
      expect(await example.locator('[data-example-activity]').count()).toBe(1);
      await choose.selectOption('reactions');
      expect(await example.locator('[data-example-status]').count()).toBe(0);
      expect(await example.locator('[data-example-reaction]').count()).toBe(2);
      await choose.selectOption('quiet');
      expect(await example.locator('[data-example-status], [data-example-native], [data-example-reaction], [data-example-activity]').count()).toBe(0);
      expect(await example.locator('[data-example-reply]').count()).toBe(1);
      expect(await page.evaluate(() => (window as any).writes)).toEqual([]);
    } finally { await page.close(); }
  });

  it.each([true, false])('matches the actual unified reply lifecycle with native thinking %s', async nativeCot => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-dashboard-card-example-'));
    const page = await open();
    try {
      const store = new TurnReplyCardStore(dir);
      const key = { sessionId: 'preview', larkAppId: 'cli_demo', turnId: 'turn' };
      const sent: string[] = [];
      const patched: string[] = [];
      const io: TurnReplyCardTransport = {
        render: record => buildTurnReplyCard(record, { showProcess: true, showToolResults: true, canStop: true }),
        beforeEffect: async () => {}, beforeCreate: async () => nativeCot,
        isWithdrawn: () => false,
        send: async card => { sent.push(card); return 'om_example'; },
        patch: async (_id, card) => { patched.push(card); },
      };
      await store.prepare(key, { mode: 'unified', chatId: 'oc_demo', rootId: 'om_topic', nativeCot });
      await store.update(key, { kind: 'start' }, io);
      const openedBeforeFinal = sent.length === 1;

      await page.evaluate(value => (window as any).render({ replyCardMode: 'unified', replyCardNativeCot: value }), nativeCot);
      const example = page.locator('[data-card-example]');
      await example.locator('summary').click();
      expect(await example.locator('[data-example-open-reply]').count()).toBe(Number(openedBeforeFinal));
      await store.update(key, { kind: 'final', source: 'explicit', text: 'The tests passed.',
        card: buildCanonicalFinalReplyCard({ markdown: 'The tests passed.' }) }, io);
      expect(sent).toHaveLength(1);
      const updated = patched.length > 0;
      expect(JSON.parse(updated ? patched.at(-1)! : sent[0]!).body.elements.length).toBeGreaterThan(0);
      expect(await example.locator('[data-example-reply]').getAttribute('data-example-reply')).toBe(updated ? 'updated' : 'new');
      expect(await page.evaluate(() => (window as any).writes)).toEqual([]);
    } finally {
      await page.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows current settings and their sandbox fallback, and leaves WeCom to its own controls', async () => {
    const page = await open();
    try {
      await page.evaluate(() => (window as any).render({replyCardMode:'unified', pinStreamingCard:true, replyCardShowTools:false, replyCardNativeCot:true, privateCard: true}));
      const example = page.locator('[data-card-example]');
      await example.locator('summary').click({ timeout: 2000 });
      await example.locator('[data-example-reply="new"]').waitFor();
      expect(await example.locator('[data-example-pin], [data-example-native]').count()).toBe(2);
      expect(await example.locator('[data-example-tool]').count()).toBe(0);
      await page.evaluate(() => (window as any).render({replyCardMode:'unified', sandboxMode:'scratch'}));
      await example.locator('[data-example-reply="new"]').waitFor();
      await page.evaluate(() => (window as any).render({ cliId:'opencode',replyCardMode:'unified' }));
      await example.getByRole('combobox').selectOption('current');
      await example.getByText(/opencode/).waitFor();
      expect(await example.locator('[data-example-open-reply]').count()).toBe(0);
      expect(await example.locator('[data-example-reply="new"]').count()).toBe(1);
      await page.evaluate(() => (window as any).render({ cliId:'codex',backendType:'riff',replyCardMode:'unified' }));
      await example.getByText(/codex/).waitFor();
      expect(await example.locator('[data-example-open-reply]').count()).toBe(0);
      await page.evaluate(() => (window as any).render({ apiOnly: true }));
      await example.waitFor({state:'detached'});
      await page.evaluate(() => (window as any).render({provider:'wecom'}));
      await example.waitFor({state:'detached'});
      expect(await page.evaluate(() => (window as any).writes)).toEqual([]);
    } finally { await page.close(); }
  });

  it('maps the current card-off reaction setting to the preview markers', async () => {
    const page = await open();
    try {
      const example = page.locator('[data-card-example]');
      await example.locator('summary').click({ timeout: 2000 });
      // Separate status card on: the turn reaction markers belong to the card-off path.
      await page.evaluate(() => (window as any).render({ disableStreamingCard: false, silentTurnReactions: false }));
      await example.locator('[data-example-status]').waitFor();
      expect(await example.locator('[data-example-reaction]').count()).toBe(0);
      // Card off and markers enabled (silentTurnReactions !== true is the default):
      // one "received" marker while working and one "completed" marker at finish.
      await page.evaluate(() => (window as any).render({ disableStreamingCard: true, silentTurnReactions: false }));
      await example.locator('[data-example-reaction]').first().waitFor({ timeout: 2000 });
      expect(await example.locator('[data-example-status]').count()).toBe(0);
      expect(await example.locator('[data-example-reaction]').count()).toBe(2);
      // Card off but silentTurnReactions suppresses the lightweight reactions.
      await page.evaluate(() => (window as any).render({ disableStreamingCard: true, silentTurnReactions: true }));
      await expect.poll(async () => example.locator('[data-example-reaction]').count(), { timeout: 2000 }).toBe(0);
      expect(await page.evaluate(() => (window as any).writes)).toEqual([]);
    } finally { await page.close(); }
  });
});
