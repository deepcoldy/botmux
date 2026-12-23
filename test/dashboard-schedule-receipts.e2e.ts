import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const origin = 'http://schedule-receipts.test';
type Mutation = { method: string; path: string; body: unknown };

describe('Dashboard schedule mutation receipts', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let reply: 'html' | 'empty' | 'confirmed' | 'transport' | 'rejected';
  let pendingSave: Promise<void> | undefined;
  const mutations: Mutation[] = [];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { renderSchedulesPage } from './src/dashboard/web/schedules-page.tsx';
        import { store } from './src/dashboard/web/store.ts';
        import { ToastStack } from './src/dashboard/web/toast.tsx';
        import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
        store.replaceSnapshot([], [{
          id: 'weekly', name: 'Weekly release report', prompt: 'Read the release notes.',
          schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true,
          larkAppId: 'cli_fixture', executionPosition: 'top-level', chatIds: ['oc_fixture'],
        }], 'Asia/Shanghai');
        renderSchedulesPage(document.getElementById('root'));
        createRoot(document.getElementById('feedback')).render(
          createElement('div', null, createElement(ToastStack), createElement(ConfirmModalRoot))
        );
      ` },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });
  beforeEach(async () => {
    reply = 'html';
    pendingSave = undefined;
    mutations.length = 0;
    page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
    await page.route(`${origin}/**`, async route => {
      const { pathname } = new URL(route.request().url());
      const method = route.request().method();
      if (pathname === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><div id="feedback"></div><script type="module" src="/entry.js"></script>',
      });
      if (pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (pathname === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (pathname.startsWith('/api/schedules') && method !== 'GET') {
        mutations.push({ method, path: pathname, body: route.request().postDataJSON() });
        if (method === 'PATCH') await pendingSave;
        if (reply === 'transport') return route.abort('failed');
        if (reply === 'rejected') return route.fulfill({ json: { ok: false, error: 'original_schedule_error' } });
        if (reply === 'html') return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Proxy response</title>' });
        return route.fulfill({ json: reply === 'empty' ? {} : { ok: true } });
      }
      const bots = [{ larkAppId: 'cli_fixture', botName: 'Release Bot' }];
      return route.fulfill({ json: { ok: true, bots, chats: [{ chatId: 'oc_fixture', name: 'Release team', memberBots: bots }], calendars: [], logs: [] } });
    });
    await page.goto(origin);
  });
  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  it('keeps the edited instructions until the server explicitly confirms saving', async () => {
    await page.locator('.schedule-edit-button').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    const prompt = dialog.getByRole('textbox', { name: /执行内容/ });
    await prompt.fill('Compare yesterday’s and today’s release checklists.');
    const save = dialog.getByRole('button', { name: '保存', exact: true });
    await save.click();
    await dialog.getByText(/保存结果未确认/).waitFor({ timeout: 3500 });
    expect(await prompt.inputValue()).toBe('Compare yesterday’s and today’s release checklists.');
    expect(await page.locator('.toast-item-success').count()).toBe(0);
    expect(mutations).toHaveLength(1);
    if (process.env.BOTMUX_SCHEDULE_RECEIPT_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_SCHEDULE_RECEIPT_SCREENSHOT });
    }
    reply = 'confirmed';
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(mutations).toHaveLength(2);
    expect(mutations[0]).toEqual(mutations[1]);
  });

  it('does not mark a manual run accepted from an HTTP success without an acknowledgement', async () => {
    reply = 'empty';
    const run = page.locator('.schedule-action-button[data-op="run"]');
    await run.click();
    await run.getByText('结果未确认', { exact: true }).waitFor({ timeout: 3500 });
    expect(mutations).toEqual([{ method: 'POST', path: '/api/schedules/weekly/run', body: null }]);
  });

  it('does not report a deletion from a proxy page', async () => {
    await page.locator('.schedule-delete-button').click();
    await page.locator('.confirm-modal-dialog[open]').getByRole('button', { name: '删除', exact: true }).click();
    await page.locator('.toast-item-warning').getByText(/结果未确认/).waitFor({ timeout: 3500 });
    expect(await page.locator('.toast-item-success').count()).toBe(0);
    expect(await page.getByText('Weekly release report', { exact: true }).isVisible()).toBe(true);
    expect(mutations).toEqual([{ method: 'DELETE', path: '/api/schedules/weekly', body: null }]);
  });

  it.each(['confirmed', 'empty'] as const)('keeps the next draft after the pending edit receives a %s response', async response => {
    let finishSave!: () => void;
    pendingSave = new Promise(resolve => { finishSave = resolve; });
    reply = response;
    try {
      await page.locator('.schedule-edit-button').click();
      const dialog = page.locator('.schedule-form-dialog[open]');
      await dialog.getByRole('textbox', { name: /执行内容/ }).fill('First task draft');
      const form = dialog.locator('form');
      await form.evaluate((element: HTMLFormElement) => { element.requestSubmit(); element.requestSubmit(); });
      await expect.poll(() => mutations.length).toBeGreaterThan(0);
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('[data-action="create-schedule"]').click();
      const prompt = dialog.getByRole('textbox', { name: /执行内容/ });
      await prompt.fill('Separate new task draft');
      const acknowledged = page.waitForResponse(response => response.request().method() === 'PATCH');
      finishSave();
      await (await acknowledged).finished();
      await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      });
      expect(await prompt.inputValue()).toBe('Separate new task draft');
      expect(await dialog.getByText(/保存结果未确认/).count()).toBe(0);
      expect(mutations).toHaveLength(1);
    } finally {
      finishSave();
    }
  });

  it('still reports a confirmed save that settles after the form was cancelled', async () => {
    let finishSave!: () => void;
    pendingSave = new Promise(resolve => { finishSave = resolve; });
    reply = 'confirmed';
    try {
      await page.locator('.schedule-edit-button').click();
      const dialog = page.locator('.schedule-form-dialog[open]');
      await dialog.getByRole('textbox', { name: /执行内容/ }).fill('Save before the late confirmation');
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect.poll(() => mutations.length).toBe(1);
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      finishSave();
      await page.locator('.toast-item-success').filter({ hasText: '已保存' }).waitFor({ timeout: 3500 });
      expect(mutations).toHaveLength(1);
    } finally {
      finishSave();
    }
  });

  it('reports the old save result after closing and reopening another form without touching the new draft', async () => {
    let finishSave!: () => void;
    pendingSave = new Promise(resolve => { finishSave = resolve; });
    reply = 'confirmed';
    try {
      await page.locator('.schedule-edit-button').click();
      const dialog = page.locator('.schedule-form-dialog[open]');
      await dialog.getByRole('textbox', { name: /执行内容/ }).fill('Old edit draft that is still submitting');
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect.poll(() => mutations.length).toBe(1);
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('[data-action="create-schedule"]').click();
      const newPrompt = dialog.getByRole('textbox', { name: /执行内容/ });
      await newPrompt.fill('Separate new create draft');
      finishSave();
      await page.locator('.toast-item-success').filter({ hasText: '已保存' }).waitFor({ timeout: 3500 });
      expect(await newPrompt.inputValue()).toBe('Separate new create draft');
      expect(await dialog.getByText(/保存结果未确认/).count()).toBe(0);
      expect(mutations).toHaveLength(1);
    } finally {
      finishSave();
    }
  });

  it.each(['transport', 'rejected'] as const)('keeps the draft and distinguishes %s from a confirmed save', async failure => {
    reply = failure;
    await page.locator('.schedule-edit-button').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    const prompt = dialog.getByRole('textbox', { name: /执行内容/ });
    await prompt.fill('Retain these instructions');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.getByText(failure === 'transport' ? /保存结果未确认/ : 'original_schedule_error').waitFor();
    expect(await prompt.inputValue()).toBe('Retain these instructions');
    expect(mutations).toHaveLength(1);
  });

  it('blocks another save of the same task while its previous draft is still submitting', async () => {
    let finishSave!: () => void;
    pendingSave = new Promise(resolve => { finishSave = resolve; });
    reply = 'confirmed';
    const dialog = page.locator('.schedule-form-dialog[open]');
    try {
      await page.locator('.schedule-edit-button').click();
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect.poll(() => mutations.length).toBe(1);
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('.schedule-edit-button').click();
      const prompt = dialog.getByRole('textbox', { name: /执行内容/ });
      await prompt.fill('New draft for the same task');
      expect(await dialog.locator('.schedule-form-submit').isDisabled()).toBe(true);
      finishSave();
      await dialog.getByRole('button', { name: '保存', exact: true }).waitFor();
      expect(await prompt.inputValue()).toBe('New draft for the same task');
      expect(mutations).toHaveLength(1);
    } finally {
      finishSave();
    }
  });
});
