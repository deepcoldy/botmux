import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const LONG_DUP_NAME = '核心基础设施与生产发布跨区域值班与变更审核协同群';
const LONG_UNIQUE_NAME = 'Platform_Observability_And_Automated_Release_Alerts_Unique_Group';
const DUP_A = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa111111';
const DUP_B = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa222222';
const UNIQUE_C = 'oc_bbbbbbbbbbbbbbbbbbbbbbbbbb333333';
const MID_A = 'oc_aaaaaaaaaaaaaaaaaaaaaaaa0abcdef';
const MID_B = 'oc_aaaaaaaaaaaaaaaaaaaaaaaa1abcdef';
const ABSENT_A = 'oc_cccccccccccccccccccccccccc999999';
const ROSTER_COLLIDER = 'oc_dddddddddddddddddddddddddd888888';

type TokenVisibility = {
  fullWidth: number;
  visibleWidth: number;
  visibleHeight: number;
};

// 非文本断言：把真实 dashboard CSS 交给 Chromium 渲染，断言定时任务多目标触发器与任务卡摘要中每个同名目标（含长唯一名+长同名混排）消歧标识的几何可见性。
describe('schedule multi-target duplicate-name disambiguation geometry', () => {
  let browser: Browser;
  let page: Page | undefined;
  let script: string;
  let tokensCss: string;
  let styleCss: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { createDashboardTranslator, registerDashboardDictionary } from './src/dashboard/web/i18n.ts';
          import { zh } from './src/dashboard/web/i18n-zh.ts';
          import { en } from './src/dashboard/web/i18n-en.ts';
          import { ScheduleFormModal, renderSchedulesPage } from './src/dashboard/web/schedules-page.tsx';
          import { loadNameMaps, ui } from './src/dashboard/web/ui.ts';
          import { store } from './src/dashboard/web/store.ts';

          registerDashboardDictionary('zh', zh);
          registerDashboardDictionary('en', en);

          const LONG_DUP_NAME = ${JSON.stringify(LONG_DUP_NAME)};
          const LONG_UNIQUE_NAME = ${JSON.stringify(LONG_UNIQUE_NAME)};
          const DUP_A = ${JSON.stringify(DUP_A)};
          const DUP_B = ${JSON.stringify(DUP_B)};
          const UNIQUE_C = ${JSON.stringify(UNIQUE_C)};
          const MID_A = ${JSON.stringify(MID_A)};
          const MID_B = ${JSON.stringify(MID_B)};
          const ABSENT_A = ${JSON.stringify(ABSENT_A)};
          const ROSTER_COLLIDER = ${JSON.stringify(ROSTER_COLLIDER)};

          const CHATS = [
            { chatId: DUP_A, name: LONG_DUP_NAME, memberBots: [{ larkAppId: 'cli_bot', botName: 'Release Bot', inChat: true }] },
            { chatId: DUP_B, name: LONG_DUP_NAME, memberBots: [{ larkAppId: 'cli_bot', botName: 'Release Bot', inChat: true }] },
            { chatId: UNIQUE_C, name: LONG_UNIQUE_NAME, memberBots: [{ larkAppId: 'cli_bot', botName: 'Release Bot', inChat: true }] },
            { chatId: MID_A, name: LONG_DUP_NAME + '中段碰撞', memberBots: [{ larkAppId: 'cli_bot', botName: 'Release Bot', inChat: true }] },
            { chatId: MID_B, name: LONG_DUP_NAME + '中段碰撞', memberBots: [{ larkAppId: 'cli_bot', botName: 'Release Bot', inChat: true }] },
            { chatId: ROSTER_COLLIDER, name: '发布群', memberBots: [{ larkAppId: 'cli_bot', botName: 'Release Bot', inChat: true }] },
          ];

          const SCHEDULES = [
            {
              id: 'card-mix',
              name: 'Long unique plus long duplicate',
              schedule: '0 9 * * *',
              parsed: { kind: 'cron', display: '0 9 * * *' },
              prompt: 'Check status',
              enabled: true,
              larkAppId: 'cli_bot',
              botName: 'Release Bot',
              chatId: UNIQUE_C,
              chatIds: [UNIQUE_C, DUP_A],
            },
            {
              id: 'card-2',
              name: 'Dual long duplicate targets',
              schedule: '0 9 * * *',
              parsed: { kind: 'cron', display: '0 9 * * *' },
              prompt: 'Check status',
              enabled: true,
              larkAppId: 'cli_bot',
              botName: 'Release Bot',
              chatId: DUP_A,
              chatIds: [DUP_A, DUP_B],
            },
            {
              id: 'card-3',
              name: 'Three targets with two long duplicates',
              schedule: '0 9 * * *',
              parsed: { kind: 'cron', display: '0 9 * * *' },
              prompt: 'Check status',
              enabled: true,
              larkAppId: 'cli_bot',
              botName: 'Release Bot',
              chatId: DUP_A,
              chatIds: [DUP_A, DUP_B, UNIQUE_C],
            },
            {
              id: 'card-mid',
              name: 'Suffix-collision long duplicates',
              schedule: '0 9 * * *',
              parsed: { kind: 'cron', display: '0 9 * * *' },
              prompt: 'Check status',
              enabled: true,
              larkAppId: 'cli_bot',
              botName: 'Release Bot',
              chatId: MID_A,
              chatIds: [MID_A, MID_B],
            },
            {
              id: 'card-absent-source',
              name: 'Row carrying name for roster-absent chat',
              schedule: '0 10 * * *',
              parsed: { kind: 'cron', display: '0 10 * * *' },
              prompt: 'Source row',
              enabled: true,
              larkAppId: 'cli_bot',
              botName: 'Release Bot',
              chatId: ABSENT_A,
              chatIds: [ABSENT_A],
              chatDisplayName: '发布群',
            },
            {
              id: 'card-absent-secondary',
              name: 'Multi-target with roster-absent secondary chat',
              schedule: '0 11 * * *',
              parsed: { kind: 'cron', display: '0 11 * * *' },
              prompt: 'Secondary target row',
              enabled: true,
              larkAppId: 'cli_bot',
              botName: 'Release Bot',
              chatId: UNIQUE_C,
              chatIds: [UNIQUE_C, ABSENT_A],
              chatDisplayName: LONG_UNIQUE_NAME,
            },
          ];

          window.fetch = async (input) => {
            const url = String(input);
            if (url.startsWith('/api/schedules/calendars')) {
              return new Response(JSON.stringify({ calendars: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (url.includes('/logs')) {
              return new Response(JSON.stringify({ logs: [], total: 0 }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (url.startsWith('/api/groups')) {
              return new Response(JSON.stringify({
                bots: [{ larkAppId: 'cli_bot', botName: 'Release Bot' }],
                chats: CHATS,
              }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (url.startsWith('/api/bots')) {
              return new Response(JSON.stringify({
                bots: [{ larkAppId: 'cli_bot', botName: 'Release Bot' }],
              }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          };

          const mode = window.__MODE__ || 'modal-mix';
          const locale = window.__LOCALE__ || 'zh';
          ui.setLocale(locale);
          const tr = createDashboardTranslator(locale);

          async function mount() {
            await loadNameMaps({ force: true });
            if (mode.startsWith('modal-')) {
              const chatIds = mode === 'modal-mix'
                ? [UNIQUE_C, DUP_A]
                : mode === 'modal-2'
                  ? [DUP_A, DUP_B]
                  : mode === 'modal-3'
                    ? [DUP_A, DUP_B, UNIQUE_C]
                    : [MID_A, MID_B];
              createRoot(document.getElementById('root')).render(
                <ScheduleFormModal
                  open={true}
                  editing={{
                    id: 'sched_multi',
                    name: '多群发布巡检',
                    schedule: '0 9 * * *',
                    prompt: '巡检报告',
                    larkAppId: 'cli_bot',
                    chatIds,
                  }}
                  error={null}
                  bots={[{ larkAppId: 'cli_bot', botName: 'Release Bot' }]}
                  scheduleTimeZone="Asia/Shanghai"
                  tr={tr}
                  onClose={() => {}}
                  onSubmit={(data) => { window.__SUBMITTED__ = data; }}
                />,
              );
              return;
            }
            store.replaceSchedulesSnapshot(SCHEDULES, 'Asia/Shanghai');
            renderSchedulesPage(document.getElementById('root'));
          }
          void mount();
        `,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    tokensCss = readFileSync('src/dashboard/web/design-tokens.css', 'utf8');
    styleCss = readFileSync('src/dashboard/web/style.css', 'utf8');

    const systemChromium = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ].find(existsSync);
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || systemChromium,
      args: ['--no-sandbox'],
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  async function mountFixture(options: {
    mode: 'modal-mix' | 'modal-2' | 'modal-3' | 'modal-mid' | 'cards';
    viewport: { width: number; height: number };
    locale?: 'zh' | 'en';
  }): Promise<Page> {
    page = await browser.newPage({ viewport: options.viewport });
    await page.route('http://localhost/fixture', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><div class="page" id="root"></div></body></html>',
    }));
    await page.goto('http://localhost/fixture');
    await page.evaluate(({ mode, locale }) => {
      (window as any).__MODE__ = mode;
      (window as any).__LOCALE__ = locale;
    }, { mode: options.mode, locale: options.locale ?? 'zh' });
    await page.addStyleTag({ content: tokensCss });
    await page.addStyleTag({ content: styleCss });
    await page.addScriptTag({ content: script });
    return page;
  }

  async function measureVisibleTokens(
    targetPage: Page,
    containerSelector: string,
    tokens: readonly string[],
  ): Promise<Record<string, TokenVisibility | null>> {
    await targetPage.locator(containerSelector).scrollIntoViewIfNeeded();
    return targetPage.evaluate(({ sel, toks }) => {
      const container = document.querySelector(sel);
      if (!container) return {};
      const clipRect = container.getBoundingClientRect();
      let effLeft = Math.max(0, clipRect.left);
      let effRight = Math.min(window.innerWidth, clipRect.right);
      let effTop = Math.max(0, clipRect.top);
      let effBottom = Math.min(window.innerHeight, clipRect.bottom);
      for (let anc = container.parentElement; anc && anc !== document.body; anc = anc.parentElement) {
        const style = getComputedStyle(anc);
        if (style.overflowX === 'hidden' || style.overflowX === 'clip') {
          const r = anc.getBoundingClientRect();
          effLeft = Math.max(effLeft, r.left);
          effRight = Math.min(effRight, r.right);
        }
        if (style.overflowY === 'hidden' || style.overflowY === 'clip') {
          const r = anc.getBoundingClientRect();
          effTop = Math.max(effTop, r.top);
          effBottom = Math.min(effBottom, r.bottom);
        }
      }

      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      const textNodes: Text[] = [];
      let current: Node | null;
      while ((current = walker.nextNode())) textNodes.push(current as Text);

      const out: Record<string, TokenVisibility | null> = {};
      for (const token of toks) {
        let hit: TokenVisibility | null = null;
        for (const tn of textNodes) {
          const idx = tn.textContent?.indexOf(token) ?? -1;
          if (idx === -1) continue;
          const range = document.createRange();
          range.setStart(tn, idx);
          range.setEnd(tn, idx + token.length);
          const rect = range.getBoundingClientRect();
          hit = {
            fullWidth: rect.width,
            visibleWidth: Math.max(0, Math.min(rect.right, effRight) - Math.max(rect.left, effLeft)),
            visibleHeight: Math.max(0, Math.min(rect.bottom, effBottom) - Math.max(rect.top, effTop)),
          };
          break;
        }
        out[token] = hit;
      }
      return out;
    }, { sel: containerSelector, toks: tokens });
  }

  function expectFullyVisible(measurements: Record<string, TokenVisibility | null>, tokens: readonly string[]): void {
    for (const token of tokens) {
      const m = measurements[token];
      expect(m, `token "${token}" should exist in rendered DOM`).not.toBeNull();
      expect(m!.fullWidth, `token "${token}" should have non-zero width`).toBeGreaterThan(4);
      expect(m!.visibleWidth, `token "${token}" should not be horizontally clipped`).toBeGreaterThanOrEqual(m!.fullWidth - 0.5);
      expect(m!.visibleHeight, `token "${token}" should not be vertically clipped`).toBeGreaterThan(8);
    }
  }

  it.each([
    { name: '240px trigger', viewport: { width: 760, height: 820 }, triggerWidth: 240 },
    { name: 'narrow 390px viewport', viewport: { width: 390, height: 820 }, triggerWidth: null },
  ])('keeps disambiguator visible in ScheduleFormModal mixed long-unique + long-duplicate list on $name and submits raw chatIds', async ({ viewport, triggerWidth }) => {
    const p = await mountFixture({ mode: 'modal-mix', viewport });
    await p.locator('.schedule-form-dialog[open]').waitFor();
    await expect.poll(() => p.locator('.schedule-chat-picker-summary').textContent())
      .toContain('111111');
    if (triggerWidth !== null) {
      await p.evaluate(w => {
        const trigger = document.querySelector<HTMLElement>('.schedule-chat-picker-trigger')!;
        trigger.style.width = `${w}px`;
        trigger.style.maxWidth = `${w}px`;
      }, triggerWidth);
    }

    expectFullyVisible(
      await measureVisibleTokens(p, '.schedule-chat-picker-summary', ['、', '111111']),
      ['、', '111111'],
    );
    const firstItemOverflow = await p.locator('.schedule-chat-picker-summary .group-label-item').first().evaluate(
      el => el.scrollWidth - el.clientWidth,
    );
    expect(firstItemOverflow).toBeLessThanOrEqual(0);
    const sepAriaHidden = await p.locator('.schedule-chat-picker-summary .group-label-sep').first().getAttribute('aria-hidden');
    expect(sepAriaHidden).toBeNull();

    const overflow = await p.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('.schedule-form-dialog')!;
      const trigger = document.querySelector<HTMLElement>('.schedule-chat-picker-trigger')!;
      return {
        dialog: dialog.scrollWidth - dialog.clientWidth,
        trigger: trigger.scrollWidth - trigger.clientWidth,
      };
    });
    expect(overflow).toEqual({ dialog: 0, trigger: 0 });

    await p.locator('button[type="submit"]').click();
    const submitted = await p.evaluate(() => (window as any).__SUBMITTED__);
    expect(submitted?.chatIds).toEqual([UNIQUE_C, DUP_A]);
  });

  it.each([
    { name: '240px trigger', viewport: { width: 760, height: 820 }, triggerWidth: 240 },
    { name: 'desktop 760px', viewport: { width: 760, height: 820 }, triggerWidth: null },
    { name: 'narrow 390px', viewport: { width: 390, height: 820 }, triggerWidth: null },
  ])('keeps every long duplicate-name target ID geometrically visible in ScheduleFormModal trigger on $name and submits raw chatIds', async ({ viewport, triggerWidth }) => {
    const p = await mountFixture({ mode: 'modal-2', viewport });
    await p.locator('.schedule-form-dialog[open]').waitFor();
    await expect.poll(() => p.locator('.schedule-chat-picker-summary').textContent())
      .toContain('222222');
    if (triggerWidth !== null) {
      await p.evaluate(w => {
        const trigger = document.querySelector<HTMLElement>('.schedule-chat-picker-trigger')!;
        trigger.style.width = `${w}px`;
        trigger.style.maxWidth = `${w}px`;
      }, triggerWidth);
    }

    expectFullyVisible(
      await measureVisibleTokens(p, '.schedule-chat-picker-summary', ['111111', '222222']),
      ['111111', '222222'],
    );

    const overflow = await p.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('.schedule-form-dialog')!;
      const trigger = document.querySelector<HTMLElement>('.schedule-chat-picker-trigger')!;
      return {
        dialog: dialog.scrollWidth - dialog.clientWidth,
        trigger: trigger.scrollWidth - trigger.clientWidth,
      };
    });
    expect(overflow).toEqual({ dialog: 0, trigger: 0 });

    await p.locator('button[type="submit"]').click();
    const submitted = await p.evaluate(() => (window as any).__SUBMITTED__);
    expect(submitted?.chatIds).toEqual([DUP_A, DUP_B]);
  });

  it('keeps distinguishing tokens geometrically visible in ScheduleFormModal for 3 targets and suffix-collision pairs at 390px', async () => {
    const p3 = await mountFixture({ mode: 'modal-3', viewport: { width: 390, height: 820 } });
    await p3.locator('.schedule-form-dialog[open]').waitFor();
    await expect.poll(() => p3.locator('.schedule-chat-picker-summary').textContent())
      .toContain('222222');
    expectFullyVisible(
      await measureVisibleTokens(p3, '.schedule-chat-picker-summary', ['111111', '222222']),
      ['111111', '222222'],
    );
    await p3.close();
    page = undefined;

    const pMid = await mountFixture({ mode: 'modal-mid', viewport: { width: 390, height: 820 } });
    await pMid.locator('.schedule-form-dialog[open]').waitFor();
    await expect.poll(() => pMid.locator('.schedule-chat-picker-summary').textContent())
      .toContain('1abcdef');
    expectFullyVisible(
      await measureVisibleTokens(pMid, '.schedule-chat-picker-summary', ['0abcdef', '1abcdef']),
      ['0abcdef', '1abcdef'],
    );
  });

  it.each([
    { name: 'desktop 1280px zh', viewport: { width: 1280, height: 900 }, locale: 'zh' as const, tail: '等 3 个群', expectedSep: '、' },
    { name: 'narrow 390px zh', viewport: { width: 390, height: 900 }, locale: 'zh' as const, tail: '等 3 个群', expectedSep: '、' },
    { name: 'narrow 390px en', viewport: { width: 390, height: 900 }, locale: 'en' as const, tail: '+1 more', expectedSep: ', ' },
  ])('keeps every displayed target ID visible inside real ScheduleRowCard chips on $name with locale separator and secondary target fallback', async ({ viewport, locale, tail, expectedSep }) => {
    const p = await mountFixture({ mode: 'cards', viewport, locale });
    await p.locator('[data-id="card-mix"] .schedule-chat-chip').waitFor();
    await expect.poll(() => p.locator('[data-id="card-2"] .schedule-chat-chip').textContent())
      .toContain('222222');

    expectFullyVisible(
      await measureVisibleTokens(p, '[data-id="card-mix"] .schedule-chat-chip', ['111111']),
      ['111111'],
    );
    expectFullyVisible(
      await measureVisibleTokens(p, '[data-id="card-2"] .schedule-chat-chip', ['111111', '222222']),
      ['111111', '222222'],
    );
    expectFullyVisible(
      await measureVisibleTokens(p, '[data-id="card-3"] .schedule-chat-chip', ['111111', '222222', tail]),
      ['111111', '222222', tail],
    );
    expectFullyVisible(
      await measureVisibleTokens(p, '[data-id="card-mid"] .schedule-chat-chip', ['0abcdef', '1abcdef']),
      ['0abcdef', '1abcdef'],
    );

    const card2Sep = await p.locator('[data-id="card-2"] .group-label-sep').first().textContent();
    expect(card2Sep).toBe(expectedSep);
    if (locale === 'en') {
      const card2Text = await p.locator('[data-id="card-2"] .schedule-chat-chip').textContent();
      expect(card2Text).not.toContain('、');
    }

    // Real SchedulesPage P2-2 check: secondary target ABSENT_A is absent from
    // /api/groups, recovers '发布群' from card-absent-source, collides with
    // ROSTER_COLLIDER ('发布群'), and keeps its disambiguator visible.
    const absentChipText = await p.locator('[data-id="card-absent-secondary"] .schedule-chat-chip').textContent();
    expect(absentChipText).toContain('发布群 (oc_…999999)');
    expect(absentChipText).not.toContain(ABSENT_A);
    expectFullyVisible(
      await measureVisibleTokens(p, '[data-id="card-absent-secondary"] .schedule-chat-chip', ['999999']),
      ['999999'],
    );

    const pageOverflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(pageOverflow).toBe(0);
  });
});
