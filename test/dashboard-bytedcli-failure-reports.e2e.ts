import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { createBytedcliFailurePolicy } from '../src/services/bytedcli-failure-policy.js';
import { BytedcliFailureReports } from '../src/services/bytedcli-failure-reports.js';
import { handleBytedcliFailureReportsApi } from '../src/dashboard/bytedcli-failure-reports-api.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { appendBytedcliInvocation, bytedcliInvocationRoot } from '../src/core/bytedcli-invocation-audit.js';
import { readDashboardBytedcliAudit } from '../src/dashboard/bytedcli-audit-api.js';

// 非文本断言：真实页面、API、报告组件和配置写入在浏览器中验证；源码 CSS 仅作为浏览器资源。
it('queries filtered periods and registers one or several commands on desktop and mobile',async()=>{
  const root=mkdtempSync(join(tmpdir(),'failure-report-browser-'));vi.stubEnv('HOME',root);
  mkdirSync(join(root,'.botmux'),{mode:0o700});const botsPath=join(root,'.botmux','bots.json');vi.stubEnv('BOTS_CONFIG',botsPath);
  const bots=[{larkAppId:'cli_demo',larkAppSecret:'fixture-secret',cliId:'codex',triggerUserAuth:{enabled:true,capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}},
    {larkAppId:'cli_other',larkAppSecret:'other-secret',cliId:'claude',triggerUserAuth:{enabled:true,capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}}];
  const now=Date.parse('2026-12-19T12:00:00Z');
  const base:BytedcliInvocationView={schema:'botmux.bytedcli-invocation.v1',phase:'result',botAppId:'cli_demo',sessionId:'session-A',requestId:'create',timestamp:'2026-12-19T10:00:00Z',
    executionMode:'mixed',executionIdentity:'actor',success:false,operationId:'codebase.mr.create',effect:'write',command:['codebase','mr','create','--repo','demo/service','--title','release']};
  const rows=[base,{...base,requestId:'close',executionIdentity:'none' as const,operationId:'codebase.mr.close',command:['codebase','mr','close','42','--repo','demo/service']},
    {...base,requestId:'machine',executionIdentity:'machine' as const,operationId:'codebase.repo.get',effect:'read' as const,command:['codebase','repo','get','demo/service']},
    {...base,requestId:'undeclared',operationId:'unknown.'+'a'.repeat(64),command:['example','item','get']},
    {...base,requestId:'other',botAppId:'cli_other',operationId:'codebase.mr.close',command:['codebase','mr','close','43','--repo','demo/other']},
    {...base,requestId:'earlier',timestamp:'2026-12-17T10:00:00Z'},
    {...base,requestId:'success',success:true,operationId:'codebase.repo.get',executionIdentity:'machine' as const,effect:'read' as const,command:['codebase','repo','get','demo/service']},
    {...base,requestId:'uncertain',success:null,operationId:'codebase.mr.close',executionIdentity:'none' as const,command:['codebase','mr','close','44']}];
  const audit=bytedcliInvocationRoot(root,'session-A');mkdirSync(audit,{recursive:true,mode:0o700});
  for(const {operationId:_operationId,effect:_effect,...row} of rows)appendBytedcliInvocation(audit,row);
  const bundle=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:"import {renderBytedcliAuditPage} from './src/dashboard/web/bytedcli-audit-page.tsx';renderBytedcliAuditPage(document.getElementById('root'));"},
    bundle:true,write:false,platform:'browser',format:'esm',jsx:'automatic',loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'}});
  const css=readFileSync('src/dashboard/web/design-tokens.css','utf8')+readFileSync('src/dashboard/web/bytedcli-audit.css','utf8');
  const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE?{executablePath:process.env.BOTMUX_TEST_BROWSER_EXECUTABLE}:{})});
  try{
    for(const width of [1280,390]){
      writeFileSync(botsPath,JSON.stringify(bots),{mode:0o600});const policy=createBytedcliFailurePolicy('cli_demo',botsPath);
      const reports=new BytedcliFailureReports('cli_demo',{scan:()=>rows,policy:policy.read,apply:policy.apply,now:()=>now,scenario:()=>({text:'示例发布需求',source:'会话输入'}),commitEvidenceSync:(_items,commit)=>commit()});
      const otherPolicy=createBytedcliFailurePolicy('cli_other',botsPath),otherReports=new BytedcliFailureReports('cli_other',{scan:()=>rows,policy:otherPolicy.read,apply:otherPolicy.apply,now:()=>now,scenario:()=>({text:'其他机器人示例'}),commitEvidenceSync:(_items,commit)=>commit()});
      const context=await browser.newContext({viewport:{width,height:1100},reducedMotion:'reduce',timezoneId:'Pacific/Honolulu'}),writes:any[]=[],queries:any[]=[],auditQueries:URL[]=[],errors:string[]=[];
      await context.addInitScript((at:number)=>{Date.now=()=>at;localStorage.setItem('botmux.dashboard.locale','zh');},now);
      let hold=false,failNextQuery=false,release:()=>void=()=>{},held:Promise<void>;
      await context.route('http://failure-report.test/**',async route=>{
        const request=route.request(),url=new URL(request.url());
        if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>'});
        if(url.pathname==='/entry.js')return route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text});
        if(url.pathname==='/style.css')return route.fulfill({contentType:'text/css',body:css});
        if(url.pathname==='/api/bots')return route.fulfill({json:{bots:[{larkAppId:'cli_demo',botName:'示例机器人'},{larkAppId:'cli_other',botName:'其他示例机器人'}]}});
        if(url.pathname==='/api/bytedcli-audit'){
          auditQueries.push(url);return route.fulfill({json:readDashboardBytedcliAudit(url,root,join(root,'missing-broker'))});
        }
        if(url.pathname.startsWith('/api/bytedcli-failure-reports/')){
          const body=request.postDataJSON();expect(request.headers()['x-botmux-csrf']).toBe('fixture-csrf');
          if(url.pathname.endsWith('/register'))writes.push({bot:url.searchParams.get('bot'),body});else queries.push(body);
          if(failNextQuery&&url.pathname.endsWith('/query')){failNextQuery=false;return route.fulfill({status:503,json:{error:'bytedcli_report_unavailable'}});}
          let status=0,output='';
          await handleBytedcliFailureReportsApi({method:request.method()} as never,{writeHead:(code:number)=>{status=code;},end:(data:string)=>{output=data;}} as never,url,
            {hostAdmin:true,csrfValid:true,dataDir:root,reports:url.searchParams.get('bot')==='cli_other'?otherReports:reports,validateBot:()=>{},readBody:async()=>body});
          if(hold&&url.pathname.endsWith('/query')&&url.searchParams.get('bot')==='cli_demo'){hold=false;await held;}
          return route.fulfill({status,contentType:'application/json',body:output});
        }
        return route.fulfill({status:404});
      });
      const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));await page.goto('http://failure-report.test/#/bytedcli-audit');
      const waitReport=async(count:number)=>{await expect.poll(()=>page.locator('.bytedcli-failure-panel').getAttribute('aria-busy')).toBe('false');await expect.poll(()=>page.locator('[data-report-item]').count()).toBe(count);};
      await page.getByLabel('机器人 App ID',{exact:true}).selectOption('cli_demo');await page.getByText('命令聚合统计',{exact:true}).click();
      expect(await page.getByRole('button',{name:'查询',exact:true}).count()).toBe(0);
      expect(await page.getByLabel('时区',{exact:true}).count()).toBe(0);
      expect(await page.getByLabel('统计时间范围',{exact:true}).evaluate(element=>!!element.closest('.bytedcli-audit-filters'))).toBe(true);
      const periodBox=await page.getByLabel('统计时间范围',{exact:true}).boundingBox(),sessionBox=await page.getByLabel('会话 ID',{exact:true}).boundingBox(),
        botBox=await page.getByLabel('机器人 App ID',{exact:true}).boundingBox();
      if(width===1280){
        expect(Math.abs(periodBox!.y-sessionBox!.y)).toBeLessThan(2);expect(Math.abs(periodBox!.y-botBox!.y)).toBeLessThan(2);
        expect(periodBox!.height).toBe(sessionBox!.height);expect(periodBox!.height).toBe(botBox!.height);
        expect(periodBox!.x).toBeLessThan(sessionBox!.x);expect(sessionBox!.x).toBeLessThan(botBox!.x);
      }else expect(periodBox!.y).toBeLessThan(sessionBox!.y);
      await waitReport(6);
      await expect.poll(()=>page.locator('[data-report-item] input[type=checkbox]:disabled').count()).toBe(4);
      for(const item of await page.locator('[data-report-item]').all()){
        const checkbox=item.getByRole('checkbox'),reason=item.locator('.bytedcli-registration-reason');
        if(await checkbox.isDisabled()){
          expect(await reason.isVisible()).toBe(true);expect((await reason.innerText()).length).toBeGreaterThan(10);
          expect(await checkbox.getAttribute('aria-describedby')).toBe(await reason.getAttribute('id'));
          const register=item.getByRole('button',{name:'注册到机器身份',exact:true});
          if(await register.count()){expect(await register.isDisabled()).toBe(true);expect(await register.getAttribute('aria-describedby')).toBe(await reason.getAttribute('id'));}
        }else expect(await reason.count()).toBe(0);
      }
      const undeclared=page.locator('[data-report-item]').filter({hasText:'example item get'});
      expect(await undeclared.locator('.bytedcli-registration-reason').getByRole('link').getAttribute('href')).toBe('#/bytedcli-config');
      expect(queries.at(-1)).toMatchObject({timezone:'Pacific/Honolulu',filters:{},ranges:[{start:'2026-12-19',end:'2026-12-19'}]});
      await expect.poll(()=>page.locator('tbody tr').count()).toBe(6);
      if(process.env.BOTMUX_TEST_WRITE_SCREENSHOTS==='1'){
        const auditDir=join(process.cwd(),'docs/assets/bytedcli-audit');mkdirSync(auditDir,{recursive:true});
        await page.screenshot({path:join(auditDir,`bytedcli-audit-${width}.png`),fullPage:true});
        const botField=page.getByLabel('机器人 App ID',{exact:true}).locator('xpath=ancestor::label[1]');
        await botField.screenshot({path:join(auditDir,`bytedcli-audit-bot-picker-${width}.png`)});
      }
      await page.clock.install({time:new Date(now)});await page.clock.pauseAt(new Date(now+1000));
      const typedQueries=queries.length,sessionPicker=page.getByLabel('会话 ID',{exact:true});
      await sessionPicker.fill('session');await sessionPicker.fill('session-');await sessionPicker.fill('session-A');
      expect(queries.length).toBe(typedQueries);expect(writes).toHaveLength(0);
      await page.clock.fastForward(1000);await expect.poll(()=>queries.at(-1).filters.session).toBe('session-A');await waitReport(6);
      expect(queries.length).toBe(typedQueries+1);
      await page.clock.resume();await sessionPicker.fill('');await waitReport(6);
      expect(queries.at(-1).filters.session).toBeUndefined();
      const identities=page.getByRole('group',{name:'执行身份',exact:true}),results=page.getByRole('group',{name:'调用结果',exact:true});
      await identities.getByRole('checkbox',{name:'用户身份',exact:true}).check();await identities.getByRole('checkbox',{name:'未使用身份',exact:true}).check();
      await results.getByRole('checkbox',{name:'失败',exact:true}).check();await results.getByRole('checkbox',{name:'结果未知',exact:true}).check();
      await waitReport(4);
      expect(queries.at(-1).filters).toEqual({identity:['user','none'],result:['failure','unknown']});
      await expect.poll(()=>page.locator('tbody tr').count()).toBe(4);
      expect(auditQueries.at(-1)!.searchParams.getAll('identity')).toEqual(['user','none']);
      expect(auditQueries.at(-1)!.searchParams.getAll('result')).toEqual(['failure','unknown']);
      await page.getByLabel('统计时间范围',{exact:true}).selectOption('days:3');
      await expect.poll(()=>page.locator('tbody tr').count()).toBe(5);
      await waitReport(4);
      expect(queries.at(-1).ranges).toEqual([{start:'2026-12-17',end:'2026-12-19'}]);
      expect(JSON.parse(auditQueries.at(-1)!.searchParams.get('ranges')!)).toEqual(queries.at(-1).ranges);
      await page.getByLabel('统计时间范围',{exact:true}).selectOption('custom');
      await page.getByLabel('统计时间范围: 开始日期 1',{exact:true}).fill('2026-12-17');
      await page.getByLabel('统计时间范围: 结束日期 1',{exact:true}).fill('2026-12-17');
      await page.getByRole('button',{name:'统计时间范围: 添加日期段',exact:true}).click();
      await expect.poll(()=>page.locator('tbody tr').count()).toBe(5);
      await waitReport(4);
      expect(queries.at(-1).ranges).toEqual([{start:'2026-12-17',end:'2026-12-17'},{start:'2026-12-19',end:'2026-12-19'}]);
      expect(JSON.parse(auditQueries.at(-1)!.searchParams.get('ranges')!)).toEqual(queries.at(-1).ranges);
      const beforeInvalid=queries.length;
      await page.getByLabel('统计时间范围: 开始日期 1',{exact:true}).fill('');
      await page.getByRole('alert').waitFor();
      await expect.poll(()=>page.locator('[data-report-item]').count()).toBe(0);
      await expect.poll(()=>page.locator('.bytedcli-failure-panel').getAttribute('aria-busy')).toBe('false');
      await expect.poll(()=>page.locator('tbody tr').count()).toBe(0);
      expect(queries.length).toBe(beforeInvalid);
      await page.getByLabel('统计时间范围',{exact:true}).selectOption('days:1');
      await identities.getByRole('checkbox',{name:'全部身份',exact:true}).check();await results.getByRole('checkbox',{name:'全部结果',exact:true}).check();
      await page.getByRole('group',{name:'调用结果',exact:true}).getByRole('checkbox',{name:'失败',exact:true}).check();await page.getByRole('group',{name:'执行身份',exact:true}).getByRole('checkbox',{name:'用户身份',exact:true}).check();
      await waitReport(2);
      expect(queries.at(-1).filters).toEqual({identity:['user'],result:['failure']});
      await page.getByRole('group',{name:'执行身份',exact:true}).getByRole('checkbox',{name:'全部身份',exact:true}).check();
      await waitReport(4);
      await expect.poll(()=>page.locator('tbody tr').count()).toBe(4);
      expect(writes).toHaveLength(0);
      const refreshQueries=queries.length;await page.getByRole('button',{name:'刷新',exact:true}).click();await expect.poll(()=>queries.length).toBeGreaterThan(refreshQueries);await waitReport(4);
      const failedQueryCount=queries.length;failNextQuery=true;await page.getByRole('button',{name:'刷新',exact:true}).click();
      await page.locator('.bytedcli-failure-panel').getByRole('alert').waitFor();
      await expect.poll(()=>page.locator('.bytedcli-failure-panel').getAttribute('aria-busy')).toBe('false');
      expect(queries.length).toBe(failedQueryCount+1);expect(await page.locator('[data-report-item]').count()).toBe(0);expect(writes).toHaveLength(0);
      await page.getByRole('button',{name:'刷新',exact:true}).click();await waitReport(4);
      const create=page.locator('[data-report-item]').filter({hasText:'codebase mr create'}),close=page.locator('[data-report-item]').filter({hasText:'codebase mr close'});
      await page.getByLabel('选择全部可注册命令',{exact:true}).check();
      await expect.poll(()=>page.getByRole('button',{name:/批量注册到机器身份/}).isEnabled()).toBe(true);
      if(process.env.BOTMUX_TEST_WRITE_SCREENSHOTS==='1'){
        const directory=join(process.cwd(),'docs/assets/bytedcli-failure-reports');mkdirSync(directory,{recursive:true});
        await create.getByText('查看调用明细与使用场景',{exact:true}).click();
        await page.screenshot({path:join(directory,`query-${width}.png`),fullPage:true});
      }
      await create.getByRole('button',{name:'注册到机器身份',exact:true}).click();
      await expect.poll(()=>policy.read().botPolicy?.rules['codebase.mr.create']).toBe('machine');
      await create.getByText('已配置机器身份',{exact:true}).waitFor();expect(writes).toHaveLength(1);
      await close.getByRole('checkbox').check();await page.getByRole('button',{name:/批量注册到机器身份/}).click();
      await expect.poll(()=>policy.read().botPolicy?.rules['codebase.mr.close']).toBe('machine');
      await close.getByText('已配置机器身份',{exact:true}).waitFor();expect(writes).toHaveLength(2);
      const geometry=await page.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:innerWidth}));expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
      // A late query response cannot restore another Bot's report or selection.
      held=new Promise<void>(resolve=>{release=resolve;});hold=true;
      await page.getByRole('button',{name:'刷新',exact:true}).click();await expect.poll(()=>hold).toBe(false);
      await page.getByLabel('机器人 App ID',{exact:true}).selectOption('cli_other');
      await waitReport(1);
      release();await page.locator('[data-report-item]').filter({hasText:'codebase mr close'}).waitFor();
      expect(writes.every(write=>write.bot==='cli_demo')).toBe(true);expect(otherPolicy.read().botPolicy?.rules).toEqual(undefined);
      expect(errors).toEqual([]);await context.close();
    }
  }finally{await browser.close();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});}
},90_000);

