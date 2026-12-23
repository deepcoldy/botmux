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
        if (path.endsWith('beta')) return route.fulfill({status:betaStatus,json:{...betaResponse, injectMode:'every',dispatchCompletionEnabled:false}});
        return route.fulfill({json:{hasRole:true,content:'First room role',injectMode:'every',dispatchCompletionEnabled:false}});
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
    const oldReply = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/oc_beta'));
    releaseWrite();
    await oldReply;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await editor.inputValue()).toBe('First room role');
    expect(await page.locator('#roles-editor-form').innerText()).not.toMatch(/已保存|saved/i);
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
  let roleGets = 0;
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
        if (req.method() === 'GET') {
          roleGets += 1;
          return route.fulfill({ json: { hasRole, content: stored, injectMode: 'every', dispatchCompletionEnabled: false } });
        }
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

    // 保存在途时重选同一目标：读取必须等第一次写的完整提交结束，不能先读旧值。
    await botRow.click();
    await page.waitForTimeout(200);
    expect(roleGets).toBe(1);
    expect(putGates.map(p => p.content)).toEqual(['first']);
    expect(await save.count()).toBe(0);

    // 放行第一次写；重选读取随后发出并看到 first，第二次保存只能在这之后发起。
    putGates[0].gate.resolve();
    await expect.poll(() => roleGets).toBe(2);
    await expect.poll(() => editor.inputValue()).toBe('first');
    await editor.fill('second');
    await save.click();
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
  let roleGets = 0;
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
        if (req.method() === 'PUT') {
          hasRole = true;
          content = req.postDataJSON().content;
          return route.fulfill({ json: { ok: true, changed: true } });
        }
        if (req.method() === 'GET') {
          roleGets += 1;
          return route.fulfill({ json: { hasRole, content, injectMode: 'every', dispatchCompletionEnabled: false } });
        }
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

    // DELETE 在途时重选同一目标：GET 不得先发出，因此不存在删除前快照晚到复活角色的窗口。
    const roleGetsAtReselect = roleGets;
    await botRow.click();
    await page.waitForTimeout(200);
    expect(roleGets).toBe(roleGetsAtReselect);
    expect(await page.locator('#roles-editor-form').count()).toBe(0);
    const groupGetsAtReselect = groupGets;

    // 删除的 groups 刷新和编辑器提交全部完成后，重选 GET 才读取删除后的空角色。
    deleteGate.resolve();
    await expect.poll(() => badge.innerText()).toMatch(/未配置|unconfigured/i);
    expect(groupGets).toBeGreaterThan(groupGetsAtReselect);
    await expect.poll(() => roleGets).toBe(roleGetsAtReselect + 1);
    await expect.poll(() => editor.inputValue()).toBe('');
    expect(await del.isHidden()).toBe(true);

    // 随后的新保存属于下一代操作，旧 DELETE 不再有任何链外清理可以覆盖它。
    await editor.fill('New role');
    await page.locator('#roles-save').click();
    await expect.poll(() => content).toBe('New role');
    await expect.poll(() => badge.innerText()).toMatch(/已配置|configured/i);
    await expect.poll(() => editor.inputValue()).toBe('New role');
    expect(await del.isVisible()).toBe(true);
  } finally {
    deleteGate.resolve();
    await browser.close();
  }
}, 30000);

