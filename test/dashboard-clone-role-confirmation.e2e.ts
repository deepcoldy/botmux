import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

// 非文本断言：把真实 dashboard 的 design-tokens.css 与 style.css 读入后交给 Chromium 渲染，
// 断言的是建群结果面板的逐项回执行为（成功/跳过/失败计数、bot 与提示的逐行对应、请求序列），
// 不断言 CSS 文件本身的文本。
it('keeps the created group and identifies unreadable source roles and unconfirmed copies separately', async () => {
  const tr = createDashboardTranslator('en');
  const sourceUnconfirmed = tr('groups.cloneRoleSourceUnconfirmed');
  const writeUnconfirmed = tr('groups.cloneRoleWriteUnconfirmed');
  const failedHeader = tr('groups.cloneRolesFailed', { ok: 1, n: 6 });
  const bundle = await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {CreateDialog} from './src/dashboard/web/groups-page.tsx';
    import {createDashboardTranslator} from './src/dashboard/web/i18n.ts';
    const ids=['cli_a','cli_b','cli_c','cli_d','cli_e','cli_f','cli_g','cli_h'];
    createRoot(document.getElementById('root')).render(<CreateDialog bots={ids.map(id=>({larkAppId:id,botName:id}))}
      template={{sourceChatId:'oc_source',sourceName:'Release',workingDir:'',botIds:ids,roleBotIds:ids}}
      tr={createDashboardTranslator('en')} onCreated={()=>{}} onClose={()=>{}} setTimer={window.setTimeout} />);`},
    bundle:true,write:false,jsx:'automatic',platform:'browser',loader:{'.css':'empty'}});
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium','/usr/bin/google-chrome'].find(existsSync);
  const browser=await chromium.launch({executablePath});
  const writes:string[]=[];
  try {
    const page=await browser.newPage();
    await page.route('http://clone.test/**',async route=>{
      const req=route.request(), path=new URL(req.url()).pathname;
      if(path==='/') return route.fulfill({contentType:'text/html',body:'<meta charset=utf-8><link rel=stylesheet href=/style><main id=root></main><script src=/entry></script>'});
      if(path==='/style') return route.fulfill({contentType:'text/css',body:['design-tokens.css','style.css'].map(name=>readFileSync('src/dashboard/web/'+name,'utf-8')).join('\n')});
      if(path==='/entry') return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0]!.text});
      if(req.method()!=='GET') writes.push(req.method()+' '+path);
      if(path==='/api/groups/create') return route.fulfill({json:{ok:true,chatId:'oc_created',creator:'cli_a'}});
      if(path==='/api/feed-groups') return route.fulfill({json:{ok:true,groups:[]}});
      if(path.endsWith('/oc_source')){
        if(path.includes('/cli_b/'))return route.fulfill({contentType:'text/html',body:'Upstream cache unavailable'});
        if(path.includes('/cli_f/'))return route.fulfill({json:{ok:false,hasRole:true,content:'obsolete role'}});
        if(path.includes('/cli_d/'))return route.fulfill({json:{hasRole:false,content:null}});
        if(path.includes('/cli_e/'))return route.fulfill({json:{hasRole:true,content:null}});
        return route.fulfill({json:{chatId:'oc_source',hasRole:true,content:'Role for this workstream'}});
      }
      if(path.endsWith('/oc_created')){
        if(path.includes('/cli_g/'))return route.fulfill({json:{ok:true,chatId:'oc_source'}});
        if(path.includes('/cli_h/'))return route.fulfill({json:{ok:true,changed:false}});
        if(path.includes('/cli_c/'))return route.fulfill({contentType:'text/html',body:'Gateway sign-in page'});
        return route.fulfill({json:{ok:true,changed:true}});
      }
      return route.fulfill({json:{}});
    });
    await page.goto('http://clone.test/');
    await page.locator('#g-createform button[type=submit]').click();
    await page.locator('.g-create-success').waitFor();
    const panel=page.locator('.g-create-success');
    if(process.env.BOTMUX_CLONED_ROLE_SCREENSHOT) await panel.screenshot({path:process.env.BOTMUX_CLONED_ROLE_SCREENSHOT});
    const text=await panel.innerText();
    expect(text).toContain('oc_created');
    expect(text).toContain(failedHeader);
    for(const id of ['cli_b','cli_c','cli_e','cli_f','cli_g','cli_h']) expect(text).toContain(id);
    // 逐行钉住 bot 与其提示的对应关系：只在整个面板里查两个句子时，互换 source/write 映射仍会全绿。
    for (const id of ['cli_b','cli_e','cli_f']) expect(text).toContain(`${id}: ${sourceUnconfirmed}`);
    for (const id of ['cli_c','cli_g','cli_h']) expect(text).toContain(`${id}: ${writeUnconfirmed}`);
    expect(writes.sort()).toEqual(['POST /api/groups/create','PUT /api/roles/cli_a/oc_created','PUT /api/roles/cli_c/oc_created','PUT /api/roles/cli_g/oc_created','PUT /api/roles/cli_h/oc_created']);
  } finally { await browser.close(); }
},20000);
