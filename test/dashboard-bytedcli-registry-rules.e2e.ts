import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import type { BytedcliCommandRegistry } from '../src/core/bytedcli-config-types.js';

// 非文本断言：动态宿主目录通过真实身份组件运行；不依赖静态目录版本或实现文本。
it('edits identities from the host registry and retains existing Bot declarations across catalog versions', async () => {
  const registry: BytedcliCommandRegistry = { schema: 'botmux.bytedcli-command-registry.v3', cliVersion: '0.200.0', catalogVersion: 'fixture-catalog',
    grammar: { schema: 'botmux.bytedcli-operation-catalog.v1', cliVersion: '0.200.0', catalogVersion: 'fixture-catalog', entries: [
      { id: 'codebase.mr.list', path: ['codebase', 'mr', 'list'], aliases: [], effect: 'read', flags: [] },
    ] }, business: [{ id: 'new-service.inspect', path: ['new-service', 'inspect'], aliases: [], effect: 'write', execution: 'isolated-native',
      flags: {}, required: [], positional: [], condition: 'Configured service inspection', inputFlags: [] }], apis: [], unmatched: { effect: 'unknown', identity: 'actor' } };
  const customCommand = { path: ['fixture', 'inspect'], rule: 'machine', parameters: { flags: [{ name: '--id', type: 'string', required: true }], positionals: [] }, effect: 'write' };
  const configuredCustom = { path: ['registry', 'inspect'], rule: 'actor', effect: 'read' };
  const initial = { enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local',
    bytedcliOperationPolicy: { schema: 'botmux.bytedcli-operation-policy.v2', cliVersion: registry.cliVersion, catalogVersion: registry.catalogVersion,
      rules: { 'codebase.mr.list': 'actor', 'new-service.inspect': 'machine' }, customCommands: [customCommand] } };
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { TriggerUserAuthSection } from './src/dashboard/web/bot-defaults-page.tsx';
    function Harness() {
      const [bot, setBot] = useState({larkAppId:'cli_registry_fixture',triggerUserAuth:${JSON.stringify(initial)}});
      return <div className="bot-defaults-page" style={{padding:16}}><TriggerUserAuthSection bot={bot}
        patchBot={(_id,patch)=>setBot(old=>({...old,...patch}))}/></div>;
    }
    createRoot(document.getElementById('root')).render(<Harness/>);
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' } });
  const css = readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + readFileSync('src/dashboard/web/style.css', 'utf8');
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'],
    ...(process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      await context.addInitScript(() => localStorage.setItem('botmux.dashboard.locale', 'zh'));
      let stored: any = initial;
      const writes: any[] = [];
      await context.route('http://registry-rules.test/**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>' });
        if (path === '/entry.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
        if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (request.method() === 'PUT') {
          const next = withBytedcliRegistrySync(registry, () => parseTriggerUserAuthConfig(request.postDataJSON().triggerUserAuth));
          writes.push(next); stored = next; return route.fulfill({ json: { ok: true } });
        }
        return route.fulfill({ json: { ok: true, bytedcliOperationPolicy: { schema: 'botmux.bytedcli-operation-policy-status.v2',
          cliVersion: '0.199.0', catalogVersion: '2026-11-27.2', active: true, customCommandsSupported: true, commandDeclarationsSupported: true,
          registry, registryRevision: 'registry-new-version', global: { state: 'valid', revision: 'host-rule-revision', rules: { 'new-service.inspect': 'actor' }, customCommands: [] },
          botRules: stored.bytedcliOperationPolicy.rules, botCustomCommands: [...stored.bytedcliOperationPolicy.customCommands, configuredCustom], effectiveEntries: [] },
          bytedcliCommandDiscoverySupported: true, bytedcliOperationPresets: { presets: [], issues: [] } } });
      });
      const page = await context.newPage(), errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('http://registry-rules.test/');
      const control = (action: string) => page.locator(`[data-action="${action}"]`);
      await expect.poll(() => control('bytedcli-policy-state').getAttribute('data-state')).toBe('ready');
      expect(await page.locator('tbody tr:has(select)').count()).toBe(4);
      expect(await control('bytedcli-custom-row-registry inspect').getAttribute('data-identity')).toBe('actor');
      expect(await control('bytedcli-rule-add').count()).toBe(0);
      expect(await page.getByRole('link', { name: 'bytedcli 命令配置', exact: true }).getAttribute('href')).toBe('#/bytedcli-config');
      expect(await control('bytedcli-effective-new-service.inspect').getAttribute('data-identity')).toBe('actor');
      await control('bytedcli-policy-new-service.inspect').selectOption('deny');
      await expect.poll(() => writes.length).toBe(1);
      await expect.poll(() => control('bytedcli-effective-new-service.inspect').getAttribute('data-enabled')).toBe('false');
      expect(writes[0].bytedcliOperationPolicy.rules).toEqual({ 'codebase.mr.list': 'actor', 'new-service.inspect': 'deny' });
      expect(writes[0].bytedcliOperationPolicy.customCommands).toEqual([customCommand]);
      await control('bytedcli-custom-edit-fixture inspect').click();
      expect(await control('bytedcli-rule-command').isDisabled()).toBe(true);
      expect(await control('bytedcli-rule-discover').count()).toBe(0);
      expect(await control('bytedcli-rule-effect').count()).toBe(0);
      await control('bytedcli-rule-identity').selectOption('actor');
      await control('bytedcli-rule-save').click();
      await expect.poll(() => writes.length).toBe(2);
      expect(writes[1].bytedcliOperationPolicy.customCommands).toEqual([{ ...customCommand, rule: 'actor' }]);
      expect(writes[1].bytedcliOperationPolicy.rules).toEqual(writes[0].bytedcliOperationPolicy.rules);
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR) {
        mkdirSync(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.BOTMUX_SCREENSHOT_OUTPUT_DIR, `bytedcli-registry-identities-${width}.png`), fullPage: true });
      }
      expect(errors).toEqual([]); await context.close();
    }
  } finally { await browser.close(); }
}, 60_000);