it('reads the saved first role when a same-target reselection waited for its PUT', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  const saveGate = deferredGate<void>();
  let saveArrived = false;
  let hasRole = false;
  let content: string | null = null;
  let roleGets = 0;
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') return route.fulfill({ json: { chats: betaGroupFixture(hasRole), bots: [] } });
      if (path === '/api/roles/cli_one/oc_beta') {
        if (req.method() === 'PUT') {
          saveArrived = true;
          await saveGate.promise;
          hasRole = true;
          content = req.postDataJSON().content;
          return route.fulfill({ json: { ok: true, changed: true } });
        }
        if (req.method() === 'GET') {
          roleGets += 1;
          return route.fulfill({ json: { chatId: 'oc_beta', hasRole, content, injectMode: 'every', dispatchCompletionEnabled: false } });
        }
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    await page.locator('.roles-group-row[data-group-id="oc_beta"]').click();
    const botRow = page.locator('.roles-bot-row[data-group-id="oc_beta"]');
    const editor = page.locator('#roles-editor-textarea');
    await botRow.click();
    await editor.waitFor();
    await editor.fill('New role');
    await page.locator('#roles-save').click();
    await expect.poll(() => saveArrived).toBe(true);

    await botRow.click();
    await page.waitForTimeout(200);
    expect(roleGets).toBe(1);
    expect(await page.locator('#roles-editor-form').count()).toBe(0);

    saveGate.resolve();
    await expect.poll(() => roleGets).toBe(2);
    await expect.poll(() => editor.inputValue()).toBe('New role');
    await expect.poll(() => botRow.locator('.roles-badge').first().innerText()).toMatch(/已配置|configured/i);
    expect(await page.locator('#roles-delete').isVisible()).toBe(true);
  } finally {
    saveGate.resolve();
    await browser.close();
  }
}, 30000);

it('does not let an older global refresh restore stale badges across targets', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  const staleRefreshGate = deferredGate<void>();
  let roleAlpha = false;
  let roleBeta = false;
  let staleRefreshStarted = false;
  let staleRefreshHeld = false;
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') {
        const snapshot = { alpha: roleAlpha, beta: roleBeta };
        // Hold A's post-write snapshot (A configured, B not yet configured), while
        // B's later write and refresh are allowed to complete independently.
        if (roleAlpha && !roleBeta && !staleRefreshHeld) {
          staleRefreshHeld = true;
          staleRefreshStarted = true;
          await staleRefreshGate.promise;
        }
        return route.fulfill({ json: { bots: [], chats: [
          { chatId: 'oc_alpha', name: 'alpha', memberBots: [{ larkAppId: 'cli_one', botName: 'Bot', inChat: true, hasRole: snapshot.alpha }] },
          { chatId: 'oc_beta', name: 'beta', memberBots: [{ larkAppId: 'cli_one', botName: 'Bot', inChat: true, hasRole: snapshot.beta }] },
        ] } });
      }
      const roleMatch = path.match(/^\/api\/roles\/cli_one\/(oc_alpha|oc_beta)$/);
      if (roleMatch) {
        const isAlpha = roleMatch[1] === 'oc_alpha';
        if (req.method() === 'PUT') {
          if (isAlpha) roleAlpha = true;
          else roleBeta = true;
          return route.fulfill({ json: { ok: true, changed: true } });
        }
        if (req.method() === 'GET') {
          const hasRole = isAlpha ? roleAlpha : roleBeta;
          return route.fulfill({ json: { chatId: roleMatch[1], hasRole, content: hasRole ? (isAlpha ? 'Role A' : 'Role B') : null, injectMode: 'every', dispatchCompletionEnabled: false } });
        }
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    await page.locator('.roles-group-row[data-group-id="oc_alpha"]').click();
    await page.locator('.roles-group-row[data-group-id="oc_beta"]').click();
    const alphaRow = page.locator('.roles-bot-row[data-group-id="oc_alpha"]');
    const betaRow = page.locator('.roles-bot-row[data-group-id="oc_beta"]');
    const editor = page.locator('#roles-editor-textarea');

    await alphaRow.click();
    await editor.waitFor();
    await editor.fill('Role A');
    await page.locator('#roles-save').click();
    await expect.poll(() => staleRefreshStarted).toBe(true);

    await betaRow.click();
    await editor.waitFor();
    await editor.fill('Role B');
    await page.locator('#roles-save').click();
    await expect.poll(() => roleBeta).toBe(true);
    await expect.poll(() => betaRow.locator('.roles-badge').first().innerText()).toMatch(/已配置|configured/i);

    staleRefreshGate.resolve();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect.poll(() => betaRow.locator('.roles-badge').first().innerText()).toMatch(/已配置|configured/i);
    await expect.poll(() => alphaRow.locator('.roles-badge').first().innerText()).toMatch(/已配置|configured/i);
  } finally {
    staleRefreshGate.resolve();
    await browser.close();
  }
}, 30000);

