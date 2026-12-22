import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const outRoot = resolve('out');
const assets = new Map<string, { text: string; type: string }>();
let browser: Browser;

function apiBody(path: string): unknown {
  if (path.startsWith('/api/sessions')) return { sessions: [] };
  if (path.startsWith('/api/schedules')) return { schedules: [] };
  if (path.startsWith('/api/groups')) return { bots: [], groups: [] };
  if (path.startsWith('/api/plugins/dashboard')) return { plugins: [] };
  if (path === '/api/plugins') return { plugins: [] };
  return {};
}

async function openColdPage(options: {
  serverLocale: 'zh' | 'en';
  expectedLocale: 'zh' | 'en';
  workflow?: boolean;
  routeHash?: string;
  routeSelector?: string;
  captureIdle?: boolean;
}): Promise<{ page: Page; scripts: string[] }> {
  const page = await browser.newPage();
  const scripts: string[] = [];
  const expectedMarker = `i18n-${options.expectedLocale}-`;
  let dictionaryRequested!: () => void;
  const requested = new Promise<void>(resolve => { dictionaryRequested = resolve; });
  let releaseDictionary!: () => void;
  const dictionaryGate = new Promise<void>(resolve => { releaseDictionary = resolve; });
  const settingsCalls: string[] = [];

  await page.addInitScript(({ stored, captureIdle }) => {
    window.localStorage.setItem('botmux.dashboard.locale', stored);
    if (captureIdle) {
      const callbacks: Array<(deadline: { didTimeout: boolean; timeRemaining: () => number }) => void> = [];
      (window as unknown as { __dashboardIdleCallbacks: typeof callbacks }).__dashboardIdleCallbacks = callbacks;
      window.requestIdleCallback = callback => {
        callbacks.push(callback);
        return callbacks.length;
      };
    } else {
      // Most cold-start probes deliberately exclude the optional idle task.
      window.requestIdleCallback = () => 0;
    }
  }, { stored: options.workflow ? options.expectedLocale : (options.expectedLocale === 'zh' ? 'en' : 'zh'), captureIdle: options.captureIdle === true });
  page.on('request', request => {
    if (request.url().endsWith('.js')) scripts.push(new URL(request.url()).pathname);
  });
  await page.route('http://locale.test/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path.includes(expectedMarker)) {
      dictionaryRequested();
      await dictionaryGate;
    }
    if (path === '/') {
      return route.fulfill({ contentType: 'text/html', body: readFileSync('src/dashboard/web/index.html', 'utf8') });
    }
    if (path.startsWith('/assets/')) {
      const asset = assets.get(path.slice('/assets/'.length));
      if (asset) return route.fulfill({ contentType: asset.type, body: asset.text });
      if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: '' });
      return route.fulfill({ status: 204, body: '' });
    }
    if (path === '/api/settings') {
      settingsCalls.push(request.method());
      return route.fulfill({ json: {
        authed: true,
        configuredBotCount: 0,
        hostTerminal: false,
        lang: options.serverLocale,
        settings: {},
      } });
    }
    if (path === '/api/events') {
      return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
    }
    return route.fulfill({ json: apiBody(path) });
  });

  const hash = options.workflow
    ? '#/workflows/run-1?app=cli_a&botmuxWorkbenchShell=immersive'
    : (options.routeHash ?? '#/');
  await page.goto(`http://locale.test/${hash}`, { waitUntil: 'domcontentloaded' });
  await requested;
  // Both the regular shell and workflow sidebar must stay unrendered until the
  // selected production dictionary has arrived.
  expect(await page.locator('#app-root').innerHTML()).toBe('');
  releaseDictionary();

  if (options.workflow) {
    await page.locator('[data-workbench-surface="workflow"]').waitFor();
    expect(settingsCalls).toEqual([]);
  } else {
    await page.locator('.topbar-locale-toggle').waitFor();
    await page.locator(options.routeSelector ?? '#root.overview-root').waitFor();
    expect(await page.locator('#root').textContent()).not.toContain('Dashboard route failed');
    const labels = await page.locator('.sidebar-nav-label').allTextContents();
    expect(labels).toContain(options.expectedLocale === 'zh' ? '工作流' : 'Workflows');
    expect(labels.filter(label => /^[a-z][\w]*\.[\w.]+$/.test(label))).toEqual([]);
  }
  expect(scripts.some(path => path.includes(expectedMarker))).toBe(true);
  const oppositeMarker = `i18n-${options.expectedLocale === 'zh' ? 'en' : 'zh'}-`;
  expect(scripts.some(path => path.includes(oppositeMarker))).toBe(false);
  return { page, scripts };
}

