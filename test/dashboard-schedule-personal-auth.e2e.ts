import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

// 非文本断言：真实 TSX 和 CSS 交给 Chromium，验证操作与布局。
describe('schedule personal execution consent dialog', () => {
  let browser: Browser, page: Page, script: string;
  beforeAll(async () => {
    script = (await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { createDashboardTranslator } from './src/dashboard/web/i18n.ts';
      import { SchedulePersonalRunAuthorizationDialog } from './src/dashboard/web/schedule-personal-run-authorization.tsx';
      import { SchedulesPage } from './src/dashboard/web/schedules-page.tsx';
      import { store } from './src/dashboard/web/store.ts';
      const key = id => 'sha256:' + (id === 'task01' ? 'a' : 'b').repeat(64);
      window.calls = []; window.pendingReads = []; window.holdReads = false;
      window.mountScheduleList = () => {
        const base={schedule:'every 1h',parsed:{kind:'interval',display:'every 1h'},enabled:true,prompt:'query',larkAppId:'cli_task',chatId:'oc_task'};
        store.replaceSnapshot([], [
          {...base,id:'mixed',name:'Mixed task',personalRunAuthorizationMode:'mixed'},
          {...base,id:'native',name:'Native task'},
          {...base,id:'old-grant',name:'Retained grant',personalRunAuthorizationMode:'revoke-only'},
        ]);
        createRoot(document.getElementById('list')).render(<SchedulesPage />);
      };
      window.authorization = {enabled:false,revision:null,taskKey:key('task01'),canEnable:true,canDisable:false};
      window.fetch = async (input, init = {}) => {
        const method = init.method || 'GET';
        window.calls.push({url:String(input),method,body:init.body && JSON.parse(init.body),csrf:new Headers(init.headers).get('x-botmux-csrf')});
        if (method === 'PUT') {
          const body = JSON.parse(init.body);
          window.authorization = {...window.authorization,enabled:body.enabled,revision:'11111111-1111-4111-8111-111111111111',canDisable:body.enabled};
          if (window.uncertainWrite) throw new Error('connection lost after commit');
          if (window.holdWrites) await new Promise(resolve => window.finishWrite = resolve);
        } else if (window.holdReads) {
          return await new Promise(resolve => window.pendingReads.push(() => resolve(Response.json({ok:true,authorization:{...window.authorization}}))));
        }
        return Response.json({ok:true,authorization:{...window.authorization}});
      };
      function Fixture() {
        const [id,setId] = useState('task01'); const [open,setOpen] = useState(true);
        window.selectTask = id => { setId(id); setOpen(true); };
        return <SchedulePersonalRunAuthorizationDialog open={open}
          schedule={{id,larkAppId:'cli_task',name:'告警巡检',prompt:'查询最近一周告警，汇总异常并生成报告。',personalRunAuthorizationTaskKey:key(id)}}
          tr={createDashboardTranslator('zh')} onClose={() => setOpen(false)} />;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    ` }, bundle: true, write: false, format: 'iife', platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' } })).outputFiles[0]!.text;
    browser = await chromium.launch({headless:true, executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      || ['/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'].find(existsSync), args:['--no-sandbox']});
  });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    page = await browser.newPage({viewport:{width:720,height:800}});
    page.setDefaultTimeout(5000);
    await page.setContent('<meta name="botmux-csrf" content="test-ticket"><div id="root"></div><div id="list"></div>');
    await page.addStyleTag({content:readFileSync('src/dashboard/web/style.css','utf8')});
    await page.addScriptTag({content:script});
    await page.locator('dialog[open]').waitFor();
    await expect.poll(() => page.locator('[data-action="personal-auth-enable"]').isEnabled()).toBe(true);
  });
  afterEach(async () => { await page?.close(); });

  it('sends only the reviewed task and revision and shows confirmed grant and revoke', async () => {
    const read = await page.evaluate(() => (window as any).calls[0]);
    expect(read).toMatchObject({ url:'/api/bots/cli_task/schedules/task01/personal-run-authorization/status',
      method:'POST',body:{},csrf:'test-ticket' });
    await page.locator('[data-action="personal-auth-enable"]').click();
    await expect.poll(() => page.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
    const writes = await page.evaluate(() => (window as any).calls.filter((c:any) => c.method === 'PUT'));
    expect(writes).toEqual([{url:'/api/bots/cli_task/schedules/task01/personal-run-authorization',method:'PUT',
      body:{enabled:true,taskKey:'sha256:'+'a'.repeat(64),revision:null},csrf:'test-ticket'}]);
    await page.locator('[data-action="personal-auth-revoke"]').click();
    await expect.poll(() => page.locator('[data-auth-enabled="false"]').count()).toBe(1);
  });
  it('keeps consent disabled without a verified matching person', async () => {
    await page.evaluate(() => { (window as any).authorization.canEnable=false; (window as any).authorization.reason='dashboard_person_required'; });
    await page.locator('[data-action="personal-auth-refresh"]').click();
    await expect.poll(() => page.locator('[data-action="personal-auth-enable"]').isDisabled()).toBe(true);
    expect(await page.evaluate(() => (window as any).calls.filter((c:any) => c.method==='PUT').length)).toBe(0);
  });
  it('refuses to authorize work changed since the row was reviewed', async () => {
    await page.evaluate(() => { (window as any).authorization.taskKey='sha256:'+'c'.repeat(64); });
    await page.locator('[data-action="personal-auth-refresh"]').click();
    await expect.poll(() => page.locator('[data-action="personal-auth-enable"]').isDisabled()).toBe(true);
    expect(await page.evaluate(() => (window as any).calls.filter((c:any) => c.method==='PUT').length)).toBe(0);
  });
  it('ignores a late response for a previous selected task', async () => {
    await page.evaluate(() => { (window as any).holdReads=true; });
    await page.locator('[data-action="personal-auth-refresh"]').click();
    await expect.poll(() => page.evaluate(() => (window as any).pendingReads.length)).toBe(1);
    await page.evaluate(() => { (window as any).selectTask('task02'); });
    await expect.poll(() => page.evaluate(() => (window as any).pendingReads.length)).toBe(2);
    await page.evaluate(() => { const w=window as any; w.authorization.taskKey='sha256:'+'b'.repeat(64); w.pendingReads[1](); });
    await expect.poll(() => page.locator('[data-action="personal-auth-enable"]').isEnabled()).toBe(true);
    await page.evaluate(() => { const w=window as any; w.authorization.taskKey='sha256:'+'a'.repeat(64); w.authorization.canEnable=false; w.pendingReads[0](); });
    await page.locator('[data-action="personal-auth-enable"]').click();
    expect((await page.evaluate(() => (window as any).calls.find((c:any) => c.method==='PUT'))).body.taskKey).toBe('sha256:'+'b'.repeat(64));
  });
  it('reconciles a lost mutation response through a status query without retrying the write', async () => {
    await page.evaluate(() => { (window as any).uncertainWrite=true; });
    await page.locator('[data-action="personal-auth-enable"]').click();
    await expect.poll(() => page.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
    expect((await page.evaluate(() => (window as any).calls.map((c:any) => c.method))).join(',')).toBe('POST,PUT,POST');
  });
  it('keeps an accepted write pending across close and reopen, preventing a duplicate grant', async () => {
    await page.evaluate(() => { (window as any).holdWrites=true; });
    await page.locator('[data-action="personal-auth-enable"]').click();
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(() => { (window as any).selectTask('task01'); });
    await expect.poll(() => page.locator('[data-action="personal-auth-revoke"]').isDisabled()).toBe(true);
    await page.evaluate(() => { (window as any).finishWrite(); });
    await expect.poll(() => page.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
    expect(await page.evaluate(() => (window as any).calls.filter((c:any) => c.method==='PUT').length)).toBe(1);
  });
  it('fits a narrow viewport and records a review screenshot', async () => {
    await page.setViewportSize({width:390,height:600});
    const box=await page.locator('dialog[open]').boundingBox();
    expect(box!.width).toBeLessThanOrEqual(390); expect(box!.height).toBeLessThanOrEqual(600);
    expect(await page.locator('dialog').evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
    await page.screenshot({path:'/tmp/botmux-schedule-personal-authorization.png'});
  });
  it('shows authorization only for mixed mode and retains an explicit revocation entry',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>(window as any).mountScheduleList());
    await page.locator('.schedule-list-row[data-id="native"]').waitFor();
    expect(await page.locator('.schedule-list-row[data-id="mixed"] [data-action="personal-run-authorization"]').count()).toBe(1);
    expect(await page.locator('.schedule-list-row[data-id="native"] [data-action="personal-run-authorization"]').count()).toBe(0);
    const retained=page.locator('.schedule-list-row[data-id="old-grant"] [data-action="personal-run-authorization"]');
    expect(await retained.count()).toBe(1);
    expect(await retained.textContent()).toBe(createDashboardTranslator('zh')('schedules.personalAuth.revoke'));
    await page.setViewportSize({width:720,height:1100});
    await expect.poll(()=>page.locator('dialog[open]').count()).toBe(0);
    await page.evaluate(()=>document.getAnimations().forEach(a=>{try{a.finish();}catch{}}));
    await page.screenshot({path:'/tmp/botmux-schedule-authorization-modes.png',fullPage:true});
  });
});
