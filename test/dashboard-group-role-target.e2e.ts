import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

function deferredGate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

type Gate = { promise: Promise<void>; resolve: () => void };

// 竞态用例需要走删除确认弹窗：renderRolesPage 只挂 RolesPage，这里额外把
// ConfirmModalRoot 挂到独立容器（与 roles-page 共用同一个 confirm 队列模块实例）。
async function launchRolesPageWithConfirm() {
  const bundled = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx',
    contents: `import { renderRolesPage } from './src/dashboard/web/roles-page.tsx';
import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
import { createRoot } from 'react-dom/client';
renderRolesPage(document.getElementById('root'));
const modalHost = document.createElement('div');
document.body.appendChild(modalHost);
createRoot(modalHost).render(<ConfirmModalRoot />);` },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  const browser = await chromium.launch({ executablePath });
  const page = await browser.newPage();
  return { browser, page, entryJs: bundled.outputFiles[0]!.text };
}

const betaGroupFixture = (hasRole: boolean) => [{ chatId: 'oc_beta', name: 'beta',
  memberBots: [{ larkAppId: 'cli_one', botName: 'Bot', inChat: true, hasRole }] }];

it('does not offer to save the preceding group draft before the selected group role has loaded', async () => {
  const bundled = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx',
    contents: "import {renderRolesPage} from './src/dashboard/web/roles-page.tsx'; renderRolesPage(document.getElementById('root'));" },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  const browser = await chromium.launch({ executablePath });
  const writes: { path: string; content: string }[] = [];
  const privateChanges: unknown[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(done => { release = done; });
  let slow = false;
  let betaResponse: { hasRole: boolean; content: string | null } = { hasRole: true, content: 'Second room role' };
  let betaStatus = 200;
  let delayWrite = false;
  let releaseWrite!: () => void;
  const writing = new Promise<void>(done => { releaseWrite = done; });
  const groups = ['alpha', 'beta'].map(name => ({ chatId: 'oc_' + name, name,
    memberBots: [{ larkAppId: 'cli_one', botName: 'Bot', inChat: true, hasRole: true }] }));
  try {
    const page = await browser.newPage();
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({contentType:'text/html', body:'<meta charset="utf-8"><div id="root"></div><script src="/entry.js"></script>'});
      if (path === '/entry.js') return route.fulfill({contentType:'text/javascript',body:bundled.outputFiles[0]!.text});
      if (path === '/api/groups') return route.fulfill({json:{chats:groups,bots:[{larkAppId:'cli_one',botName:'Bot'}]}});
      if (path.startsWith('/api/roles/cli_one/oc_')) {
        if (req.method() === 'PUT') {
          if (req.postDataJSON().replyPrivately !== undefined) {
            privateChanges.push(req.postDataJSON());
            return route.fulfill({json:{ok:true}});
          }
          writes.push({path,content:req.postDataJSON().content});
          if (delayWrite) await writing;
          return route.fulfill({json:{ok:true}});
        }
        if (slow && path.endsWith('beta')) await waiting;
        if (path.endsWith('beta')) return route.fulfill({status:betaStatus,json:{...betaResponse, injectMode:'every'}});
        return route.fulfill({json:{hasRole:true,content:'First room role',injectMode:'every'}});
      }
      return route.fulfill({json:{profiles:[],entries:[],bots:[],chats:[]}});
    });
    await page.goto('http://groups.test/');
    const select = (name: string) => page.locator('.roles-bot-row[data-group-id="oc_' + name + '"]');
    await select('alpha').click();
    const editor = page.locator('#roles-editor-form textarea').last();
    await expect.poll(() => editor.inputValue()).toBe('First room role');
    await editor.fill('Draft written for the first room');
    slow = true;
    await select('beta').click();
    const save = page.locator('#roles-save');
    if (await save.isVisible() && await save.isEnabled()) await save.click();
    await page.waitForTimeout(75);
    expect(writes).toEqual([]);
    release();
    await expect.poll(() => editor.inputValue()).toBe('Second room role');
    await editor.fill('New second room role');
    delayWrite = true;
    await save.click();
    await expect.poll(() => writes).toEqual([{path:'/api/roles/cli_one/oc_beta',content:'New second room role'}]);
    await select('alpha').click();
    await expect.poll(() => editor.inputValue()).toBe('First room role');
    betaResponse = { hasRole:true, content:null };
    await select('beta').click();
    const retryButton = page.locator('.roles-editor-empty button');
    await retryButton.waitFor();
    expect(await save.count()).toBe(0);
    betaStatus = 503;
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/oc_beta') && r.status() === 503), retryButton.click()]);
    await retryButton.waitFor();
    expect(await save.count()).toBe(0);
    betaStatus = 200;
    betaResponse = {hasRole:false,content:null};
    await retryButton.click();
    await editor.waitFor();
    expect(await editor.inputValue()).toBe('');
    await editor.fill('A different draft on the new selection');
    expect(await save.isEnabled()).toBe(true);
    const oldReply = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/oc_beta'));
    releaseWrite();
    await oldReply;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await editor.inputValue()).toBe('A different draft on the new selection');
    expect(await page.locator('#roles-editor-form').innerText()).not.toMatch(/已保存|saved/i);
    betaStatus = 503;
    const privateToggle = page.locator('#roles-editor-reply-privately');
    const failedRead = page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/oc_beta') && r.status() === 503);
    await privateToggle.click();
    await failedRead;
    await expect.poll(() => privateToggle.isChecked()).toBe(true);
    expect(privateChanges).toEqual([{ replyPrivately: true }]);
    expect(await editor.inputValue()).toBe('A different draft on the new selection');
    expect(await page.locator('.roles-saved-flash').innerText()).toMatch(/已保存|saved/i);
  } finally {
    releaseWrite();
    release();
    await browser.close();
  }
}, 25000);

