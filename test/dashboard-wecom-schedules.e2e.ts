import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isWecomScheduleRequest, type WecomScheduleRequest } from '../src/im/wecom/contract/gateway-control.js';

const origin = 'http://wecom-schedules.test';
const endpoint = '/api/wecom/schedules';
const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const definition = { name: '每日构建检查', prompt: '汇总今天的构建结果。', schedule: '0 9 * * *', chatId: 'group-build' };
const task = {
  ...definition, id: 'shared-id', enabled: true, parsed: { kind: 'cron', display: definition.schedule },
  revision: '1'.repeat(64), createdAt: '2029-12-01T01:00:00.000Z', lastRunId: 'run-1',
  nextRunAt: '2030-01-02T01:00:00.000Z', lastRunAt: '2030-01-01T01:00:00.000Z',
};
const run = {
  id: 'run-1', taskId: task.id, startedAt: '2030-01-01T01:00:00.000Z', finishedAt: '2030-01-01T01:00:02.000Z',
  trigger: 'scheduler', durationMs: 2000, precondition: 'none', outcome: 'error', error: 'wecom_schedule_delivery_uncertain',
};

// 非文本断言：真实 CSS 只用于浏览器渲染，断言针对表单行为与 API 请求。
describe('Dashboard WeCom schedules in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let current: (Omit<typeof task, 'lastRunId'> & { lastRunId?: string }) | undefined;
  let alternateGrant: string;
  let uncertain: boolean;
  let nextCreateFailure: 'uncertain' | 'network' | 'invalid_time' | undefined;
  let failedLogReads = 0;
  let permanentLogFailure = false;
  const created = new Map<string, WecomScheduleRequest>();
  const requests: { path: string; csrf?: string; data: WecomScheduleRequest }[] = [];
  const unexpected: string[] = [];

  // Keep the browser's locale and use the gateway clock even though the
  // browser itself is in Los Angeles. Default numeric fields omit zeroes.
  function expectedNextRun() {
    return page.evaluate(iso => new Date(iso).toLocaleString(undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      timeZone: 'Asia/Shanghai', timeZoneName: 'short',
    }), task.nextRunAt);
  }

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
        import { ToastStack } from './src/dashboard/web/toast.tsx';
        import { publishProviderRosters } from './src/dashboard/web/provider-roster.ts';
        import { renderSchedulesPage } from './src/dashboard/web/schedules-page.tsx';
        import { store } from './src/dashboard/web/store.ts';
        import { ui } from './src/dashboard/web/ui.ts';
        const mixed = location.search === '?mixed' || location.search === '?pending';
        ui.authed = true;
        ui.hostTerminal = location.search !== '?guest';
        publishProviderRosters({ wecom: 2, lark: mixed ? 1 : 0 });
        if (location.search === '?pending') {
          store.replaceSessionsSnapshot([]);
          window.finishLarkLoad = () => store.replaceSchedulesSnapshot([], 'Asia/Shanghai');
        } else store.replaceSnapshot([], mixed ? [{
          id: 'shared-id', name: '依赖更新检查', larkAppId: 'cli_example', botName: '飞书助手',
          chatId: 'oc_example', enabled: true, prompt: '检查项目依赖是否有新版本。',
          schedule: 'every 1d', parsed: { kind: 'interval', display: 'every 1d' }, nextRunAt: '2030-01-01T06:00:00.000Z',
        }] : [], 'UTC');
        renderSchedulesPage(document.querySelector('#root'));
        createRoot(document.querySelector('#feedback')).render(createElement(ConfirmModalRoot));
        createRoot(document.querySelector('#toasts')).render(createElement(ToastStack));
      ` },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    requests.length = unexpected.length = 0;
    current = undefined;
    alternateGrant = '4'.repeat(64);
    uncertain = true;
    nextCreateFailure = undefined;
    failedLogReads = 0;
    permanentLogFailure = false;
    created.clear();
    let mixed = false;
    page = await browser.newPage({ viewport: { width: 1280, height: 920 }, timezoneId: 'America/Los_Angeles', locale: 'zh-CN' });
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date('2030-01-01T01:05:00.000Z'));
    page.on('pageerror', error => unexpected.push(error.message));
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      if (path === '/') {
        mixed = url.search === '?mixed';
        if (mixed) current = { ...task };
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html data-theme="light"><meta name="botmux-csrf" content="test-token"><link rel="stylesheet" href="/style.css"><div class="workspace"><main id="root"></main></div><div id="feedback"></div><div id="toasts"></div><script type="module" src="/entry.js"></script></html>',
        });
      }
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
      if (path === '/style.css') return route.fulfill({
        contentType: 'text/css',
        body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      if (path === endpoint) {
        if (page.url().includes('?guest')) unexpected.push(path);
        return route.fulfill({ json: { unavailableCount: 0, bots: [
          { connectionId: first, name: '测试助手', timeZone: 'UTC', groups: [{ name: 'group-test', chatId: 'group-test', revision: '9'.repeat(64) }],
            tasks: mixed ? [{ ...task, name: '每日测试检查', prompt: '列出当前失败的测试用例。', chatId: 'group-test',
              parsed: { kind: 'cron', display: '0 1 * * *' }, schedule: '0 1 * * *', lastStatus: 'ok' }] : [] },
          { connectionId: second, name: '构建助手', timeZone: 'Asia/Shanghai',
            groups: [definition.chatId, 'group-alt'].map(chatId => ({
              name: chatId, chatId, revision: chatId === 'group-alt' ? alternateGrant : '5'.repeat(64),
            })),
            tasks: current ? [uncertain ? { ...current, lastError: run.error, lastStatus: 'error' } : { ...current, lastStatus: 'ok' }] : [] },
        ] } });
      }
      if (path.startsWith(endpoint + '/') && request.method() === 'POST') {
        const data = request.postDataJSON();
        if (!isWecomScheduleRequest(data)) {
          unexpected.push(`Invalid payload at ${path}`);
          return route.fulfill({ status: 400, json: { ok: false } });
        }
        requests.push({ path, csrf: request.headers()['x-botmux-csrf'], data });
        if (data.action === 'logs') {
          if (permanentLogFailure) {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_not_found' } });
          }
          if (failedLogReads > 0) {
            failedLogReads -= 1;
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_unavailable' } });
          }
          const logs = path.endsWith(second) ? [run] : [{ ...run, outcome: 'model_dispatched', error: undefined }];
          return route.fulfill({ json: { ok: true, logs, total: logs.length, hasMore: false } });
        }
        if (data.action === 'create') {
          const failure = nextCreateFailure;
          nextCreateFailure = undefined;
          if (failure === 'invalid_time') {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_invalid_time' } });
          }
          const key = path + '/' + data.createRequestId;
          const previous = created.get(key);
          if (previous && !isDeepStrictEqual(previous, data)) {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_stale' } });
          }
          created.set(key, data);
          current = { ...task };
          if (failure === 'network') return route.abort('failed');
          if (failure === 'uncertain') {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_uncertain' } });
          }
        }
        if (data.action === 'update' && current && data.name && data.chatId) {
          if (data.expectedRevision !== current.revision
            || (data.chatId !== current.chatId && data.chatId === 'group-alt' && data.expectedGroupRevision !== alternateGrant)) {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_stale' } });
          }
          current = { ...current, name: data.name, chatId: data.chatId, revision: '2'.repeat(64) };
        }
        if ((data.action === 'run' || data.action === 'resume' || data.action === 'delete') && current) {
          if (data.expectedRevision !== current.revision) {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_stale' } });
          }
        }
        if (data.action === 'run' && current) {
          if (uncertain && data.confirmRunId !== current.lastRunId) {
            return route.fulfill({ status: 409, json: { ok: false, error: run.error } });
          }
          if (data.expectedLastRunId !== (current.lastRunId ?? null)) {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_schedule_stale' } });
          }
        }
        if (data.action === 'delete') current = undefined;
        if ((data.action === 'pause' || data.action === 'resume') && current) {
          current = { ...current, enabled: data.action === 'resume', revision: (data.action === 'pause' ? '7' : '8').repeat(64) };
        }
        return route.fulfill({ json: { ok: true, task: current && uncertain ? { ...current, lastError: run.error, lastStatus: 'error' } : current } });
      }
      if (request.method() !== 'GET') unexpected.push(path);
      return route.fulfill({ json: { bots: [], chats: [], calendars: [], logs: [], total: 0 } });
    });
  });
  afterEach(async () => {
    await page.close();
    expect(unexpected).toEqual([]);
  });
  afterAll(async () => { await browser?.close(); });

  async function fillCreateForm() {
    await page.locator('[data-action=create-schedule]').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    await dialog.locator('#schedule-form-bot-picker').click();
    await page.getByRole('option').filter({ hasText: '构建助手' }).click();
    await dialog.locator('select[name=wecomChatId]').selectOption(definition.chatId);
    await dialog.locator('input[name=name]').fill(definition.name);
    await dialog.locator('input[aria-describedby]').fill(definition.schedule);
    await dialog.locator('.schedule-prompt-textarea').fill(definition.prompt);
    return dialog;
  }

  it.each([
    [408, { ok: false, error: 'wecom_schedule_unavailable' }],
    [502, { ok: false, error: 'wecom_schedule_unavailable' }],
    [409, { error: 'wecom_operation_failed' }],
    [200, { ok: true }],
  ] as const)('keeps a create on its bot after an ambiguous HTTP %i response', async (status, json) => {
    await page.goto(origin);
    const dialog = await fillCreateForm();
    const submit = dialog.locator('.schedule-form-submit');
    let original: WecomScheduleRequest | undefined;
    await page.route(origin + endpoint + '/' + second, route => {
      original = route.request().postDataJSON();
      return route.fulfill({ status, json });
    }, { times: 1 });
    await submit.click();
    await dialog.locator('.schedule-form-error').waitFor();
    expect(await dialog.locator('#schedule-form-bot-picker').isDisabled()).toBe(true);
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(requests.filter(r => r.data.action === 'create')).toMatchObject([{ path: endpoint + '/' + second, data: original }]);
  });

  it('keeps retries of one create on the original bot and request, including a changed draft', async () => {
    await page.goto(origin);
    const dialog = await fillCreateForm();
    const submit = dialog.locator('.schedule-form-submit');
    const bot = dialog.locator('#schedule-form-bot-picker');
    nextCreateFailure = 'uncertain';
    await submit.click();
    await dialog.locator('.schedule-form-error').waitFor();
    const creates = () => requests.filter(r => r.data.action === 'create');
    const id = creates()[0].data.createRequestId;
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect(await bot.isDisabled()).toBe(true);
    if (process.env.BOTMUX_WECOM_SCHEDULE_RETRY_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_WECOM_SCHEDULE_RETRY_SCREENSHOT, animations: 'disabled' });
    }
    await dialog.locator('input[name=name]').fill('改名后重试');
    const [conflict] = await Promise.all([page.waitForResponse(r => r.url() === origin + endpoint + '/' + second
      && r.request().postDataJSON().action === 'create'), submit.click()]);
    expect(conflict.status()).toBe(409);
    await dialog.locator('.schedule-form-error').waitFor();
    expect(await bot.isDisabled()).toBe(true);
    await dialog.locator('input[name=name]').fill(definition.name);
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(creates().map(r => r.data.createRequestId)).toEqual([id, id, id]);
    expect(created.size).toBe(1);
    await fillCreateForm();
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(created.size).toBe(2);
    expect(creates()[3].data.createRequestId).not.toBe(id);
  });

  it('invalidates a new draft selection when the group grant changes on refresh', async () => {
    await page.goto(origin);
    const dialog = await fillCreateForm();
    const group = dialog.locator('select[name=wecomChatId]');
    await group.selectOption('group-alt');
    alternateGrant = '6'.repeat(64);
    await dialog.locator('.schedule-form-help .schedule-action-button').click();
    await expect.poll(() => group.inputValue()).toBe('');
    expect(await dialog.locator('.schedule-form-submit').isDisabled()).toBe(true);
    await group.selectOption('group-alt');
    await dialog.locator('.schedule-form-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(requests.filter(r => r.data.action === 'create').map(r => r.data.expectedGroupRevision)).toEqual([alternateGrant]);
  });

  it('can retry a clone after an interrupted response without reusing the key on another clone', async () => {
    await page.goto(`${origin}/?mixed`);
    const clone = page.locator('.schedule-list-row').filter({ hasText: definition.name }).locator('.schedule-clone-button');
    const dialog = page.locator('.schedule-form-dialog[open]');
    const submit = dialog.locator('.schedule-form-submit');
    await clone.click();
    nextCreateFailure = 'network';
    await submit.click();
    await dialog.locator('.schedule-form-error').waitFor();
    expect(await dialog.locator('#schedule-form-bot-picker').isDisabled()).toBe(true);
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(created.size).toBe(1);
    await clone.click();
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    const ids = requests.filter(r => r.data.action === 'create').map(r => r.data.createRequestId);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(created.size).toBe(2);
  });

  it('allows switching bots after a definite create rejection', async () => {
    await page.goto(origin);
    const dialog = await fillCreateForm();
    nextCreateFailure = 'invalid_time';
    await dialog.locator('.schedule-form-submit').click();
    await dialog.locator('.schedule-form-error').waitFor();
    await dialog.locator('#schedule-form-bot-picker').click();
    await page.getByRole('option').filter({ hasText: '测试助手' }).click();
    await dialog.locator('select[name=wecomChatId]').selectOption('group-test');
    await dialog.locator('.schedule-form-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(created.size).toBe(1);
    expect(requests.filter(r => r.data.action === 'create').map(r => r.path)).toEqual([
      endpoint + '/' + second, endpoint + '/' + first,
    ]);
  });

  it('keeps a late unconfirmed create from locking or reusing the key of a new draft', async () => {
    await page.goto(origin);
    const dialog = await fillCreateForm();
    const bot = dialog.locator('#schedule-form-bot-picker');
    const submit = dialog.locator('.schedule-form-submit');
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    await page.route(origin + endpoint + '/' + second, async route => {
      await gate;
      await route.fallback();
    }, { times: 1 });
    nextCreateFailure = 'uncertain';
    try {
      await Promise.all([page.waitForRequest(origin + endpoint + '/' + second), submit.click()]);
      expect(await bot.isDisabled()).toBe(true);
      await dialog.locator('.schedule-form-cancel').click();
      await page.locator('[data-action=create-schedule]').click();
      await dialog.locator('input[name=name]').fill('新草稿');
    } finally {
      resume();
    }
    await page.locator('.toast-item-warning').waitFor();
    await bot.click();
    await page.getByRole('option').filter({ hasText: '构建助手' }).click();
    await dialog.locator('select[name=wecomChatId]').selectOption(definition.chatId);
    await dialog.locator('input[aria-describedby]').fill(definition.schedule);
    await dialog.locator('.schedule-prompt-textarea').fill(definition.prompt);
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(created.size).toBe(2);
  });

  it('uses only groups of the selected bot and manages the task without a Lark daemon', async () => {
    await page.goto(origin);
    await page.locator('[data-action=create-schedule]').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    const group = dialog.locator('select[name=wecomChatId]');
    await group.selectOption('group-test');
    await dialog.locator('#schedule-form-bot-picker').click();
    await page.getByRole('option').filter({ hasText: '构建助手' }).click();
    expect(await group.inputValue()).toBe('');
    expect(await group.locator('option[value=group-test]').count()).toBe(0);
    await dialog.locator('input[name=name]').fill(definition.name);
    await dialog.locator('input[aria-describedby]').fill(definition.schedule);
    await dialog.locator('.schedule-prompt-textarea').fill(definition.prompt);
    const nextRun = await expectedNextRun();
    expect(await dialog.locator('.schedule-form-preview').innerText()).toContain(nextRun);
    await dialog.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
    await group.selectOption(definition.chatId);
    if (process.env.BOTMUX_WECOM_SCHEDULE_FORM_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_WECOM_SCHEDULE_FORM_SCREENSHOT, animations: 'disabled' });
    }
    await dialog.locator('.schedule-form-submit').click();
    const row = page.locator('.schedule-list-row');
    await row.getByText(definition.name, { exact: true }).waitFor();
    expect(await row.locator('.schedule-row-meta').innerText()).toContain(nextRun);
    expect(await row.locator('.schedule-chat-chip').innerText()).toContain(definition.chatId);
    await row.locator('.schedule-edit-button').click();
    expect(await group.inputValue()).toBe(definition.chatId);
    expect(await dialog.locator('#schedule-form-bot-picker').count()).toBe(0);
    await dialog.locator('input[name=name]').fill('构建结果');
    await dialog.locator('.schedule-form-submit').click();
    await row.getByText('构建结果', { exact: true }).waitFor();
    await row.locator('.schedule-enabled-switch[aria-pressed=true]').click();
    await row.locator('.schedule-enabled-switch[aria-pressed=false]').click();
    await row.locator('.schedule-enabled-switch[aria-pressed=true]').waitFor();
    await row.locator('[data-op=run]').click();
    await page.locator('.confirm-modal-dialog[open] .btn-cancel').click();
    expect(requests.some(request => request.data.action === 'run')).toBe(false);
    await row.locator('[data-op=run]').click();
    await page.locator('.confirm-modal-dialog[open] .btn-danger').click();
    await row.locator('.schedule-log-button').click();
    const logs = page.locator('#schedule-run-log-dialog[open]');
    await logs.locator('.schedule-run-log-outcome.outcome-error').waitFor();
    expect(await logs.locator('.schedule-run-log-error-detail strong').innerText()).toBeTruthy();
    expect(await logs.locator('time').first().getAttribute('datetime')).toBe(run.startedAt);
    await logs.locator('.schedule-run-log-close').click();
    await row.locator('.schedule-delete-button').click();
    await page.locator('.confirm-modal-dialog[open] .btn-danger').click();
    await row.waitFor({ state: 'detached' });
    const writes = requests.filter(r => r.data.action !== 'logs');
    expect(writes.map(r => r.data.action)).toEqual(['create', 'update', 'pause', 'resume', 'run', 'delete']);
    expect(writes[0].data).toMatchObject(definition);
    expect(writes[1].data).toMatchObject({ ...definition, name: '构建结果', expectedRevision: task.revision });
    expect(writes[3].data).toMatchObject({ expectedRevision: '7'.repeat(64) });
    expect(writes[4].data).toMatchObject({ expectedRevision: '8'.repeat(64), expectedLastRunId: run.id, confirmRunId: run.id });
    for (const request of requests) {
      expect(request.path).toBe(`${endpoint}/${second}`);
      expect(request.csrf).toBe('test-token');
      if (request.data.action !== 'create') expect(request.data.id).toBe(task.id);
    }
  });

  it('reopens the acknowledged group and revision even when the refresh after saving stalls', async () => {
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    const dialog = page.locator('.schedule-form-dialog[open]');
    const group = dialog.locator('select[name=wecomChatId]');
    await row.locator('.schedule-edit-button').click();
    await group.selectOption('group-alt');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    await page.route(origin + endpoint, async route => { await blocked; await route.fallback(); }, { times: 1 });
    try {
      await Promise.all([page.waitForRequest(origin + endpoint), dialog.locator('.schedule-form-submit').click()]);
      await dialog.waitFor({ state: 'hidden' });
      await row.locator('.schedule-edit-button').click();
      expect(await group.inputValue()).toBe('group-alt');
    } finally {
      release();
    }
    await dialog.locator('input[name=name]').fill('重命名');
    await dialog.locator('.schedule-form-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(current).toMatchObject({ name: '重命名', chatId: 'group-alt' });
  });

  it.each(['refresh', 'save'])('requires reselecting a replacement grant discovered on %s', async mode => {
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    await row.locator('.schedule-edit-button').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    const group = dialog.locator('select[name=wecomChatId]');
    const submit = dialog.locator('.schedule-form-submit');
    const writes = () => requests.filter(r => r.data.action === 'update').map(r => r.data.expectedGroupRevision);
    await group.selectOption('group-alt');
    const oldGrant = alternateGrant;
    alternateGrant = '6'.repeat(64);
    if (mode === 'refresh') await dialog.locator('.schedule-form-help .schedule-action-button').click();
    else await submit.click();
    await expect.poll(() => group.inputValue()).toBe('');
    expect(await submit.isDisabled()).toBe(true);
    expect(writes()).toEqual(mode === 'refresh' ? [] : [oldGrant]);
    expect(current?.chatId).toBe(definition.chatId);
    await group.selectOption('group-alt');
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    expect(writes().at(-1)).toBe(alternateGrant);
    expect(current?.chatId).toBe('group-alt');
  });

  it('uses the original revision of an open draft when another editor changes the group', async () => {
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    await row.locator('.schedule-edit-button').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    await dialog.locator('input[name=name]').fill('另一份修改');
    current = { ...task, chatId: 'group-alt', revision: '3'.repeat(64) };
    await dialog.locator('.schedule-form-help .schedule-action-button').click();
    await row.locator('.schedule-chat-chip').filter({ hasText: 'group-alt' }).waitFor({ state: 'attached' });
    await dialog.locator('.schedule-form-submit').click();
    await dialog.locator('.schedule-form-error').waitFor();
    expect(requests.filter(r => r.data.action === 'update').map(r => r.data.expectedRevision)).toEqual([task.revision]);
    expect(current).toMatchObject({ name: definition.name, chatId: 'group-alt' });
  });

  it.each(['row', 'batch'])('rejects a stale %s resume and requires selecting the new recipient again', async mode => {
    current = { ...task, enabled: false };
    await page.goto(origin);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    const paused = row.locator('.schedule-enabled-switch[aria-pressed=false]');
    await paused.waitFor();
    if (mode === 'batch') await row.getByRole('checkbox').check();
    current = { ...task, enabled: false, chatId: 'group-alt', revision: '3'.repeat(64) };
    await (mode === 'batch' ? page.locator('[data-batch-op=resume]') : paused).click();
    await row.locator('.schedule-chat-chip').filter({ hasText: 'group-alt' }).waitFor();
    expect(current.enabled).toBe(false);
    expect(await row.getByRole('checkbox').isChecked()).toBe(false);
    const writes = () => requests.filter(r => r.data.action !== 'logs').map(r => r.data);
    expect(writes()).toEqual([{ action: 'resume', id: task.id, expectedRevision: task.revision }]);
    const reselectedRevision = current.revision;
    await row.getByRole('checkbox').check();
    await page.locator('[data-batch-op=resume]').click();
    await row.locator('.schedule-enabled-switch[aria-pressed=true]').waitFor();
    expect(writes().at(-1)).toEqual({ action: 'resume', id: task.id, expectedRevision: reselectedRevision });
  });

  it('does not apply an old deletion confirmation to a newly edited group', async () => {
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    await row.locator('.schedule-delete-button').click();
    const confirmButton = page.locator('.confirm-modal-dialog[open] .btn-danger');
    await confirmButton.waitFor();
    current = { ...task, chatId: 'group-alt', revision: '3'.repeat(64) };
    await confirmButton.click();
    await row.locator('.schedule-chat-chip').filter({ hasText: 'group-alt' }).waitFor();
    expect(requests.filter(r => r.data.action === 'delete').map(r => r.data.expectedRevision)).toEqual([task.revision]);
  });

  it('sends an explicit empty previous run for the first manual claim', async () => {
    uncertain = false;
    current = { ...task, lastRunId: undefined };
    await page.goto(origin);
    await page.locator('.schedule-list-row [data-op=run]').click();
    await expect.poll(() => requests.filter(r => r.data.action !== 'logs').map(r => r.data)).toEqual([
      { action: 'run', id: task.id, expectedRevision: task.revision, expectedLastRunId: null },
    ]);
  });

  it('refreshes a rejected manual run and binds each confirmation to the run the user saw', async () => {
    uncertain = false;
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    const trigger = row.locator('[data-op=run]');
    const confirmButton = page.locator('.confirm-modal-dialog[open] .btn-danger');
    const attempts = () => requests.filter(r => r.data.action === 'run').map(r => r.data.confirmRunId);
    await trigger.waitFor();
    uncertain = true;
    current = { ...task, lastRunId: 'run-2' };
    await trigger.click();
    await page.locator('.toast-item-error').waitFor();
    await row.locator('.schedule-state.error').waitFor();
    expect(attempts()).toEqual([undefined]);
    await trigger.click();
    await confirmButton.waitFor();
    current = { ...task, lastRunId: 'run-3' };
    await Promise.all([page.waitForResponse(origin + endpoint), confirmButton.click()]);
    await trigger.click();
    await confirmButton.waitFor();
    expect(attempts()).toEqual([undefined, 'run-2']);
    await confirmButton.click();
    await expect.poll(attempts).toEqual([undefined, 'run-2', 'run-3']);
    expect(requests.filter(r => r.data.action === 'run').map(r => r.data.expectedLastRunId)).toEqual(['run-1', 'run-2', 'run-3']);
  });

  it('does not redirect a confirmed manual run when another editor changes the group', async () => {
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    await row.locator('[data-op=run]').click();
    const confirmButton = page.locator('.confirm-modal-dialog[open] .btn-danger');
    await confirmButton.waitFor();
    current = { ...task, chatId: 'group-alt', revision: '3'.repeat(64) };
    await confirmButton.click();
    await page.locator('.toast-item-error').waitFor();
    await row.locator('.schedule-chat-chip').filter({ hasText: 'group-alt' }).waitFor();
    expect(requests.filter(r => r.data.action === 'run').map(r => r.data)).toEqual([
      { action: 'run', id: task.id, expectedRevision: task.revision, expectedLastRunId: run.id, confirmRunId: run.id },
    ]);
  });

  it('allows WeCom creation while Lark is still waiting for its schedule time zone', async () => {
    await page.route(origin + '/api/bots', route => route.fulfill({ json: {
      bots: [{ larkAppId: 'cli_example', botName: '飞书助手' }],
    } }));
    await page.goto(`${origin}/?pending`, { waitUntil: 'networkidle' });
    await page.locator('[data-action=create-schedule]').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    const group = dialog.locator('select[name=wecomChatId]');
    await group.selectOption('group-test');
    await dialog.locator('#schedule-form-bot-picker').click();
    const larkOption = page.getByRole('option').filter({ hasText: '飞书助手' });
    expect(await larkOption.count()).toBe(0);
    await page.getByRole('option').filter({ hasText: '构建助手' }).click();
    await group.selectOption(definition.chatId);
    await dialog.locator('input[name=name]').fill(definition.name);
    await dialog.locator('input[aria-describedby]').fill(definition.schedule);
    await dialog.locator('.schedule-prompt-textarea').fill(definition.prompt);
    await dialog.locator('.schedule-form-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(requests.filter(r => r.data.action === 'create')).toEqual([
      expect.objectContaining({ path: endpoint + '/' + second, data: expect.objectContaining({ action: 'create', ...definition }) }),
    ]);
    await page.locator('[data-action=create-schedule]').click();
    await dialog.locator('#schedule-form-bot-picker').click();
    await page.evaluate(() => (window as any).finishLarkLoad());
    await larkOption.click();
    await dialog.locator('input[type=text][aria-describedby]').fill(definition.schedule);
    const nextRun = await expectedNextRun();
    expect(await dialog.locator('.schedule-form-preview').innerText()).toContain(nextRun);
  });

  it('keeps equal task ids from different connections and Lark separate in batch actions', async () => {
    await page.goto(`${origin}/?mixed`);
    const rows = page.locator('.schedule-list-row');
    await expect.poll(() => rows.count(), { timeout: 5000 }).toBe(3);
    if (process.env.BOTMUX_WECOM_SCHEDULE_LIST_SCREENSHOT) {
      await page.locator('.workspace').screenshot({ path: process.env.BOTMUX_WECOM_SCHEDULE_LIST_SCREENSHOT, animations: 'disabled' });
    }
    const selected = rows.filter({ hasText: definition.name });
    await selected.getByRole('checkbox').check();
    await page.locator('[data-batch-op=pause]').click();
    await selected.locator('.schedule-enabled-switch[aria-pressed=false]').waitFor();
    expect(await rows.locator('.schedule-enabled-switch[aria-pressed=true]').count()).toBe(2);
    expect(requests.filter(r => r.data.action !== 'logs')).toEqual([
      expect.objectContaining({ path: `${endpoint}/${second}`, data: expect.objectContaining({ id: task.id, action: 'pause' }) }),
    ]);
  });

  it('does not move an open draft to a replacement bot after a refresh', async () => {
    await page.goto(`${origin}/?mixed`);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    await row.locator('.schedule-edit-button').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    const group = dialog.locator('select[name=wecomChatId]');
    expect(await group.inputValue()).toBe(definition.chatId);
    await page.route(`${origin}${endpoint}`, route => route.fulfill({ json: { bots: [{
      connectionId: first, name: '构建助手', timeZone: 'Asia/Shanghai', groups: [{ name: definition.chatId, chatId: definition.chatId, revision: '5'.repeat(64) }], tasks: [],
    }] } }));
    await dialog.locator('.schedule-form-help .schedule-action-button').click();
    await expect.poll(() => group.isDisabled()).toBe(true);
    expect(await dialog.locator('.schedule-form-submit').isDisabled()).toBe(true);
    await dialog.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
    await dialog.locator('.schedule-form-cancel').click();
    expect(requests.filter(r => r.data.action !== 'logs')).toEqual([]);
  });

  it('does not request WeCom tasks for a user without host privileges', async () => {
    await page.goto(`${origin}/?guest`, { waitUntil: 'networkidle' });
    await page.locator('#schedules-tbody').waitFor();
    expect(await page.locator('[data-action=create-schedule]').isDisabled()).toBe(true);
  });

  it('rejects a date with no offset and distinguishes a consumed future one-shot from a paused future one', async () => {
    await page.route(`${origin}${endpoint}`, route => route.fulfill({ json: { bots: [{
      connectionId: second, name: '构建助手', timeZone: 'Asia/Shanghai',
      groups: [{ name: definition.chatId, chatId: definition.chatId, revision: '5'.repeat(64) }],
      tasks: [true, false].map(onceFinished => ({
        ...task, id: onceFinished ? 'consumed' : 'paused', enabled: false, onceFinished,
        nextRunAt: undefined, schedule: task.nextRunAt, parsed: { kind: 'once', runAt: task.nextRunAt },
      })),
    }] } }));
    await page.goto(origin);
    const rows = page.locator('.schedule-list-row');
    await expect.poll(() => rows.count(), { timeout: 5000 }).toBe(2);
    expect(await rows.locator('[data-op=run]:enabled').count()).toBe(1);
    expect(await rows.locator('.schedule-enabled-switch:enabled').count()).toBe(1);
    await page.locator('[data-action=create-schedule]').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    await dialog.locator('select[name=wecomChatId]').selectOption(definition.chatId);
    await dialog.locator('input[name=name]').fill(definition.name);
    await dialog.locator('.schedule-prompt-textarea').fill(definition.prompt);
    const schedule = dialog.locator('input[aria-describedby]');
    await schedule.fill('2030-01-02T09:00');
    await dialog.locator('.schedule-form-submit').click();
    await dialog.locator('input[aria-invalid=true]').waitFor();
    expect(requests.some(request => request.data.action === 'create')).toBe(false);
    await schedule.fill('2030-01-02T09:00+08:00');
    await dialog.locator('.schedule-form-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(requests.filter(request => request.data.action === 'create').map(r => r.data.schedule)).toEqual(['2030-01-02T09:00+08:00']);
  });

  it('retries only the failed WeCom history preview after a transient storage fault', async () => {
    failedLogReads = 1;
    await page.goto(`${origin}/?mixed`);
    const logReads = () => requests.filter(request => request.data.action === 'logs').length;
    await expect.poll(logReads).toBe(2);
    await page.clock.install();
    await page.clock.runFor(12_100);
    // One of the two initial reads failed. The retry adds exactly that one read;
    // the healthy row is not re-fetched merely because the list polled again.
    await expect.poll(logReads).toBe(3);
  });

  it('does not keep retrying a permanently refused WeCom history preview', async () => {
    permanentLogFailure = true;
    await page.goto(`${origin}/?mixed`);
    const logReads = () => requests.filter(request => request.data.action === 'logs').length;
    await expect.poll(logReads).toBe(2);
    await page.clock.install();
    await page.clock.runFor(120_100);
    expect(logReads()).toBe(2);
  });

  it('edits an explicit-offset one-shot relative to the browser-local instant in Chromium', async () => {
    const original = '2030-01-02T09:00+08:00';
    current = { ...task, schedule: original, parsed: { kind: 'once', runAt: '2030-01-02T01:00:00.000Z' } };
    await page.goto(origin);
    const row = page.locator('.schedule-list-row').filter({ hasText: definition.name });
    await row.locator('.schedule-edit-button').click();
    const dialog = page.locator('.schedule-form-dialog[open]');
    await dialog.locator('.schedule-builder-toggle').click();
    const local = dialog.locator('input[type=datetime-local]');
    expect(await local.inputValue()).toBe('2030-01-01T17:00');
    await local.fill('2030-01-01T18:00');
    const expected = '2030-01-01T18:00-08:00';
    expect(await dialog.locator('input[aria-describedby]').inputValue()).toBe(expected);
    expect(Date.parse(expected) - Date.parse(original)).toBe(3_600_000);
    await dialog.locator('.schedule-form-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    expect(requests.filter(request => request.data.action === 'update').map(request => request.data.schedule)).toEqual([expected]);
  });
});
