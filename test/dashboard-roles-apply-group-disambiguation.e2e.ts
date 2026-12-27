import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

// 非文本断言：真实 RolesPage + 生产 CSS，验证“应用到群”关闭态触发器在
// 240px 窄控件下仍完整显示同名群的消歧 token（含区分末位字符）。
const DUP_A = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa111111';
const DUP_B = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa222222';
const APP_ID = 'cli_bot';

describe('roles apply-to-group closed trigger disambiguation geometry', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let css: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
          import { createRoot } from 'react-dom/client';
          import { createDashboardTranslator, registerDashboardDictionary } from './src/dashboard/web/i18n.ts';
          import { zh } from './src/dashboard/web/i18n-zh.ts';
          import { renderRoleProfilesPage } from './src/dashboard/web/roles-page.tsx';
          import { loadNameMaps } from './src/dashboard/web/ui.ts';

          registerDashboardDictionary('zh', zh);
          const CHATS = [
            { chatId: ${JSON.stringify(DUP_A)}, name: '核心基础设施与生产发布协同群', memberBots: [{ larkAppId: ${JSON.stringify(APP_ID)}, botName: 'Release Bot', inChat: true }] },
            { chatId: ${JSON.stringify(DUP_B)}, name: '核心基础设施与生产发布协同群', memberBots: [{ larkAppId: ${JSON.stringify(APP_ID)}, botName: 'Release Bot', inChat: true }] },
          ];
          window.fetch = async (input) => {
            const url = String(input);
            const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
            if (url.startsWith('/api/groups')) return json({ bots: [{ larkAppId: ${JSON.stringify(APP_ID)}, botName: 'Release Bot' }], chats: CHATS });
            if (url === '/api/role-profiles') return json({ profiles: [{ profileId: 'ops', botCount: 1 }] });
            if (url === '/api/role-profiles/ops') return json({ entries: [{ larkAppId: ${JSON.stringify(APP_ID)}, content: 'Role prompt' }] });
            return json({ roles: [], profiles: [] });
          };
          void (async () => {
            await loadNameMaps({ force: true });
            renderRoleProfilesPage(document.getElementById('root'));
          })();
        `,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    css = `${readFileSync('src/dashboard/web/design-tokens.css', 'utf8')}\n${readFileSync('src/dashboard/web/style.css', 'utf8')}`;
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || '/usr/bin/chromium',
      args: ['--no-sandbox'],
    });
  });

  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  it('keeps the disambiguator visible in the closed apply-to-group trigger at 240px', async () => {
    page = await browser.newPage({ viewport: { width: 760, height: 820 } });
    await page.setContent('<div id="root" style="padding:24px"></div>', {
      url: 'http://dashboard.local/#/roles/profile',
    });
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });

    // Switch to the profile view that hosts the apply-to-group menu.
    const profileRow = page.locator('.roles-profile-row').first();
    await profileRow.waitFor({ timeout: 15000 });
    await profileRow.click();

    const value = page.locator('.roles-apply-group-menu .sect-sort-value').first();
    await value.waitFor({ timeout: 15000 });
    await expect.poll(async () => (await value.textContent()) ?? '', { timeout: 15000 })
      .toContain('111111');

    // Narrow the control container to the review scenario width.
    await page.evaluate(() => {
      const controls = document.querySelector<HTMLElement>('.roles-profile-apply-controls');
      if (controls) controls.style.width = '240px';
    });

    const measurement = await value.evaluate(el => {
      const clip = el as HTMLElement;
      const clipRect = clip.getBoundingClientRect();
      const idEl = el.querySelector('.group-label-id') as HTMLElement | null;
      if (!idEl) return { found: false as const, width: 0, text: '' };
      const node = idEl.firstChild as Text;
      const text = node.textContent ?? '';
      const digit = text.replace(/\D/g, '').slice(-1);
      const offset = text.lastIndexOf(digit);
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      const full = idEl.getBoundingClientRect();
      return {
        found: true as const,
        width: Math.max(0, Math.min(rect.right, clipRect.right) - Math.max(rect.left, clipRect.left)),
        tokenWidth: Math.max(0, Math.min(full.right, clipRect.right) - Math.max(full.left, clipRect.left)),
        fullWidth: full.width,
        text,
      };
    });

    expect(measurement.found).toBe(true);
    expect(measurement.text).toContain('111111');
    // Whole token must remain inside the clip (not merely the leading 'oc_…').
    expect(measurement.tokenWidth).toBeGreaterThanOrEqual(measurement.fullWidth - 0.5);
    expect(measurement.width).toBeGreaterThan(4);
  });
});