function raceReport(actionable:boolean){
  return {botAppId:'cli_demo',
    query:{ranges:[{start:'2026-12-19',end:'2026-12-19'}],timezone:'UTC',filters:{}},
    policyRevision:'pol-rev',revision:'r'.repeat(64),generatedAt:Date.parse('2026-12-19T12:00:00Z'),
    failures:1,unknown:0,successes:0,
    items:[{id:'a'.repeat(64),path:['codebase','mr','create'],operationId:'codebase.mr.create',effect:'write',
      category:'personal_auth',identity:'actor',count:1,sessions:1,result:'failure',
      ...(actionable?{change:{operationId:'codebase.mr.create'}}:{change:undefined,blockedReason:'already_machine'}),
      invocations:[{id:'i1',requestId:'r1',sessionId:'s1',turnId:'t1',at:'2026-12-19T10:00:00Z',
        command:['codebase','mr','create'],scenario:'需求',identity:'actor',mode:'mixed',errorCode:'permission_denied'}]}]};
}
async function mountPanelRaceHarness(handleApi:(route:import('playwright').Route)=>Promise<void>|void){
  const root=mkdtempSync(join(tmpdir(),'panel-race-'));
  const bundle=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BytedcliFailureReportsPanel } from './src/dashboard/web/bytedcli-failure-reports-panel.tsx';
