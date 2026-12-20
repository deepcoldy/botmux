import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { botPersonalSubstituteOwnerTarget } from '../src/dashboard/personal-substitute-owner-defaults.js';

// 非文本断言：真实 SettingsBody + 生产 CSS 在 Chromium 中渲染；只断言几何、
// 控件状态与计算对比度，并将脱敏页面写入显式指定的截图目录。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

const ownerScenarioDefaults = {
  revoked: botPersonalSubstituteOwnerTarget(
    { ownerOpenId: 'ou_former', ownerUnionId: 'on_former' },
    { resolvedAllowedUsers: ['ou_current'] },
  ),
  conflict: botPersonalSubstituteOwnerTarget(
    { ownerOpenId: 'ou_alice', ownerUnionId: 'on_bob' },
    { resolvedAllowedUsers: ['ou_alice', 'ou_bob'] },
  ),
};

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/dashboard-personal-substitute-browser.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' }, logLevel: 'silent',
    define: { __PERSONAL_OWNER_TEST_DEFAULTS__: JSON.stringify(ownerScenarioDefaults) },
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js'
      ? bundle.outputFiles[0].text
      : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(executablePath ? { executablePath } : {}) });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

describe('personal substitute global settings visual evidence', () => {
  it.each(['light', 'dark'] as const)('renders the complete migration + trigger + duty + safety card in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin);
      // content-visibility intentionally skips offscreen groups in production.
      // Force paint only for the evidence capture so a tall locator screenshot
      // cannot contain placeholder blank bands or omit the offscreen target.
      await page.addStyleTag({ content: '* { content-visibility: visible !important; }' });
      const card = page.locator('#settings-personal-substitute');
      await page.waitForTimeout(250);
      if (await card.count() === 0) {
        throw new Error(`personal card missing; errors=${errors.join('\n')}; body=${(await page.locator('body').textContent())?.slice(0, 1000)}`);
      }
      await card.waitFor({ state: 'visible' });
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect.poll(() => page.locator('[data-action="toggle-personal-substitute"]').isChecked()).toBe(true);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-custom-prompt"]').inputValue())
        .toBe('仅回答已确认的事实；不确定时明确说明，不替本人作承诺。');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-duty-until"]').inputValue()).not.toBe('');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-legacy-warning"]').isVisible()).toBe(true);

      const audit = await card.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const groups = [...element.querySelectorAll('fieldset[data-group]')].map(group => {
          const box = group.getBoundingClientRect();
          const content = [...group.children].filter(child => child.tagName !== 'LEGEND')
            .map(child => child.getBoundingClientRect().bottom);
          return { name: group.getAttribute('data-group'), height: box.height, slack: box.bottom - Math.max(...content) };
        });
        const help = element.querySelector('.settings-help')!;
        const foreground = getComputedStyle(help).color;
        const background = getComputedStyle(document.body).backgroundColor;
        const channels = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const luminance = (rgb: number[]) => {
          const linear = rgb.map(value => {
            const c = value / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
        };
        const a = luminance(channels(foreground));
        const b = luminance(channels(background));
        return {
          width: rect.width,
          scrollWidth: element.scrollWidth,
          groups,
          contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          foreground,
          background,
        };
      });
      expect(audit.scrollWidth).toBeLessThanOrEqual(audit.width + 1);
      expect(audit.groups.map(group => group.name)).toEqual(['target', 'scopes', 'triggers', 'duty', 'safety']);
      for (const group of audit.groups) {
        expect(group.height, `${group.name} height`).toBeLessThan(1_200);
        expect(group.slack, `${group.name} slack`).toBeLessThan(100);
      }
      expect(audit.contrast, `${audit.foreground} on ${audit.background}`).toBeGreaterThanOrEqual(4.5);
      expect(errors).toEqual([]);

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        for (const group of ['target', 'scopes', 'triggers', 'duty', 'safety']) {
          await card.locator(`fieldset[data-group="${group}"]`).screenshot({
            path: join(output, `personal-substitute-${group}-${theme}.png`),
          });
        }
      }
    } finally {
      await page.close();
    }
  });
});

