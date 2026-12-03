import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { createDashboardTranslator, type DashboardLocale } from '../src/dashboard/web/i18n.js';
import type { DingtalkConfigViewDto, DingtalkConnectionDto } from '../src/im/dingtalk/contract/dashboard-dto.js';

// 非文本断言：生产 CSS 仅作为浏览器夹具；断言针对真实布局、交互与请求。
const css=readFileSync(new URL('../src/dashboard/web/style.css',import.meta.url),'utf8');
const tokens=readFileSync(new URL('../src/dashboard/web/design-tokens.css',import.meta.url),'utf8');
let server:Server,browser:Browser,origin:string;
beforeAll(async()=>{
  const bundle=await build({entryPoints:['test/fixtures/dingtalk-dashboard-browser.tsx'],
    bundle:true,write:false,format:'esm',platform:'browser',jsx:'automatic',loader:{'.css':'empty'},logLevel:'silent'});
  server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/fixture.js'?'application/javascript':'text/html');
    res.end(req.url==='/fixture.js'?bundle.outputFiles[0]!.text:
      `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}\n${tokens}</style><style>html,body,#root{height:auto;overflow:auto}main{overflow:visible}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  origin=`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  browser=await chromium.launch({headless:true,...(!existsSync(chromium.executablePath())&&existsSync(chrome)?{executablePath:chrome}:{})});
},60_000);
afterAll(async()=>{await browser?.close();if(server)await new Promise<void>(done=>server.close(()=>done()));});

const id='a'.repeat(64);
async function open(width:number,mode:'connected'|'unknown'|'unconfirmed'|'write-unconfirmed'='connected',locale:DashboardLocale='zh'){
  const page=await browser.newPage({viewport:{width,height:1050}});
  const errors:string[]=[],patches:unknown[]=[],actions:string[]=[];
  let row:DingtalkConnectionDto={
    id,label:'钉钉研发助手',clientIdHint:'…demo42',allowedUserCount:2,adminCount:1,configuration:'ready',
    gateway:mode==='unknown'?'unknown':'running',connection:mode==='unknown'?'unknown':'connected',ownership:mode==='unknown'?'unknown':'fleet',
    ...(mode==='unknown'?{notice:'evidence_unavailable' as const}:{}),
    canStart:false,canStop:mode==='connected'||mode==='write-unconfirmed',canRestart:mode==='connected'||mode==='write-unconfirmed',
    restartState:mode==='unknown'?'unknown':'required',
    ...(mode==='unconfirmed'?{operation:{action:'restart',startedAt:1,state:'unconfirmed',timedOutAt:2}}:{}),
  };
  let config:DingtalkConfigViewDto={
    id,revision:'b'.repeat(64),displayName:row.label,cli:'codex',backend:'pty',model:'example-model',
    workingDirectory:'/workspace/demo',groupSessionMode:'per_user',hideLocalAddresses:true,allowedUsers:['demo-admin','demo-member'],admins:['demo-admin'],
    clientIdHint:row.clientIdHint,corpIdHint:'…corp42',robotCodeHint:'…robot42',managedCorePort:19130,
    credentialSource:'env',secretEnvName:'DINGTALK_DEMO_SECRET',availableClis:['codex','claude-code'],
    availableBackends:['pty','tmux'],requiresRestartFields:['cli','backend','model','workingDirectory'],
  };
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/dingtalk/**',async route=>{
    const request=route.request(),url=new URL(request.url());
    let body:unknown,status=200;
    if(url.pathname==='/api/dingtalk/connections')body={connections:[row]};
    else if(url.pathname.endsWith('/config')&&request.method()==='GET')body=config;
    else if(url.pathname.endsWith('/config')&&request.method()==='PATCH'){
      expect(request.headers()['x-botmux-csrf']).toBe('fixture-csrf');
      const patch=request.postDataJSON();patches.push(patch);
      expect(Object.keys(patch).sort()).toEqual(['revision','displayName','cli','backend','model','workingDirectory','groupSessionMode','allowedUsers','hideLocalAddresses'].sort());
      if(patch.revision!==config.revision){status=409;body={error:'dingtalk_configuration_changed'};}
      else{config={...config,...patch,revision:'c'.repeat(64)};row={...row,label:config.displayName};
        if(mode==='write-unconfirmed'){status=409;body={error:'dingtalk_configuration_write_unconfirmed'};}
        else body={...config,restartFieldsChanged:false,restartState:row.restartState};}
    }else if(url.pathname.endsWith('/logs')){
      body={id,source:url.searchParams.get('source'),lines:100,sandboxHint:false,
        streams:{out:{status:'ok',text:'[connected] mock Stream 已连接\n<unsafe> must stay text',truncated:false},
          err:{status:'missing',text:'',truncated:false}}};
    }else if(request.method()==='POST'){
      actions.push(url.pathname);body={connection:row};
    }else{status=404;body={error:'not_found'};}
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  });
  page.setDefaultTimeout(8000);
  await page.goto(`${origin}/?locale=${locale}`);
  await page.locator('input[name="displayName"]').waitFor();
  return {page,errors,patches,actions};
}
async function screenshot(page:Page,name:string){
  const directory=process.env.BOTMUX_DINGTALK_SCREENSHOT_DIR;
  if(directory){
    mkdirSync(directory,{recursive:true});
    await page.evaluate(()=>{window.scrollTo(0,0);document.querySelector('main')!.scrollTop=0;});
    await page.screenshot({path:join(directory,name),fullPage:true});
  }
}
describe('DingTalk Dashboard real browser component acceptance',()=>{
  it('saves only the whitelist with CSRF and keeps existing restart debt after a name-only edit',async()=>{
    const h=await open(1360);
    try{
      await h.page.locator('input[name="displayName"]').fill('钉钉研发助手 · 已更新');
      const protection = h.page.getByRole('checkbox', {name: /隐藏开发机地址/});
      expect(await protection.isChecked()).toBe(true);
      await protection.uncheck();
      await h.page.locator('[data-dingtalk-save]').click();
      await expect.poll(()=>h.patches.length).toBe(1);
      expect(h.patches[0]).toMatchObject({ hideLocalAddresses: false });
      await protection.check();
      expect(await protection.isChecked()).toBe(true);
      await h.page.getByRole('button', {name: createDashboardTranslator('zh')('dingtalk.reloadConfig')}).click();
      await expect.poll(()=>protection.isChecked()).toBe(false);
      await expect.poll(()=>h.page.locator('[data-dingtalk-restart]').getAttribute('data-dingtalk-restart')).toBe('required');
      expect(await h.page.locator('input[name="clientSecret"]').count()).toBe(0);
      const paint=await h.page.locator('[data-dingtalk-save]').evaluate(element=>{
        const style=getComputedStyle(element);return {text:style.color,background:style.backgroundColor};
      });
      expect(paint.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(paint.text).not.toBe(paint.background);
      await screenshot(h.page,'dingtalk-dashboard-settings.png');
      expect(h.errors).toEqual([]);
    }finally{await h.page.close();}
  });
  it.each(['unknown','unconfirmed'] as const)('distinguishes %s and disables lifecycle actions',async mode=>{
    const h=await open(1360,mode);
    try{
      for(const action of ['start','stop','restart'])expect(await h.page.locator(`[data-dingtalk-action="${action}"]`).isDisabled()).toBe(true);
      if(mode==='unknown'){
        expect(await h.page.locator('[data-dingtalk-status]').getAttribute('data-dingtalk-status')).toBe('unknown');
        expect(await h.page.getByText(createDashboardTranslator('zh')('dingtalk.notice.evidence_unavailable'),{exact:true}).isVisible()).toBe(true);
      }
      else expect(await h.page.locator('[data-dingtalk-operation]').getAttribute('data-dingtalk-operation')).toBe('unconfirmed');
      expect(h.actions).toEqual([]);
      await screenshot(h.page,`dingtalk-dashboard-${mode}.png`);
      expect(h.errors).toEqual([]);
    }finally{await h.page.close();}
  });
  it.each(['zh','en'] as const)('shows the unconfirmed write and reconciles a saved value on explicit reload (%s)',async locale=>{
    const view=await open(1360,'write-unconfirmed',locale),tr=createDashboardTranslator(locale);
    try{
      const name=view.page.locator('input[name="displayName"]');
      await name.fill('Verified after reload');
      await view.page.locator('[data-dingtalk-save]').click();
      const warning=view.page.getByRole('alert').filter({hasText:tr('dingtalk.error.dingtalk_configuration_write_unconfirmed')});
      await warning.waitFor();
      await screenshot(view.page,`dingtalk-dashboard-write-unconfirmed-${locale}.png`);
      await name.fill('Unsaved local edit');
      await view.page.getByRole('button',{name:tr('dingtalk.reloadConfig')}).click();
      await expect.poll(()=>name.inputValue()).toBe('Verified after reload');
      expect(await warning.count()).toBe(0);
      expect(view.patches).toHaveLength(1);
      expect(view.errors).toEqual([]);
    }finally{await view.page.close();}
  });
  it('fits a narrow viewport and renders log content as text, not markup',async()=>{
    const h=await open(430);
    try{
      const overflow=await h.page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      const clipped=await h.page.locator('input,select,textarea,button').evaluateAll(elements=>
        elements.filter(element=>{const r=element.getBoundingClientRect();return r.left<0||r.right>window.innerWidth+1;}).length);
      expect(clipped).toBe(0);
      // Production card exposes the log reader as the only logs button.
      await h.page.locator('[data-dingtalk-read-logs]').click();
      await h.page.getByText('<unsafe> must stay text',{exact:false}).waitFor();
      expect(await h.page.locator('unsafe').count()).toBe(0);
      await screenshot(h.page,'dingtalk-dashboard-mobile.png');
      expect(h.errors).toEqual([]);
    }finally{await h.page.close();}
  });
});
