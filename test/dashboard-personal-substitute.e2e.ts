import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { chromium, type Browser, type Page } from 'playwright';
import { botPersonalSubstituteOwnerTarget } from '../src/dashboard/personal-substitute-owner-defaults.js';
import { settingsHref } from '../src/dashboard/web/command-palette-sources.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE } from '../src/core/personal-substitute-config.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { releaseWecomCorePorts, reserveWecomCorePort } from './helpers/wecom-core-port.js';

// 非文本断言：真实 SettingsPage + 生产 CSS 在 Chromium 中渲染；只断言行为、几何、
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

async function openAdvanced(page: Page) {
  const dialog = page.locator('[data-testid="personal-substitute-advanced"]');
  await page.locator('[data-testid="personal-substitute-advanced-open"]').click();
  await dialog.waitFor({ state: 'visible' });
  return dialog;
}

async function closeAdvanced(page: Page) {
  const dialog = page.locator('[data-testid="personal-substitute-advanced"]');
  await page.locator('[data-testid="personal-substitute-advanced-close"]').click();
  await dialog.waitFor({ state: 'hidden' });
}

async function forceAllContentVisible(page: Page): Promise<void> {
  // content-visibility intentionally skips offscreen groups in production. Force
  // paint for geometry/evidence without replacing any production layout CSS.
  await page.addStyleTag({ content: '* { content-visibility: visible !important; }' });
}

async function enableHoursForScreenshot(page: Page): Promise<void> {
  await page.locator('[data-action="personal-substitute-hours"]').locator('xpath=..').click();
  await page.locator('[data-action="personal-substitute-weekend-all-day"]').locator('xpath=..').click();
  await page.getByTestId('personal-hours-add').click();
  await page.getByTestId('personal-hours-start-1').fill('12:00');
  await page.getByTestId('personal-hours-end-1').fill('14:00');
  expect(await page.locator('[data-action="personal-substitute-weekend-all-day"]').isChecked()).toBe(true);
  expect(await page.getByTestId('personal-hours-start-1').inputValue()).toBe('12:00');
  expect(await page.getByTestId('personal-hours-end-1').inputValue()).toBe('14:00');
}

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

