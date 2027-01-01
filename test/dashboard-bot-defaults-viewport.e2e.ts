import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {build} from 'esbuild';
import {createServer, type Server} from 'node:http';
import {join} from 'node:path';
import {readFileSync, mkdirSync} from 'node:fs';
import {chromium, type Browser, type Page} from 'playwright';
import { GUEST_TOOL_POLICIES } from '../src/core/guest-tool-policy.js';
import {botDefaultsSectionDomId} from '../src/dashboard/web/bot-defaults.js';
import {botDefaultsLayoutApi} from './fixtures/bot-defaults-layout-api.js';
import {WECOM_FIXTURE_ID, wecomBotDefaultsApi} from './fixtures/wecom-bot-defaults-browser-api.js';

// 非文本断言：生产 CSS 和真实配置页作为浏览器夹具，只断言可见性、几何和交互行为。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;
const screenshotDir = process.env.BOTMUX_ADVANCED_TOOLS_SCREENSHOT_DIR;
const readonlyScreenshotDir = process.env.BOTMUX_READONLY_TOOLS_SCREENSHOT_DIR;

beforeAll(async () => {
  const bundle = await build({entryPoints: ['test/fixtures/bot-defaults-layout-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: {'.css': 'empty'}, logLevel: 'silent'});
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}\n@media(max-width:980px){.fixture-sidebar{display:none}}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  browser = await chromium.launch({headless: true});
  if (screenshotDir) mkdirSync(screenshotDir, {recursive: true});
  if (readonlyScreenshotDir) mkdirSync(readonlyScreenshotDir, {recursive: true});
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openPage(width = 1280, height = 720, provider = 'lark', startOnOverview = false, legacyOwner = false, advancedTools = false, sandboxScene?: 'off' | 'readonly' | 'advice' | 'guarded' | 'guarded-sandbox' | 'guarded-remote') {
  const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce'});
  const errors: string[] = [];
  const writes: string[] = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  await page.route('**/api/**', async route => {
    const request = route.request();
    if (request.method() !== 'GET') writes.push(request.url());
    const path = new URL(request.url()).pathname;
    let body = provider === 'wecom' ? wecomBotDefaultsApi(path).body : botDefaultsLayoutApi(path);
    if (legacyOwner && path === '/api/bots') {
      const snapshot = body as { bots: Array<Record<string, unknown>> };
      body = { ...snapshot, bots: snapshot.bots.map(bot => bot.larkAppId === 'local_assistant' ? {
        ...bot,
        substituteMode: {
          enabled: true,
          targets: [{ openId: 'ou_demo_owner', name: 'Owner（示例）' }],
          replyAsOwner: true,
          readOnlyTools: true,
          ownerSendSignature: '— 本人授权代答（示例）',
        },
      } : bot) };
    }
    if (advancedTools && path === '/api/bots') {
      const snapshot = body as { bots: Array<Record<string, unknown>> };
      body = { ...snapshot, bots: snapshot.bots.map(bot => bot.larkAppId === 'cli_project' ? {
        ...bot,
        compiledWiki: { root: '/workspace/project-memory' },
        defaultOncall: { enabled: false, traceDir: '/workspace/project-traces', traceScope: 'all_chats' },
      } : bot) };
    }
    if (sandboxScene && path === '/api/bots') {
      const snapshot = body as { bots: Array<Record<string, unknown>> };
      const readonly = sandboxScene === 'readonly';
      const guestMode = readonly ? 'readonly' : sandboxScene === 'guarded' || sandboxScene === 'guarded-sandbox' ? 'guarded' : 'off';
      const guarded: Record<string, object> = {
        guarded: { cliId: 'codex', guestGuard: { ok: true, enforcement: 'hook' } },
        'guarded-sandbox': { cliId: 'kimi', guestGuard: { ok: true, enforcement: 'sandbox' } },
        'guarded-remote': { cliId: 'claude-code', backendType: 'remote-runner', guestGuard: { ok: false, reason: 'remote_backend' } },
      };
      body = { ...snapshot, bots: snapshot.bots.map(bot => bot.larkAppId === 'cli_project' ? {
        ...bot,
        model: 'fixture-model',
        ...guarded[sandboxScene],
        sandbox: readonly,
        sandboxMode: readonly ? 'readonly' : 'off',
        effectiveSandboxMode: readonly ? 'readonly' : 'off',
        guestToolPolicy: { mode: guestMode, source: sandboxScene === 'advice' ? 'default' : 'configured' },
        readOnlyTools: {
          workspaceCode: true, chatHistory: true, larkRead: true,
          ghRead: true, extensionsRead: true, webRead: true,
        },
        localSandboxApplies: true,
        sandboxCapable: true,
        sandboxNetworkPolicyPlatform: 'linux',
        oncallSharedChatCount: readonly ? 0 : 2,
        allowedUsersCount: readonly ? 1 : 2,
        allowedChatGroupsCount: 0,
      } : bot) };
    }
    await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)}).catch(() => {});
  });
  page.setDefaultTimeout(8000);
  const target = provider === 'wecom' ? `provider=wecom&bot=${WECOM_FIXTURE_ID}` : startOnOverview ? 'bot=cli_project' : 'bot=local_assistant&tab=common';
  await page.goto(`${origin}/#/bot-defaults?${target}`);
  await page.locator(startOnOverview ? '[data-bd-overview]' : '#bd-panel-common .bd-tile').first().waitFor({state: 'visible'});
  return {page, errors, writes};
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function capture(page: Page, name: string, selector?: string, outputDir: string | undefined = screenshotDir) {
  if (!outputDir) return;
  if (selector) {
    const target = page.locator(selector);
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    const viewport = page.viewportSize();
    if (box && viewport && box.height + 80 > viewport.height) {
      await page.setViewportSize({width: viewport.width, height: Math.ceil(box.height + 80)});
      await target.scrollIntoViewIfNeeded();
    }
    await target.screenshot({path: join(outputDir, `${name}.png`), animations: 'disabled'});
  } else await page.screenshot({path: join(outputDir, `${name}.png`), fullPage: true, animations: 'disabled'});
}

describe('Bot configuration viewport', () => {
  it('sets and clears the default doc comment group for the selected bot', async () => {
    const {page, errors} = await openPage(1280, 900, 'lark', true);
    const changes: unknown[] = [];
    try {
      const memberBots = [{larkAppId: 'cli_project', inChat: true}];
      await page.route('**/api/groups', route => route.fulfill({json: {chats: [
        {chatId: 'oc_team', name: 'Team', memberBots},
        {chatId: 'oc_other', name: 'Other', memberBots: []},
        {chatId: 'oc_topic', name: 'Topics', chatMode: 'topic', memberBots},
      ]}}));
      await page.route('**/api/bots/cli_project/card-prefs', route => {
        const patch = route.request().postDataJSON();
        changes.push(patch);
        return route.fulfill({json: {ok: true, ...patch}});
      });
      await page.locator('#bd-tab-sessions').click();
      const picker = page.locator('.bd-session-mode-doc .connector-group-picker-trigger');
      const menu = page.locator('.connector-group-picker-popover:visible');
      await picker.click();
      await menu.getByRole('option', {name: /Team/}).waitFor();
      expect(await menu.getByRole('option', {name: /Other|Topics/}).count()).toBe(0);
      await menu.getByRole('option', {name: /Team/}).click();
      await picker.getByText('Team').waitFor();
      await picker.click();
      await menu.getByRole('option').first().click();
      await expect.poll(() => changes).toEqual([{docCommentDefaultChatId: 'oc_team'}, {docCommentDefaultChatId: ''}]);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('places the opt-in Codex adopt history between the launch directory and profile', async () => {
    const {page, writes} = await openPage(1440, 920);
    try {
      const section = page.locator('#bd-section-agent');
      const advanced = section.locator('details[data-bd-advanced-disclosure]');
      await advanced.locator('summary').click();
      const history = advanced.locator('input[data-input="codexAdoptHistoryDir"]');
      await history.waitFor({state: 'visible'});
      expect(await history.inputValue()).toBe('');
      for (const width of [1440, 390]) {
        await page.setViewportSize({width, height: 920});
        const launch = await advanced.locator('[data-input="agentCliConfigDir"]').boundingBox();
        const field = await history.boundingBox();
        const profile = await advanced.locator('[data-section="codex-profile"]').boundingBox();
        expect(field!.y).toBeGreaterThan(launch!.y + launch!.height);
        expect(profile!.y).toBeGreaterThan(field!.y + field!.height);
        expect(field!.x + field!.width).toBeLessThanOrEqual(width);
        if (width === 1440) await capture(page, 'codex-adopt-dashboard', '#bd-section-agent details[data-bd-advanced-disclosure]');
      }
      await history.fill('/tmp/example-codex-home');
      expect(await advanced.locator('[data-input="agentCliConfigDir"]').inputValue()).toBe('');
      expect(writes).toHaveLength(0);
    } finally { await page.close(); }
  });
  it('renders readonly tools in both themes, keeps 390px overflow-free, and recommends readonly for shared off bots', async () => {
    for (const width of [1440, 390]) {
      const {page, errors} = await openPage(width, width === 390 ? 844 : 1000, 'lark', true, false, false, 'readonly');
      try {
        await page.locator('#bd-tab-security').click();
        const section = page.locator('.bd-section[data-guest-tool-policy="readonly"]');
        await section.waitFor({state: 'visible'});
        await expect.poll(() => section.locator('.bd-seg-btn').count()).toBe(GUEST_TOOL_POLICIES.length);
        await expect.poll(() => section.locator('input[data-readonly-tool]').count()).toBe(6);
        await expect.poll(() => page.locator('.bd-section[data-sandbox-mode="off"] .bd-seg-btn').count()).toBe(3);
        expect(await section.locator('input[data-readonly-tool]').evaluateAll(inputs =>
          inputs.every(input => (input as HTMLInputElement).checked))).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        if (width === 1440) {
          for (const theme of ['light', 'dark'] as const) {
            await setTheme(page, theme);
            await capture(page, `bot-guest-policy-readonly-${theme}`, '.bd-section[data-guest-tool-policy="readonly"]', readonlyScreenshotDir);
          }
        }
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    }

    const {page, errors} = await openPage(1440, 1000, 'lark', true, false, false, 'advice');
    try {
      await page.locator('#bd-tab-security').click();
      const section = page.locator('.bd-section[data-sandbox-mode="off"]');
      await section.locator('[data-shared-sandbox-advice]').waitFor({state: 'visible'});
      expect(await section.locator('[data-shared-sandbox-advice]').textContent()).toContain('只读工具');
      await setTheme(page, 'light');
      await capture(page, 'bot-readonly-tools-advice', '.bd-section[data-sandbox-mode="off"]', readonlyScreenshotDir);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('renders the off visitor policy in light and dark without overflow', async () => {
    const {page, errors} = await openPage(1440, 1000, 'lark', true, false, false, 'off');
    try {
      await page.locator('#bd-tab-security').click();
      const section = page.locator('.bd-section[data-guest-tool-policy="off"]');
      await section.waitFor({state: 'visible'});
      await expect.poll(() => section.locator('.bd-seg-btn').count()).toBe(GUEST_TOOL_POLICIES.length);
      await expect.poll(() => section.locator('[data-action="guest-tool-policy-off"]').getAttribute('aria-pressed')).toBe('true');
      await section.locator('[data-guest-policy-risk="off"]').waitFor({state: 'visible'});
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const audit = await section.evaluate(element => {
          const channels = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
          const luminance = (rgb: number[]) => rgb.map(value => {
            const c = value / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
          const a = luminance(channels(getComputedStyle(element).color));
          const b = luminance(channels(getComputedStyle(document.body).backgroundColor));
          return {
            contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
            overflow: element.scrollWidth > element.clientWidth + 1,
          };
        });
        expect(audit.overflow).toBe(false);
        expect(audit.contrast).toBeGreaterThanOrEqual(4.5);
        await capture(page, `bot-guest-policy-off-${theme}`, '.bd-section[data-guest-tool-policy="off"]', readonlyScreenshotDir);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('says how approvals are enforced for the CLI, and why where they are not available', async () => {
    for (const [scene, support, width] of [
      ['guarded', 'hook', 1440], ['guarded', 'hook', 390], ['guarded-sandbox', 'sandbox', 1440], ['guarded-remote', 'remote_backend', 1440],
    ] as const) {
      const {page, errors} = await openPage(width, width === 390 ? 844 : 1000, 'lark', true, false, false, scene);
      try {
        await page.locator('#bd-tab-security').click();
        const section = page.locator('.bd-section[data-guest-tool-policy]');
        const choice = section.locator('[data-action="guest-tool-policy-guarded"]');
        await section.locator(`[data-guest-guard-support="${support}"]`).waitFor({state: 'visible'});
        expect(await choice.getAttribute('aria-pressed')).toBe(String(scene !== 'guarded-remote'));
        expect(await choice.isDisabled()).toBe(scene === 'guarded-remote');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        if (width === 1440) for (const theme of ['light', 'dark'] as const) {
          await setTheme(page, theme);
          await capture(page, `bot-guest-policy-${scene}-${theme}`, '.bd-section[data-guest-tool-policy]', readonlyScreenshotDir);
        }
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    }
  });

  it('renders the fused header and the overview grids in both themes at 1600×960', async () => {
    const {page, errors} = await openPage(1600, 960, 'lark', true);
    try {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const measure = await page.evaluate(() => {
          const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
          const cells = (selector: string) => [...document.querySelectorAll(selector)].map(node => node.getBoundingClientRect());
          const cap = cells('.bd-cap-cell');
          const quick = cells('.bd-qs-cell');
          const avatar = rect('.bd-avatar-slot');
          const toggle = rect('.bd-ios-switch');
          return {
            avatar: [avatar.width, avatar.height], toggle: [toggle.width, toggle.height],
            legacyHeading: !!document.querySelector('.page-heading'),
            quickSameRow: quick.length === 3 && quick.every(box => box.top === quick[0].top),
            capabilityRows: new Set(cap.map(box => box.top)).size,
            capabilityColumns: new Set(cap.map(box => box.left)).size,
            disclosureBelowGrid: rect('.bd-disclosure-bar').top >= rect('.bd-cap-surface').bottom,
          };
        });
        expect(measure).toEqual({
          avatar: [34, 34], toggle: [36, 20], legacyHeading: false,
          quickSameRow: true, capabilityRows: 2, capabilityColumns: 2, disclosureBelowGrid: true,
        });
        expect(await page.locator('[data-bd-cap="memory"], [data-bd-cap="traces"]').count()).toBe(0);
        expect(await page.locator('#bd-tab-memory').count()).toBe(0);
        await capture(page, `bot-defaults-overview-${theme}`);
      }
      await page.locator('[data-action="overview-jump-working-dir"]').click();
      await expect.poll(() => page.locator('#bd-tab-common').getAttribute('aria-selected')).toBe('true');
      await page.locator('#bd-panel-common #bd-section-working-dir').waitFor({state: 'visible'});
      expect(await page.locator('#bd-section-working-dir [data-action="open-traces"], #bd-section-working-dir [data-action="open-memory"]').count()).toBe(0);
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        await capture(page, `bot-defaults-common-${theme}`);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps memory and traces compact in Advanced, with legacy deep links and narrow layouts usable', async () => {
    for (const width of [1440, 390]) {
      const {page, errors, writes} = await openPage(width, width === 390 ? 844 : 1000, 'lark', true, false, true);
      try {
        await page.locator('#bd-tab-advanced').click();
        await page.locator('#bd-panel-advanced').waitFor({state: 'visible'});
        const ids = ['bot-memory', 'compiled-wiki', 'advanced-traces'] as const;
        for (const id of ids) {
          const details = page.locator(`[data-bd-advanced-tool="${id}"]`);
          await details.waitFor({state: 'visible'});
          expect(await details.getAttribute('open'), `${width}/${id} starts closed`).toBeNull();
          const height = await page.locator(`#bd-section-${id}`).evaluate(el => el.getBoundingClientRect().height);
          expect(height, `${width}/${id} collapsed height`).toBeGreaterThanOrEqual(40);
          expect(height, `${width}/${id} collapsed height`).toBeLessThanOrEqual(50);
        }
        if (width >= 900) {
          const labels = await page.locator('#bd-panel-advanced .bd-section-rail-item').allTextContents();
          for (const label of ['长期记忆', '记忆目录覆盖', '执行轨迹']) expect(labels).toContain(label);
        }
        for (const theme of ['light', 'dark'] as const) {
          await setTheme(page, theme);
          if (screenshotDir) {
            await page.locator('#bd-section-bot-memory').evaluate(el => el.scrollIntoView({block: 'center'}));
            const first = await page.locator('#bd-section-bot-memory').boundingBox();
            const last = await page.locator('#bd-section-advanced-traces').boundingBox();
            expect(first && last).toBeTruthy();
            await page.screenshot({
              path: join(screenshotDir, `advanced-tools-collapsed-${theme}-${width}.png`), animations: 'disabled',
              clip: {x: Math.max(0, first!.x), y: Math.max(0, first!.y), width: first!.width, height: last!.y + last!.height - first!.y},
            });
          }
        }

        // 旧一级分类 URL 必须归一到高级，并自动展开原生记忆管理。
        await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=memory`);
        // page.goto 仅改 hash 时是同文档导航；这里验证的是旧链接直接进入，强制走首次挂载消费。
        await page.reload();
        const memory = page.locator('[data-bd-advanced-tool="bot-memory"]');
        await expect.poll(() => memory.getAttribute('open')).toBe('');
        await expect.poll(() => new URL(page.url()).hash).toBe('#/bot-defaults?bot=cli_project&tab=advanced');
        await memory.locator('.bm-mem-header').waitFor({state: 'visible'});
        await expect.poll(() => memory.locator('.bd-inset-row-status').getAttribute('data-enabled')).toBe('true');
        for (const theme of ['light', 'dark'] as const) {
          await setTheme(page, theme);
          await capture(page, `advanced-memory-expanded-${theme}-${width}`, '#bd-section-bot-memory');
        }

        const wiki = page.locator('[data-bd-advanced-tool="compiled-wiki"]');
        await wiki.locator('summary').click();
        await expect.poll(() => wiki.getAttribute('open')).toBe('');
        expect(await wiki.locator('[data-input="compiledWikiRoot"]').inputValue()).toBe('/workspace/project-memory');
        await setTheme(page, 'light');
        await capture(page, `advanced-directory-expanded-light-${width}`, '#bd-section-compiled-wiki');

        const traces = page.locator('[data-bd-advanced-tool="advanced-traces"]');
        await traces.locator('summary').click();
        await expect.poll(() => traces.getAttribute('open')).toBe('');
        await traces.locator('.oc-trace-records-panel').waitFor({state: 'visible'});
        expect(await traces.locator('[data-trace-tab="records"]').getAttribute('aria-selected')).toBe('true');
        await traces.locator('[data-trace-tab="settings"]').click();
        expect(await traces.locator('[data-input="traceEnabled"]').isChecked()).toBe(true);
        for (const theme of ['light', 'dark'] as const) {
          await setTheme(page, theme);
          await capture(page, `advanced-traces-expanded-${theme}-${width}`, '#bd-section-advanced-traces');
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    }
  });

  it('leaves room to edit on a short desktop viewport, then sticks only the navigation', async () => {
    const {page, errors} = await openPage(1280, 640);
    try {
      const initial = await page.evaluate(() => {
        const detail = document.querySelector('.bd-detail')!.getBoundingClientRect();
        const firstField = document.querySelector('#bd-panel-common input:not([type=hidden]), #bd-panel-common button')!.getBoundingClientRect();
        const pageWidth = document.querySelector('.page.bot-defaults-page')!.getBoundingClientRect().width;
        return {detailHeight: detail.height, firstFieldTop: firstField.top, widthRatio: detail.width / pageWidth};
      });
      expect(initial.detailHeight).toBeGreaterThan(350);
      expect(initial.firstFieldTop).toBeLessThan(580);
      expect(initial.widthRatio).toBeGreaterThan(0.98);
      await page.locator('.bd-detail').evaluate(element => element.scrollTop = 500);
      await expect.poll(() => page.evaluate(() => {
        const pane = document.querySelector('.bd-detail')!.getBoundingClientRect();
        const chrome = document.querySelector('.bd-profile-chrome')!.getBoundingClientRect();
        const identity = document.querySelector('.bd-profile-head')!.getBoundingClientRect();
        return {atTop: Math.abs(chrome.top - pane.top) < 2, compact: chrome.height < 130, overviewGone: identity.bottom <= pane.top};
      })).toEqual({atTop: true, compact: true, overviewGone: true});
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('preserves an unsaved role draft and places deep-linked fields below the sticky navigation', async () => {
    const {page, errors} = await openPage();
    try {
      expect(await page.locator('#bd-panel-common .bd-tab-grid-rail > #bd-section-agent').count()).toBe(1);
      expect(await page.locator('#bd-panel-common .bd-tab-grid-rail > #bd-section-working-dir').count()).toBe(1);
      expect(await page.locator('#bd-panel-common .bd-tab-grid-rail > #bd-section-role').count()).toBe(1);
      expect(await page.locator('#bd-panel-common .bd-tab-grid-rail > #bd-section-feishu-mention.bd-mention-group').count()).toBe(1);
      const role = page.locator('[data-input="teamRole"]');
      await expect.poll(() => role.isEnabled()).toBe(true);
      await role.fill('An unsaved personal assistant role');
      await page.locator('#bd-tab-sessions').click();
      await page.locator('#bd-tab-common').click();
      expect(await role.inputValue()).toBe('An unsaved personal assistant role');
      await page.locator('[data-bd-summary="directory"]').click();
      await expect.poll(() => page.evaluate(id => {
        const section = document.getElementById(id)!;
        const navigation = document.querySelector('.bd-profile-chrome')!.getBoundingClientRect();
        return section.getBoundingClientRect().top >= navigation.bottom - 2;
      }, botDefaultsSectionDomId('working-dir'))).toBe(true);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it.each([1280, 390])('keeps substitute steer opt-in and independent at %ipx', async width => {
    const {page, errors} = await openPage(width, 800, 'lark', false, true);
    try {
      await page.locator('#bd-tab-sessions').click();
      const steer = page.locator('[data-action="toggle-codex-app-substitute-steer"]');
      const topics = page.locator('[data-action="toggle-substitute-topic-sessions"]');
      await setTheme(page, 'light');
      await steer.evaluate(el => el.scrollIntoView({block: 'center'}));
      expect(await steer.isChecked()).toBe(false);
      const mixed = page.locator('[data-action="toggle-codex-app-mixed-substitute-steer"]');
      expect(await mixed.isChecked()).toBe(false);
      expect(await mixed.isDisabled()).toBe(true);
      await page.locator('[data-action="toggle-codex-app-substitute-steer"] + .switch').click();
      await page.locator('[data-action="toggle-codex-app-mixed-substitute-steer"] + .switch').click();
      expect(await mixed.isChecked()).toBe(true);
      const output = process.env.BOTMUX_SUBSTITUTE_STEER_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, {recursive: true});
        await page.screenshot({path: join(output, `substitute-steer-${width}.png`), animations: 'disabled'});
      }
      expect(await steer.isChecked()).toBe(true);
      expect(await topics.isChecked()).toBe(false);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('shows read-only legacy migration guidance inside group auto-reply', async () => {
    const {page, errors} = await openPage(1280, 900, 'lark', false, true);
    try {
      await page.locator('#bd-tab-sessions').click();
      const section = page.locator(`#${botDefaultsSectionDomId('substitute')}`);
      await section.scrollIntoViewIfNeeded();
      expect(await page.locator('[data-action="toggle-substitute-reply-as-owner"]').count()).toBe(0);
      expect(await page.locator('[data-action="toggle-substitute-read-only-tools"]').count()).toBe(0);
      expect(await page.locator('[data-input="substituteOwnerSendSignature"]').count()).toBe(0);
      expect(await page.locator('[data-substitute-bridge-status]').count()).toBe(0);
      const globalLink = page.locator('[data-action="open-personal-substitute-settings"]').first();
      await globalLink.waitFor({state: 'visible'});
      expect(await globalLink.getAttribute('href')).toBe('#/settings?section=settings-personal-substitute');
      expect(await section.locator('[data-testid="substitute-guest-tool-policy"] a').getAttribute('href'))
        .toContain('tab=security&section=guest-tool-policy');
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        await expect.poll(() => page.locator('[data-testid="legacy-reply-as-owner-warning"]').isVisible()).toBe(true);
        await section.scrollIntoViewIfNeeded();
        const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
        if (output) {
          mkdirSync(output, {recursive: true});
          await page.locator('[data-testid="legacy-reply-as-owner-warning"]').screenshot({path: join(output, `personal-substitute-legacy-${theme}.png`)});
          await page.screenshot({path: join(output, `bot-group-auto-reply-${theme}.png`), animations: 'disabled'});
        }
        if (process.env.BOTMUX_SUBSTITUTE_SCREENSHOT && theme === 'dark') {
          await page.screenshot({path: process.env.BOTMUX_SUBSTITUTE_SCREENSHOT, animations: 'disabled'});
        }
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps mobile fields reachable without horizontal page overflow', async () => {
    const {page, errors} = await openPage(390, 844);
    try {
      const role = page.locator('[data-input="teamRole"]');
      await role.scrollIntoViewIfNeeded();
      expect(await role.isVisible()).toBe(true);
      const geometry = await page.evaluate(() => {
        const field = document.querySelector('[data-input="teamRole"]')!.getBoundingClientRect();
        return {left: field.left, right: field.right, viewport: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth};
      });
      expect(geometry.left).toBeGreaterThanOrEqual(0);
      expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps the shared WeCom profile navigation compact when its identity scrolls away', async () => {
    const {page, errors} = await openPage(1280, 640, 'wecom');
    try {
      await page.locator('.bd-detail').evaluate(element => element.scrollTop = 500);
      await expect.poll(() => page.evaluate(() => {
        const pane = document.querySelector('.bd-detail')!.getBoundingClientRect();
        const chrome = document.querySelector('.bd-profile-chrome')!.getBoundingClientRect();
        const identity = document.querySelector('.bd-profile-head')!.getBoundingClientRect();
        return Math.abs(chrome.top - pane.top) < 2 && chrome.height < 130 && identity.bottom <= pane.top;
      })).toBe(true);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('searches bots by ID without losing a draft and switches only after a choice', async () => {
    const {page, writes} = await openPage();
    try {
      expect(await page.locator('.bd-page-top #bd-bot-selector .sect-sort-trigger').textContent()).toContain('切换');
      expect(await page.locator('.bd-page-top [data-bot-name]').textContent()).toBe('个人助理');
      const role = page.locator('[data-input="teamRole"]');
      await expect.poll(() => role.isEnabled()).toBe(true);
      await role.fill('Draft kept while choosing a bot');
      await page.locator('#bd-bot-selector .sect-sort-trigger').click();
      const popup = page.locator('.sect-sort-pop[data-menu~="bd-bot-selector"]');
      await popup.locator('input[type=search]').fill('cli_project');
      expect(await page.locator('[data-bot-name]').textContent()).toBe('个人助理');
      expect(await role.inputValue()).toBe('Draft kept while choosing a bot');
      await popup.locator('.sect-sort-item').filter({hasText: '项目助理'}).click();
      await expect.poll(() => page.locator('[data-bot-name]').textContent()).toBe('项目助理');
      expect(await popup.isVisible()).toBe(false);
      expect(writes).toEqual([]);
    } finally { await page.close(); }
  });

  it('renders a fixed-size avatar on every selector option without squeezing the text', async () => {
    const {page, errors} = await openPage(1280, 800);
    try {
      await page.locator('#bd-bot-selector .sect-sort-trigger').click();
      const popup = page.locator('.sect-sort-pop[data-menu~="bd-bot-selector"]');
      await popup.waitFor({state: 'visible'});
      const items = popup.locator('.sect-sort-item');
      expect(await items.count()).toBe(2);
      for (let i = 0; i < await items.count(); i++) {
        const item = items.nth(i);
        const avatar = item.locator('.sect-sort-option-leading .orb-avatar');
        expect(await avatar.count()).toBe(1);
        const avatarBox = await avatar.boundingBox();
        expect(Math.round(avatarBox!.width)).toBe(24);
        expect(Math.round(avatarBox!.height)).toBe(24);
        // 文字列保留足够宽度，短名字不被头像挤成省略号。
        const fits = await item.locator('.sect-sort-option-title').evaluate(
          el => el.scrollWidth <= el.clientWidth + 1);
        expect(fits).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps avatar options inside the viewport on a narrow screen', async () => {
    const {page, errors} = await openPage(390, 844);
    try {
      await page.locator('#bd-bot-selector .sect-sort-trigger').click();
      const popup = page.locator('.sect-sort-pop[data-menu~="bd-bot-selector"]');
      await popup.waitFor({state: 'visible'});
      const box = await popup.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      const avatarBox = await popup.locator('.sect-sort-option-leading .orb-avatar').first().boundingBox();
      expect(avatarBox).not.toBeNull();
      expect(avatarBox!.width).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('supports a keyboard choice on mobile without a clipped dropdown', async () => {
    const {page} = await openPage(390, 844);
    try {
      const trigger = page.locator('#bd-bot-selector .sect-sort-trigger');
      await trigger.focus();
      await trigger.press('Enter');
      const popup = page.locator('.sect-sort-pop[data-menu~="bd-bot-selector"]');
      const search = popup.locator('input[type=search]');
      await search.fill('项目');
      const box = await popup.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      await search.press('Enter');
      await expect.poll(() => page.locator('[data-bot-name]').textContent()).toBe('项目助理');
    } finally { await page.close(); }
  });

  it('puts the auto-forward switch right under 回复投递 and keeps the topic policy subgroup below it without a dangling divider', async () => {
    const {page, errors} = await openPage(1280, 900);
    try {
      await page.locator('#bd-tab-advanced').click();
      const section = page.locator('[data-reply-delivery]');
      await section.scrollIntoViewIfNeeded();
      await section.waitFor({state: 'visible'});

      const order = await page.evaluate(() => {
        const root = document.querySelector('[data-reply-delivery]')!;
        const title = root.querySelector('.bd-section-title')!;
        const toggle = root.querySelector('.toggle-row')!;
        const topic = root.querySelector('[data-topic-unavailable-policy]')!;
        return {
          titleBottom: title.getBoundingClientRect().bottom,
          toggleTop: toggle.getBoundingClientRect().top,
          toggleBottom: toggle.getBoundingClientRect().bottom,
          topicTop: topic.getBoundingClientRect().top,
          // 标题之后的第一个元素节点应当是开关行，而不是带顶部分割线的子区块。
          firstAfterTitle: title.nextElementSibling?.className ?? null,
        };
      });
      expect(order.firstAfterTitle).toContain('toggle-row');
      expect(order.toggleTop).toBeGreaterThanOrEqual(order.titleBottom - 2);
      // 分割线所在的子区块必须完整落在开关行下方，不能紧贴标题。
      expect(order.topicTop).toBeGreaterThan(order.toggleBottom);

      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('renders the topic-unavailable dropdown options in full and inside the viewport, desktop and narrow mobile', async () => {
    for (const width of [1280, 390]) {
      const {page, errors} = await openPage(width, 844);
      try {
        await page.locator('#bd-tab-advanced').click();
        const section = page.locator('[data-reply-delivery]');
        await section.scrollIntoViewIfNeeded();
        const trigger = page.locator('#bd-menu-topic-unavailable-policy .sect-sort-trigger');
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        const popup = page.locator('.sect-sort-pop[data-menu~="bd-field-menu"]').last();
        await popup.waitFor({state: 'visible'});

        const metrics = await popup.evaluate((pop, viewportWidth) => {
          const box = pop.getBoundingClientRect();
          const triggerBox = document.querySelector('#bd-menu-topic-unavailable-policy .sect-sort-trigger')!.getBoundingClientRect();
          const items = [...pop.querySelectorAll<HTMLElement>('.sect-sort-item')].map(item => ({
            text: item.textContent?.trim() ?? '',
            // nowrap + ellipsis：文本被裁时 scrollWidth 会明显大于 clientWidth。
            clipped: item.scrollWidth > item.clientWidth + 1,
          }));
          return {
            popupLeft: box.left, popupRight: box.right, popupWidth: box.width,
            triggerWidth: triggerBox.width, viewportWidth, items,
          };
        }, width);

        expect(metrics.popupWidth).toBeGreaterThanOrEqual(metrics.triggerWidth - 1);
        expect(metrics.popupWidth).toBeGreaterThanOrEqual(156 - 1);
        expect(metrics.popupLeft).toBeGreaterThanOrEqual(0);
        expect(metrics.popupRight).toBeLessThanOrEqual(width + 1);
        expect(metrics.items).toHaveLength(2);
        for (const item of metrics.items) {
          expect(item.clipped, `option clipped: ${item.text}`).toBe(false);
          expect(item.text.length).toBeGreaterThan(0);
        }
        // 存在一个足够长的选项且完整不裁切（回归长选项被锁宽裁成残字）；不钉具体措辞。
        expect(Math.max(...metrics.items.map(item => item.text.length))).toBeGreaterThanOrEqual(10);
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    }
  });

  it('lets the field menu popup grow past a squeezed trigger so options never clip', async () => {
    // 复现旧缺陷的几何形状：触发器被标题网格压到 ~70px。弹层必须按选项内容展开，
    // 而不是被 width/min-width: var(--anchor-width) 锁成同样窄。
    const {page, errors} = await openPage(1280, 900);
    try {
      await page.locator('#bd-tab-advanced').click();
      const trigger = page.locator('#bd-menu-topic-unavailable-policy .sect-sort-trigger');
      await trigger.scrollIntoViewIfNeeded();
      await page.locator('#bd-menu-topic-unavailable-policy').evaluate(el => { (el as HTMLElement).style.width = '88px'; });
      await trigger.click();
      const popup = page.locator('.sect-sort-pop[data-menu~="bd-field-menu"]').last();
      await popup.waitFor({state: 'visible'});
      const metrics = await popup.evaluate(pop => {
        const box = pop.getBoundingClientRect();
        const triggerBox = document.querySelector('#bd-menu-topic-unavailable-policy .sect-sort-trigger')!.getBoundingClientRect();
        const items = [...pop.querySelectorAll<HTMLElement>('.sect-sort-item')].map(item => ({
          text: item.textContent?.trim() ?? '',
          clipped: item.scrollWidth > item.clientWidth + 1,
        }));
        return {popupWidth: box.width, triggerWidth: triggerBox.width, items};
      });
      expect(metrics.triggerWidth).toBeLessThan(120);
      expect(metrics.popupWidth).toBeGreaterThan(metrics.triggerWidth + 40);
      for (const item of metrics.items) expect(item.clipped, `option clipped: ${item.text}`).toBe(false);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps the scene hint out of the 8px anchor gap when the popup opens downward', async () => {
    // 回归：场景说明是 inline <small>，纵向 margin 不生效时首行字顶会露进触发器与
    // 弹层之间的 8px 缝隙，被弹层边缘切成残字线。高视口强制弹层向下展开。
    const {page, errors} = await openPage(1280, 1400);
    try {
      await page.locator('#bd-tab-advanced').click();
      const trigger = page.locator('#bd-menu-topic-unavailable-policy .sect-sort-trigger');
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      const popup = page.locator('.sect-sort-pop[data-menu~="bd-field-menu"]').last();
      await popup.waitFor({state: 'visible'});

      const triggerBox = await trigger.boundingBox();
      const popupBox = await popup.boundingBox();
      const sceneBox = await page.locator('[data-topic-unavailable-scene]').boundingBox();
      expect(triggerBox && popupBox && sceneBox).toBeTruthy();
      // 前置条件：本用例必须真的向下展开，否则测不到缝隙碰撞。
      expect(popupBox!.y).toBeGreaterThan(triggerBox!.y + triggerBox!.height - 1);
      // 场景说明盒子不得伸进弹层上缘之上的缝隙带（其文字因此不会被切成残线）。
      expect(sceneBox!.y).toBeGreaterThanOrEqual(popupBox!.y - 1);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps every common-tab group card child inset by 20px and toggles clean/dirty save buttons', async () => {
    const {page, errors} = await openPage(1600, 960, 'lark', false);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=common`);
      await page.locator('#bd-section-working-dir [data-input="workingDir"]').waitFor({state: 'visible'});
      await page.locator('#bd-section-role [data-profile-roles]').waitFor({state: 'visible'});
      await expect.poll(() => page.locator('[data-input="teamRole"]').isEnabled()).toBe(true);

      const geometry = await page.evaluate(() => {
        const flush: string[] = [];
        const overflow: string[] = [];
        const cards = [...document.querySelectorAll<HTMLElement>('#bd-panel-common .bd-group-card')].filter(el => el.getBoundingClientRect().width > 0);
        for (const card of cards) {
          const cr = card.getBoundingClientRect();
          const cardId = card.closest('section[id]')?.id ?? card.className;
          const inspect = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height || el.hidden || getComputedStyle(el).display === 'none') return;
            if (el.classList.contains('bd-agent-lock') || el.classList.contains('bd-agent-lock-body')) {
              [...el.children].forEach(child => inspect(child as HTMLElement));
              return;
            }
            const cs = getComputedStyle(el);
            const target = el.tagName === 'DETAILS' ? (el.querySelector(':scope > summary') as HTMLElement | null) ?? el : el;
            const tr = target.getBoundingClientRect();
            const tcs = getComputedStyle(target);
            const effL = Math.round((tr.left - cr.left) + (parseFloat(tcs.paddingLeft) || 0));
            const effR = Math.round((cr.right - tr.right) + (parseFloat(tcs.paddingRight) || 0));
            if (r.left < cr.left - 1 || r.right > cr.right + 1) {
              overflow.push(`${cardId}>${el.tagName}.${el.className}`);
            } else if (effL < 18 || effR < 18) {
              flush.push(`${cardId}>${el.tagName}.${el.className}(${effL},${effR})`);
            }
          };
          [...card.children].forEach(child => inspect(child as HTMLElement));
        }
        const rgbLum = (color: string) => {
          const m = color.match(/\d+/g)?.map(Number) ?? [0, 0, 0];
          return m[0] + m[1] + m[2];
        };
        const segTrack = document.querySelector<HTMLElement>('#bd-section-working-dir .bd-mode-opt-grid')!;
        const segActive = document.querySelector<HTMLElement>('#bd-section-working-dir .bd-mode-opt.is-selected')!;
        return {
          cardCount: cards.length,
          flush,
          overflow,
          darkSegElevated: rgbLum(getComputedStyle(segActive).backgroundColor) > rgbLum(getComputedStyle(segTrack).backgroundColor),
        };
      });
      expect(geometry.cardCount).toBeGreaterThanOrEqual(4);
      expect(geometry.flush).toEqual([]);
      expect(geometry.overflow).toEqual([]);
      expect(geometry.darkSegElevated).toBe(true);

      // Untouched save buttons start quiet (`data-state="clean"`), remain enabled, and light up on edit.
      for (const action of ['save-agent', 'save-working-dir', 'save-role']) {
        const btn = page.locator(`#bd-panel-common button[data-action="${action}"]`);
        expect(await btn.getAttribute('data-state'), action).toBe('clean');
        expect(await btn.isDisabled(), action).toBe(false);
      }
      await page.locator('[data-input="workingDir"]').fill('/workspace/project-edited');
      expect(await page.locator('#bd-panel-common button[data-action="save-working-dir"]').getAttribute('data-state')).toBeNull();
      await page.locator('[data-input="teamRole"]').fill('Updated role');
      expect(await page.locator('#bd-panel-common button[data-action="save-role"]').getAttribute('data-state')).toBeNull();
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('renders route 1B rail + equal-width single-column stack across all five form tabs, aligns to 1280px tab bar, and scrolls cleanly on rail click', async () => {
    const {page, errors} = await openPage(1600, 1060, 'lark', false);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=common`);
      await page.locator('#bd-panel-common [data-bd-section-rail]').waitFor({state: 'visible'});

      // Verify all five form tabs in light and dark themes
      for (const tab of ['common', 'sessions', 'security', 'cards', 'advanced'] as const) {
        await page.locator(`#bd-tab-${tab}`).click();
        await page.locator(`#bd-panel-${tab}:not([hidden])`).waitFor({state: 'visible'});
        await expect.poll(() => page.locator(`#bd-panel-${tab} [data-bd-section-rail] .bd-section-rail-item`).count()).toBeGreaterThanOrEqual(2);

        const geometry = await page.evaluate(tabId => {
          const panel = document.getElementById(`bd-panel-${tabId}`)!;
          const tabBar = document.querySelector<HTMLElement>('.bd-tab-bar')!.getBoundingClientRect();
          const rail = panel.querySelector<HTMLElement>('[data-bd-section-rail]')!.getBoundingClientRect();
          const grid = panel.querySelector<HTMLElement>('.bd-tab-grid-rail')!;
          const gridRect = grid.getBoundingClientRect();
          const children = [...grid.children]
            .filter((el): el is HTMLElement => el instanceof HTMLElement && !el.hidden && el.getBoundingClientRect().height > 0)
            .map(el => {
              const r = el.getBoundingClientRect();
              return {id: el.id, left: Math.round(r.left), width: Math.round(r.width), top: Math.round(r.top), bottom: Math.round(r.bottom)};
            });
          const railLabels = [...panel.querySelectorAll<HTMLElement>('.bd-section-rail-item')].map(el => el.textContent?.trim() ?? '');
          return {
            railWidth: Math.round(rail.width),
            railGap: Math.round(gridRect.left - rail.right),
            leftAligned: Math.abs(rail.left - tabBar.left),
            rightAligned: Math.abs(gridRect.right - tabBar.right),
            children,
            railLabels,
            overflowX: document.documentElement.scrollWidth - innerWidth,
          };
        }, tab);

        expect(geometry.railWidth, `${tab}: rail width`).toBe(188);
        expect(geometry.railGap, `${tab}: rail-to-main gap`).toBe(32);
        expect(geometry.leftAligned, `${tab}: rail aligns with tab bar left`).toBeLessThanOrEqual(1);
        expect(geometry.rightAligned, `${tab}: single column aligns with tab bar right`).toBeLessThanOrEqual(1);
        expect(geometry.overflowX, `${tab}: horizontal overflow`).toBeLessThanOrEqual(1);
        expect(geometry.children.length, `${tab}: visible groups`).toBeGreaterThanOrEqual(2);

        const firstLeft = geometry.children[0]!.left;
        const firstWidth = geometry.children[0]!.width;
        for (let i = 0; i < geometry.children.length; i++) {
          const item = geometry.children[i]!;
          expect(Math.abs(item.left - firstLeft), `${tab}: ${item.id} left`).toBeLessThanOrEqual(1);
          expect(Math.abs(item.width - firstWidth), `${tab}: ${item.id} width`).toBeLessThanOrEqual(1);
          if (i > 0) {
            expect(item.top, `${tab}: ${item.id} strictly below previous`).toBeGreaterThan(geometry.children[i - 1]!.bottom - 1);
          }
        }
        if (tab === 'common') {
          expect(geometry.children.map(c => c.id)).toEqual([
            'bd-section-agent', 'bd-section-working-dir', 'bd-section-role', 'bd-section-feishu-mention',
          ]);
          expect(geometry.railLabels).toEqual(['大脑与模型', '工作目录', '默认角色', '飞书话题 @ 提问']);
        }
      }

      // Click rail item on common and verify scroll target sits below sticky chrome + highlights item
      await page.locator('#bd-tab-common').click();
      await page.locator('#bd-panel-common [data-bd-section-rail]').waitFor({state: 'visible'});
      const roleRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-role"]');
      await roleRailBtn.click();
      await expect.poll(() => roleRailBtn.getAttribute('aria-current')).toBe('location');
      await expect.poll(() => page.evaluate(() => {
        const chrome = document.querySelector<HTMLElement>('.bd-profile-chrome')!.getBoundingClientRect();
        const role = document.getElementById('bd-section-role')!.getBoundingClientRect();
        return role.top >= chrome.bottom - 2 && role.top < window.innerHeight;
      })).toBe(true);

      // Verify active rail pill visual distinction in both light and dark themes
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const bg = await roleRailBtn.evaluate(el => getComputedStyle(el).backgroundColor);
        expect(bg, `${theme} active rail pill background`).not.toBe('rgba(0, 0, 0, 0)');
      }

      // Filtering down to a single section hides the left rail and lets the card fill full width
      const filterInput = page.locator('#bot-defaults-filter');
      await filterInput.fill('默认角色');
      await expect.poll(() => page.locator('#bd-panel-common [data-bd-rail-layout]').getAttribute('data-has-rail')).toBe('false');
      expect(await page.locator('#bd-panel-common [data-bd-section-rail]').count()).toBe(0);
      const singleWidthAligned = await page.evaluate(() => {
        const tabBar = document.querySelector<HTMLElement>('.bd-tab-bar')!.getBoundingClientRect();
        const role = document.getElementById('bd-section-role')!.getBoundingClientRect();
        return Math.abs(role.left - tabBar.left) <= 1 && Math.abs(role.right - tabBar.right) <= 1;
      });
      expect(singleWidthAligned).toBe(true);
      await filterInput.fill('');
      await expect.poll(() => page.locator('#bd-panel-common [data-bd-rail-layout]').getAttribute('data-has-rail')).toBe('true');

      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('automatically hides the left section rail below 900px without horizontal overflow', async () => {
    const {page, errors} = await openPage(860, 900, 'lark', false);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=common`);
      await page.locator('#bd-panel-common #bd-section-agent').waitFor({state: 'visible'});
      const metrics = await page.evaluate(() => {
        const rail = document.querySelector<HTMLElement>('#bd-panel-common [data-bd-section-rail]');
        const railVisible = !!rail && getComputedStyle(rail).display !== 'none' && rail.getBoundingClientRect().width > 0;
        const tabBar = document.querySelector<HTMLElement>('.bd-tab-bar')!.getBoundingClientRect();
        const agent = document.getElementById('bd-section-agent')!.getBoundingClientRect();
        return {
          railVisible,
          fullWidth: Math.abs(agent.width - tabBar.width) <= 2,
          overflowX: document.documentElement.scrollWidth - innerWidth,
        };
      });
      expect(metrics.railVisible).toBe(false);
      expect(metrics.fullWidth).toBe(true);
      expect(metrics.overflowX).toBeLessThanOrEqual(1);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('clears the section rail click lock on filter collapse/restore within 500ms and reconciles to actual scroll position', async () => {
    const {page, errors} = await openPage(1600, 760, 'lark', false);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=common`);
      await page.locator('#bd-panel-common [data-bd-section-rail]').waitFor({state: 'visible'});

      const roleRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-role"]');
      const agentRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-agent"]');
      await roleRailBtn.click();
      await expect.poll(() => roleRailBtn.getAttribute('aria-current')).toBe('location');

      // Collapse the rail (<2 items) via filter, scroll back to top, and restore within 500ms.
      const filterInput = page.locator('#bot-defaults-filter');
      await filterInput.fill('大脑与模型');
      await expect.poll(() => page.locator('#bd-panel-common [data-bd-rail-layout]').getAttribute('data-has-rail')).toBe('false');
      await page.locator('.bd-detail').evaluate(el => { el.scrollTop = 0; });
      await filterInput.fill('');
      await expect.poll(() => page.locator('#bd-panel-common [data-bd-rail-layout]').getAttribute('data-has-rail')).toBe('true');

      // Wait past the 500ms click-lock window and verify aria-current reflects the real top scroll position.
      await page.waitForTimeout(560);
      await expect.poll(() => agentRailBtn.getAttribute('aria-current')).toBe('location');
      expect(await roleRailBtn.getAttribute('aria-current')).toBeNull();
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('clears the section rail click lock on keyboard End scroll and updates aria-current to the last section', async () => {
    const {page, errors} = await openPage(1600, 680, 'lark', false);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=cli_project&tab=common`);
      await page.locator('#bd-panel-common [data-bd-section-rail]').waitFor({state: 'visible'});

      const wdRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-working-dir"]');
      const mentionRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-feishu-mention"]');
      await wdRailBtn.click();
      await expect.poll(() => wdRailBtn.getAttribute('aria-current')).toBe('location');

      // Press End immediately inside the click-lock window while focused in the scrollable pane.
      await page.locator('.bd-detail').evaluate(el => {
        el.setAttribute('tabindex', '-1');
        (el as HTMLElement).focus({preventScroll: true});
      });
      await page.keyboard.press('End');

      await expect.poll(() => page.locator('.bd-detail').evaluate(
        el => el.scrollTop + el.clientHeight >= el.scrollHeight - 4,
      )).toBe(true);
      await expect.poll(() => mentionRailBtn.getAttribute('aria-current')).toBe('location');
      expect(await wdRailBtn.getAttribute('aria-current')).toBeNull();
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps search input text clear of leading magnifying glass icons on both bot directory and settings filter', async () => {
    const {page, errors} = await openPage(1440, 900, 'lark', false);
    try {
      // 1) Bot config settings filter (#bot-defaults-filter)
      await page.locator('.bd-filter-search #bot-defaults-filter').waitFor({state: 'visible'});
      const filterMetrics = await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>('.bd-filter-search')!.getBoundingClientRect();
        const svg = document.querySelector<SVGElement>('.bd-filter-search svg')!.getBoundingClientRect();
        const input = document.querySelector<HTMLInputElement>('#bot-defaults-filter')!;
        const inputRect = input.getBoundingClientRect();
        const paddingLeft = Number.parseFloat(getComputedStyle(input).paddingLeft);
        return {
          svgLeftInset: svg.left - box.left,
          gap: (inputRect.left + paddingLeft) - svg.right,
          inputRightGap: box.right - inputRect.right,
        };
      });
      expect(filterMetrics.svgLeftInset).toBeGreaterThanOrEqual(6);
      expect(filterMetrics.gap).toBeGreaterThanOrEqual(4);
      expect(filterMetrics.inputRightGap).toBeGreaterThanOrEqual(6);

      // 2) All-bots directory search (.bd-dir-search > input)
      await page.goto(`${origin}/#/bot-defaults`);
      await page.locator('.bd-dir-search > input[data-input="botListSearch"]').waitFor({state: 'visible'});
      for (const theme of ['light', 'dark']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const dirMetrics = await page.evaluate(() => {
          const svg = document.querySelector<SVGElement>('.bd-dir-search > svg')!.getBoundingClientRect();
          const input = document.querySelector<HTMLInputElement>('.bd-dir-search > input[data-input="botListSearch"]')!;
          const inputRect = input.getBoundingClientRect();
          const style = getComputedStyle(input);
          const paddingLeft = Number.parseFloat(style.paddingLeft);
          const paddingRight = Number.parseFloat(style.paddingRight);
          const svgRightOffset = svg.right - inputRect.left;
          const svgCenterY = (svg.top + svg.bottom) / 2;
          const inputCenterY = (inputRect.top + inputRect.bottom) / 2;
          return {
            svgWidth: svg.width,
            svgRightOffset,
            paddingLeft,
            paddingRight,
            textGap: paddingLeft - svgRightOffset,
            verticalOffset: Math.abs(svgCenterY - inputCenterY),
          };
        });
        expect(dirMetrics.svgWidth).toBeGreaterThanOrEqual(14);
        expect(dirMetrics.paddingLeft).toBeGreaterThanOrEqual(dirMetrics.svgRightOffset + 6);
        expect(dirMetrics.paddingRight).toBeGreaterThanOrEqual(8);
        expect(dirMetrics.verticalOffset).toBeLessThanOrEqual(1.5);
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('reconciles the rail to the last section when ArrowDown at the boundary clears the lock with no scroll event', async () => {
    const {page, errors} = await openPage(1440, 900, 'lark', false);
    try {
      await page.goto(`${origin}/#/bot-defaults?bot=local_assistant&tab=common`);
      await page.locator('#bd-panel-common [data-bd-section-rail]').waitFor({state: 'visible'});

      const wdRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-working-dir"]');
      const lastRailBtn = page.locator('#bd-panel-common [data-rail-target="bd-section-feishu-mention"]');
      await wdRailBtn.click();
      await expect.poll(() => wdRailBtn.getAttribute('aria-current')).toBe('location');

      // Inside the lock window, jump to the bottom. Drain the scroll-triggered
      // rAF recompute BEFORE the key so a delayed old callback cannot run after
      // the key and mask the missing fallback (which would make this test false-green).
      await page.locator('.bd-detail').evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect.poll(() => page.locator('.bd-detail').evaluate(
        el => el.scrollTop + el.clientHeight >= el.scrollHeight - 4,
      )).toBe(true);
      await page.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      // Setup invariant: the click lock still holds the clicked item at key time.
      expect(await wdRailBtn.getAttribute('aria-current')).toBe('location');

      // Focus the scroller and press ArrowDown at the boundary: no new scroll event.
      await page.locator('.bd-detail').evaluate(el => {
        el.setAttribute('tabindex', '-1');
        (el as HTMLElement).focus({preventScroll: true});
      });
      await page.keyboard.press('ArrowDown');

      // The lock timer was cancelled by the key clear; the rAF fallback must still
      // reconcile to the at-bottom last item once the lock window passes.
      await expect.poll(() => lastRailBtn.getAttribute('aria-current')).toBe('location');
      expect(await wdRailBtn.getAttribute('aria-current')).toBeNull();
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });
});