describe('personal substitute owner defaults and identity editing', () => {
  it('fills the selected Bot owner with zero typing and retargets the automatic identity', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?scenario=empty`);
      await page.addStyleTag({ content: '* { content-visibility: visible !important; }' });
      const toggle = page.locator('[data-action="toggle-personal-substitute"]');
      await toggle.waitFor();
      await toggle.locator('xpath=..').click();
      await page.locator('[data-testid="personal-substitute-target"]').selectOption('cli_demo_target');
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor();
      await expect.poll(() => row.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_owner');
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);

      await page.locator('[data-action="personal-substitute-target-add"]').click();
      const additionalRow = page.locator('[data-testid="personal-substitute-target-row-1"]');
      await additionalRow.locator('[data-input$=".type"]').selectOption('unionId');
      await additionalRow.locator('[data-input$=".id"]').fill('on_additional_person');
      await additionalRow.locator('[data-action="personal-substitute-target-resolve"]').click();
      await expect.poll(() => additionalRow.locator('[data-testid="personal-substitute-target-resolution-1"]').getAttribute('data-resolution')).toBe('ok');
      await page.locator('[data-testid="personal-substitute-target"]').selectOption('cli_demo_other');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_other_owner');
      await expect.poll(() => row.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => additionalRow.locator('[data-input$=".id"]').inputValue()).toBe('on_additional_person');
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(2);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute).toMatchObject({
        enabled: true,
        targetBotAppId: 'cli_demo_target',
        targets: [{ openId: 'ou_demo_owner', unionId: 'on_demo_owner', name: '示例机主' }],
      });
      expect(saves[1].personalSubstitute).toMatchObject({
        enabled: true,
        targetBotAppId: 'cli_demo_other',
        targets: [
          { openId: 'ou_demo_other_owner', name: '另一示例机主' },
          { unionId: 'on_additional_person', name: '追加示例身份' },
        ],
      });
      expect(saves[1].personalSubstitute.targets[0].openId).not.toBe('ou_demo_owner');
      expect(JSON.stringify(saves[1].personalSubstitute.targets)).not.toContain('on_demo_owner');
      expect(saves[1].personalSubstitute).not.toHaveProperty('botOptions');
      expect(saves[1].personalSubstitute).not.toHaveProperty('defaultOwnerTarget');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each([
    {
      scenario: 'revoked', expected: { openId: 'ou_current' }, forbidden: ['ou_former', 'on_former'],
    },
    {
      scenario: 'conflict', expected: { openId: 'ou_alice' }, forbidden: ['on_bob', 'ou_bob'],
    },
  ])('saves only the current verified owner projection for $scenario identities', async ({ scenario, expected, forbidden }) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?ownerScenario=${scenario}`);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor();
      await expect.poll(() => row.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe(expected.openId);
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.targets).toEqual([expected]);
      for (const stale of forbidden) expect(JSON.stringify(saves[0].personalSubstitute.targets)).not.toContain(stale);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each(['light', 'dark'] as const)('keeps email selected through real input, resolution and save in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin);
      await page.addStyleTag({ content: '* { content-visibility: visible !important; }' });
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const targets = page.locator('.personal-substitute-targets');
      const automaticRow = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await automaticRow.waitFor();
      await expect.poll(() => automaticRow.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => automaticRow.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_owner');
      await expect.poll(() => automaticRow.locator('[data-testid="personal-substitute-target-resolution-0"]').textContent()).toContain('自动获取：目标 Bot 机主');
      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        await targets.screenshot({ path: join(output, `owner-default-${theme}.png`) });
      }

      await page.locator('[data-action="personal-substitute-target-add"]').click();
      const emailRow = page.locator('[data-testid="personal-substitute-target-row-1"]');
      const idType = emailRow.locator('[data-input$=".type"]');
      const idInput = emailRow.locator('[data-input$=".id"]');
      for (const field of ['email', 'openId', 'userId', 'unionId', 'appId', 'email']) {
        await idType.selectOption(field);
        await expect.poll(() => idType.inputValue()).toBe(field);
        await expect.poll(() => idInput.inputValue()).toBe('');
      }
      await idInput.fill('second@example.invalid');
      await expect.poll(() => idType.inputValue()).toBe('email');
      await expect.poll(() => idInput.inputValue()).toBe('second@example.invalid');
      expect(await idInput.evaluate(element => document.activeElement === element)).toBe(true);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-save"]').isDisabled()).toBe(true);
      if (theme === 'light') await idInput.press('Tab');
      else await emailRow.locator('[data-action="personal-substitute-target-resolve"]').click();
      const resolution = emailRow.locator('[data-testid="personal-substitute-target-resolution-1"]');
      await expect.poll(() => resolution.getAttribute('data-resolution')).toBe('ok');
      await expect.poll(() => resolution.textContent()).toContain('已解析为可匹配身份');
      await expect.poll(() => emailRow.locator('[data-input$=".name"]').inputValue()).toBe('示例邮箱身份');
      expect(await resolution.locator('img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteResolutions.length)).toBe(1);
      const requests = await page.evaluate(() => (window as any).__personalSubstituteResolutions);
      expect(requests[0]).toMatchObject({
        url: '/api/bots/cli_demo_target/substitute-targets/resolve',
        body: { target: { email: 'second@example.invalid' } },
      });
      const refreshCount = await page.evaluate(() => (window as any).__personalSubstituteOwnerRefreshes);
      await page.locator('[data-action="refresh-personal-substitute-owner"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteOwnerRefreshes)).toBe(refreshCount + 1);
      await expect.poll(() => page.locator('.personal-substitute-target-row').count()).toBe(2);
      await expect.poll(() => idInput.inputValue()).toBe('second@example.invalid');
      await expect.poll(() => idType.inputValue()).toBe('email');
      await expect.poll(() => automaticRow.getAttribute('data-auto-owner')).toBe('bot');
      expect(await targets.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      if (output) await targets.screenshot({ path: join(output, `email-resolved-${theme}.png`) });

      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.targets).toHaveLength(2);
      expect(saves[0].personalSubstitute.targets[1]).toMatchObject({
        email: 'second@example.invalid',
        openId: 'ou_demo_email_owner',
        name: '示例邮箱身份',
      });
      await expect.poll(() => idType.inputValue()).toBe('email');
      await expect.poll(() => idInput.inputValue()).toBe('second@example.invalid');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('does not mark legacy email-only rows resolved and surfaces visibility failures without saving', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?scenario=legacy-email`);
      const toggle = page.locator('[data-action="toggle-personal-substitute"]');
      await toggle.waitFor();
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor();
      await expect.poll(() => row.locator('[data-input$=".type"]').inputValue()).toBe('email');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('legacy@example.invalid');
      expect(await row.locator('[data-testid="personal-substitute-target-resolution-0"]').count()).toBe(0);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-validation"]').getAttribute('data-validation')).toBe('targetResolution');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-save"]').isDisabled()).toBe(true);
      await row.locator('[data-input$=".id"]').fill('hidden@example.invalid');
      await row.locator('[data-action="personal-substitute-target-resolve"]').click();
      const resolution = row.locator('[data-testid="personal-substitute-target-resolution-0"]');
      await expect.poll(() => resolution.getAttribute('data-resolution')).toBe('error');
      await expect.poll(() => resolution.textContent()).toContain('目标 Bot 的通讯录可见范围不包含此用户');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-save"]').isDisabled()).toBe(true);
      expect(await page.evaluate(() => (window as any).__personalSubstituteSaves)).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('rejects a stale owner refresh after A-B-A even when the old request finishes last', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?controlRefresh=1`);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor();
      const selector = page.locator('[data-testid="personal-substitute-target"]');
      await page.locator('[data-action="refresh-personal-substitute-owner"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__pendingOwnerRefreshes.length)).toBe(1);
      await selector.selectOption('cli_demo_other');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_other_owner');
      await selector.selectOption('cli_demo_target');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_owner');
      await page.locator('[data-action="refresh-personal-substitute-owner"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__pendingOwnerRefreshes.length)).toBe(2);

      await page.evaluate(() => (window as any).__completeOwnerRefresh(1, {
        openId: 'ou_fresh_a', unionId: 'on_fresh_a', name: 'Fresh A',
      }));
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_fresh_a');
      await page.evaluate(() => (window as any).__completeOwnerRefresh(0, {
        openId: 'ou_stale_a', unionId: 'on_stale_a', name: 'Stale A',
      }));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_fresh_a');
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.targets).toEqual([
        { openId: 'ou_fresh_a', unionId: 'on_fresh_a', name: 'Fresh A' },
      ]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('does not resurrect an automatically detected owner row removed while refresh is pending', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?controlRefresh=1`);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor();
      await page.locator('[data-action="refresh-personal-substitute-owner"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__pendingOwnerRefreshes.length)).toBe(1);
      await page.locator('[data-action="personal-substitute-target-remove"]').click();
      await expect.poll(() => page.locator('.personal-substitute-target-row').count()).toBe(0);
      await page.evaluate(() => (window as any).__completeOwnerRefresh(0, {
        openId: 'ou_should_not_return', name: 'Must Stay Removed',
      }));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await page.locator('.personal-substitute-target-row').count()).toBe(0);
      expect(await page.evaluate(() => (window as any).__personalSubstituteSaves)).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