describe('AI Twin settings visual evidence', () => {
  it('round-trips reply format through real loopback GET and PUT at 390px', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-format-'));
    const dir = join(home, '.botmux');
    const data = join(dir, 'data');
    mkdirSync(data, { recursive: true });
    const bots = join(dir, 'bots.json');
    const config = join(dir, 'config.json');
    const html = join(home, 'index.html');
    writeFileSync(bots, '[]');
    writeFileSync(join(dir, '.env'), '');
    writeFileSync(config, JSON.stringify({ personalSubstitute: {
      enabled: false, transport: 'platform', triggerPrefixes: ['ask'], targets: [{ openId: 'ou_fixture', unionId: 'on_fixture' }],
      dmScope: 'inherit', ownerCommandEnabled: false, ownerCommandChats: ['oc_retired'],
      ownerCommandPrefixes: ['!'], topicGroups: true, topicActiveSessionTrigger: true,
      dutyMode: { enabled: true, until: 1_800_000_000_000, allowMentionWithoutPrefix: false, allowDmWithoutPrefix: true },
      ownerPresencePauseMinutes: 30, explicitPrefixBypassesPresencePause: false,
      pauseCommand: '/ai-pause', resumeCommand: '/ai-resume', keywords: ['retired'], progressReminderSec: 30,
      chatScope: 'blocklist', chats: ['oc_allow'], excludedChats: ['oc_block'], alwaysOnChats: ['oc_always'],
    } }));
    writeFileSync(html, await (await fetch(origin)).text());
    const token = loadOrCreatePersistedToken(join(dir, '.dashboard-token'));
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const child = spawnTsScript(resolve('test/helpers/dashboard-with-fixture-index.ts'), [], {
      env: { ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data, BOTS_CONFIG: bots,
        BOTMUX_GLOBAL_CONFIG_FILE: config, BOTMUX_ONBOARDING_TEST_INDEX: html,
        BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PORT: String(await reserveWecomCorePort()) },
      stdio: 'ignore',
    });
    try {
      const portFile = join(dir, '.dashboard-port');
      await expect.poll(() => existsSync(portFile), { timeout: 20_000 }).toBe(true);
      const base = 'http://127.0.0.1:' + readFileSync(portFile, 'utf8').trim();
      await page.context().addCookies([{ name: 'botmux_dashboard_token', value: token, url: base }]);
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== base) return route.abort();
        if (url.pathname === '/fixture.js') return route.fulfill({ response: await page.request.get(origin + '/fixture.js') });
        return route.continue();
      });
      const format = page.getByTestId('personal-substitute-reply-format');
      const retiredKeys = [
        'dmScope', 'ownerCommandEnabled', 'ownerCommandChats', 'ownerCommandPrefixes',
        'topicGroups', 'topicActiveSessionTrigger', 'dutyMode', 'ownerPresencePauseMinutes',
        'explicitPrefixBypassesPresencePause', 'pauseCommand', 'resumeCommand', 'keywords',
        'progressReminderSec', 'chatScope', 'chats', 'excludedChats', 'alwaysOnChats',
      ];
      const load = async (expected: string, first = false) => {
        if (first) await page.goto(base + '/?loopback=1');
        else await page.reload();
        const response = await page.request.get(base + '/api/settings');
        const personal = (await response.json()).settings.personalSubstitute;
        expect(personal.replyFormat).toBe(expected);
        for (const key of retiredKeys) expect(personal).not.toHaveProperty(key);
        await forceAllContentVisible(page);
        await expect.poll(() => format.inputValue({ timeout: 5000 })).toBe(expected);
      };
      await load('post', true);
      for (const enabled of [false, true]) {
        const ownerCard = page.locator('[data-action="personal-substitute-owner-dm-streaming-card"]');
        await ownerCard.scrollIntoViewIfNeeded();
        await expect.poll(() => ownerCard.isChecked()).toBe(!enabled);
        expect(await page.locator('[data-action="personal-substitute-disable-control-card"]').count()).toBe(0);
        await ownerCard.evaluate((element: HTMLInputElement) => element.click());
        await expect.poll(() => ownerCard.isChecked()).toBe(enabled);
        const [saved] = await Promise.all([
          page.waitForResponse(r => r.url() === base + '/api/settings' && r.request().method() === 'PUT'),
          page.getByTestId('personal-substitute-save').click({ timeout: 5000 }),
        ]);
        expect(saved.status(), (await saved.json()).error).toBe(200);
        const persisted = JSON.parse(readFileSync(config, 'utf8')).personalSubstitute;
        expect(persisted.ownerDmStreamingCard).toBe(enabled);
        expect(persisted.disableControlCard).toBe(!enabled);
        await load('post');
      }
      for (const value of ['card', 'post', 'legacy']) {
        await format.selectOption(value);
        expect(await format.inputValue()).toBe(value);
        const [saved] = await Promise.all([
          page.waitForResponse(r => r.url() === base + '/api/settings' && r.request().method() === 'PUT'),
          page.getByTestId('personal-substitute-save').click({ timeout: 5000 }),
        ]);
        expect(saved.status(), (await saved.json()).error).toBe(200);
        const persisted = JSON.parse(readFileSync(config, 'utf8')).personalSubstitute;
        expect(persisted.replyFormat).toBe(value);
        for (const key of retiredKeys) expect(persisted).not.toHaveProperty(key);
        await load(value);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        expect(await format.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
        const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
        if (value === 'card' && output) {
          mkdirSync(output, { recursive: true });
          await format.locator('..').screenshot({ path: join(output, 'reply-format.png') });
        }
      }
    } finally {
      await page.close();
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGTERM');
        await closed;
      }
      await releaseWecomCorePorts();
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  it('refreshes owner settings on focus without overwriting an edited signature', async () => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
    try {
      await page.goto(origin + '/?scenario=platform-ready');
      await forceAllContentVisible(page);
      const signature = page.getByTestId('personal-substitute-signature');
      await signature.waitFor();
      const refresh = (revision: string) => page.evaluate(version => {
        Object.assign((window as any).__personalSubstituteSettings, { revision: version, ownerSendSignature: version });
        window.dispatchEvent(new Event('focus'));
      }, revision);
      await refresh('updated');
      await expect.poll(() => signature.inputValue()).toBe('updated');
      await openAdvanced(page);
      expect(await page.getByTestId('personal-substitute-owner-commands-legacy').count()).toBe(0);
      expect(await page.getByTestId('personal-substitute-dm-legacy-scope').count()).toBe(0);
      expect(await page.getByTestId('personal-substitute-ownerCommandChats').count()).toBe(0);
      expect(await page.getByTestId('personal-substitute-ownerCommandPrefixes').count()).toBe(0);
      await closeAdvanced(page);
      await signature.fill('draft');
      await refresh('latest');
      const card = page.locator('#settings-personal-substitute');
      await card.locator('[role=alert]').first().waitFor();
      expect(await signature.inputValue()).toBe('draft');
      expect(await page.getByTestId('personal-substitute-save').isDisabled()).toBe(true);
      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) await card.screenshot({ path: join(output, 'owner-conflict.png') });
      await card.locator('[data-action=reset-personal-substitute]').click();
      expect(await signature.inputValue()).toBe('latest');
    } finally {
      await page.close();
    }
  });
  it.each([
    ['settings.personalSubstituteReplyMode', '[data-testid="personal-substitute-reply-mode"]'],
    ['settings.personalSubstituteTargets', '.personal-substitute-targets'],
    ['settings.personalSubstituteCustomPrompt', '[data-testid="personal-substitute-custom-prompt"]'],
  ])('opens the advanced dialog for a ⌘K field deep link: %s', async (fieldKey, selector) => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    try {
      await page.goto(origin + '/?scenario=platform-ready' + settingsHref('settings-personal-substitute', fieldKey));
      await forceAllContentVisible(page);
      const dialog = page.locator('[data-testid="personal-substitute-advanced"]');
      await dialog.waitFor({ state: 'visible', timeout: 10_000 });
      const target = page.locator(selector).first();
      await target.waitFor({ state: 'visible', timeout: 5_000 });
      // Deep-link focus must scroll the row into the dialog's visible area.
      await dialog.locator('.palette-target-flash').first().waitFor({ state: 'visible', timeout: 5_000 });
      await page.waitForTimeout(700);
      const box = await target.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(1100);
      await closeAdvanced(page);
    } finally {
      await page.close();
    }
  });

  it.each(['light', 'dark'] as const)('defaults the platform reply format to Markdown post in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    try {
      await page.goto(origin + '/?scenario=platform-ready');
      await forceAllContentVisible(page);
      const format = page.getByTestId('personal-substitute-reply-format');
      await format.waitFor({ state: 'visible' });
      await expect.poll(() => format.inputValue()).toBe('post');
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        await format.locator('..').screenshot({ path: join(output, `reply-format-default-${theme}.png`), animations: 'disabled' });
      }
    } finally {
      await page.close();
    }
  });


  it.each(['light', 'dark'] as const)('renders compact main controls and a scrollable advanced dialog in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin + '/?scenario=platform-ready');
      await forceAllContentVisible(page);
      const card = page.locator('#settings-personal-substitute');
      await card.waitFor({ state: 'visible' });
      await page.locator('[data-testid="personal-substitute-platform"][data-platform-state="ready"]').waitFor();
      const ownerBangChats = page.getByTestId('personal-substitute-ownerBangChats');
      await ownerBangChats.waitFor({ state: 'visible' });
      await ownerBangChats.fill('all-internal');
      expect(await ownerBangChats.inputValue()).toBe('all-internal');
      await enableHoursForScreenshot(page);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect.poll(() => page.locator('[data-action="toggle-personal-substitute"]').isChecked()).toBe(true);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-signature"]').inputValue())
        .toBe(DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE);
      expect(await page.locator('[data-testid="personal-substitute-legacy-warning"]').count()).toBe(0);
      expect(await page.locator('[data-testid="personal-substitute-custom-prompt"]').isVisible()).toBe(false);
      expect(await page.locator('[data-action="personal-substitute-read-only"]').count()).toBe(0);
      expect(await card.getByTestId('personal-substitute-main-grid').getByTestId('personal-substitute-owner-follow').count()).toBe(0);
      const policySummary = page.getByTestId('personal-substitute-guest-policy');
      expect(await policySummary.count()).toBe(1);
      await expect.poll(() => policySummary.getAttribute('data-policy')).toBe('readonly');
      expect(await policySummary.locator('[data-testid="personal-substitute-guest-policy-open"]').getAttribute('href'))
        .toBe('#/bot-defaults?bot=cli_demo_target&tab=security&section=guest-tool-policy');
      // The summary covers only the options that remain inside the dialog.
      const summary = await page.getByTestId('personal-substitute-advanced-summary').textContent();
      expect(summary).toContain(zh['settings.personalSubstituteReplyModeQuote']);
      expect(summary).toContain(zh['settings.personalSubstituteAdvancedTargets'].replace('{count}', '1'));
      expect(summary).not.toContain('/ai');

      const audit = await card.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const groups = [...element.querySelectorAll(':scope .settings-personal-substitute > .personal-substitute-policy-grid > fieldset[data-group]')].map(group => {
          const box = group.getBoundingClientRect();
          return {
            name: group.getAttribute('data-group'), height: box.height, width: box.width,
            top: box.top, bottom: box.bottom,
          };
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
      expect(audit.groups.map(group => group.name)).toEqual(['target', 'group', 'dm', 'core', 'advanced']);
      for (const group of audit.groups) {
        expect(group.height, `${group.name} height`).toBeLessThan(1_600);
      }
      const target = audit.groups.find(group => group.name === 'target')!;
      const core = audit.groups.find(group => group.name === 'core')!;
      const group = audit.groups.find(group => group.name === 'group')!;
      const dm = audit.groups.find(group => group.name === 'dm')!;
      expect(target.width).toBeGreaterThan(group.width * 1.5);
      expect(core.width).toBeGreaterThan(group.width * 1.5);
      expect(dm.top).toBe(group.top);
      expect(dm.height).toBe(group.height);
      expect(audit.contrast, `${audit.foreground} on ${audit.background}`).toBeGreaterThanOrEqual(4.5);

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        const fullHeight = await card.evaluate(element => element.getBoundingClientRect().height);
        await page.setViewportSize({ width: 1500, height: Math.ceil(fullHeight + 120) });
        await card.screenshot({ path: join(output, `ai-twin-main-${theme}.png`), animations: 'disabled' });
        await policySummary.screenshot({ path: join(output, `ai-twin-policy-readonly-${theme}.png`) });
      }

      await page.setViewportSize({ width: 1500, height: 900 });
      const ownerCard = page.locator('[data-action="personal-substitute-owner-dm-streaming-card"]');
      await ownerCard.scrollIntoViewIfNeeded();
      await expect.poll(() => ownerCard.isChecked()).toBe(true);
      expect(await page.locator('[data-action="personal-substitute-disable-control-card"]').count()).toBe(0);
      if (output) {
        await card.locator('fieldset[data-group="dm"]').screenshot({
          path: join(output, `ai-twin-owner-dm-card-${theme}.png`),
          animations: 'disabled',
        });
      }
      const dialog = await openAdvanced(page);
      expect(await page.getByTestId('personal-substitute-guest-policy').count()).toBe(1);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-custom-prompt"]').inputValue())
        .toBe('仅回答已确认的事实；不确定时明确说明，不替本人作承诺。');
      const advancedAudit = await dialog.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const body = element.querySelector<HTMLElement>('.personal-substitute-advanced-body')!;
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          horizontalOverflow: element.scrollWidth > element.clientWidth + 1 || body.scrollWidth > body.clientWidth + 1,
          internallyScrollable: body.scrollHeight > body.clientHeight + 1,
          groups: [...body.querySelectorAll('fieldset[data-group]')].map(group => group.getAttribute('data-group')),
        };
      });
      expect(advancedAudit.left).toBeGreaterThanOrEqual(0);
      expect(advancedAudit.top).toBeGreaterThanOrEqual(0);
      expect(advancedAudit.right).toBeLessThanOrEqual(advancedAudit.viewportWidth + 1);
      expect(advancedAudit.bottom).toBeLessThanOrEqual(advancedAudit.viewportHeight + 1);
      expect(advancedAudit.horizontalOverflow).toBe(false);
      expect(advancedAudit.internallyScrollable).toBe(true);
      expect(advancedAudit.groups).toEqual(['identities', 'reply']);
      const expandedHeight = await dialog.evaluate(element => {
        const body = element.querySelector<HTMLElement>('.personal-substitute-advanced-body')!;
        const header = element.querySelector<HTMLElement>('.personal-substitute-advanced-header')!;
        const footer = element.querySelector<HTMLElement>('.personal-substitute-advanced-footer')!;
        return body.scrollHeight + header.getBoundingClientRect().height + footer.getBoundingClientRect().height + 48;
      });
      await page.setViewportSize({ width: 1500, height: Math.ceil(expandedHeight) });
      await expect.poll(() => dialog.evaluate(element => {
        const body = element.querySelector<HTMLElement>('.personal-substitute-advanced-body')!;
        return body.scrollHeight <= body.clientHeight + 1;
      })).toBe(true);
      expect(await dialog.locator('fieldset[data-group="identities"]').isVisible()).toBe(true);
      const reply = dialog.locator('fieldset[data-group="reply"]');
      await reply.scrollIntoViewIfNeeded();
      await expect.poll(() => reply.isVisible()).toBe(true);
      expect(await reply.textContent()).toContain(zh['settings.personalSubstituteCustomPrompt']);
      expect(await reply.textContent()).toContain(zh['settings.personalSubstituteExternalReadOnlyHelp']);
      expect(await reply.getByTestId('personal-substitute-reply-mode').inputValue()).toBe('quote');
      expect(await reply.getByTestId('personal-substitute-owner-follow').count()).toBe(1);
      expect(await reply.getByTestId('personal-substitute-guest-policy').count()).toBe(0);
      const replyBox = await reply.boundingBox();
      const advancedBodyBox = await dialog.locator('.personal-substitute-advanced-body').boundingBox();
      expect(replyBox).not.toBeNull();
      expect(advancedBodyBox).not.toBeNull();
      expect(replyBox!.y).toBeGreaterThanOrEqual(advancedBodyBox!.y - 1);
      expect(replyBox!.y + replyBox!.height).toBeLessThanOrEqual(advancedBodyBox!.y + advancedBodyBox!.height + 1);
      if (output) await dialog.screenshot({ path: join(output, `ai-twin-advanced-${theme}.png`), animations: 'disabled' });
      if (output) await dialog.screenshot({ path: join(output, `ai-twin-reply-${theme}.png`), animations: 'disabled' });
      await page.locator('[data-action="close-personal-substitute-advanced-footer"]').click();
      await dialog.waitFor({ state: 'hidden' });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('keeps all four layout rows usable at 390px and captures mobile evidence', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(origin + '/?scenario=modern');
      await forceAllContentVisible(page);
      const card = page.locator('#settings-personal-substitute');
      await card.waitFor({ state: 'visible' });
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await enableHoursForScreenshot(page);
      const main = card.getByTestId('personal-substitute-main-grid');
      expect(await main.locator(':scope > fieldset[data-group]').evaluateAll(groups =>
        groups.map(group => group.getAttribute('data-group')))).toEqual(['target', 'group', 'dm', 'core', 'advanced']);
      expect(await page.getByTestId('personal-substitute-advanced').isVisible()).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        const fullHeight = await card.evaluate(element => element.getBoundingClientRect().height);
        await page.setViewportSize({ width: 390, height: Math.ceil(fullHeight + 100) });
        await card.screenshot({ path: join(output, 'ai-twin-main-mobile-light.png'), animations: 'disabled' });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const dialog = await openAdvanced(page);
      expect(await dialog.locator('fieldset[data-group]').evaluateAll(groups =>
        groups.map(group => group.getAttribute('data-group')))).toEqual(['identities', 'reply']);
      expect(await dialog.evaluate(element => {
        const body = element.querySelector<HTMLElement>('.personal-substitute-advanced-body')!;
        return element.scrollWidth > element.clientWidth + 1 || body.scrollWidth > body.clientWidth + 1;
      })).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      if (output) await dialog.screenshot({ path: join(output, 'ai-twin-advanced-mobile-light.png'), animations: 'disabled' });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('resolves sender chips by email and cached name, preserves legacy IDs, and saves normalized Open IDs', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${origin}/?scenario=modern`);
      await forceAllContentVisible(page);
      await openAdvanced(page);
      const trusted = page.getByTestId('personal-substitute-trustedSenderOpenIds');
      const existing = page.getByTestId('personal-substitute-trustedSenderOpenIds-chip-ou_demo_collaborator');
      await expect.poll(() => existing.getAttribute('data-profile-state')).toBe('resolved');
      expect(await existing.textContent()).toContain('示例协作者');
      expect(await existing.textContent()).toContain('collaborator@example.invalid');
      const ignored = page.getByTestId('personal-substitute-ignoredSenderOpenIds-chip-ou_demo_muted');
      await expect.poll(() => ignored.getAttribute('data-profile-state')).toBe('resolved');
      expect(await ignored.textContent()).toContain('示例忽略联系人');

      const input = page.getByTestId('personal-substitute-trustedSenderOpenIds-input');
      await input.fill('added@example.invalid');
      await page.getByTestId('personal-substitute-trustedSenderOpenIds-add').click();
      const added = page.getByTestId('personal-substitute-trustedSenderOpenIds-chip-ou_demo_added');
      await added.waitFor({ state: 'visible' });
      expect(await added.textContent()).toContain('新添加协作者');
      expect(await added.textContent()).toContain('added@example.invalid');
      await input.fill('示例新联系人');
      await page.getByTestId('personal-substitute-trustedSenderOpenIds-add').click();
      const named = page.getByTestId('personal-substitute-trustedSenderOpenIds-chip-ou_demo_named');
      await named.waitFor({ state: 'visible' });
      expect(await named.textContent()).toContain('示例新联系人');
      expect(await page.locator('[data-testid$="-permission"]').count()).toBe(0);
      expect(await trusted.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        await trusted.scrollIntoViewIfNeeded();
        await trusted.screenshot({ path: join(output, 'ai-twin-sender-picker-light.png'), animations: 'disabled' });
      }
      await closeAdvanced(page);
      await page.getByTestId('personal-substitute-save').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.trustedSenderOpenIds).toEqual([
        'ou_demo_collaborator', 'ou_demo_added', 'ou_demo_named',
      ]);
      expect(saves[0].personalSubstitute.ignoredSenderOpenIds).toEqual(['ou_demo_muted']);
      const requests = await page.evaluate(() => (window as any).__personalSubstituteResolutions);
      expect(requests.some((entry: any) => entry.body.target?.email === 'added@example.invalid')).toBe(true);
      expect(requests.some((entry: any) => entry.body.target?.name === '示例新联系人')).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('shows contact-scope guidance without losing input and still allows a direct Open ID fallback', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${origin}/?scenario=modern&identity=denied`);
      await openAdvanced(page);
      const input = page.getByTestId('personal-substitute-ignoredSenderOpenIds-input');
      await input.fill('denied@example.invalid');
      await page.getByTestId('personal-substitute-ignoredSenderOpenIds-add').click();
      const notice = page.getByTestId('personal-substitute-ignoredSenderOpenIds-permission');
      await notice.waitFor({ state: 'visible' });
      expect(await notice.textContent()).toContain('contact:user.id:readonly');
      expect(await notice.textContent()).toContain('ou_');
      expect(await input.inputValue()).toBe('denied@example.invalid');
      expect(await page.getByTestId('personal-substitute-ignoredSenderOpenIds-chip-ou_demo_muted').count()).toBe(1);
      await input.fill('ou_manual_fallback');
      await page.getByTestId('personal-substitute-ignoredSenderOpenIds-add').click();
      await page.getByTestId('personal-substitute-ignoredSenderOpenIds-chip-ou_manual_fallback').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await closeAdvanced(page);
      await page.getByTestId('personal-substitute-save').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.ignoredSenderOpenIds).toEqual(['ou_demo_muted', 'ou_manual_fallback']);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each(['light', 'dark'] as const)('renders configured-policy summaries with contrast in %s theme', async theme => {
    const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
    if (output) mkdirSync(output, { recursive: true });
    for (const policy of ['off', 'guarded', 'readonly'] as const) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.goto(`${origin}/?policy=${policy}`);
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const summary = page.getByTestId('personal-substitute-guest-policy');
        expect(await summary.count()).toBe(1);
        await summary.waitFor({ state: 'visible' });
        expect(await summary.getAttribute('data-policy')).toBe(policy);
        expect(await summary.getAttribute('data-policy-source')).toBe('configured');
        expect(await summary.textContent()).toContain(zh[{
          off: 'settings.personalSubstituteGuestPolicyOff',
          guarded: 'settings.personalSubstituteGuestPolicyGuarded',
          readonly: 'settings.personalSubstituteGuestPolicyReadonly',
        }[policy]]);
        const audit = await summary.evaluate(element => {
          const channels = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
          const luminance = (rgb: number[]) => rgb.map(value => {
            const c = value / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
          const style = getComputedStyle(element);
          const a = luminance(channels(style.color));
          const b = luminance(channels(style.backgroundColor));
          return {
            contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
            overflow: element.scrollWidth > element.clientWidth + 1,
          };
        });
        expect(audit.overflow).toBe(false);
        expect(audit.contrast).toBeGreaterThanOrEqual(4.5);
        if (output) await summary.screenshot({ path: join(output, `ai-twin-policy-${policy}-${theme}.png`) });
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    }
  });

  it('saves an empty prefix list, keeps it after reload, and dims prefix switches without losing preferences', async () => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin);
      await forceAllContentVisible(page);
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();

      // The default fixture has no explicit target row; switching Bots triggers
      // the same automatic owner resolution used by the owner-defaults scenario.
      const targetSelect = page.locator('[data-testid="personal-substitute-target"]');
      await targetSelect.selectOption('cli_demo_other');
      await targetSelect.selectOption('cli_demo_target');
      await expect.poll(() => page.locator(
        '[data-testid="personal-substitute-target-row-0"] [data-input$=".id"]',
      ).inputValue()).toBe('ou_demo_owner');

      const prefixes = page.locator('[data-testid="personal-substitute-groupTriggerPrefixes"]');
      const dmPrefixes = page.locator('[data-testid="personal-substitute-dmTriggerPrefixes"]');
      await expect.poll(() => prefixes.inputValue()).toBe('/ai\n!ai');
      await prefixes.fill('');
      await dmPrefixes.fill('');
      expect(await page.locator('[data-testid="personal-substitute-save"]').isDisabled()).toBe(false);

      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.groupTriggerPrefixes).toEqual([]);
      expect(saves[0].personalSubstitute.dmTriggerPrefixes).toEqual([]);
      expect(saves[0].personalSubstitute.groupRequirePrefix).toBe(true);
      await expect.poll(() => prefixes.inputValue()).toBe('');

      const groupSwitch = page.locator('[data-action="personal-substitute-group-prefix"]');
      const dmSwitch = page.locator('[data-action="personal-substitute-dm-prefix"]');
      await expect.poll(() => groupSwitch.isChecked()).toBe(false);
      await expect.poll(() => groupSwitch.isDisabled()).toBe(true);
      await expect.poll(() => dmSwitch.isChecked()).toBe(false);
      await expect.poll(() => dmSwitch.isDisabled()).toBe(true);
      await expect.poll(() => page.locator('#settings-personal-substitute').textContent()).toContain('尚未填写触发前缀');

      // Reload against a GET response that explicitly keeps triggerPrefixes: [].
      await page.goto(`${origin}/?prefixes=empty`);
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await expect.poll(() => prefixes.inputValue()).toBe('');
      await expect.poll(() => dmPrefixes.inputValue()).toBe('');
      await expect.poll(() => groupSwitch.isChecked()).toBe(false);
      await expect.poll(() => groupSwitch.isDisabled()).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each(['light', 'dark'] as const)('shows the empty-prefix main panel and inactive switches in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?prefixes=empty`);
      await forceAllContentVisible(page);
      const card = page.locator('#settings-personal-substitute');
      await card.waitFor({ state: 'visible' });
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-groupTriggerPrefixes"]').inputValue()).toBe('');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-dmTriggerPrefixes"]').inputValue()).toBe('');

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        await card.screenshot({ path: join(output, `ai-twin-empty-prefixes-main-${theme}.png`) });
      }

      const dialog = await openAdvanced(page);
      expect(await dialog.locator('fieldset[data-group]').evaluateAll(groups =>
        groups.map(group => group.getAttribute('data-group')))).toEqual(['identities', 'reply']);
      expect(await dialog.getByTestId('personal-substitute-progress-reminder').count()).toBe(0);
      expect(await dialog.getByTestId('personal-substitute-duty-until').count()).toBe(0);
      await expect.poll(() => page.locator('[data-action="personal-substitute-group-prefix"]').isDisabled()).toBe(true);
      await expect.poll(() => page.locator('[data-action="personal-substitute-dm-prefix"]').isDisabled()).toBe(true);
      if (output) {
        mkdirSync(output, { recursive: true });
        await dialog.screenshot({ path: join(output, `ai-twin-empty-prefixes-advanced-${theme}.png`) });
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('keeps one draft across edit, Esc, backdrop and close-button dismissal without narrow-screen overflow', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 760 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin);
      await forceAllContentVisible(page);
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      const trigger = page.locator('[data-testid="personal-substitute-advanced-open"]');
      const dialog = await openAdvanced(page);
      expect(await dialog.getAttribute('aria-modal')).toBe('true');
      expect(await dialog.getAttribute('aria-labelledby')).not.toBe('');
      const geometry = await dialog.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const body = element.querySelector<HTMLElement>('.personal-substitute-advanced-body')!;
        return {
          left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
          viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
          bodyOverflow: body.scrollWidth > body.clientWidth + 1,
          internallyScrollable: body.scrollHeight > body.clientHeight + 1,
          pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      expect(geometry.left).toBeGreaterThanOrEqual(0);
      expect(geometry.top).toBeGreaterThanOrEqual(0);
      expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
      expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
      expect(geometry.bodyOverflow).toBe(false);
      expect(geometry.pageOverflow).toBe(false);
      expect(geometry.internallyScrollable).toBe(true);

      const prompt = page.locator('[data-testid="personal-substitute-custom-prompt"]');
      await prompt.scrollIntoViewIfNeeded();
      await prompt.fill('窄屏高级草稿');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await expect.poll(() => trigger.evaluate(element => document.activeElement === element)).toBe(true);

      await openAdvanced(page);
      await expect.poll(() => prompt.inputValue()).toBe('窄屏高级草稿');
      await page.mouse.click(1, 1);
      await dialog.waitFor({ state: 'hidden' });
      await openAdvanced(page);
      await closeAdvanced(page);
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.customPrompt).toBe('窄屏高级草稿');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe('AI Twin native private-Bot P2P and group visual evidence', () => {
  const cases = (['light', 'dark'] as const).flatMap(theme => [
    { scenario: 'native-ready', state: 'ready', groupState: 'ready', granted: 3, groupGranted: 3, theme, label: 'desktop', width: 1440, height: 1100 },
    { scenario: 'native-unauthorized', state: 'missing', groupState: 'missing', granted: 2, groupGranted: 1, theme, label: 'narrow', width: 390, height: 844 },
    { scenario: 'native-group-upgrade', state: 'ready', groupState: 'missing', granted: 3, groupGranted: 2, theme, label: 'group-upgrade', width: 390, height: 844 },
  ] as const);

  it.each(cases)('renders $scenario in $theme $label without horizontal overflow', async testCase => {
    const { scenario, state, groupState, granted, groupGranted, theme, width, height } = testCase;
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${origin}/?scenario=${scenario}`);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await forceAllContentVisible(page);
      const card = page.locator('#settings-personal-substitute');
      const status = page.locator('[data-testid="personal-substitute-native-p2p-status"]');
      const groupStatus = page.locator('[data-testid="personal-substitute-native-group-status"]');
      await status.waitFor({ state: 'visible' });
      await groupStatus.waitFor({ state: 'visible' });
      await expect.poll(() => status.getAttribute('data-native-p2p-state')).toBe(state);
      await expect.poll(() => groupStatus.getAttribute('data-native-group-state')).toBe(groupState);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-groupTriggerPrefixes"]').inputValue()).toBe('/group-ai');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-dmTriggerPrefixes"]').inputValue()).toBe('/dm-ai');
      expect(await page.locator('[data-action="personal-substitute-native-p2p"]').count()).toBe(0);
      expect(await page.locator('[data-action="personal-substitute-enable-dm"]').isChecked()).toBe(true);
      expect(await page.locator('[data-action="personal-substitute-native-p2p-reactions"]').isChecked()).toBe(true);
      expect(await status.locator('[data-scope]').count()).toBe(3);
      expect(await status.locator('[data-scope].is-ready').count()).toBe(granted);
      expect(await status.textContent()).toContain('im:message.p2p_msg:get_as_user');
      expect(await status.locator('[data-scope="im:message.send_as_user"]').count()).toBe(0);
      expect(await groupStatus.locator('[data-scope]').count()).toBe(3);
      expect(await groupStatus.locator('[data-scope].is-ready').count()).toBe(groupGranted);
      expect(await groupStatus.textContent()).toContain('im:message.group_msg:get_as_user');
      expect(await groupStatus.locator('[data-scope="im:message.send_as_user"]').count()).toBe(0);
      expect(await card.textContent()).toContain('原生私聊不发送 Bot 流式/进度状态卡');

      if (scenario !== 'native-ready') {
        await page.evaluate(() => { window.open = (() => null) as typeof window.open; });
        const channel = scenario === 'native-group-upgrade' ? 'group' : 'p2p';
        await page.locator(`[data-testid="personal-substitute-native-${channel}-authorize"]`).click();
        const link = page.locator(`[data-testid="personal-substitute-native-${channel}-authorization-link"]`);
        await link.waitFor({ state: 'visible' });
        expect(await link.getAttribute('href')).toBe('https://platform.example/authorize?state=fixture');
      }

      const geometry = await card.evaluate(element => ({
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
        pageWidth: document.documentElement.clientWidth,
        pageScrollWidth: document.documentElement.scrollWidth,
        scopeOverflow: [...element.querySelectorAll<HTMLElement>('.personal-substitute-native-p2p-scope-list > li')]
          .some(row => row.scrollWidth > row.clientWidth + 1),
      }));
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
      expect(geometry.pageScrollWidth).toBeLessThanOrEqual(geometry.pageWidth + 1);
      expect(geometry.scopeOverflow).toBe(false);

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        // A tall card captured through a short viewport can contain unpainted
        // tiles. Give the real page enough vertical space before taking evidence;
        // width and the overflow assertions above remain the original viewport.
        const fullHeight = await card.evaluate(element => element.getBoundingClientRect().height);
        await page.setViewportSize({ width, height: Math.ceil(fullHeight + 120) });
        await card.screenshot({
          path: join(output, `personal-substitute-${scenario.replace('native-', 'native-p2p-')}-${theme}.png`),
          animations: 'disabled',
        });
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe('AI Twin dual-transport visual evidence', () => {
  const scenarios = [
    { scenario: 'platform-ready', state: 'ready', follow: true, supported: true, authorized: true, ownerComplete: true },
    { scenario: 'platform-missing-identity', state: 'degraded', follow: false, supported: true, authorized: false, ownerComplete: false },
    { scenario: 'platform-unauthorized', state: 'degraded', follow: false, supported: true, authorized: false, ownerComplete: true },
    { scenario: 'platform-probe-failed', state: 'degraded', follow: false, supported: false, authorized: false, ownerComplete: true },
    { scenario: 'platform-unsupported', state: 'degraded', follow: false, supported: false, authorized: false, ownerComplete: true },
    { scenario: 'platform-unbound', state: 'degraded', follow: false, supported: false, authorized: false, ownerComplete: true },
  ] as const;
  const cases = scenarios.flatMap(scenario => (['light', 'dark'] as const).flatMap(theme => [
    { ...scenario, theme, label: 'desktop', width: 1440, height: 1200 },
    { ...scenario, theme, label: 'narrow', width: 420, height: 1000 },
  ]));

  it.each(cases)('renders $scenario without overflow in $theme $label', async testCase => {
    const { scenario, state, follow, supported, authorized, ownerComplete, theme, label, width, height } = testCase;
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${origin}/?scenario=${scenario}`);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await forceAllContentVisible(page);
      const card = page.locator('#settings-personal-substitute');
      const platform = page.locator(`[data-testid="personal-substitute-platform"][data-platform-state="${state}"]`);
      await platform.waitFor({ state: 'visible' });
      expect(await platform.getAttribute('data-platform-bound')).toBe(String(scenario !== 'platform-unbound'));
      expect(await platform.getAttribute('data-platform-deployed')).toBe('true');
      expect(await platform.getAttribute('data-send-as-user')).toBe(String(supported));
      expect(await platform.getAttribute('data-user-authorized')).toBe(String(authorized));
      expect(await platform.getAttribute('data-owner-identity-complete')).toBe(String(ownerComplete));
      expect(await page.locator('[data-testid="personal-substitute-bridge"]').count()).toBe(0);
      expect(await card.getByTestId('personal-substitute-main-grid').getByTestId('personal-substitute-owner-follow').count()).toBe(0);
      const advanced = await openAdvanced(page);
      const followCard = advanced.locator('fieldset[data-group="reply"]').getByTestId('personal-substitute-owner-follow');
      await followCard.waitFor({ state: 'visible' });
      expect(await followCard.getAttribute('data-enabled')).toBe(String(follow));
      if (!follow) expect(await followCard.getByTestId('personal-substitute-follow-open').isVisible()).toBe(true);
      await closeAdvanced(page);
      if (!authorized) expect(await page.locator('[data-testid="personal-substitute-save"]').isDisabled()).toBe(true);
      if (scenario === 'platform-ready') {
        const toggle = card.locator('[data-action="personal-substitute-hours"]');
        const start = card.getByTestId('personal-hours-start');
        const end = card.getByTestId('personal-hours-end');
        expect(await start.count()).toBe(0);
        await toggle.locator('xpath=..').click();
        expect(await start.inputValue()).toBe('21:00');
        expect(await end.inputValue()).toBe('10:00');
        const prompt = card.getByTestId('personal-substitute-custom-prompt');
        await openAdvanced(page);
        await prompt.fill('保留这份高级草稿');
        await closeAdvanced(page);
        await end.fill('09:30');
        await toggle.locator('xpath=..').click();
        expect(await end.count()).toBe(0);
        await toggle.locator('xpath=..').click();
        expect(await end.inputValue()).toBe('09:30');
        await openAdvanced(page);
        expect(await prompt.inputValue()).toBe('保留这份高级草稿');
        await closeAdvanced(page);
        const weekend = card.locator('[data-action="personal-substitute-weekend-all-day"]');
        expect(await weekend.isChecked()).toBe(false);
        await weekend.locator('xpath=..').click();
        await start.fill('12:00');
        await end.fill('14:00');
        for (const [index, from, to] of [['1', '18:00', '19:00'], ['2', '22:00', '10:30']]) {
          await card.getByTestId('personal-hours-add').click();
          await card.getByTestId('personal-hours-start-' + index).fill(from);
          await card.getByTestId('personal-hours-end-' + index).fill(to);
        }
        await toggle.locator('xpath=..').click();
        await toggle.locator('xpath=..').click();
        expect(await weekend.isChecked()).toBe(true);
        expect(await card.getByTestId('personal-hours-start-1').inputValue()).toBe('18:00');
        expect(await card.getByTestId('personal-hours-end-2').inputValue()).toBe('10:30');
      }
      if (scenario === 'platform-unauthorized' || scenario === 'platform-missing-identity') {
        expect(await page.locator('[data-testid="personal-substitute-platform-authorize"]').getAttribute('href'))
          .toBe('https://platform.example/credentials?scope=im%3Amessage.send_as_user');
        expect(await page.locator('[data-testid="personal-substitute-platform-recheck"]').isVisible()).toBe(true);
      }
      if (scenario === 'platform-missing-identity') {
        expect(await page.locator('[data-testid="personal-substitute-owner-identify"]').isVisible()).toBe(true);
        expect(await page.locator('[data-testid="personal-substitute-owner-advanced"]').isVisible()).toBe(true);
        const labelBox = await page.locator('[data-probe="owner-identity"] .personal-substitute-platform-probe-header > span').boundingBox();
        expect(labelBox?.height).toBeLessThan(60);
      }
      if (scenario === 'platform-probe-failed') {
        expect(await page.locator('[data-testid="personal-substitute-platform-retry"]').isVisible()).toBe(true);
        expect(await page.locator('[data-testid="personal-substitute-platform-error"]').textContent()).toContain('invalid_response');
        expect(await platform.textContent()).not.toContain('平台授权应用未开通 im:message.send_as_user');
        expect(await page.locator('[data-testid="personal-substitute-group-reply-fallback"]').count()).toBe(0);
      }
      if (scenario === 'platform-unsupported' || scenario === 'platform-unbound') {
        const fallback = page.locator('[data-testid="personal-substitute-group-reply-fallback"]');
        await fallback.waitFor({ state: 'visible' });
        expect(await fallback.locator('[data-testid="personal-substitute-group-reply-fallback-open"]').getAttribute('href'))
          .toBe('#/bot-defaults?bot=cli_demo_target&section=substitute');
        expect(await page.locator('[data-testid="personal-substitute-platform-authorize"]').count()).toBe(0);
      } else {
        expect(await page.locator('[data-testid="personal-substitute-group-reply-fallback"]').count()).toBe(0);
      }
      const geometry = await card.evaluate(element => {
        const rows = [...element.querySelectorAll<HTMLElement>('.personal-substitute-platform-probe > div')];
        const status = element.querySelector<HTMLElement>('.personal-substitute-platform-status')!;
        return {
          width: element.clientWidth,
          scrollWidth: element.scrollWidth,
          pageWidth: document.documentElement.clientWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
          statusOverflow: status.scrollWidth > status.clientWidth + 1,
          rowOverflow: rows.some(row => row.scrollWidth > row.clientWidth + 1),
          actionOverflow: [...element.querySelectorAll<HTMLElement>('.personal-substitute-platform-actions')]
            .some(actions => actions.scrollWidth > actions.clientWidth + 1),
          scopeWhiteSpace: getComputedStyle(element.querySelector('[data-probe="send"] code')!).whiteSpace,
        };
      });
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
      expect(geometry.pageScrollWidth).toBeLessThanOrEqual(geometry.pageWidth + 1);
      expect(geometry.statusOverflow).toBe(false);
      expect(geometry.rowOverflow).toBe(false);
      expect(geometry.actionOverflow).toBe(false);
      expect(geometry.scopeWhiteSpace).toBe('nowrap');
      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        await platform.screenshot({ path: join(output, `ai-twin-status-${scenario}-${theme}-${label}.png`), animations: 'disabled' });
        await card.screenshot({ path: join(output, `ai-twin-${scenario}-${theme}-${label}.png`), animations: 'disabled' });
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe('AI Twin owner defaults and identity editing', () => {
  it('fills the selected Bot owner with zero typing and retargets the automatic identity', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    page.on('dialog', dialog => { void dialog.accept(); });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(`${origin}/?scenario=empty&policy=readonly`);
      await forceAllContentVisible(page);
      const toggle = page.locator('[data-action="toggle-personal-substitute"]');
      await toggle.waitFor();
      await toggle.locator('xpath=..').click();
      await page.locator('[data-testid="personal-substitute-target"]').selectOption('cli_demo_target');
      await openAdvanced(page);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor({ state: 'visible' });
      await expect.poll(() => row.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_owner');
      await closeAdvanced(page);
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);

      await openAdvanced(page);
      await page.locator('[data-action="personal-substitute-target-add"]').click();
      const additionalRow = page.locator('[data-testid="personal-substitute-target-row-1"]');
      await additionalRow.locator('[data-input$=".type"]').selectOption('unionId');
      await additionalRow.locator('[data-input$=".id"]').fill('on_additional_person');
      await additionalRow.locator('[data-action="personal-substitute-target-resolve"]').click();
      await expect.poll(() => additionalRow.locator('[data-testid="personal-substitute-target-resolution-1"]').getAttribute('data-resolution')).toBe('ok');
      await closeAdvanced(page);
      await page.locator('[data-testid="personal-substitute-target"]').selectOption('cli_demo_other');
      await openAdvanced(page);
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_other_owner');
      await expect.poll(() => row.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => additionalRow.locator('[data-input$=".id"]').inputValue()).toBe('on_additional_person');
      await closeAdvanced(page);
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
      await openAdvanced(page);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor({ state: 'visible' });
      await expect.poll(() => row.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe(expected.openId);
      await closeAdvanced(page);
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
    page.on('dialog', dialog => { void dialog.accept(); });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin + '/?policy=readonly');
      await forceAllContentVisible(page);
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await openAdvanced(page);
      const targets = page.locator('.personal-substitute-targets');
      const automaticRow = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await automaticRow.waitFor({ state: 'visible' });
      await expect.poll(() => automaticRow.getAttribute('data-auto-owner')).toBe('bot');
      await expect.poll(() => automaticRow.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_owner');
      await expect.poll(() => automaticRow.locator('[data-testid="personal-substitute-target-resolution-0"]').textContent()).toContain('自动获取：目标 Bot 机主');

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
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteResolutions
        .filter((entry: any) => entry.body.target?.email === 'second@example.invalid').length)).toBe(1);
      const requests = await page.evaluate(() => (window as any).__personalSubstituteResolutions);
      expect(requests.find((entry: any) => entry.body.target?.email === 'second@example.invalid')).toMatchObject({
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

      await closeAdvanced(page);
      await page.locator('[data-testid="personal-substitute-save"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__personalSubstituteSaves.length)).toBe(1);
      const saves = await page.evaluate(() => (window as any).__personalSubstituteSaves);
      expect(saves[0].personalSubstitute.targets).toHaveLength(2);
      expect(saves[0].personalSubstitute.targets[1]).toMatchObject({
        email: 'second@example.invalid',
        openId: 'ou_demo_email_owner',
        name: '示例邮箱身份',
      });
      await openAdvanced(page);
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
      await page.locator('[data-action="toggle-personal-substitute"]').waitFor();
      await openAdvanced(page);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor({ state: 'visible' });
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
      await openAdvanced(page);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor({ state: 'visible' });
      const selector = page.locator('[data-testid="personal-substitute-target"]');
      await page.locator('[data-action="refresh-personal-substitute-owner"]').click();
      await expect.poll(() => page.evaluate(() => (window as any).__pendingOwnerRefreshes.length)).toBe(1);
      await closeAdvanced(page);
      await selector.selectOption('cli_demo_other');
      await openAdvanced(page);
      await expect.poll(() => row.locator('[data-input$=".id"]').inputValue()).toBe('ou_demo_other_owner');
      await closeAdvanced(page);
      await selector.selectOption('cli_demo_target');
      await openAdvanced(page);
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
      await closeAdvanced(page);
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
      await openAdvanced(page);
      const row = page.locator('[data-testid="personal-substitute-target-row-0"]');
      await row.waitFor({ state: 'visible' });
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
