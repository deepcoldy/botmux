import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
      import { CardBehaviorSection } from './src/dashboard/web/bot-defaults-page.tsx';
      const root = createRoot(document.getElementById('root'));
      window.writes = [];
      window.render = bot => root.render(<CardBehaviorSection bot={{larkAppId:'cli_demo', ...bot}}
        putCardPref={async patch => { window.writes.push(patch); return {ok:true, status:200, body:{ok:true}}; }} />);
      window.render({});
    ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });

  async function open(): Promise<Page> {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1080, height: 820 } });
    await page.route('http://cards.test/', route => route.fulfill({ contentType: 'text/html',
      body: '<html lang="en"><main id="root" class="bot-defaults-page"></main></html>' }));
    await page.goto('http://cards.test/');
    // 非文本断言：style.css 仅作为真实样式表注入 Chromium 夹具，本测试不断言其源码文本；窄屏不溢出、元素显隐与计数均由 Playwright 行为断言。
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    return page;
  }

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
