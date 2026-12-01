import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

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
