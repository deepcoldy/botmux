import { build } from 'esbuild';
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { normalizeLauncherCommand } from '../src/core/cli-launcher-command.js';

// 非文本断言：生产 Agent 编辑器及 CSS 作为浏览器夹具，测交互、持久读回和布局。
it('saves, reloads, retries and clears a local launcher on desktop', async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {BotAgentSection} from './src/dashboard/web/bot-defaults-page.tsx';
    function Harness() {
      const [bot, setBot] = useState(window.__BOT);
      return <main className="bot-defaults-page" style={{padding:24,width:'auto',marginRight:0}}>
        <div className="bd-body"><BotAgentSection bot={bot} sessionFallback="codex" supportsModelPins={false}
          cliState={{options:[{id:'codex',label:'Codex',available:true},{id:'claude-code',label:'Claude',available:true}],ttadkModelDefault:'',ttadkModelSuggestions:[]}}
          patchBot={(_id, patch) => setBot(old => typeof patch === 'function' ? patch(old) : {...old,...patch})}/></div>
      </main>;
    }
    createRoot(document.getElementById('root')).render(<Harness/>);
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  const css = readFileSync('src/dashboard/web/style.css', 'utf8') + readFileSync('src/dashboard/web/design-tokens.css', 'utf8');
  const browser = await chromium.launch({ headless: true,
    args: ['--no-first-run', '--no-default-browser-check'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}),
  });
  try {
    for (const width of [1280, 1024]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      await context.addInitScript(() => localStorage.setItem('botmux.dashboard.locale', 'zh'));
      let stored: Record<string, unknown> = { larkAppId: 'cli_launcher_fixture', botName: 'Local launcher', cliId: 'codex', model: 'gemini-4-carbon', localLauncherConfigSupported: true };
      let failNext = true;
      let serviceTiers: string[] = [];
      const saves: Record<string, unknown>[] = [];
      await context.route('http://launcher.test/**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script>window.__BOT=${JSON.stringify(stored)}</script><script src="/entry.js"></script></body></html>` });
        if (path === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0]!.text });
        if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (path.endsWith('/codex-profiles')) return route.fulfill({ json: { larkAppId: 'cli_launcher_fixture', candidates: [], status: 'empty', version: '0.172.0', format: 'files', source: '~/.codex' } });
        if (request.method() === 'PUT') {
          const body = request.postDataJSON(); saves.push(body);
          if (failNext) { failNext = false; return route.fulfill({ status: 500, json: { error: 'fixture_save_failed' } }); }
          stored = { ...stored, ...body, ...(Object.hasOwn(body, 'wrapperCli') ? { wrapperCli: normalizeLauncherCommand(body.wrapperCli) ?? null } : body.replaceCliSelection ? {wrapperCli:null} : {}) };
          return route.fulfill({ json: { ...stored, ok: true, selectionKey: 'codex' } });
        }
        if (path.includes('cli-options/models') && stored.wrapperCli) return route.fulfill({json: {models:['gemini-4-carbon','gemini-4-neon'],source:'live',capabilityStatus:'confirmed',reasoningEffortsByModel:{'gemini-4-carbon':['low','medium','high','xhigh']},modelCapabilities:[{slug:'gemini-4-carbon',serviceTiers},{slug:'gemini-4-neon',serviceTiers:[]}]}});
        return route.fulfill({ json: { ok: true, models: [], profiles: [], status: 'available', source: 'static' } });
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.goto('http://launcher.test/');
        const input = page.locator('[data-input="agentLauncherCommand"]');
        const save = page.locator('[data-action="save-agent"]');
        expect(await input.count()).toBe(0);
        await page.locator('#bd-menu-agentCliId').click();
        await page.getByRole('option', {name:'自定义本地 CLI',exact:true}).click();
        await input.fill('"unclosed');
        await save.click();
        await expect.poll(() => input.getAttribute('aria-invalid')).toBe('true');
        expect(await input.evaluate(node => node === document.activeElement)).toBe(true);
        expect(saves).toHaveLength(0);
        const command = 'codex-w -c model_provider=llmgw';
        await input.fill(command);
        await save.click();
        await expect.poll(() => saves.length).toBe(1);
        await expect.poll(() => save.isEnabled()).toBe(true);
        expect(await input.inputValue()).toBe(command);
        expect(stored.wrapperCli).toBeUndefined();
        await save.click();
        await expect.poll(() => stored.wrapperCli).toBe(command);
        await page.reload();
        await expect.poll(() => input.inputValue()).toBe(command);
        await save.click();
        await expect.poll(() => saves.length).toBe(3);
        await expect.poll(() => save.isEnabled()).toBe(true);
        expect(saves.at(-1)).not.toHaveProperty('wrapperCli');
        expect(stored.wrapperCli).toBe(command);
        await page.locator('[data-launcher-capability-status].hint-ok').waitFor();
        await page.locator('#bd-menu-agentModel').click();
        await page.getByRole('option', {name:'gemini-4-carbon',exact:true}).waitFor();
        await page.getByRole('option', {name:'gemini-4-neon',exact:true}).waitFor();
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
          await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `model-menu-${width}.png`), fullPage: true });
        }
        await page.getByRole('option', {name:'gemini-4-carbon',exact:true}).click();
        await page.locator('#bd-menu-agentReasoningEffort').click();
        await page.getByRole('option', {name:'Low',exact:true}).waitFor();
        await page.getByRole('option', {name:'Extra high',exact:true}).waitFor();
        await page.getByRole('option', {name:'High',exact:true}).click();
        expect(await page.locator('#bd-menu-agentReasoningEffort').innerText()).toBe('High');
        await page.locator('#bd-menu-agentServiceTier').click();
        expect(await page.getByRole('option', {name:'Fast',exact:true}).count()).toBe(0);
        await page.getByRole('option', {name:'标准',exact:true}).click();
        expect(await page.locator('#bd-menu-agentServiceTier').innerText()).toBe('标准');
        serviceTiers = ['priority', 'ultrafast'];
        await page.reload();
        await page.locator('[data-launcher-capability-status].hint-ok').waitFor();
        await page.locator('#bd-menu-agentServiceTier').click();
        await page.getByRole('option', {name:'Ultrafast',exact:true}).waitFor();
        await page.getByRole('option', {name:'Fast',exact:true}).click();
        expect(await page.locator('#bd-menu-agentServiceTier').innerText()).toBe('Fast');
        for (const theme of ['light', 'dark']) {
          await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          expect((await input.boundingBox())!.width).toBeGreaterThan(width * 0.8);
          if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
            mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
            await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `local-launcher-${width}-${theme}.png`), fullPage: true });
          }
        }
        await page.locator('#bd-menu-agentCliId').click();
        await page.getByRole('option', {name:'Codex（codex）',exact:true}).click();
        await save.click();
        await expect.poll(() => stored.wrapperCli).toBeNull();
        expect(saves.at(-1)).toHaveProperty('replaceCliSelection', true);
        await page.reload();
        expect(await input.count()).toBe(0);
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}, 30_000);
