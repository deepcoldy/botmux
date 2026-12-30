import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { zh } from '../src/dashboard/web/i18n-zh.js';

// 非文本断言：真实的成员权限组件 + 真实 dashboard CSS 放进群管理抽屉（#g-drawer）交给 Chromium，
// 验证窄屏排布和鼠标勾选。抽屉样式把 .checkbox-row 里的原生复选框隐藏且 pointer-events:none，
// 只有 <label> 行能把对胶囊的点击转给复选框，这一点只能在真实浏览器里看到。
const GRANTED_MEMBER = 'ou_demo_both_5a70ccdf23c3d74981879';
const MEMBERS = [
  { openId: 'ou_person_a', name: 'Person A', memberType: 'unknown' },
  { openId: 'ou_person_b', name: 'Person B', memberType: 'unknown' },
  { openId: 'ou_viewpoint_bot', name: 'Viewpoint Bot', memberType: 'bot', self: true },
  { openId: 'ou_peer_bot', name: 'Peer Bot', memberType: 'bot' },
  { openId: GRANTED_MEMBER, name: '演示成员丙', memberType: 'unknown' },
];

describe('member access rows in the group drawer', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let css: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { MemberAccessSection } from './src/dashboard/web/member-access-section.tsx';
          import { createDashboardTranslator, ensureDashboardLocale } from './src/dashboard/web/i18n.ts';

          const members = ${JSON.stringify(MEMBERS)};
          const granted = ${JSON.stringify(GRANTED_MEMBER)};
          window.__calls = [];
          const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
          window.fetch = async (input, init = {}) => {
            const path = new URL(String(input), location.href).pathname;
            const body = init.body ? JSON.parse(String(init.body)) : null;
            window.__calls.push({ path, method: init.method ?? 'GET', body });
            if (path.endsWith('/members-display')) {
              const failure = window.__rosterFailure;
              if (failure) {
                window.__rosterFailure = undefined;
                if (failure === 'unavailable') return json({ ok: false, error: 'fixture_timeout' }, 502);
                return json({});
              }
              return json({ members: window.__emptyRoster ? [] : members });
            }
            if (path.endsWith('/blocked-users')) {
              const entries = body?.entries ?? [];
              return json({ ok: true, raw: entries, resolved: entries });
            }
            if (path.endsWith('/grants/chat')) {
              return json({ ok: true, subjects: body.subjectOpenIds.map(id => ({
                subjectOpenId: id, chatGrantActive: id === granted, changed: false, grantsTalk: id === granted, grantsOperate: false,
              })) });
            }
            if (path.endsWith('/grants/global')) {
              return json({ ok: true, items: [{ openId: granted }] });
            }
            return json({ ok: false, error: 'not_found' }, 404);
          };
          const chat = { chatId: 'oc_drawer', memberBots: [{ larkAppId: 'cli_viewpoint', botName: 'Viewpoint Bot', inChat: true }] };
          const locale = document.documentElement.lang;
          ensureDashboardLocale(locale).then(() => {
            const tr = createDashboardTranslator(locale);
            createRoot(document.getElementById('root')).render(<MemberAccessSection chat={chat} members={chat.memberBots} tr={tr} />);
          });
        `,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      logLevel: 'silent',
    });
    script = result.outputFiles[0].text;
    css = readFileSync('src/dashboard/web/style.css', 'utf8') + readFileSync('src/dashboard/web/design-tokens.css', 'utf8');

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
  });

  type DrawerOptions = { failure?: string; empty?: boolean; locale?: 'zh' | 'en' };
  async function openDrawer({ failure, empty = false, locale = 'zh' }: DrawerOptions = {}): Promise<Page> {
    page = await browser.newPage({ viewport: { width: 900, height: 900 }, reducedMotion: 'reduce' });
    const html = `<!doctype html><html lang="${locale}" data-theme="light"><head><style>${css}</style></head>`
      + '<body><dialog id="g-drawer" class="groups-manage-drawer" open><article class="g-manage-dialog">'
      + '<div class="g-manage-body"><section role="tabpanel" id="root"></section></div>'
      + '</article></dialog></body></html>';
    await page.route('http://drawer.test/**', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://drawer.test/');
    await page.evaluate(([failure, empty]) => {
      (window as any).__rosterFailure = failure;
      (window as any).__emptyRoster = empty;
    }, [failure, empty]);
    await page.addScriptTag({ content: script });
    if (failure || empty) return page;
    await page.locator('[data-member-row="ou_person_a"]').waitFor();
    return page;
  }

  const row = (openId: string) => page.locator(`[data-member-row="${openId}"]`);
  const box = (openId: string) => row(openId).locator('input[type=checkbox]');

  it.each(['unavailable', 'malformed'])('recovers from a %s roster without writing a grant', async failure => {
    await openDrawer({ failure });
    const retry = page.getByRole('button', { name: zh['grantAdmin.retryLoad'] });
    await retry.waitFor({ timeout: 2000 });
    expect(await page.locator('[data-action="whole-grant"]').count()).toBe(0);
    await retry.click();
    await row('ou_person_a').waitFor();
    expect(await retry.count()).toBe(0);
    const calls = await page.evaluate(() => (window as any).__calls);
    expect(calls.filter((call: any) => call.path.endsWith('/members-display'))).toHaveLength(2);
    expect(calls.filter((call: any) => call.method !== 'GET').every((call: any) => call.body?.operation === 'readback')).toBe(true);
  });

  it('renders an authoritative empty roster without offering a retry', async () => {
    await openDrawer({ empty: true });
    await page.locator('[data-member-group="users"]').waitFor();
    expect(await page.getByRole('button', { name: zh['grantAdmin.retryLoad'] }).count()).toBe(0);
  });

  it.each(['zh', 'en'] as const)('keeps both grant badges and actions readable in %s without horizontal scrolling', async locale => {
    await openDrawer({ locale });
    const member = row(GRANTED_MEMBER);
    await member.locator('[data-action="row-revoke-global"]').waitFor();
    for (const width of [390, 820]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await member.evaluate(el => {
        const panel = el.closest('.g-manage-body')!;
        const bounds = panel.getBoundingClientRect();
        const badges = el.querySelectorAll('.hint-ok');
        const buttons = el.querySelectorAll('button');
        const parts = [...badges, ...buttons];
        const rects = parts.map(part => part.getBoundingClientRect());
        // 元素自身可能完全在行内，文字却被裁切或挤成多行。按文字片段的纵向位置判断换行。
        const unreadable = parts.filter((part, i) => {
          const range = document.createRange();
          range.selectNodeContents(part);
          const text = [...range.getClientRects()];
          const box = rects[i];
          return !text.length || box.left < bounds.left || box.right > bounds.right
            || text.some(r => r.left < box.left - 1 || r.right > box.right + 1
              || Math.abs(r.top - text[0].top) > text[0].height / 2);
        });
        return {
          badges: badges.length,
          buttons: buttons.length,
          unreadable: unreadable.map(part => part.textContent),
          overflow: panel.scrollWidth > panel.clientWidth + 1,
          overlap: rects.some((a, i) => rects.slice(i + 1).some(b =>
            a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)),
        };
      });
      expect(layout, `${width}px`).toEqual({ badges: 2, buttons: 2, unreadable: [], overflow: false, overlap: false });
    }
  });

  it('clicking a member pill selects it and enables the grant button; clicking again unselects', async () => {
    await openDrawer();
    const grant = page.locator('[data-action="grant-selected"]');
    await expect(grant.isDisabled()).resolves.toBe(true);

    await row('ou_person_a').locator('strong').click();
    await expect(box('ou_person_a').isChecked()).resolves.toBe(true);
    await expect(grant.isEnabled()).resolves.toBe(true);

    await row('ou_peer_bot').click({ position: { x: 6, y: 10 } });
    await expect(box('ou_peer_bot').isChecked()).resolves.toBe(true);

    await row('ou_person_a').locator('strong').click();
    await expect(box('ou_person_a').isChecked()).resolves.toBe(false);
  });

  it('the block button inside a pill blocks without toggling the selection', async () => {
    await openDrawer();
    await row('ou_person_b').locator('[data-action="row-block"]').click();
    await row('ou_person_b').locator('[data-action="row-unblock"]').waitFor();

    await expect(box('ou_person_b').isChecked()).resolves.toBe(false);
    const puts = await page.evaluate(() => (window as any).__calls.filter((c: any) => c.method === 'PUT'));
    expect(puts.map((c: any) => c.body)).toEqual([{ entries: ['ou_person_b'] }]);
  });

  it('the viewpoint bot\'s own pill cannot be selected', async () => {
    await openDrawer();
    // force：Playwright 会把对 <label> 的点击重定向到已禁用的复选框并拒绝执行；真实鼠标点击没有这层检查。
    await row('ou_viewpoint_bot').locator('strong').click({ force: true });
    await expect(box('ou_viewpoint_bot').isChecked()).resolves.toBe(false);
    await expect(page.locator('[data-action="grant-selected"]').isDisabled()).resolves.toBe(true);
  });
});
