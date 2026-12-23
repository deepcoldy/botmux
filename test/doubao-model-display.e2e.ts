import { build } from 'esbuild';
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseDoubaoModelCapabilitiesJson } from '../src/adapters/cli/doubao.js';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';

// 非文本断言：生产 React 编辑器与 CSS 作为浏览器夹具，检查名称、ID 提交和重载。
it('shows Doubao names, saves IDs, and removes the equivalent saved-name duplicate', async () => {
  const raw = process.env.BOTMUX_TEST_DOUBAO_CATALOG_FILE
    ? readFileSync(process.env.BOTMUX_TEST_DOUBAO_CATALOG_FILE, 'utf8')
    : JSON.stringify({ result: { models: [
      { id: '9', name: 'Auto' }, { id: 'seed-lite-7b', name: '豆包 2.1 Lite' },
      { id: '5', name: 'Doubao 2.1 Pro' }, { id: '5101', name: 'DeepSeek V4.1 Flash' },
      { id: '9249040386', name: 'GPT 6.2 Sol' }, { id: '5262373378', name: 'GPT 6.1 Sol' },
      { id: '4', name: 'Doubao 2.1 Turbo' },
    ] } });
  const capabilities = parseDoubaoModelCapabilitiesJson(raw)!;
  const response = await buildModelChoicesResponse('doubao', {
    capabilitiesDetector: async () => capabilities, runtimeContext: 'doubao-browser-display',
  });
  const selected = capabilities.find(entry => entry.displayName === 'GPT 6.1 Sol')!;
  const alternate = capabilities.find(entry => entry.displayName === 'GPT 6.2 Sol')!;
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React,{useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {BotAgentSection} from './src/dashboard/web/bot-defaults-page.tsx';
    function Harness() {
      const [bot,setBot]=useState(window.__BOT);
      return <main className="bot-defaults-page" style={{padding:24,width:'auto',marginRight:0}}>
        <div className="bd-body"><BotAgentSection bot={bot} sessionFallback="doubao" supportsModelPins={false}
          cliState={{options:[{id:'doubao',label:'Doubao',available:true}],ttadkModelDefault:'',ttadkModelSuggestions:[]}}
          patchBot={(_id,patch)=>setBot(old=>typeof patch==='function'?patch(old):{...old,...patch})}/>
        </div></main>;
    }
    createRoot(document.getElementById('root')).render(<Harness/>);
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const css = readFileSync('src/dashboard/web/style.css', 'utf8') + readFileSync('src/dashboard/web/design-tokens.css', 'utf8');
  const browser = await chromium.launch({ headless: true, args: ['--no-first-run', '--no-default-browser-check'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [1280, 1024]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      await context.addInitScript(() => localStorage.setItem('botmux.dashboard.locale', 'zh'));
      let stored = { larkAppId: 'cli_doubao_fixture', cliId: 'doubao', model: 'GPT-6.1 Sol' };
      const saves: Record<string, unknown>[] = [];
      await context.route('http://doubao-display.test/**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="botmux-csrf" content="fixture"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script>window.__BOT=${JSON.stringify(stored)}</script><script src="/entry.js"></script></body></html>` });
        if (path === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0]!.text });
        if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (request.method() === 'PUT') {
          const body = request.postDataJSON(); saves.push(body); stored = { ...stored, ...body };
          return route.fulfill({ json: { ...stored, ok: true, selectionKey: 'doubao' } });
        }
        if (path.includes('cli-options/models')) return route.fulfill({ json: response });
        return route.fulfill({ json: { ok: true, status: 'available', profiles: [] } });
      });
      const page = await context.newPage();
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      try {
        await page.goto('http://doubao-display.test/');
        const model = page.locator('#bd-menu-agentModel');
        await expect.poll(() => page.locator('[data-input="agentModel"]').inputValue()).toBe(selected.slug);
        await model.click();
        await page.getByRole('option', { name: capabilities[0]!.displayName!, exact: true }).waitFor();
        expect(await page.getByRole('option', { name: 'GPT-6.1 Sol', exact: true }).count()).toBe(0);
        for (const entry of capabilities) {
          expect(await page.getByRole('option', { name: entry.displayName!, exact: true }).count()).toBe(1);
          if (entry.displayName !== entry.slug) expect(await page.getByRole('option', { name: entry.slug, exact: true }).count()).toBe(0);
        }
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
          await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `doubao-model-names-${width}.png`), fullPage: true });
        }
        await page.getByRole('option', { name: alternate.displayName!, exact: true }).click();
        await page.locator('[data-action="save-agent"]').click();
        await expect.poll(() => stored.model).toBe(alternate.slug);
        expect(saves.at(-1)?.model).toBe(alternate.slug);
        await page.reload();
        await expect.poll(() => model.textContent()).toContain(alternate.displayName!);
        expect(await page.locator('[data-input="agentModel"]').inputValue()).toBe(alternate.slug);
        expect(errors).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}, 30_000);
