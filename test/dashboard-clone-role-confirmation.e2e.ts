import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('keeps the created group and identifies unreadable source roles and unconfirmed copies separately', async () => {
  const bundle = await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {CreateDialog} from './src/dashboard/web/groups-page.tsx';
    import {createDashboardTranslator} from './src/dashboard/web/i18n.ts';
    const ids=['cli_a','cli_b','cli_c','cli_d','cli_e','cli_f','cli_g'];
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
    expect(text).toContain('Chat roles copied: 1, failed: 5');
    for(const id of ['cli_b','cli_c','cli_e','cli_f','cli_g']) expect(text).toContain(id);
    // 哨兵错误必须渲染成可读的逐项提示，不能把内部错误码或畸形回执透给用户。
    expect(text).toContain('Could not read the role in the source group.');
    expect(text).toContain('The save could not be confirmed. Check the role in the new group.');
    expect(writes.sort()).toEqual(['POST /api/groups/create','PUT /api/roles/cli_a/oc_created','PUT /api/roles/cli_c/oc_created','PUT /api/roles/cli_g/oc_created']);
  } finally { await browser.close(); }
},20000);