describe('production dashboard locale bootstrap', () => {
  beforeAll(async () => {
    const result = await build({
      entryPoints: { app: 'src/dashboard/web/app.tsx' },
      bundle: true,
      write: false,
      outdir: 'out',
      platform: 'browser',
      format: 'esm',
      splitting: true,
      entryNames: '[name]',
      chunkNames: 'chunks/[name]-[hash]',
      minify: true,
      target: 'es2022',
      logLevel: 'silent',
    });
    for (const file of result.outputFiles) {
      const name = relative(outRoot, file.path).split(sep).join('/');
      assets.set(name, { text: file.text, type: name.endsWith('.css') ? 'text/css' : 'text/javascript' });
    }
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
        || ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync),
      args: ['--no-sandbox'],
    });
  });

  afterAll(async () => { await browser?.close(); });

  it.each(['zh', 'en'] as const)('loads only %s before the first normal shell render', async serverLocale => {
    const { page } = await openColdPage({ serverLocale, expectedLocale: serverLocale });
    await page.close();
  });

  it.each([
    { routeHash: '#/', routeSelector: '#root.overview-root' },
    { routeHash: '#/plugins', routeSelector: '#root .page' },
    { routeHash: '#/settings', routeSelector: '#root .settings-page' },
    { routeHash: '#/workflows', routeSelector: '#root .workflows-page' },
  ])('mounts $routeHash with fast settings and a committed route host', async ({ routeHash, routeSelector }) => {
    const { page } = await openColdPage({ serverLocale: 'zh', expectedLocale: 'zh', routeHash, routeSelector });
    await page.close();
  });

  it('idle-preloads only palette code, then loads the secondary dictionary on actual palette use', async () => {
    const { page, scripts } = await openColdPage({ serverLocale: 'zh', expectedLocale: 'zh', captureIdle: true });
    await page.evaluate(() => {
      const callbacks = (window as unknown as {
        __dashboardIdleCallbacks: Array<(deadline: { didTimeout: boolean; timeRemaining: () => number }) => void>;
      }).__dashboardIdleCallbacks;
      for (const callback of callbacks) callback({ didTimeout: false, timeRemaining: () => 50 });
    });
    await page.waitForTimeout(200);
    expect(scripts.some(path => path.includes('i18n-en-'))).toBe(false);

    await page.locator('.topbar-search-trigger').click();
    await expect.poll(() => scripts.some(path => path.includes('i18n-en-'))).toBe(true);
    await page.close();
  });

  it('loads only the stored locale before rendering workflow sidebar without probing settings', async () => {
    const { page } = await openColdPage({ serverLocale: 'en', expectedLocale: 'zh', workflow: true });
    await page.close();
  });

  it('paints the shell even when /api/settings never responds (no startup white screen)', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.addInitScript(() => {
      window.localStorage.setItem('botmux.dashboard.locale', 'zh');
      window.requestIdleCallback = () => 0;
    });
    await page.route('http://hang-settings.test/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/') {
        return route.fulfill({ contentType: 'text/html', body: readFileSync('src/dashboard/web/index.html', 'utf8') });
      }
      if (path.startsWith('/assets/')) {
        const asset = assets.get(path.slice('/assets/'.length));
        if (asset) return route.fulfill({ contentType: asset.type, body: asset.text });
        if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: '' });
        return route.fulfill({ status: 204, body: '' });
      }
      if (path === '/api/settings') {
        // Simulate a hung settings read (e.g. a stalled tunnel); never respond.
        return new Promise<void>(() => { /* hold the request open */ });
      }
      if (path === '/api/events') {
        return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
      }
      return route.fulfill({ json: apiBody(path) });
    });
    await page.goto('http://hang-settings.test/#/', { waitUntil: 'domcontentloaded' });
    // The shell chrome must commit from the local dictionary without waiting
    // for the hung settings call.
    await page.locator('.topbar-locale-toggle').waitFor({ timeout: 8_000 });
    expect(await page.locator('#app-root').innerHTML()).not.toBe('');
    await page.close();
  });

  it.each([
    ['anonymous 200', 200, {}],
    ['Workbench 401', 401, { 'x-botmux-auth-scope': 'workbench' }],
  ] as const)(
    'recomputes the management route after a late %s identity arrives past the first-paint grace',
    async (_label, status, headers) => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.addInitScript(() => {
        window.localStorage.setItem('botmux.dashboard.locale', 'zh');
        window.requestIdleCallback = () => 0;
      });
      await page.route('http://late-auth.test/**', async route => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        if (path === '/') {
          return route.fulfill({ contentType: 'text/html', body: readFileSync('src/dashboard/web/index.html', 'utf8') });
        }
        if (path.startsWith('/assets/')) {
          const asset = assets.get(path.slice('/assets/'.length));
          if (asset) return route.fulfill({ contentType: asset.type, body: asset.text });
          if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: '' });
          return route.fulfill({ status: 204, body: '' });
        }
        if (path === '/api/settings') {
          // Delay past the 1500ms first-paint grace so the shell paints under
          // the optimistic identity, then deliver the real non-management one.
          await new Promise(resolve => setTimeout(resolve, 1_900));
          if (status === 401) {
            return route.fulfill({ status: 401, headers, json: { error: 'unauthorized' } });
          }
          return route.fulfill({ status: 200, headers, json: {
            authed: false, configuredBotCount: 0, hostTerminal: false, lang: 'zh', settings: {},
          } });
        }
        if (path === '/api/events') {
          return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
        }
        return route.fulfill({ json: apiBody(path) });
      });
      await page.goto('http://late-auth.test/#/plugins', { waitUntil: 'domcontentloaded' });
      // Shell paints during the grace window.
      await page.locator('.topbar-locale-toggle').waitFor({ timeout: 8_000 });
      // Once the late identity lands, the management deep-link must be replaced
      // by the auth-required gate rather than retaining the plugins page.
      await page.locator('#root .auth-required').waitFor({ timeout: 10_000 });
      expect(await page.locator('#root .auth-required').count()).toBe(1);
      await page.close();
    },
  );
});
