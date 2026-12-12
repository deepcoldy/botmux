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
      import { SchedulePersonalRunAuthorizationPanel } from './src/dashboard/web/schedule-personal-run-authorization.tsx';
      import { ModalDialog } from './src/dashboard/web/modal-dialog.tsx';
      import { SchedulesPage, ScheduleFormModal } from './src/dashboard/web/schedules-page.tsx';
      import { store } from './src/dashboard/web/store.ts';
      const key = id => 'sha256:' + (id === 'task01' ? 'a' : 'b').repeat(64);
      window.calls = []; window.pendingReads = []; window.holdReads = false;
      window.readSchedule = id => store.schedules.get(id);
      window.applyScheduleEvent = (type,body) => store.applySse(type,body);
      window.mountScheduleList = () => {
        const base={schedule:'every 1h',parsed:{kind:'interval',display:'every 1h'},enabled:true,prompt:'query',larkAppId:'cli_task',chatId:'oc_task',personalRunAuthorizationTaskKey:key('task01')};
        store.replaceSnapshot([], [
          {...base,id:'mixed',name:'Mixed task',personalRunAuthorizationMode:'mixed'},
          {...base,id:'native',name:'Native task'},
          {...base,id:'old-grant',name:'Retained grant',personalRunAuthorizationMode:'revoke-only'},
        ]);
        createRoot(document.getElementById('list')).render(<SchedulesPage />);
      };
      window.mountCreationForm = mixed => createRoot(document.getElementById('list')).render(<ScheduleFormModal
        open={true} editing={null} error={null} bots={[{larkAppId:'cli_task',botName:'Test bot',triggerUserAuth:{enabled:mixed,tools:['bytedcli'],capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}}]}
        tr={createDashboardTranslator('zh')} onClose={()=>{}} onSubmit={()=>{}} />);
      window.authorization = {enabled:false,revision:null,taskKey:key('task01'),canEnable:true,canDisable:false};
      window.fetch = async (input, init = {}) => {
        const method = init.method || 'GET';
        window.calls.push({url:String(input),method,body:init.body && JSON.parse(init.body),csrf:new Headers(init.headers).get('x-botmux-csrf')});
        if (String(input) === '/api/bots') return Response.json({bots:[{larkAppId:'cli_task',botName:'Test bot',triggerUserAuth:{enabled:true,tools:['bytedcli'],capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}}]});
        if (String(input).startsWith('/api/groups')) return Response.json({bots:[],chats:[{chatId:'oc_task',name:'Test group',memberBots:[{larkAppId:'cli_task',inChat:true}]}]});
        if (String(input).startsWith('/api/schedules/calendars')) return Response.json({calendars:[]});
        if (method === 'PATCH') {
          const body = JSON.parse(init.body);
          window.authorization = {...window.authorization,enabled:false,taskKey:key('task02'),canEnable:true,canDisable:false,
            revision:'22222222-2222-4222-8222-222222222222'};
          const response = Response.json({ok:true,task:{id:'mixed',name:'Mixed task',schedule:'every 1h',
            parsed:{kind:'interval',display:'every 1h'},enabled:true,prompt:body.prompt,larkAppId:'cli_task',chatId:'oc_task',
            personalRunAuthorizationTaskKey:key('task02'),personalRunAuthorizationMode:'mixed'}});
          if (window.holdPatch) {
            window.patchStarted = true;
            await new Promise(resolve => window.releasePatch = () => resolve(response));
          } else {
            // Real servers publish the same derived fields; let the response win
            // the ordinary path, then merge the equivalent SSE observation.
            setTimeout(() => store.applySse('schedule.updated',{id:'mixed',patch:{prompt:body.prompt,
              personalRunAuthorizationTaskKey:key('task02'),personalRunAuthorizationMode:'mixed'}}),0);
          }
          return response;
        }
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
        return <ModalDialog open={open} onRequestClose={()=>setOpen(false)} className="schedule-form-dialog">
          <div className="schedule-form-dialog-content"><div className="schedule-form-body">
          <SchedulePersonalRunAuthorizationPanel open={open}
          schedule={{id,larkAppId:'cli_task',name:'告警巡检',prompt:'查询最近一周告警，汇总异常并生成报告。',personalRunAuthorizationTaskKey:key(id)}}
          tr={createDashboardTranslator('zh')} />
          </div><button type="button" data-action="personal-auth-close" onClick={()=>setOpen(false)}>Close</button></div>
        </ModalDialog>;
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
    await page.addStyleTag({content:readFileSync('src/dashboard/web/design-tokens.css','utf8')});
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
  it('moves authorization from the list into the task editor and hides it for native tasks',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>(window as any).mountScheduleList());
    await page.locator('.schedule-list-row[data-id="native"]').waitFor();
    expect(await page.locator('.schedule-list-row [data-action="personal-run-authorization"]').count()).toBe(0);
    await page.locator('.schedule-list-row[data-id="mixed"] .schedule-edit-button').click();
    const editor=page.locator('.schedule-form-dialog[open]');
    await expect.poll(()=>editor.locator('[data-action="personal-auth-enable"]').isEnabled()).toBe(true);
    await editor.locator('[data-action="personal-auth-enable"]').click();
    await expect.poll(()=>editor.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
    expect((await page.evaluate(()=>(window as any).calls.find((c:any)=>c.method==='PUT'))).url).toBe('/api/bots/cli_task/schedules/mixed/personal-run-authorization');
    await page.setViewportSize({width:390,height:600});
    const box=await editor.boundingBox();
    expect(box!.width).toBeLessThanOrEqual(390); expect(box!.height).toBeLessThanOrEqual(600);
    expect(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth)).toBe(true);
    await editor.locator('.schedule-personal-auth-panel').scrollIntoViewIfNeeded();
    await page.screenshot({path:'/tmp/botmux-schedule-authorization-editor.png'});
    await editor.locator('.schedule-form-cancel').click();
    await page.locator('.schedule-list-row[data-id="native"] .schedule-edit-button').click();
    expect(await page.locator('.schedule-form-dialog[open] .schedule-personal-auth-panel').count()).toBe(0);
  });
  it('requires saving edits before granting, and still permits revocation of saved authorization',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>(window as any).mountScheduleList());
    await page.locator('.schedule-list-row[data-id="mixed"] .schedule-edit-button').click();
    const editor=page.locator('.schedule-form-dialog[open]');
    const enable=editor.locator('[data-action="personal-auth-enable"]');
    await expect.poll(()=>enable.isEnabled()).toBe(true);
    await editor.locator('textarea').first().fill('Changed work');
    expect(await enable.isDisabled()).toBe(true);
    expect(await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.method==='PUT').length)).toBe(0);
    await editor.locator('textarea').first().fill('query');
    await expect.poll(()=>enable.isEnabled()).toBe(true);
    await enable.click();
    const revoke=editor.locator('[data-action="personal-auth-revoke"]');
    await expect.poll(()=>revoke.isEnabled()).toBe(true);
    await editor.locator('textarea').first().fill('Changed work');
    expect(await revoke.isEnabled()).toBe(true);
    await revoke.click();
    await expect.poll(()=>enable.isDisabled()).toBe(true);
    const writes=await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.method==='PUT'));
    expect(writes.map((c:any)=>c.body.enabled)).toEqual([true,false]);
  });
  it('keeps non-mixed retained grants revocable without offering a new grant',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>{const w=window as any;w.authorization={...w.authorization,enabled:true,canDisable:true};w.mountScheduleList();});
    await page.locator('.schedule-list-row[data-id="old-grant"] .schedule-edit-button').click();
    const editor=page.locator('.schedule-form-dialog[open]');
    const revoke=editor.locator('[data-action="personal-auth-revoke"]');
    await expect.poll(()=>revoke.isEnabled()).toBe(true);
    await revoke.click();
    await expect.poll(()=>editor.locator('[data-auth-enabled="false"]').count()).toBe(1);
    expect(await editor.locator('[data-action="personal-auth-enable"]').count()).toBe(0);
  });
  it('keeps authorization writes pending across editor remounts and prevents overlapping saves',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>{const w=window as any;w.holdWrites=true;w.mountScheduleList();});
    const edit=page.locator('.schedule-list-row[data-id="mixed"] .schedule-edit-button');
    await edit.click();
    const editor=page.locator('.schedule-form-dialog[open]');
    await expect.poll(()=>editor.locator('[data-action="personal-auth-enable"]').isEnabled()).toBe(true);
    await editor.locator('[data-action="personal-auth-enable"]').click();
    expect(await editor.locator('.schedule-form-submit').isDisabled()).toBe(true);
    await editor.locator('.schedule-form-cancel').click();
    await edit.click();
    await expect.poll(()=>editor.locator('[data-action="personal-auth-revoke"]').isDisabled()).toBe(true);
    expect(await editor.locator('.schedule-form-submit').isDisabled()).toBe(true);
    await page.evaluate(()=>(window as any).finishWrite());
    await expect.poll(()=>editor.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
    expect(await editor.locator('.schedule-form-submit').isEnabled()).toBe(true);
    expect(await page.evaluate(()=>(window as any).calls.filter((c:any)=>c.method==='PUT').length)).toBe(1);
  });
  it.each([true,false])('explains automatic personal authorization only for mixed-mode creation (%s)',async mixed=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(mixed=>(window as any).mountCreationForm(mixed),mixed);
    const editor=page.locator('.schedule-form-dialog[open]');
    await editor.waitFor();
    expect(await editor.locator('.schedule-personal-auth-panel').count()).toBe(mixed?1:0);
    expect(await editor.locator('[data-action="personal-auth-enable"]').count()).toBe(0);
  });
  it('allows reauthorization immediately after saving edited work and reopening',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>(window as any).mountScheduleList());
    const edit=page.locator('.schedule-list-row[data-id="mixed"] .schedule-edit-button');
    await edit.click();
    const editor=page.locator('.schedule-form-dialog[open]');
    await expect.poll(()=>editor.locator('[data-action="personal-auth-enable"]').isEnabled()).toBe(true);
    await editor.locator('[data-action="personal-auth-enable"]').click();
    await expect.poll(()=>editor.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
    await editor.locator('textarea').first().fill('Changed work');
    await editor.locator('.schedule-form-submit').click();
    await expect.poll(()=>page.locator('.schedule-form-dialog[open]').count()).toBe(0);
    await edit.click();
    await editor.locator('[data-auth-enabled="false"]').waitFor();
    await expect.poll(()=>editor.locator('[data-action="personal-auth-enable"]').isEnabled()).toBe(true);
    expect(await editor.locator('[role="alert"]').count()).toBe(0);
    await editor.locator('[data-action="personal-auth-enable"]').click();
    await expect.poll(()=>editor.locator('[data-action="personal-auth-revoke"]').isEnabled()).toBe(true);
  });
  it('does not let a delayed PATCH response overwrite a newer SSE observation',async()=>{
    await page.locator('[data-action="personal-auth-close"]').click();
    await page.evaluate(()=>(window as any).mountScheduleList());
    await page.locator('.schedule-list-row[data-id="mixed"] .schedule-edit-button').click();
    const editor=page.locator('.schedule-form-dialog[open]');
    await editor.locator('textarea').first().fill('older delayed response');
    await page.evaluate(()=>{(window as any).holdPatch=true;});
    await editor.locator('.schedule-form-submit').click();
    await expect.poll(()=>page.evaluate(()=>(window as any).patchStarted===true)).toBe(true);
    await page.evaluate(()=>{
      const w=window as any;
      // A different tab publishes newer work before the old response arrives.
      w.applyScheduleEvent('schedule.updated',{id:'mixed',patch:{prompt:'newer SSE edit',
        personalRunAuthorizationTaskKey:'sha256:'+'c'.repeat(64),personalRunAuthorizationMode:'mixed'}});
      w.releasePatch();
    });
    await expect.poll(()=>page.locator('.schedule-form-dialog[open]').count()).toBe(0);
    const row=await page.evaluate(()=>(window as any).readSchedule('mixed'));
    expect(row.prompt).toBe('newer SSE edit');
    expect(row.personalRunAuthorizationTaskKey).toBe('sha256:'+'c'.repeat(64));
  });
});
