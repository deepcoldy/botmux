import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('isolated Codex config sync feedback', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { CodexIsolatedConfigInfo } from './src/dashboard/web/bot-defaults-page.tsx';
      import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
      import { ui } from './src/dashboard/web/ui.ts';
      ui.setLocale('en');
      createRoot(document.querySelector('main')).render(<><CodexIsolatedConfigInfo bot={{larkAppId:'cli_test'}}/><ConfirmModalRoot/></>);
    ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' } });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });
  afterAll(async () => { await browser?.close(); });

  async function open(page: Page, includeAgents: boolean | undefined, status: number, response: Record<string, unknown>, includeOverride = false) {
    const writes: unknown[] = [];
    await page.route('http://codex-config.test/', route => route.fulfill({
      contentType: 'text/html', body: '<html lang="en"><main class="bot-defaults-page"></main></html>',
    }));
    await page.route('**/api/bots/cli_test/codex-config', route => route.fulfill({ json: {
      ok: true, isolated: true, exists: true, path: '/bot/codex/config.toml', hostPath: '/host/.codex/config.toml',
      hostAgentsOverrideExists: includeOverride, agentsOverridePath: '/bot/codex/AGENTS.override.md', hostAgentsOverridePath: '/host/.codex/AGENTS.override.md',
      ...(includeAgents !== undefined || writes.length > 0 ? {
        hostAgentsExists: writes.length > 0 || includeAgents, agentsPath: '/bot/codex/AGENTS.md', hostAgentsPath: '/host/.codex/AGENTS.md',
      } : {}),
    } }));
    await page.route('**/api/bots/cli_test/codex-config/resync', route => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status, json: response });
    });
    await page.goto('http://codex-config.test/');
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/design-tokens.css', 'utf8') + '\n' + readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    return writes;
  }

  it('identifies the completed config, its backup and the unconfirmed instructions', async () => {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 900, height: 420 } });
    try {
      const backup = '/bot/codex/config.toml.bak-2026-01-01';
      const writes = await open(page, true, 500, { ok: false, error: 'agents_resync_unconfirmed', backupPath: backup });
      await page.locator('[data-action="codex-config-resync"]').click();
      expect(await page.locator('#confirm-modal-message').textContent()).toContain('/host/.codex/AGENTS.md');
      await page.locator('.confirm-modal-footer .btn-primary').click();
      const status = page.locator('[data-codex-config-status]');
      await status.filter({ hasText: /config.toml was synced/ }).waitFor();
      expect(await status.textContent()).toContain(backup);
      expect(await status.textContent()).toContain('AGENTS.override.md');
      expect(writes).toEqual([{ expectedHostAgents: true, expectedHostAgentsOverride: false }]);
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT) await page.screenshot({ path: process.env.BOTMUX_SCREENSHOT_OUTPUT, animations: 'disabled' });
    } finally { await page.close(); }
  });

  it.each([false, true])('confirms override paths, supports cancel and reports the backup (base=%s)', async includeBase => {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 900, height: 600 } });
    try {
      const backup = '/bot/codex/AGENTS.override.md.bak-2026-12-19';
      const writes = await open(page, includeBase, 200, { ok: true, agentsOverrideBackupPath: backup }, true);
      const button = page.locator('[data-action="codex-config-resync"]');
      await button.click();
      const message = page.locator('#confirm-modal-message');
      expect(await message.textContent()).toContain('/host/.codex/AGENTS.override.md');
      expect(await message.textContent()).toContain('/bot/codex/AGENTS.override.md');
      if (includeBase) expect(await message.textContent()).toContain('/host/.codex/AGENTS.md');
      if (process.env.BOTMUX_SCREENSHOT_OUTPUT && includeBase) await page.screenshot({ path: process.env.BOTMUX_SCREENSHOT_OUTPUT, animations: 'disabled' });
      await page.locator('.confirm-modal-footer .btn-cancel').click();
      expect(writes).toEqual([]);
      await button.click();
      await page.locator('.confirm-modal-footer .btn-primary').click();
      await page.locator('[data-codex-config-status]').filter({ hasText: backup }).waitFor();
      expect(writes).toEqual([{ expectedHostAgents: includeBase, expectedHostAgentsOverride: true }]);
    } finally { await page.close(); }
  });

  it.each([false, undefined])('requires fresh confirmation for an initial hostAgentsExists of %s', async initial => {
    const page = await browser.newPage({ locale: 'en-US' });
    try {
      const writes = await open(page, initial, 409, { ok: false, error: 'host_agents_changed', hostAgentsExists: true });
      const button = page.locator('[data-action="codex-config-resync"]');
      await button.click();
      expect(await page.locator('#confirm-modal-message').textContent()).not.toContain('AGENTS.md');
      await page.locator('.confirm-modal-footer .btn-primary').click();
      await page.getByText(/Confirm the files to sync again/).waitFor();
      expect(writes).toEqual([{ expectedHostAgents: false, expectedHostAgentsOverride: false }]);
      await button.click();
      expect(await page.locator('#confirm-modal-message').textContent()).toContain('/host/.codex/AGENTS.md');
      await page.locator('.confirm-modal-footer .btn-cancel').click();
      expect(writes).toHaveLength(1);
    } finally { await page.close(); }
  });
});