it('blocks all role edits while delete is pending instead of recreating a hidden role', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  const deleteGate = deferredGate<void>();
  let deleteArrived = false;
  let hasRole = true;
  let content: string | null = 'Alpha role';
  const writes: unknown[] = [];
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') return route.fulfill({ json: { chats: betaGroupFixture(hasRole), bots: [] } });
      if (path === '/api/roles/cli_one/oc_beta') {
        if (req.method() === 'DELETE') {
          deleteArrived = true;
          await deleteGate.promise;
          hasRole = false;
          content = null;
          return route.fulfill({ json: { ok: true, existed: true, changed: true } });
        }
        if (req.method() === 'PUT') {
          writes.push(req.postDataJSON());
          return route.fulfill({ json: { ok: true, changed: true } });
        }
        if (req.method() === 'GET') return route.fulfill({ json: { chatId: 'oc_beta', hasRole, content, injectMode: 'every', dispatchCompletionEnabled: false } });
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    const botRow = page.locator('.roles-bot-row[data-group-id="oc_beta"]');
    await botRow.click();
    const editor = page.locator('#roles-editor-textarea');
    await expect.poll(() => editor.inputValue()).toBe('Alpha role');
    await editor.fill('Recreated by later save');
    await page.locator('#roles-delete').click();
    await page.locator('.confirm-modal-dialog .btn-danger').click();
    await expect.poll(() => deleteArrived).toBe(true);

    expect(await editor.isDisabled()).toBe(true);
    expect(await page.locator('#roles-save').isDisabled()).toBe(true);
    expect(await page.locator('#roles-editor-reply-privately').isDisabled()).toBe(true);
    expect(await page.locator('#roles-editor-dispatch-completion-enabled').isDisabled()).toBe(true);
    expect(await page.locator('#roles-editor-inject-mode [role="combobox"]').getAttribute('aria-disabled')).toBe('true');

    deleteGate.resolve();
    await expect.poll(() => botRow.locator('.roles-badge').first().innerText()).toMatch(/未配置|unconfigured/i);
    await expect.poll(() => page.locator('#roles-editor-form').count()).toBe(0);
    expect(writes).toEqual([]);
    expect(content).toBeNull();
  } finally {
    deleteGate.resolve();
    await browser.close();
  }
}, 30000);

