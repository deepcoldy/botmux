import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  clearMessageListenerRunPreviewStore, createMessageListenerRunPreview, getMessageListenerRunPreview,
  markMessageListenerRunPreviewCompleted, markMessageListenerRunPreviewFailed, markMessageListenerRunPreviewTriggered,
} from '../src/services/message-listener-run-preview-store.js';

const appId = 'cli_listener';
const chatId = 'oc_sample';
const chats = [{ chatId, name: '发布计划' }, { chatId: 'oc_another', name: '运营同步' }];
const messageId = 'om_release';
const runPath = `/api/message-listeners/${appId}/${chatId}/run-preview`;
const listener = { enabled: true, prompt: '检查发布通知', senderPolicy: { mode: 'all_except_excluded', includeSenderTypes: ['user'] } };
const match = { messageId, messageText: '发布检查已完成，请查看结果。', senderName: '发布助手', msgType: 'text', senderType: 'user' };

describe('message listener trial run receipts', () => {
  let browser: Browser;
  let entry: string;
  let page: Page;
  let runId: string;
  let posts: number;
  let reads: number;
  let readStatus: (route: Route) => Promise<void>;
  let legacy: boolean;
  let mixed: boolean;

  beforeAll(async () => {
    const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {MessageListenersPage} from './src/dashboard/web/message-listeners-page.tsx';
      import {ConfirmModalRoot} from './src/dashboard/web/confirm-modal.tsx';
      createRoot(document.querySelector('main')).render(<><MessageListenersPage/><ConfirmModalRoot/></>);` },
    bundle: true, format: 'esm', platform: 'browser', write: false, loader: { '.css': 'empty' } });
    entry = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser.close(); });
  afterEach(async () => { await page.close(); clearMessageListenerRunPreviewStore(); });

  beforeEach(async () => {
    runId = ''; posts = 0; reads = 0; legacy = false; mixed = false;
    readStatus = async route => {
      const run = getMessageListenerRunPreview(runId)!;
      await route.fulfill({ json: { ok: true, runId, results: run.results } });
    };
    page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
    page.setDefaultTimeout(2400);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.route('http://listener.test/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><main></main><script type="module" src="/entry.js"></script></html>' });
      // 非文本断言：把仓库生产 CSS（design-tokens.css / style.css）作为真实样式夹具交给 Chromium 渲染，
      // 用例只断言页面交互与状态文本，不断言 CSS 源码内容；上方 esbuild 打包的也是真实页面模块。
      if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: ['design-tokens.css', 'style.css'].map(f => readFileSync('src/dashboard/web/' + f, 'utf8')).join('\n') });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entry });
      if (path === '/api/groups') return route.fulfill({ json: { chats: chats.map(chat => ({ ...chat, memberBots: [{ larkAppId: appId, botName: '发布助手', inChat: true }] })) } });
      if (path === `/api/global-message-listener/${appId}`) return route.fulfill({ json: { listener } });
      if (path === `/api/group-message-listeners/${appId}`) return route.fulfill({ json: { groups: chats.map(chat => ({ chatId: chat.chatId, mode: 'inherit' })) } });
      if (path.endsWith('/members-display')) return route.fulfill({ json: { members: [] } });
      if (path === runPath && route.request().method() === 'POST') {
        posts++;
        const matches = mixed ? [match, { ...match, messageId: 'om_busy', messageText: '另一路检查' }] : [match];
        runId = createMessageListenerRunPreview(appId, chatId, matches.map(item => item.messageId)).runId;
        markMessageListenerRunPreviewTriggered(runId, messageId, { triggerId: 'trial-turn' });
        if (mixed) markMessageListenerRunPreviewFailed(runId, { messageId: 'om_busy', error: 'bot_busy' });
        const run = getMessageListenerRunPreview(runId)!;
        return route.fulfill({ json: { ok: run.results.every(row => row.ok), ...(legacy ? {} : { runId }), requestedLimit: 5, matches, results: run.results } });
      }
      if (path === runPath + '/' + runId && route.request().method() === 'GET') {
        reads++;
        return readStatus(route);
      }
      if (path.endsWith('/preview')) return route.fulfill({ json: { ok: true, matches: [match] } });
      return route.fulfill({ status: 404 });
    });
    await page.goto('http://listener.test/');
    await page.getByRole('tab', { name: /全局/ }).click();
  });

  const panel = () => page.locator('[data-listener-preview-scope="global"]');
  async function startRun() {
    await panel().getByRole('button', { name: '试运行', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '开始试运行', exact: true }).click();
    await panel().getByText('已触发', { exact: true }).waitFor();
  }

  it('follows the admitted run into its terminal state without another submission', async () => {
    await startRun();
    markMessageListenerRunPreviewCompleted('trial-turn');
    await page.clock.runFor(1510);
    await panel().getByText('静默完成', { exact: true }).waitFor();
    await page.clock.runFor(7500);
    expect([posts, reads]).toEqual([1, 1]);
  });

  it('keeps the admitted results after an unavailable status read and retries only that GET', async () => {
    const success = readStatus;
    readStatus = route => route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    await startRun();
    await page.clock.runFor(1510);
    const retry = panel().getByRole('button', { name: '重新读取运行状态' });
    await retry.waitFor();
    expect(await panel().getByText('已触发', { exact: true }).isVisible()).toBe(true);
    await page.clock.runFor(7500);
    expect([posts, reads]).toEqual([1, 1]);
    if (process.env.BOTMUX_LISTENER_RECEIPT_SCREENSHOT) await panel().screenshot({ path: process.env.BOTMUX_LISTENER_RECEIPT_SCREENSHOT });
    let receive!: (route: Route) => void;
    const pending = new Promise<Route>(resolve => { receive = resolve; });
    readStatus = async route => { receive(route); };
    await retry.dblclick();
    const active = await pending;
    expect([posts, reads]).toEqual([1, 2]);
    markMessageListenerRunPreviewCompleted('trial-turn');
    await success(active);
    await panel().getByText('静默完成', { exact: true }).waitFor();
    expect([posts, reads]).toEqual([1, 2]);
  });

  it('follows admitted messages when a sibling failed admission', async () => {
    mixed = true;
    await startRun();
    await panel().getByText('执行失败', { exact: true }).waitFor();
    markMessageListenerRunPreviewCompleted('trial-turn');
    await page.clock.runFor(1510);
    await panel().getByText('静默完成', { exact: true }).waitFor();
    expect(await panel().getByText('执行失败', { exact: true }).isVisible()).toBe(true);
    expect([posts, reads]).toEqual([1, 1]);
  });

  it.each(['other run', 'missing message', 'wrong row', 'malformed row'])('rejects an unconfirmed status response: %s', async kind => {
    readStatus = async route => {
      markMessageListenerRunPreviewCompleted('trial-turn');
      const { results } = getMessageListenerRunPreview(runId)!;
      if (kind === 'missing message') results.length = 0;
      if (kind === 'wrong row') results[0].messageId = 'om_other';
      await route.fulfill({ json: { ok: true, runId: kind === 'other run' ? 'mlrp_other' : runId, results: kind === 'malformed row' ? [null] : results } });
    };
    await startRun();
    await page.clock.runFor(1510);
    await panel().getByRole('button', { name: '重新读取运行状态' }).waitFor();
    expect(await panel().getByText('已触发', { exact: true }).isVisible()).toBe(true);
    expect(await panel().getByText('静默完成', { exact: true }).count()).toBe(0);
    expect([posts, reads]).toEqual([1, 1]);
  });

  it('drops an in-flight GET after selecting another group and returning to the same group', async () => {
    let answer!: (route: Route) => void;
    const pending = new Promise<Route>(resolve => { answer = resolve; });
    readStatus = async route => { answer(route); };
    await startRun();
    await page.clock.runFor(1510);
    const route = await pending;
    const sampleGroup = page.locator('.message-listener-sample select');
    await sampleGroup.selectOption('oc_another');
    await sampleGroup.selectOption(chatId);
    const arrived = page.waitForResponse(r => r.url().endsWith('/' + runId));
    await route.fulfill({ status: 503 });
    await arrived;
    await panel().getByRole('button', { name: '预览', exact: true }).click();
    await panel().getByText(match.messageText, { exact: true }).waitFor();
    await page.clock.runFor(7500);
    expect([posts, reads]).toEqual([1, 1]);
    expect(await panel().getByRole('button', { name: '重新读取运行状态' }).count()).toBe(0);
  });

  it('keeps the original one-off result on an older daemon without a run ID', async () => {
    legacy = true;
    await startRun();
    await page.clock.runFor(7500);
    expect([posts, reads]).toEqual([1, 0]);
  });
});
