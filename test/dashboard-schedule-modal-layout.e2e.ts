import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const LONG_CHAT_NAME = `群聊${'超长不可换行名称'.repeat(48)}`;

// 非文本断言：把真实 dashboard CSS 交给 Chromium 渲染，再断言点击与布局结果。
describe('schedule form modal interaction and sizing', () => {
  let browser: Browser;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { createDashboardTranslator } from './src/dashboard/web/i18n.ts';
          import { ScheduleFormModal } from './src/dashboard/web/schedules-page.tsx';

          const longChatName = ${JSON.stringify(LONG_CHAT_NAME)};
          window.fetch = async input => {
            const url = String(input);
            if (url.startsWith('/api/schedules/calendars')) {
              return new Response(JSON.stringify({ calendars: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (url.startsWith('/api/groups')) {
              return new Response(JSON.stringify({
                bots: [{ larkAppId: 'cli_modal', botName: 'Modal bot' }],
                chats: [{
                  chatId: 'oc_modal_long',
                  name: longChatName,
                  memberBots: [{ larkAppId: 'cli_modal', inChat: true }],
                }, ...Array.from({ length: 6 }, (_, index) => ({
                  chatId: 'oc_modal_' + (index + 1),
                  name: '群聊 ' + (index + 1),
                  memberBots: [{ larkAppId: 'cli_modal', inChat: true }],
                }))],
              }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            throw new Error('Unexpected fetch: ' + url);
          };

          function Fixture() {
            const [open, setOpen] = useState(true);
            window.closeCount = window.closeCount ?? 0;
            window.reopenScheduleModal = () => setOpen(true);
            return <ScheduleFormModal
              open={open}
              editing={{
                id: 'schedule-modal-layout',
                name: 'Modal layout test',
                schedule: '0 9 * * *',
                prompt: 'Regression fixture',
                larkAppId: 'cli_modal',
                chatIds: ['oc_modal_long'],
                chatDisplayName: longChatName,
                ...(window.scheduleEditingOverrides ?? {}),
              }}
              error={null}
              bots={[{ larkAppId: 'cli_modal', botName: 'Modal bot' }]}
              scheduleTimeZone="Asia/Shanghai"
              tr={createDashboardTranslator('zh')}
              onClose={() => {
                window.closeCount += 1;
                setOpen(false);
              }}
              onSubmit={data => { window.lastScheduleSubmit = data; }}
            />;
          }

          createRoot(document.getElementById('root')).render(<Fixture />);
        `,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;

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

  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 720, height: 800 } });
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    await page.locator('.schedule-form-dialog[open]').waitFor();
    await expect.poll(() => page.locator('.schedule-chat-picker-summary').textContent())
      .toBe(LONG_CHAT_NAME);
  });

  afterEach(async () => {
    await page?.close();
  });

  it('selects personal recipients before placement and submits without a group binding', async () => {
    await page.getByRole('radio', { name: '个人', exact: true }).check();
    expect(await page.locator('.schedule-chat-picker').count()).toBe(0);
    await page.getByLabel('接收用户', { exact: true }).fill('alice@example.com, bob@example.com');
    await page.getByRole('radio', { name: '每次新话题', exact: true }).check();
    await page.locator('button[type="submit"]').click();
    const submitted = await page.evaluate(() => (window as any).lastScheduleSubmit);
    expect(submitted.resultDelivery).toEqual({ users: ['alice@example.com', 'bob@example.com'], chats: [] });
    expect(submitted.chatIds).toEqual(['schedule-private']);
    expect(submitted.executionPosition).toBe('new-topic');
    expect(submitted.rootMessageId).toBe('');
    await page.getByRole('radio', { name: '个人', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: '/tmp/botmux-schedule-personal-delivery.png', fullPage: true });
  });

  it('requires personal recipients and discards them when switching back to groups', async () => {
    await page.getByRole('radio', { name: '个人', exact: true }).check();
    await page.locator('button[type="submit"]').click();
    expect(await page.evaluate(() => (window as any).lastScheduleSubmit)).toBeUndefined();
    expect(await page.locator('[role="alert"]').count()).toBeGreaterThan(0);
    await page.getByLabel('接收用户', { exact: true }).fill('ou_private');
    await page.getByRole('radio', { name: '本任务专属话题', exact: true }).check();
    await page.locator('button[type="submit"]').click();
    expect(await page.evaluate(() => (window as any).lastScheduleSubmit.executionPosition)).toBe('task');
    await page.getByRole('radio', { name: '群聊', exact: true }).check();
    await page.locator('button[type="submit"]').click();
    expect(await page.evaluate(() => (window as any).lastScheduleSubmit.resultDelivery)).toBeNull();
    expect(await page.evaluate(() => (window as any).lastScheduleSubmit.chatIds)).toEqual(['oc_modal_long']);
  });

  it('preserves independent execution and CLI result chats on an unrelated edit', async () => {
    const custom = await browser.newPage({ viewport: { width: 720, height: 800 } });
    try {
      await custom.setContent('<div id="root"></div>');
      await custom.evaluate(() => {
        (window as any).scheduleEditingOverrides = {
          resultDelivery: { users: [], chats: ['oc_modal_1', 'oc_modal_2'] },
        };
      });
      await custom.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
      await custom.addScriptTag({ content: script });
      await custom.locator('.schedule-form-dialog[open]').waitFor();
      expect(await custom.getByLabel('结果群聊', { exact: true }).inputValue()).toBe('oc_modal_1, oc_modal_2');
      expect(await custom.locator('.schedule-chat-picker-summary').textContent()).toBe(LONG_CHAT_NAME);
      await custom.locator('.schedule-prompt-textarea').fill('edited prompt');
      await custom.locator('button[type="submit"]').click();
      const submitted = await custom.evaluate(() => (window as any).lastScheduleSubmit);
      expect(submitted).toMatchObject({
        prompt: 'edited prompt', chatIds: ['oc_modal_long'],
        resultDelivery: { users: [], chats: ['oc_modal_1', 'oc_modal_2'] },
      });
    } finally {
      await custom.close();
    }
  });

  it('keeps edits open for an inner padding click but closes for an outside backdrop click', async () => {
    const dialog = page.locator('.schedule-form-dialog');
    const box = await dialog.boundingBox();
    if (!box) throw new Error('schedule dialog has no layout box');

    await page.mouse.click(box.x + 10, box.y + 10);
    expect(await page.evaluate(() => (window as any).closeCount)).toBe(0);
    expect(await dialog.getAttribute('open')).not.toBeNull();

    await page.mouse.click(Math.max(2, box.x - 12), box.y + box.height / 2);
    expect(await page.evaluate(() => (window as any).closeCount)).toBeGreaterThan(0);
    expect(await dialog.getAttribute('open')).toBeNull();
  });

  it('does not give a long selected chat name horizontal scrolling room', async () => {
    const metrics = await page.locator('.schedule-form-dialog').evaluate(dialog => ({
      clientWidth: dialog.clientWidth,
      scrollWidth: dialog.scrollWidth,
      triggerClientWidth: dialog.querySelector<HTMLElement>('.schedule-chat-picker-trigger')?.clientWidth,
      triggerScrollWidth: dialog.querySelector<HTMLElement>('.schedule-chat-picker-trigger')?.scrollWidth,
    }));

    expect(metrics.scrollWidth).toBe(metrics.clientWidth);
    expect(metrics.triggerScrollWidth).toBe(metrics.triggerClientWidth);
  });

  const chatRow = (index: number) => page.locator(`.schedule-chat-option[title$="· oc_modal_${index}"]`);
  const chatBox = (index: number) => chatRow(index).locator('input[type="checkbox"]');
  const trigger = () => page.locator('.schedule-chat-picker-trigger');

  it.each(['name', 'id', 'padding'])('clicking a chat %s toggles once and keeps the picker open', async target => {
    await trigger().click();
    const click = () => target === 'padding'
      ? chatRow(1).click({ position: { x: 3, y: 3 } })
      : chatRow(1).locator(target === 'name' ? 'strong' : 'code').click();

    await click();
    expect(await trigger().getAttribute('aria-expanded')).toBe('true');
    expect(await chatBox(1).isChecked()).toBe(true);
    await click();
    expect(await chatBox(1).isChecked()).toBe(false);
    expect(await trigger().getAttribute('aria-expanded')).toBe('true');
    await page.locator('.schedule-chat-search').fill('oc_modal_2');
    await chatRow(2).locator('strong').click();
    expect(await chatBox(2).isChecked()).toBe(true);
    if (target === 'name' && process.env.BOTMUX_SCHEDULE_CHAT_SCREENSHOT) {
      await page.locator('.schedule-chat-search').fill('');
      await chatRow(2).scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.BOTMUX_SCHEDULE_CHAT_SCREENSHOT, animations: 'disabled' });
    }
  });

  it('keeps native checkbox and keyboard selection, Escape and outside dismissal working', async () => {
    await trigger().click();
    await chatBox(1).click();
    expect(await chatBox(1).isChecked()).toBe(true);
    await chatBox(1).press('Space');
    expect(await chatBox(1).isChecked()).toBe(false);
    await chatBox(1).press('Escape');
    expect(await trigger().getAttribute('aria-expanded')).toBe('false');
    expect(await trigger().evaluate(element => element === document.activeElement)).toBe(true);
    expect(await page.locator('.schedule-form-dialog').getAttribute('open')).not.toBeNull();

    await trigger().click();
    await page.locator('input[name="name"]').focus();
    expect(await trigger().getAttribute('aria-expanded')).toBe('false');
    await trigger().click();
    await page.locator('input[name="name"]').click();
    expect(await trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('chat-name clicks respect the selection limit and allow replacing a selected chat', async () => {
    await trigger().click();
    // The saved long-name chat is already selected, so four additions reach the limit.
    for (let index = 1; index <= 4; index += 1) {
      await chatRow(index).locator('strong').click();
      expect(await chatBox(index).isChecked()).toBe(true);
    }
    expect(await chatBox(5).isDisabled()).toBe(true);
    await chatRow(5).locator('strong').click({ force: true });
    expect(await trigger().getAttribute('aria-expanded')).toBe('true');
    expect(await chatBox(5).isChecked()).toBe(false);
    await chatRow(1).locator('strong').click();
    expect(await chatBox(5).isEnabled()).toBe(true);
    await chatRow(5).locator('strong').click();
    expect(await chatBox(5).isChecked()).toBe(true);
    expect(await chatBox(1).isDisabled()).toBe(true);
  });

  it('tapping a chat name on a mobile viewport selects it without dismissing the picker', async () => {
    const touchPage = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await touchPage.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>');
      await touchPage.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
      await touchPage.addScriptTag({ content: script });
      await touchPage.locator('.schedule-chat-picker-trigger').tap();
      const row = touchPage.locator('.schedule-chat-option[title$="· oc_modal_1"]');
      await row.locator('strong').tap();
      expect(await touchPage.locator('.schedule-chat-picker-trigger').getAttribute('aria-expanded')).toBe('true');
      expect(await row.locator('input').isChecked()).toBe(true);
    } finally {
      await touchPage.close();
    }
  });
});