const q={ranges:[{start:'2026-12-19',end:'2026-12-19'}],timezone:'UTC',filters:{}};
function H(){const [refresh,setRefresh]=useState(0);const [query,setQuery]=useState(q);return (<><button id="race-refresh" onClick={()=>setRefresh(r=>r+1)}>刷新</button><button id="race-invalidate" onClick={()=>setQuery(undefined)}>置空期间</button><BytedcliFailureReportsPanel bot="cli_demo" locale="zh" query={query} refresh={refresh}/></>);}
createRoot(document.getElementById('root')!).render(<H/>);`},
    bundle:true,write:false,platform:'browser',format:'esm',jsx:'automatic',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"'}});
  const css=readFileSync('src/dashboard/web/design-tokens.css','utf8')+readFileSync('src/dashboard/web/bytedcli-audit.css','utf8');
  const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
  const context=await browser.newContext();const page=await context.newPage();
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await context.route('http://panel-race.test/**',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<html><head><meta charset="UTF-8"><meta name="botmux-csrf" content="fixture-csrf"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>'});
    if(url.pathname==='/entry.js')return route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text});
    if(url.pathname==='/style.css')return route.fulfill({contentType:'text/css',body:css});
    if(url.pathname.startsWith('/api/bytedcli-failure-reports/'))return handleApi(route);
    return route.fulfill({status:404});
  });
  await page.goto('http://panel-race.test/');
  return {root,browser,page,errors};
}
const jsonRace=(route:import('playwright').Route,status:number,body:unknown)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});

it('P2-race: register after a racing refresh still shows success and never leaves the stale report actionable',async()=>{
  let queryCount=0;let releaseRegister:()=>void=()=>{};
  const registerGate=new Promise<void>(resolve=>{releaseRegister=resolve;});
  let registerArrived:()=>void=()=>{};const registerSeen=new Promise<void>(resolve=>{registerArrived=resolve;});
  const env=await mountPanelRaceHarness(async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/register')){registerArrived();await registerGate;return jsonRace(route,200,{registered:1});}
    if(url.pathname.endsWith('/query')){queryCount+=1;return jsonRace(route,200,raceReport(queryCount<3));}
    return route.fulfill({status:404});
  });
  try{
    const {page}=env;
    await page.getByText('命令聚合统计',{exact:true}).click();
    const registerButton=page.getByRole('button',{name:'注册到机器身份',exact:true});
    await registerButton.waitFor();
    await registerButton.click();
    await registerSeen;
    await page.locator('#race-refresh').click();
    await expect.poll(()=>queryCount).toBeGreaterThanOrEqual(2);
    await expect.poll(()=>page.getByRole('button',{name:'注册到机器身份',exact:true}).count()).toBeGreaterThan(0);
    releaseRegister();
    await page.getByText(/已将 1 条命令注册/).waitFor();
    await page.getByText('已配置机器身份',{exact:true}).waitFor();
    await expect.poll(()=>page.getByRole('button',{name:'注册到机器身份',exact:true}).count()).toBe(0);
    expect(env.errors).toEqual([]);
  }finally{await env.browser.close();rmSync(env.root,{recursive:true,force:true});}
},30_000);

it('P2-race: successful register with a failed follow-up query keeps the notice but drops stale actions',async()=>{
  let queryCount=0;
  const env=await mountPanelRaceHarness(async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/register'))return jsonRace(route,200,{registered:1});
    if(url.pathname.endsWith('/query')){queryCount+=1;if(queryCount>=2)return jsonRace(route,503,{error:'bytedcli_report_unavailable'});return jsonRace(route,200,raceReport(true));}
    return route.fulfill({status:404});
  });
  try{
    const {page}=env;
    await page.getByText('命令聚合统计',{exact:true}).click();
    const registerButton=page.getByRole('button',{name:'注册到机器身份',exact:true});
    await registerButton.waitFor();
    await registerButton.click();
    await page.getByText(/已将 1 条命令注册/).waitFor();
    await page.getByRole('alert').waitFor();
    await expect.poll(()=>page.locator('[data-report-item]').count()).toBe(0);
    await expect.poll(()=>page.getByRole('button',{name:'注册到机器身份',exact:true}).count()).toBe(0);
    await page.getByText(/已将 1 条命令注册/).waitFor();
    expect(env.errors).toEqual([]);
  }finally{await env.browser.close();rmSync(env.root,{recursive:true,force:true});}
},30_000);

it('P2-race: a failed register invalidates its own snapshot so stale buttons do not return',async()=>{
  const env=await mountPanelRaceHarness(async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/register'))return jsonRace(route,409,{error:'config_changed'});
    if(url.pathname.endsWith('/query'))return jsonRace(route,200,raceReport(true));
    return route.fulfill({status:404});
  });
  try{
    const {page}=env;
    await page.getByText('命令聚合统计',{exact:true}).click();
    const registerButton=page.getByRole('button',{name:'注册到机器身份',exact:true});
    await registerButton.waitFor();
    await registerButton.click();
    await page.getByRole('alert').filter({hasText:'配置已变化'}).waitFor();
    await expect.poll(()=>page.locator('[data-report-item]').count()).toBe(0);
    await expect.poll(()=>page.getByRole('button',{name:'注册到机器身份',exact:true}).count()).toBe(0);
    expect(env.errors).toEqual([]);
  }finally{await env.browser.close();rmSync(env.root,{recursive:true,force:true});}
},30_000);

it('P2-race: invalidating the period mid-register never resurrects the pre-write query after success',async()=>{
  let queryCount=0;let releaseRegister:()=>void=()=>{};
  const registerGate=new Promise<void>(resolve=>{releaseRegister=resolve;});
  let registerArrived:()=>void=()=>{};const registerSeen=new Promise<void>(resolve=>{registerArrived=resolve;});
  const env=await mountPanelRaceHarness(async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/register')){registerArrived();await registerGate;return jsonRace(route,200,{registered:1});}
    if(url.pathname.endsWith('/query')){queryCount+=1;return jsonRace(route,200,raceReport(true));}
    return route.fulfill({status:404});
  });
  try{
    const {page}=env;
    await page.getByText('命令聚合统计',{exact:true}).click();
    const registerButton=page.getByRole('button',{name:'注册到机器身份',exact:true});
    await registerButton.waitFor();
    await registerButton.click();
    await registerSeen;
    await page.locator('#race-invalidate').click();
    await expect.poll(()=>page.locator('[data-report-item]').count()).toBe(0);
    releaseRegister();
    await page.getByText(/已将 1 条命令注册/).waitFor();
    await expect.poll(()=>page.locator('[data-report-item]').count()).toBe(0);
    await expect.poll(()=>page.getByRole('button',{name:'注册到机器身份',exact:true}).count()).toBe(0);
    expect(queryCount).toBe(1);
    expect(env.errors).toEqual([]);
  }finally{await env.browser.close();rmSync(env.root,{recursive:true,force:true});}
},30_000);
