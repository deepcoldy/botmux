import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('Dashboard reaction emoji controls', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { CardBehaviorSection, patchCardPrefsFromBody, resolveBotDefaultsTarget } from './src/dashboard/web/bot-defaults-page.tsx';
      import { botDefaultsSectionDomId, findBotDefaultsSection } from './src/dashboard/web/bot-defaults.ts';
      import { t, ui } from './src/dashboard/web/ui.ts';
      const root = createRoot(document.getElementById('root'));
      window.writes = [];
      window.persisted = { larkAppId: 'cli_demo', cliId: 'codex', receivedReactionEmoji: 'Get', doneReactionEmoji: 'THUMBSUP' };
      window.locale = value => ui.setLocale(value);
      window.render = patch => { window.persisted = { ...window.persisted, ...patch }; render(); };
      window.reload = () => render();
      window.reactionLanding = field => {
        const link = { tab: 'cards', section: findBotDefaultsSection('card-behavior'), field: 'botDefaults.' + field };
        const { target, missing, hint } = resolveBotDefaultsTarget(link, document, t);
        return {
          visible: Boolean(target?.getClientRects().length), missing, hint,
          statusCardToggle: Boolean(target?.querySelector('[data-action="toggle-disable-streaming"]')),
          field: target?.dataset.reactionField,
          upgradeNotice: Boolean(target?.hasAttribute('data-reaction-emoji-upgrade-required')),
        };
      };
      async function putCardPref(patch) {
        window.writes.push(patch);
        if (window.defer) await new Promise(resolve => window.release = resolve);
        if (window.fail) return { ok: false, status: 503, body: { error: 'fixture unavailable' } };
        window.persisted = { ...window.persisted, ...patch };
        const body = { ok: true, ...window.persisted };
        window.persisted = patchCardPrefsFromBody(window.persisted, body);
        render();
        return { ok: true, status: 200, body };
      }
      let reactionSave;
      async function saveReactionEmojis(patch) {
        reactionSave = { pending: true, status: null };
        render();
        const result = await putCardPref(patch);
        reactionSave = { pending: false, status: result.ok ? { ok: true, text: 'Saved' } : { text: result.body.error } };
        render();
        return result.ok;
      }
      function render() {
        root.render(<section id={botDefaultsSectionDomId('card-behavior')}><CardBehaviorSection bot={window.persisted}
          putCardPref={putCardPref} saveReactionEmojis={saveReactionEmojis} reactionSave={reactionSave} /></section>);
      }
      render();
    ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });

  async function open({ statusCardOn = false } = {}): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1080, height: 900 } });
    page.setDefaultTimeout(4000);
    await page.route('http://reactions.test/', route => route.fulfill({ contentType: 'text/html',
      body: '<html lang="zh"><main id="root" class="bot-defaults-page bd-body" style="max-width:900px;margin:24px auto"></main></html>' }));
    await page.goto('http://reactions.test/');
    // 非文本断言：将真实 CSS 作为浏览器样式夹具，检查控件行为与窄屏布局，不断言源码文本。
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    if (!statusCardOn) {
      await page.evaluate(() => (window as any).render({ disableStreamingCard: true }));
      await page.locator('[data-reaction-field="receivedReactionEmoji"]').waitFor();
    }
    return page;
  }
  const input = (page: Page, field: string) => page.locator(`[data-input="${field}"]`);
  async function save(page: Page, field: string, code: string): Promise<void> {
    await input(page, field).fill(code);
    await page.locator(`[data-action="save-${field}"]`).click();
  }
  async function values(page: Page): Promise<string[]> {
    return Promise.all(['receivedReactionEmoji', 'doneReactionEmoji'].map(field => input(page, field).inputValue()));
  }

  it('shows reaction settings only while the separate status card is disabled', async () => {
    const page = await open({ statusCardOn: true });
    try {
      const toggle = page.locator('[data-action="toggle-disable-streaming"]');
      const switchControl = page.locator('label.toggle-row').filter({ has: toggle }).locator('.switch');
      const group = page.locator('[data-card-off-options]');
      const markers = group.locator('[data-action="toggle-silent-reactions"]');
      await group.waitFor({ state: 'attached' });
      expect(await toggle.isChecked()).toBe(true);
      expect(await group.isVisible()).toBe(false);
      expect(await markers.isVisible()).toBe(false);
      expect(await input(page, 'receivedReactionEmoji').isVisible()).toBe(false);
      for (const field of ['receivedReactionEmoji', 'doneReactionEmoji']) {
        expect(await page.evaluate(value => (window as any).reactionLanding(value), field)).toMatchObject({
          visible: true, missing: null, hint: 'reactionEmoji.statusCardOffHint', statusCardToggle: true,
        });
      }
      expect(await page.evaluate(() => (window as any).writes)).toEqual([]);

      await switchControl.click();
      await group.waitFor({ state: 'visible' });
      expect(await toggle.isChecked()).toBe(false);
      expect(await values(page)).toEqual(['Get', 'THUMBSUP']);
      for (const field of ['receivedReactionEmoji', 'doneReactionEmoji']) {
        expect(await page.evaluate(value => (window as any).reactionLanding(value), field)).toMatchObject({
          visible: true, missing: null, hint: undefined, field,
        });
      }
      await save(page, 'doneReactionEmoji', 'THANKS');

      await switchControl.click();
      await group.waitFor({ state: 'hidden' });
      expect(await toggle.isChecked()).toBe(true);
      await switchControl.click();
      await group.waitFor({ state: 'visible' });
      expect(await values(page)).toEqual(['Get', 'THANKS']);
      expect(await page.evaluate(() => (window as any).writes)).toEqual([
        { disableStreamingCard: true },
        { doneReactionEmoji: 'THANKS' },
        { disableStreamingCard: false },
        { disableStreamingCard: true },
      ]);
    } finally { await page.close(); }
  });

  it('shows a restart hint for an old daemon while keeping the existing marker switch usable', async () => {
    const page = await open();
    try {
      await page.evaluate(() => (window as any).render({ receivedReactionEmoji: undefined, doneReactionEmoji: undefined }));
      const notice = page.locator('[data-reaction-emoji-upgrade-required]');
      await notice.waitFor({ state: 'visible' });
      expect(await notice.textContent()).toContain('botmux restart');
      expect(await page.locator('[data-reaction-field], [data-action="reset-reaction-emojis"]').count()).toBe(0);
      expect(await page.evaluate(() => (window as any).reactionLanding('doneReactionEmoji'))).toMatchObject({
        visible: true, missing: null, upgradeNotice: true,
      });

      const markerToggle = page.locator('[data-action="toggle-silent-reactions"]');
      expect(await markerToggle.isChecked()).toBe(true);
      await page.locator('label.toggle-row').filter({ has: markerToggle }).locator('.switch').click();
      expect(await markerToggle.isChecked()).toBe(false);
      expect(await page.evaluate(() => (window as any).writes)).toEqual([{ silentTurnReactions: true }]);

      await page.evaluate(() => (window as any).render({ receivedReactionEmoji: null, doneReactionEmoji: 'THANKS' }));
      await input(page, 'receivedReactionEmoji').waitFor();
      expect(await notice.count()).toBe(0);
      expect(await input(page, 'receivedReactionEmoji').getAttribute('placeholder')).toBe('GoGoGo');
      expect(await values(page)).toEqual(['', 'THANKS']);
    } finally { await page.close(); }
  });

  it('saves typed codes, retains choices on reload and rolls back failure', async () => {
    const page = await open();
    try {
      expect(await values(page)).toEqual(['Get', 'THUMBSUP']);
      await save(page, 'receivedReactionEmoji', ' OK ');
      await expect.poll(() => values(page)).toEqual(['OK', 'THUMBSUP']);
      expect(await page.evaluate(() => (window as any).writes)).toEqual([{ receivedReactionEmoji: 'OK' }]);
      await save(page, 'receivedReactionEmoji', ' OK ');
      await expect.poll(() => input(page, 'receivedReactionEmoji').inputValue()).toBe('OK');
      expect(await page.locator('[data-action="save-receivedReactionEmoji"]').isDisabled()).toBe(true);
      await page.evaluate(() => (window as any).reload());
      expect(await input(page, 'receivedReactionEmoji').inputValue()).toBe('OK');
      await page.evaluate(() => { (window as any).fail = true; });
      await save(page, 'doneReactionEmoji', 'THANKS');
      await expect.poll(() => values(page)).toEqual(['OK', 'THUMBSUP']);
      expect(await page.evaluate(() => (window as any).persisted.doneReactionEmoji)).toBe('THUMBSUP');
    } finally { await page.close(); }
  });

  it('edits unknown codes, validates input, saves equal phases and restores defaults', async () => {
    const page = await open();
    try {
      await page.evaluate(() => (window as any).render({ doneReactionEmoji: 'FutureReaction' }));
      await expect.poll(() => input(page, 'doneReactionEmoji').inputValue()).toBe('FutureReaction');
      await input(page, 'receivedReactionEmoji').fill('👍');
      expect(await page.locator('[data-action="save-receivedReactionEmoji"]').isDisabled()).toBe(true);
      expect(await input(page, 'receivedReactionEmoji').getAttribute('aria-invalid')).toBe('true');
      await input(page, 'receivedReactionEmoji').fill(' FutureReaction ');
      await input(page, 'receivedReactionEmoji').press('Enter');
      await expect.poll(() => values(page)).toEqual(['FutureReaction', 'FutureReaction']);
      await page.locator('[data-reaction-same]').waitFor();
      await page.locator('[data-action="reset-reaction-emojis"]').click();
      await expect.poll(() => values(page)).toEqual(['', '']);
      expect(await input(page, 'receivedReactionEmoji').getAttribute('placeholder')).toBe('GoGoGo');
      expect(await input(page, 'doneReactionEmoji').getAttribute('placeholder')).toBe('DONE');
      expect(await page.evaluate(() => (window as any).writes)).toEqual([
        { receivedReactionEmoji: 'FutureReaction' },
        { receivedReactionEmoji: null, doneReactionEmoji: null },
      ]);
      await save(page, 'receivedReactionEmoji', 'Get');
      await expect.poll(() => input(page, 'receivedReactionEmoji').inputValue()).toBe('Get');
      await expect.poll(() => page.locator('[aria-busy="true"]').count()).toBe(0);
      await save(page, 'receivedReactionEmoji', '');
      await expect.poll(() => page.evaluate(() => (window as any).persisted.receivedReactionEmoji)).toBeNull();
    } finally { await page.close(); }
  });

  it('blocks concurrent edits, keeps values when silent, and hides controls for other transports', async () => {
    const page = await open();
    try {
      await page.evaluate(() => { (window as any).defer = true; });
      await save(page, 'receivedReactionEmoji', 'OK');
      await expect.poll(() => page.locator('[aria-busy="true"]').count()).toBe(1);
      expect(await input(page, 'doneReactionEmoji').isDisabled()).toBe(true);
      expect(await page.locator('[data-action="reset-reaction-emojis"]').isDisabled()).toBe(true);
      await page.evaluate(() => { (window as any).defer = false; (window as any).release(); });
      await expect.poll(() => page.locator('[aria-busy="true"]').count()).toBe(0);
      const silentToggle = page.locator('label.toggle-row').filter({ has: page.locator('[data-action="toggle-silent-reactions"]') });
      await silentToggle.locator('.switch').click();
      await expect.poll(() => input(page, 'receivedReactionEmoji').isDisabled()).toBe(true);
      expect(await values(page)).toEqual(['OK', 'THUMBSUP']);
      await expect.poll(() => page.locator('[aria-busy="true"]').count()).toBe(0);
      await silentToggle.locator('.switch').click();
      await expect.poll(() => input(page, 'receivedReactionEmoji').isDisabled()).toBe(false);
      expect(await values(page)).toEqual(['OK', 'THUMBSUP']);
      for (const patch of [{ provider: 'wecom' }, { provider: 'dingtalk' }, { provider: 'lark', apiOnly: true }]) {
        await page.evaluate(value => (window as any).render(value), patch);
        await expect.poll(() => page.locator('[data-reaction-field]').count()).toBe(0);
      }
    } finally { await page.close(); }
  });

  it('clears both drafts after restoring defaults, including the field already using its default', async () => {
    const page = await open();
    try {
      await page.evaluate(() => (window as any).render({ receivedReactionEmoji: null }));
      await expect.poll(() => values(page)).toEqual(['', 'THUMBSUP']);
      await input(page, 'receivedReactionEmoji').fill('HEART');
      await input(page, 'doneReactionEmoji').fill('THANKS');
      const reset = page.locator('[data-action="reset-reaction-emojis"]');

      await page.evaluate(() => { (window as any).fail = true; });
      await reset.click();
      await expect.poll(() => page.locator('[data-reaction-emoji-status]').textContent()).toContain('fixture unavailable');
      expect(await values(page)).toEqual(['HEART', 'THANKS']);

      await page.evaluate(() => { (window as any).fail = false; });
      await reset.click();
      await expect.poll(() => values(page)).toEqual(['', '']);
      expect(await page.evaluate(() => (window as any).persisted)).toMatchObject({
        receivedReactionEmoji: null, doneReactionEmoji: null,
      });
    } finally { await page.close(); }
  });

  it('opens the official reference in a new tab and presents text inputs without emoji previews', async () => {
    const page = await open();
    const url = 'https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=zh-CN';
    try {
      expect(await page.locator('[data-card-off-options] [role="combobox"], [data-reaction-preview]').count()).toBe(0);
      await page.context().route(url, route => route.fulfill({ contentType: 'text/html', body: '<html><title>Reference</title></html>' }));
      const link = page.locator('[data-reaction-emoji-docs]');
      expect(await link.getAttribute('href')).toBe(url);
      const [reference] = await Promise.all([page.waitForEvent('popup'), link.click()]);
      await reference.waitForLoadState('domcontentloaded');
      expect(reference.url()).toBe(url);
      await reference.close();
      expect(await values(page)).toEqual(['Get', 'THUMBSUP']);
    } finally { await page.close(); }
  });

  it('fits a narrow viewport and renders the Chinese and English settings', async () => {
    const page = await open();
    try {
      const screenshotDir = process.env.BOTMUX_REACTION_SCREENSHOT_DIR;
      if (screenshotDir) {
        mkdirSync(screenshotDir, { recursive: true });
        await page.locator('[data-card-off-options]').screenshot({ path: join(screenshotDir, 'settings-zh.png') });
      }
      await page.setViewportSize({ width: 375, height: 850 });
      expect(await page.locator('[data-card-off-options]').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      if (screenshotDir) await page.locator('[data-card-off-options]').screenshot({ path: join(screenshotDir, 'settings-mobile.png') });
      await page.evaluate(() => (window as any).locale('en'));
      await page.locator('[data-reaction-field="receivedReactionEmoji"]').getByText('Received EmojiType', { exact: true }).waitFor();
      expect(await values(page)).toEqual(['Get', 'THUMBSUP']);
      await page.setViewportSize({ width: 1080, height: 900 });
      if (screenshotDir) await page.locator('[data-card-off-options]').screenshot({ path: join(screenshotDir, 'settings-en.png') });
    } finally { await page.close(); }
  });
});