it('keeps the values from a successful full save after older setting writes fail', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  page.setDefaultTimeout(4000);
  const injectGate = deferredGate<void>();
  const dispatchGate = deferredGate<void>();
  let injectArrived = false;
  let dispatchArrived = false;
  let serverInject = 'every';
  let serverContent = 'Role';
  let serverDispatch = false;
  const requests: any[] = [];
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') return route.fulfill({ json: { chats: betaGroupFixture(true), bots: [] } });
      if (path === '/api/roles/cli_one/oc_beta') {
        if (req.method() === 'PUT') {
          const body = req.postDataJSON();
          requests.push(body);
          if (body.content !== undefined) {
            serverContent = body.content;
            serverInject = body.injectMode;
            serverDispatch = body.dispatchCompletionEnabled;
            return route.fulfill({ json: { ok: true, changed: true } });
          }
          if (body.injectMode !== undefined) {
            injectArrived = true;
            await injectGate.promise;
            return route.fulfill({ status: 503, json: { ok: false } });
          }
          if (body.dispatchCompletionEnabled !== undefined) {
            dispatchArrived = true;
            await dispatchGate.promise;
            return route.fulfill({ status: 503, json: { ok: false } });
          }
        }
        if (req.method() === 'GET') return route.fulfill({ json: { chatId: 'oc_beta', hasRole: true, content: serverContent, injectMode: serverInject, dispatchCompletionEnabled: serverDispatch } });
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    await page.locator('.roles-bot-row[data-group-id="oc_beta"]').click();
    const editor = page.locator('#roles-editor-textarea');
    await editor.waitFor();
    const injectTrigger = page.locator('#roles-editor-inject-mode [role="combobox"]');
    await expect.poll(() => injectTrigger.getAttribute('aria-haspopup')).toBe('listbox');
    await injectTrigger.click();
    await page.getByRole('option', { name: /仅首轮注入一次|Only once/ }).click();
    await expect.poll(() => injectArrived).toBe(true);
    await page.locator('#roles-editor-dispatch-completion-enabled').click();
    await editor.fill('Saved after failed settings');
    await page.locator('#roles-save').click();

    injectGate.resolve();
    await expect.poll(() => dispatchArrived).toBe(true);
    dispatchGate.resolve();
    await expect.poll(() => requests).toHaveLength(3);
    await expect.poll(() => page.locator('#roles-save').isEnabled()).toBe(true);

    expect(requests[0]).toEqual({ injectMode: 'once' });
    expect(requests[1]).toEqual({ dispatchCompletionEnabled: true });
    expect(requests[2]).toMatchObject({ content: 'Saved after failed settings', injectMode: 'once', dispatchCompletionEnabled: true });
    expect(serverInject).toBe('once');
    expect(serverDispatch).toBe(true);
    await expect.poll(() => injectTrigger.innerText()).toMatch(/仅首轮注入一次|Only once/);
    expect(await page.locator('#roles-editor-dispatch-completion-enabled').isChecked()).toBe(true);
  } finally {
    injectGate.resolve();
    dispatchGate.resolve();
    await browser.close();
  }
}, 30000);

it('does not overwrite a newer field edit when the preceding full save completes', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  const saveGate = deferredGate<void>();
  let saveArrived = false;
  let injectArrived = false;
  let serverInject = 'every';
  let serverContent = 'Role';
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') return route.fulfill({ json: { chats: betaGroupFixture(true), bots: [] } });
      if (path === '/api/roles/cli_one/oc_beta') {
        if (req.method() === 'PUT') {
          const body = req.postDataJSON();
          if (body.content !== undefined) {
            saveArrived = true;
            await saveGate.promise;
            serverContent = body.content;
            serverInject = body.injectMode;
            return route.fulfill({ json: { ok: true, changed: true } });
          }
          if (body.injectMode !== undefined) {
            injectArrived = true;
            serverInject = body.injectMode;
            return route.fulfill({ json: { ok: true, changed: false } });
          }
        }
        if (req.method() === 'GET') return route.fulfill({ json: { chatId: 'oc_beta', hasRole: true, content: serverContent, injectMode: serverInject, dispatchCompletionEnabled: false } });
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    await page.locator('.roles-bot-row[data-group-id="oc_beta"]').click();
    const editor = page.locator('#roles-editor-textarea');
    await editor.waitFor();
    await editor.fill('Saved before a newer setting edit');
    await page.locator('#roles-save').click();
    await expect.poll(() => saveArrived).toBe(true);

    const injectTrigger = page.locator('#roles-editor-inject-mode [role="combobox"]');
    await expect.poll(() => injectTrigger.getAttribute('aria-haspopup')).toBe('listbox');
    await injectTrigger.click();
    await page.getByRole('option', { name: /仅首轮注入一次|Only once/ }).click();
    await expect.poll(() => injectTrigger.innerText()).toMatch(/仅首轮注入一次|Only once/);
    saveGate.resolve();

    await expect.poll(() => injectArrived).toBe(true);
    await expect.poll(() => serverInject).toBe('once');
    await expect.poll(() => injectTrigger.innerText()).toMatch(/仅首轮注入一次|Only once/);
  } finally {
    saveGate.resolve();
    await browser.close();
  }
}, 30000);

