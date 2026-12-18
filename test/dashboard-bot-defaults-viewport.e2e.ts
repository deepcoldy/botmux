import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {build} from 'esbuild';
import {createServer, type Server} from 'node:http';
import {readFileSync} from 'node:fs';
import {chromium, type Browser, type Page} from 'playwright';
import {botDefaultsSectionDomId} from '../src/dashboard/web/bot-defaults.js';
import {botDefaultsLayoutApi} from './fixtures/bot-defaults-layout-api.js';
import {WECOM_FIXTURE_ID, wecomBotDefaultsApi} from './fixtures/wecom-bot-defaults-browser-api.js';

// 非文本断言：生产 CSS 和真实配置页作为浏览器夹具，只断言可见性、几何和交互行为。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({entryPoints: ['test/fixtures/bot-defaults-layout-browser.tsx'], bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', loader: {'.css': 'empty'}, logLevel: 'silent'});
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh" data-theme="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="fixture-csrf"><style>${css}\n@media(max-width:980px){.fixture-sidebar{display:none}}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  browser = await chromium.launch({headless: true});
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openPage(width = 1280, height = 720, provider = 'lark') {
  const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce'});
  const errors: string[] = [];
  const writes: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const request = route.request();
    if (request.method() !== 'GET') writes.push(request.url());
    const path = new URL(request.url()).pathname;
    const body = provider === 'wecom' ? wecomBotDefaultsApi(path).body : botDefaultsLayoutApi(path);
    await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)}).catch(() => {});
  });
  page.setDefaultTimeout(8000);
  const target = provider === 'wecom' ? `provider=wecom&bot=${WECOM_FIXTURE_ID}` : 'bot=local_assistant';
  await page.goto(`${origin}/#/bot-defaults?${target}`);
  await page.locator('#bd-panel-common .bd-tile').first().waitFor({state: 'visible'});
  return {page, errors, writes};
}

describe('Bot configuration viewport', () => {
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

  it('shows owner-reply safety controls and applies the read-only recommendation', async () => {
    const {page, errors} = await openPage(1280, 900);
    try {
      await page.route('**/api/im-user-bridge/status?**', route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({
          ok: true, available: true,
          bridges: [{pluginId: 'bridge-demo', ready: true, authenticated: true, capabilities: ['status', 'send']}],
        }),
      }));
      await page.locator('#bd-tab-sessions').click();
      const section = page.locator(`#${botDefaultsSectionDomId('substitute')}`);
      await section.scrollIntoViewIfNeeded();
      const owner = page.locator('[data-action="toggle-substitute-reply-as-owner"]');
      await owner.scrollIntoViewIfNeeded();
      await owner.locator('..').click();
      await expect.poll(() => page.locator('[data-action="toggle-substitute-read-only-tools"]').isChecked()).toBe(true);
      await page.locator('[data-substitute-bridge-status="ready"]').waitFor({state: 'visible'});
      await page.locator('[data-substitute-external-policy]').waitFor({state: 'visible'});
      await section.scrollIntoViewIfNeeded();
      if (process.env.BOTMUX_SUBSTITUTE_SCREENSHOT) {
        const box = await section.boundingBox();
        if (box) await page.screenshot({path: process.env.BOTMUX_SUBSTITUTE_SCREENSHOT, clip: {
          x: box.x, y: box.y, width: box.width, height: Math.min(box.height, 760),
        }});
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
      const nameFits = await page.locator('.bd-bot-choice strong').evaluate(element => element.clientWidth >= element.scrollWidth);
      expect(nameFits).toBe(true);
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
});
