import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy, projectBytedcliOperationPolicyStatus } from '../src/core/bytedcli-operation-policy-config.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION, BYTEDCLI_OPERATION_CATALOG } from '../src/core/bytedcli-operation-catalog.js';

// 非文本断言：生产身份面板和 CSS 交给浏览器，验证新增规则的键盘交互、回滚和窄屏布局。
it('creates, edits and deletes undeclared commands with failure recovery on desktop and mobile', async()=>{
  const seededRules = Object.fromEntries(BYTEDCLI_OPERATION_CATALOG.filter(row=>row.effect==='read'||row.effect==='write').map(row=>[row.id,'actor']));
  seededRules['api-test.rpc-call.picko-size-ticket']='deny';
  const initial = parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor',
    credentialSource: {bytecloud: 'local'}, allowOwnerActor: true, bytedcliOperationPolicy: {schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
      cliVersion: BYTEDCLI_AUDITED_RELEASE, catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: seededRules} })!;
  const policy = (rules: Record<string, string>) => parseBytedcliOperationPolicy({schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
    cliVersion: BYTEDCLI_AUDITED_RELEASE, catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules})!;
  const global = parseBytedcliOperationPolicy({...policy({}),customCommands:[{path:['new-service'],rule:'actor'}]})!;
  const imported = {schema: 'botmux.bytedcli-command-discovery.v1', cliVersion: '0.199.0', path: ['new-service', 'inspect'],
    description: 'Inspect a resource', parameters: {flags: [{name:'--id', type:'integer', required:true, min:1, max:100},
      {name:'--check-only', type:'boolean'}], positionals: []}, warnings: [{code:'short_alias', parameter:'--id'}]};
  const byteconf = {schema: 'botmux.bytedcli-command-discovery.v1', cliVersion: '0.199.0', path: ['byteconf', 'conf', 'get'],
    description: 'Get a configuration version', parameters: {flags: [{name:'--id', type:'string', required:true},
      {name:'--version', type:'string'}], positionals: []}, warnings: []};
  const bundle = await build({stdin: {resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { TriggerUserAuthSection } from './src/dashboard/web/bot-defaults-page.tsx';
    function Harness() {
      const [bot, setBot] = useState({larkAppId: 'cli_rule_fixture', triggerUserAuth: ${JSON.stringify(initial)}});
      return <div className="bot-defaults-page" style={{padding: 16}}><TriggerUserAuthSection bot={bot}
        patchBot={(_id, patch) => setBot(old => ({...old, ...patch}))} /></div>;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  `}, bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: {'.css': 'empty'}});
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8');
  const browser = await chromium.launch({headless: true, args: ['--no-sandbox'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? {executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE} : {})});
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({viewport: {width, height: 950}, reducedMotion: 'reduce'});
      await context.addInitScript(() => localStorage.setItem('botmux.dashboard.locale', 'zh'));
      let stored = initial, failNext = true;
      const requests: typeof initial[] = [];
      await context.route('http://command-rule.test/**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === '/') return route.fulfill({contentType: 'text/html', body: '<html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>'});
        if (path === '/entry.js') return route.fulfill({contentType: 'application/javascript', body: bundle.outputFiles[0].text});
        if (path === '/style.css') return route.fulfill({contentType: 'text/css', body: css});
        if (path.endsWith('/bytedcli-command-discovery')) {
          if (request.postDataJSON().path.join(' ') === 'byteconf conf get') return route.fulfill({json: {ok:true, command: byteconf}});
          if (request.postDataJSON().path.join(' ') !== 'new-service inspect') return route.fulfill({status: 400, json: {ok:false, error:'command_not_found'}});
          return route.fulfill({json: {ok:true, command: imported}});
        }
        if (request.method() === 'PUT') {
          const next = parseTriggerUserAuthConfig(request.postDataJSON().triggerUserAuth)!;
          requests.push(next);
          if (failNext) { failNext = false; return route.fulfill({status: 500, json: {ok: false, error: 'fixture_save_failed'}}); }
          stored = next;
          return route.fulfill({json: {ok: true}});
        }
        return route.fulfill({json: {ok: true, bytedcliOperationPolicy: projectBytedcliOperationPolicyStatus({revision: 'fixture', policy: global}, stored.bytedcliOperationPolicy, true),
          bytedcliCommandDiscoverySupported: true, bytedcliOperationPresets: {presets: [], issues: []}}});
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.goto('http://command-rule.test/');
        const control = (action: string) => page.locator(`[data-action="${action}"]`);
        const commandRows = page.locator('tbody tr:has(select[data-action^="bytedcli-policy-"])');
        await expect.poll(() => commandRows.count()).toBe(20);
        await control('bytedcli-policy-show-more').focus();
        await control('bytedcli-policy-show-more').press('Enter');
        await expect.poll(() => commandRows.count()).toBe(40);
        await control('bytedcli-policy-search').fill('  BYTEDCLI CODEBASE MR LIST  ');
        await expect.poll(() => commandRows.count()).toBe(1);
        expect(await control('bytedcli-policy-codebase.mr.list').inputValue()).toBe('actor');
        expect(await control('bytedcli-policy-show-more').count()).toBe(0);
        await control('bytedcli-policy-filter-machine').click();
        expect(await control('bytedcli-policy-empty').isVisible()).toBe(true);
        await control('bytedcli-policy-filter-all').click();
        await control('bytedcli-policy-search').fill('');
        await expect.poll(() => commandRows.count()).toBe(20);
        const searchGeometry = await control('bytedcli-policy-search').evaluate(input => {
          const box = input.getBoundingClientRect();
          return { left: box.left, right: box.right, viewport: window.innerWidth };
        });
        expect(searchGeometry.left).toBeGreaterThanOrEqual(0);
        expect(searchGeometry.right).toBeLessThanOrEqual(searchGeometry.viewport);
        expect(requests).toEqual([]);
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, {recursive:true});
          const height = await page.locator('#root').evaluate(root => root.scrollHeight);
          await page.setViewportSize({width, height:Math.ceil(height) + 100});
          await control('bytedcli-policy-table').screenshot({path:join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `command-search-${width}.png`)});
          await page.setViewportSize({width, height:950});
        }
        await control('bytedcli-rule-add').click();
        await expect.poll(() => control('bytedcli-rule-command').evaluate(node => node === document.activeElement)).toBe(true);
        await control('bytedcli-rule-command').fill('codebase mr list');
        expect(await control('bytedcli-rule-save').isDisabled()).toBe(true);
        expect(await control('bytedcli-rule-validation').isVisible()).toBe(true);
        await control('bytedcli-rule-command').fill('bytedcli new-service inspect');
        await control('bytedcli-rule-discover').click();
        await control('bytedcli-rule-discovery-result').waitFor({state:'visible'});
        expect(await control('bytedcli-parameter-flag-0-name').inputValue()).toBe('--id');
        expect(await control('bytedcli-parameter-flag-0-type').inputValue()).toBe('integer');
        expect(await control('bytedcli-rule-effect').inputValue()).toBe('unknown');
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, {recursive:true});
          const bounds = await control('bytedcli-rule-form').boundingBox();
          await page.setViewportSize({width, height:Math.max(950, Math.ceil(bounds!.height) + 200)});
          await control('bytedcli-rule-form').screenshot({path:join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `command-import-${width}.png`)});
          await page.setViewportSize({width, height:950});
        }
        await control('bytedcli-rule-command').fill('new-service missing');
        await control('bytedcli-rule-discover').click();
        await control('bytedcli-rule-discovery-error').waitFor({state:'visible'});
        // Changing the command path invalidates the imported declaration: its
        // parameters are cleared and the classification falls back to unknown.
        expect(await control('bytedcli-parameter-flag-0-name').count()).toBe(0);
        expect(await control('bytedcli-rule-effect').inputValue()).toBe('unknown');
        await control('bytedcli-rule-command').fill('bytedcli new-service inspect');
        // Rebuild the closed parameter fixture for the restored path before
        // composing the conditional declaration below.
        await control('bytedcli-rule-parameters').check();
        await control('bytedcli-parameter-flag-add').click();
        await control('bytedcli-parameter-flag-0-name').fill('--id');
        await control('bytedcli-parameter-flag-0-type').selectOption('integer');
        await control('bytedcli-parameter-flag-0-required').check();
        await control('bytedcli-parameter-flag-0-min').fill('1');
        await control('bytedcli-parameter-flag-0-max').fill('100');
        await control('bytedcli-parameter-flag-add').click();
        await control('bytedcli-parameter-flag-1-name').fill('--check-only');
        await control('bytedcli-parameter-flag-1-type').selectOption('boolean');
        expect(await control('bytedcli-rule-identity').inputValue()).toBe('actor');
        await control('bytedcli-rule-identity').selectOption('machine');
        expect(await control('bytedcli-rule-preview').getAttribute('data-identity')).toBe('actor');
        await control('bytedcli-rule-effect').selectOption('conditional');
        await control('bytedcli-effect-condition-0-flag').selectOption('--check-only');
        await control('bytedcli-effect-condition-0-equals').fill('true');
        await control('bytedcli-parameter-flag-add').click();
        await control('bytedcli-parameter-flag-2-name').fill('--ratio');
        await control('bytedcli-parameter-flag-2-type').selectOption('number');
        await control('bytedcli-parameter-flag-2-min').fill('0.5');
        await control('bytedcli-parameter-flag-2-max').fill('1.5');
        expect(await control('bytedcli-rule-form').evaluate(form=>(form as HTMLFormElement).checkValidity())).toBe(true);
        await control('bytedcli-parameter-flag-2-remove').click();
        expect(await control('bytedcli-rule-save').isEnabled()).toBe(true);
        const declaration={parameters:{flags:[{name:'--id',type:'integer',required:true,min:1,max:100},
          {name:'--check-only',type:'boolean'}],positionals:[]},effect:{default:'write',rules:[{flag:'--check-only',equals:'true',effect:'read'}]}};
        const geometry = await control('bytedcli-rule-form').evaluate(form => {
          const bounds = form.getBoundingClientRect();
          const fields = [...form.querySelectorAll('input, select, button')].map(node => node.getBoundingClientRect());
          return {overflow: form.scrollWidth - form.clientWidth, clipped: fields.some(box => box.left < bounds.left || box.right > bounds.right + 1)};
        });
        expect(geometry).toEqual({overflow: 0, clipped: false});
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, {recursive: true});
          const bounds=await control('bytedcli-rule-form').boundingBox();
          await page.setViewportSize({width,height:Math.max(950,Math.ceil(bounds!.height)+200)});
          await control('bytedcli-rule-form').screenshot({path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `command-rule-${width}.png`)});
          await page.setViewportSize({width,height:950});
        }
        await control('bytedcli-rule-save').focus();
        await control('bytedcli-rule-save').press('Enter');
        await expect.poll(() => requests.length).toBe(1);
        await expect.poll(() => control('bytedcli-rule-save').isEnabled()).toBe(true);
        expect(await control('bytedcli-rule-error').isVisible()).toBe(true);
        expect(await control('bytedcli-rule-command').inputValue()).toBe('bytedcli new-service inspect');
        expect(await control('bytedcli-custom-list').count()).toBe(0);
        expect(await control('bytedcli-custom-row-new-service inspect').count()).toBe(0);
        await control('bytedcli-rule-save').click();
        await control('bytedcli-rule-form').waitFor({state: 'detached'});
        await expect.poll(() => control('bytedcli-rule-add').evaluate(node => ({focused: node === document.activeElement,
          disabled: (node as HTMLButtonElement).disabled, active: document.activeElement?.getAttribute('data-action')})))
          .toMatchObject({focused: true, disabled: false});
        expect(requests).toHaveLength(2);
        expect(stored.bytedcliOperationPolicy?.rules).toEqual(seededRules);
        expect(stored.bytedcliOperationPolicy?.customCommands).toEqual([{path:['new-service','inspect'],rule:'machine',...declaration}]);
        expect(stored.allowOwnerActor).toBe(true);
        expect(await control('bytedcli-custom-row-new-service inspect').getAttribute('data-identity')).toBe('actor');
        expect(await control('bytedcli-custom-row-new-service inspect').evaluate(node => node.tagName)).toBe('TR');
        expect(await control('bytedcli-effect-custom.new-service.inspect').getAttribute('data-effect')).toBe('conditional');
        expect(await page.locator('table').count()).toBe(1);
        await control('bytedcli-policy-filter-machine').click();
        expect(await control('bytedcli-custom-row-new-service inspect').isVisible()).toBe(true);
        expect(await control('bytedcli-policy-codebase.mr.list').count()).toBe(0);
        await control('bytedcli-policy-filter-actor').click();
        expect(await control('bytedcli-custom-row-new-service inspect').count()).toBe(0);
        await control('bytedcli-policy-filter-all').click();
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          const row = control('bytedcli-custom-row-new-service inspect');
          const panel = row.locator('xpath=ancestor::div[@role="tabpanel"]');
          const scrollHeight = await panel.evaluate(node => {
            const oldHeight = node.style.maxHeight; node.style.maxHeight = '340px'; node.style.overflowY = 'auto'; return oldHeight;
          });
          await panel.screenshot({path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `custom-command-list-${width}.png`)});
          await panel.evaluate((node, oldHeight) => { node.style.maxHeight = oldHeight; node.style.overflowY = ''; }, scrollHeight);
        }
        await control('bytedcli-custom-edit-new-service inspect').click();
        expect(await control('bytedcli-rule-command').inputValue()).toBe('new-service inspect');
        expect(await control('bytedcli-parameter-flag-0-name').inputValue()).toBe('--id');
        expect(await control('bytedcli-rule-save').isDisabled()).toBe(true);
        await control('bytedcli-rule-command').fill('new-service future');
        await control('bytedcli-rule-save').click();
        await control('bytedcli-rule-form').waitFor({state:'detached'});
        await expect.poll(() => control('bytedcli-custom-delete-new-service future').isEnabled()).toBe(true);
        await control('bytedcli-custom-delete-new-service future').click();
        await expect.poll(() => stored.bytedcliOperationPolicy?.customCommands).toBeUndefined();
        expect(stored.bytedcliOperationPolicy?.rules).toEqual(seededRules);
        expect(await control('bytedcli-custom-row-new-service future').count()).toBe(0);
        expect(await control('bytedcli-custom-row-new-service').getAttribute('data-identity')).toBe('actor');
        expect(requests).toHaveLength(4);
        await control('bytedcli-rule-add').click();
        await control('bytedcli-rule-command').fill('byteconf conf get');
        await control('bytedcli-rule-discover').click();
        await control('bytedcli-rule-discovery-result').waitFor({state:'visible'});
        expect(await control('bytedcli-parameter-flag-1-name').inputValue()).toBe('--version');
        await control('bytedcli-rule-identity').selectOption('machine');
        await control('bytedcli-rule-effect').selectOption('read');
        await expect.poll(() => control('bytedcli-rule-save').isEnabled()).toBe(true);
        if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
          const bounds = await control('bytedcli-rule-form').boundingBox();
          await page.setViewportSize({width, height:Math.max(950, Math.ceil(bounds!.height) + 200)});
          await control('bytedcli-rule-form').screenshot({path:join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `byteconf-version-${width}.png`)});
          await page.setViewportSize({width, height:950});
        }
        await control('bytedcli-rule-save').click();
        await control('bytedcli-rule-form').waitFor({state:'detached'});
        expect(stored.bytedcliOperationPolicy?.customCommands).toEqual([{path:byteconf.path,rule:'machine',effect:'read',parameters:byteconf.parameters}]);
        expect(stored.bytedcliOperationPolicy?.rules).toEqual(seededRules);
        await control('bytedcli-custom-edit-byteconf conf get').click();
        expect(await control('bytedcli-parameter-flag-1-name').inputValue()).toBe('--version');
        expect(await control('bytedcli-rule-save').isDisabled()).toBe(true);
        await control('bytedcli-rule-command').fill('byteconf conf list');
        expect(await control('bytedcli-parameter-flag-1-name').count()).toBe(0);
        expect(await control('bytedcli-rule-effect').inputValue()).toBe('unknown');
        await control('bytedcli-rule-cancel').click();
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}, 60_000);
