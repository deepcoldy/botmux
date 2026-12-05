import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('rolls back the backend picker and explains unsupported zero-injection selections in both save panels', async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { BOT_PROFILE_SHARED_PARTS, BotAgentSection } from './src/dashboard/web/bot-defaults-page.tsx';
      import { ui } from './src/dashboard/web/ui.ts';
      ui.setLocale('zh');
      const bot = {larkAppId:'cli_example', cliId:'antigravity', backendType:'pty', promptInjection:'none'};
      const patchBot = (_, patch) => window.updates.push(patch);
      window.updates = [];
      const { BackendTypeSection } = BOT_PROFILE_SHARED_PARTS;
      createRoot(document.querySelector('main')).render(<>
        <BackendTypeSection bot={bot} patchBot={patchBot}/>
        <BotAgentSection bot={bot} sessionFallback="antigravity" patchBot={patchBot}
          cliState={{options:[{id:'antigravity',label:'Antigravity'},{id:'mojo',label:'Mojo'}, {id:'riff',label:'Riff'}],ttadkModelDefault:'',ttadkModelSuggestions:[]}}/>
      </>);
    ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' },
  });
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 980, height: 540 } });
    const writes: object[] = [];
    await page.route('http://settings.test/', route => route.fulfill({
      contentType: 'text/html',
      body: '<html lang="zh"><meta charset="utf-8"><main class="bot-defaults-page"></main></html>',
    }));
    await page.route('**/api/**', route => {
      if (route.request().method() !== 'PUT') return route.fulfill({ json: { ok: true, models: [], profiles: [], total: 0, protected: 0 } });
      writes.push(route.request().postDataJSON());
      if (route.request().url().endsWith('/riff')) return route.fulfill({ json: { ok: true, riff: '' } });
      const backend = route.request().url().endsWith('/backend-type');
      const error = backend ? 'zero_prompt_zmx_unsupported' : 'zero_prompt_remote_unsupported';
      return route.fulfill({ status: 400, json: { ok: false, error, ...(backend ? {} : { message: error }) } });
    });
    await page.goto('http://settings.test/');
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });

    await page.locator('#bd-menu-backendType [aria-haspopup="listbox"]').click();
    await page.getByRole('option', { name: /zmx/i }).click();
    const backendStatus = page.locator('[data-backend-status]').filter({ hasText: '✗' });
    expect(await backendStatus.textContent()).toContain('Antigravity 在 zmx 后端下不支持零注入');
    expect(await page.locator('[data-input="backendType"]').inputValue()).toBe('pty');
    if (process.env.BOTMUX_SCREENSHOT_OUTPUT) await page.locator('[data-backend-status]').locator('xpath=ancestor::section[1]').screenshot({ path: process.env.BOTMUX_SCREENSHOT_OUTPUT });

    await page.locator('#bd-menu-agentCliId .sect-sort-trigger').click();
    await page.getByRole('option', { name: /Mojo/i }).click();
    await page.locator('[data-action="save-agent"]').click();
    await page.locator('[data-agent-status]').filter({ hasText: '当前 CLI 不支持零注入' }).waitFor();
    expect(await page.evaluate(() => (window as any).updates)).toEqual([]);

    // Riff saves its own settings before it requests an Agent switch.
    await page.locator('#bd-menu-agentCliId .sect-sort-trigger').click();
    await page.getByRole('option', { name: /Riff/i }).click();
    await page.locator('[data-action="save-riff"]').click();
    await page.locator('[data-riff-status]').filter({ hasText: '当前 CLI 不支持零注入' }).waitFor();
    expect(await page.evaluate(() => (window as any).updates)).toEqual([{ riff: null }]);
    expect(writes).toMatchObject([{ backendType: 'zmx' }, { cliId: 'mojo' }, { riff: expect.any(String) }, { cliId: 'riff' }]);
  } finally { await browser.close(); }
});