it('retains the last good group tree when a newer post-write refresh is HTTP 503', async () => {
  const { browser, page, entryJs } = await launchRolesPageWithConfirm();
  const staleRefreshGate = deferredGate<void>();
  let roleAlpha = false;
  let roleBeta = false;
  let staleRefreshStarted = false;
  let staleRefreshHeld = false;
  let failedRefresh = false;
  try {
    await page.route('http://groups.test/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/entry.js"></script>' });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: entryJs });
      if (path === '/api/groups') {
        const snapshot = { alpha: roleAlpha, beta: roleBeta };
        if (roleBeta) {
          failedRefresh = true;
          return route.fulfill({ status: 503, json: { chats: [], bots: [], error: 'upstream_unavailable' } });
        }
        if (roleAlpha && !roleBeta && !staleRefreshHeld) {
          staleRefreshHeld = true;
          staleRefreshStarted = true;
          await staleRefreshGate.promise;
        }
        return route.fulfill({ json: { bots: [], chats: [
          { chatId: 'oc_alpha', name: 'alpha', memberBots: [{ larkAppId: 'cli_one', botName: 'Bot', inChat: true, hasRole: snapshot.alpha }] },
          { chatId: 'oc_beta', name: 'beta', memberBots: [{ larkAppId: 'cli_one', botName: 'Bot', inChat: true, hasRole: snapshot.beta }] },
        ] } });
      }
      const roleMatch = path.match(/^\/api\/roles\/cli_one\/(oc_alpha|oc_beta)$/);
      if (roleMatch) {
        const isAlpha = roleMatch[1] === 'oc_alpha';
        if (req.method() === 'PUT') {
          if (isAlpha) roleAlpha = true;
          else roleBeta = true;
          return route.fulfill({ json: { ok: true, changed: true } });
        }
        if (req.method() === 'GET') {
          const hasRole = isAlpha ? roleAlpha : roleBeta;
          return route.fulfill({ json: { chatId: roleMatch[1], hasRole, content: hasRole ? (isAlpha ? 'Role A' : 'Role B') : null, injectMode: 'every', dispatchCompletionEnabled: false } });
        }
      }
      return route.fulfill({ json: { profiles: [], entries: [], bots: [], chats: [] } });
    });
    await page.goto('http://groups.test/');
    await page.locator('.roles-group-row[data-group-id="oc_alpha"]').click();
    await page.locator('.roles-group-row[data-group-id="oc_beta"]').click();
    const alphaRow = page.locator('.roles-bot-row[data-group-id="oc_alpha"]');
    const betaRow = page.locator('.roles-bot-row[data-group-id="oc_beta"]');
    const editor = page.locator('#roles-editor-textarea');

    await alphaRow.click();
    await editor.waitFor();
    await editor.fill('Role A');
    await page.locator('#roles-save').click();
    await expect.poll(() => staleRefreshStarted).toBe(true);

    await betaRow.click();
    await editor.waitFor();
    await editor.fill('Role B');
    await page.locator('#roles-save').click();
    await expect.poll(() => failedRefresh).toBe(true);
    await expect.poll(() => page.locator('#roles-save').isEnabled()).toBe(true);

    staleRefreshGate.resolve();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await page.locator('.roles-group-row').count()).toBe(2);
    expect(await alphaRow.isVisible()).toBe(true);
    expect(await betaRow.isVisible()).toBe(true);
    expect(await page.locator('#roles-editor-textarea').inputValue()).toBe('Role B');
    expect(roleAlpha).toBe(true);
    expect(roleBeta).toBe(true);
  } finally {
    staleRefreshGate.resolve();
    await browser.close();
  }
}, 30000);