it('serializes same-target saves across a re-select so the older write cannot overwrite the newer one', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  // 每个 PUT 一个门：路由在门放行后才把内容写入“服务端存储”，以此模拟并发写
  // 落盘顺序可被请求完成顺序颠倒。
  const putGates: { content: string; gate: Gate }[] = [];
  let stored = 'Initial role';
  let hasRole = true;
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') return route.fulfill({ json: { chats: betaGroupFixture(hasRole), bots: [{ larkAppId: 'cli_one', botName: 'Bot' }] } });
      if (path.startsWith('/api/roles/cli_one/oc_beta')) {
        if (req.method() === 'PUT') {
          const content = (req.postDataJSON() as { content?: string }).content ?? '';
          const gate = deferredGate<void>();
          putGates.push({ content, gate });
          await gate.promise;
          stored = content;
          return route.fulfill({ json: { ok: true, changed: true } });
        }
        if (req.method() === 'GET') return route.fulfill({ json: { hasRole, content: stored, injectMode: 'every' } });
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    const botRow = page.locator('.roles-bot-row[data-group-id="oc_beta"]');
    const editor = page.locator('#roles-editor-form textarea').last();
    const save = page.locator('#roles-save');
    await botRow.click();
    await expect.poll(() => editor.inputValue()).toBe('Initial role');

    // 第一次保存 first，PUT 挂在门上。
    await editor.fill('first');
    await save.click();
    await expect.poll(() => putGates.map(p => p.content)).toEqual(['first']);

    // 保存在途时重选同一目标：旧实现复位 saving 锁并允许第二个 PUT 并发。
    await botRow.click();
    await expect.poll(() => editor.inputValue()).toBe('Initial role');
    await editor.fill('second');
    await save.click();
    await page.waitForTimeout(200);
    // 串行链保证第二个同目标写在第一个 settle 前根本不发出。
    expect(putGates.map(p => p.content)).toEqual(['first']);

    // 放行第一个写；链随后发出第二个写，顺序必须是 first  then  second。
    putGates[0].gate.resolve();
    await expect.poll(() => putGates.map(p => p.content)).toEqual(['first', 'second']);
    putGates[1].gate.resolve();
    await expect.poll(() => stored).toBe('second');
  } finally {
    for (const p of putGates) p.gate.resolve();
    await browser.close();
  }
}, 30000);

it('converges the editor and group badges after a successful delete that raced a same-target re-select', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  const deleteGate = deferredGate<void>();
  let deleteArrived = false;
  let hasRole = true;
  let content: string | null = 'Alpha role';
  let groupGets = 0;
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') {
        groupGets += 1;
        return route.fulfill({ json: { chats: betaGroupFixture(hasRole), bots: [{ larkAppId: 'cli_one', botName: 'Bot' }] } });
      }
      if (path.startsWith('/api/roles/cli_one/oc_beta')) {
        if (req.method() === 'DELETE') {
          deleteArrived = true;
          await deleteGate.promise;
          hasRole = false;
          content = null;
          return route.fulfill({ json: { ok: true, existed: true, changed: true } });
        }
        if (req.method() === 'GET') return route.fulfill({ json: { hasRole, content, injectMode: 'every' } });
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    const botRow = page.locator('.roles-bot-row[data-group-id="oc_beta"]');
    const editor = page.locator('#roles-editor-form textarea').last();
    const del = page.locator('#roles-delete');
    const badge = botRow.locator('.roles-badge').first();
    await botRow.click();
    await expect.poll(() => editor.inputValue()).toBe('Alpha role');

    await del.click();
    const confirmBtn = page.locator('.confirm-modal-dialog button.btn-danger');
    await confirmBtn.waitFor();
    await confirmBtn.click();
    await expect.poll(() => deleteArrived).toBe(true);

    // DELETE 在途时重选同一目标；这次 GET 发生在删除落盘前，仍读回旧角色。
    const reGet = page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/oc_beta'));
    await botRow.click();
    await reGet;
    await expect.poll(() => editor.inputValue()).toBe('Alpha role');
    const groupGetsAtReselect = groupGets;

    // 删除成功：全局 groups 收敛必须发生，当前同目标编辑器必须清空、删除按钮隐藏。
    deleteGate.resolve();
    await expect.poll(() => badge.innerText()).toMatch(/未配置|unconfigured/i);
    expect(groupGets).toBeGreaterThan(groupGetsAtReselect);
    expect(await del.isHidden()).toBe(true);
    await expect.poll(() => editor.inputValue()).toBe('');
  } finally {
    deleteGate.resolve();
    await browser.close();
  }
}, 30000);
