import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 非文本断言：生产 CSS 仅作为 Chromium 样式夹具；测试验证真实控件交互与布局。
describe('OAuth callback and tag name controls in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx', contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { OAuthRedirectBaseRow, parseSettingsPlatforms } from './src/dashboard/web/settings-page.tsx';
          import { SessionGroupTagRow } from './src/dashboard/web/bot-defaults-page.tsx';
          import FeedGroupPickerPopover from './src/dashboard/web/feed-group-picker-popover.tsx';
          import { useT } from './src/dashboard/web/react-hooks.ts';
          const platforms = parseSettingsPlatforms([
            { platformUrl: 'https://primary.example.com', machineId: 'machine-a', running: true, primary: true },
            { platformUrl: 'https://secondary.example.com:8443', machineId: 'machine-b', running: false, primary: false },
          ]);
          window.__oauthSaves = [];
          window.__repairs = [];
          window.fetch = async (url, init = {}) => {
            if (String(url).includes('/session-group-tag-status')) {
              return Response.json({ ok: true, authorized: true, tagMode: 'feed-group', tagName: '', closedTagName: '', defaultTagName: '机器人助手会话' });
            }
            return Response.json({ ok: true, tagMode: 'feed-group', tagName: '', closedTagName: '', defaultTagName: '机器人助手会话' });
          };
          function App() {
            const tr = useT();
            const [oauth, setOauth] = useState('');
            const [newName, setNewName] = useState('');
            const [repairMessage, setRepairMessage] = useState(null);
            return <main style={{ maxWidth: 920, margin: '0 auto', padding: 24 }}>
              <section className="settings-page"><div className="bd-card"><div className="bd-body">
                <OAuthRedirectBaseRow
                  value={oauth} effectiveOAuthRedirectBase={oauth || null}
                  oauthRedirectBaseSource={oauth ? 'manual' : 'loopback'} platforms={platforms}
                  disabled={false} repairMessage={repairMessage}
                  onRepair={() => { window.__repairs.push('all'); setRepairMessage({ text: tr('settings.oauthRedirectRepairSuccess'), cls: 'hint-ok' }); }}
                  onSave={value => { window.__oauthSaves.push(value); setOauth(value); }}
                />
              </div></div></section>
              <section className="bot-defaults-page"><div className="bd-card"><div className="bd-body">
                <SessionGroupTagRow bot={{ larkAppId: 'cli_ui', brand: 'feishu' }} />
                <FeedGroupPickerPopover label="未选择" groups={[]} selectedId="" newName={newName} disabled={false}
                  onChange={(_id, value) => setNewName(value)} />
              </div></div></section>
            </main>;
          }
          createRoot(document.getElementById('root')).render(<App />);
        `,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0]!.text;
    browser = await chromium.launch({ headless: true, executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE, args: ['--no-sandbox'] });
  });

  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1100, height: 1000 }, deviceScaleFactor: 1 });
    await page.setContent('<html lang="zh" data-theme="light"><body><div id="root"></div></body></html>');
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    await page.locator('[data-input="oauthRedirectBase"]').waitFor();
    await page.locator('[data-input="sessionGroupTagName"]').waitFor();
  });
  afterEach(async () => { await page?.close(); });

  it('selects every bound platform explicitly and accepts 60 Unicode code points', async () => {
    const input = page.locator('[data-input="oauthRedirectBase"]');
    const platformTrigger = page.locator('#settings-oauth-platform-select [role="combobox"]');
    await expect.poll(() => platformTrigger.getAttribute('aria-haspopup')).toBe('listbox');
    await platformTrigger.click();
    await page.getByRole('option').filter({ hasText: 'secondary.example.com:8443' }).click();
    await expect.poll(() => input.inputValue()).toBe('https://m-machine-b.secondary.example.com:8443');
    expect(await page.evaluate(() => (window as any).__oauthSaves)).toEqual([]);
    await page.locator('[data-action="oauth-redirect-base-save"]').click();
    await expect.poll(() => page.evaluate(() => (window as any).__oauthSaves)).toEqual([
      'https://m-machine-b.secondary.example.com:8443',
    ]);
    await page.locator('[data-action="oauth-redirect-repair-all"]').click();
    expect(await page.evaluate(() => (window as any).__repairs)).toEqual(['all']);

    const expected = '🤖'.repeat(60);
    const tagInput = page.locator('[data-input="sessionGroupTagName"]');
    await tagInput.focus();
    await page.keyboard.insertText(`${expected}🤖`);
    await expect.poll(() => tagInput.inputValue()).toBe(expected);
    expect(await tagInput.evaluate(node => Array.from((node as HTMLInputElement).value).length)).toBe(60);
    expect(await page.locator('[data-input="sessionGroupTagRepairAll"]').count()).toBe(0);

    await page.locator('.feed-group-picker-trigger').click();
    const pickerInput = page.getByPlaceholder('输入新标签名称');
    await pickerInput.focus();
    await page.keyboard.insertText(`${expected}🤖`);
    await expect.poll(() => pickerInput.inputValue()).toBe(expected);

    if (process.env.OAUTH_CALLBACK_SETTINGS_SCREENSHOT) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.locator('.settings-oauth-redirect-base-editor').screenshot({
        path: process.env.OAUTH_CALLBACK_SETTINGS_SCREENSHOT, animations: 'disabled',
      });
    }
    await page.setViewportSize({ width: 400, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
