import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRequestEpochGuard,
  PluginModuleOriginError,
  pluginWriteHeaders,
  readPluginApiJson,
  resolveSameOriginPluginModuleUrl,
} from '../src/dashboard/web/plugin-page-model.js';
import {
  createPluginDashboardApi,
  PluginDashboardRoute,
  PluginManagementPage,
  PluginManagementSurface,
} from '../src/dashboard/web/plugin-page.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function flush(turns = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubBrowserEnv(options: {
  href?: string;
  hash?: string;
  csrfToken?: string | null;
} = {}) {
  const href = options.href ?? 'https://dash.example.test/#/plugins';
  const parsed = new URL(href);
  const hash = options.hash ?? parsed.hash ?? '#/plugins';
  const loc = {
    href: `${parsed.origin}${parsed.pathname}${parsed.search}${hash}`,
    origin: parsed.origin,
    hash,
  };
  const storage = new Map<string, string>();
  vi.stubGlobal('location', loc);
  vi.stubGlobal('window', {
    dispatchEvent: vi.fn(),
    location: loc,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
  });
  vi.stubGlobal('document', {
    documentElement: { lang: 'zh-CN', dataset: {} },
    querySelector: (selector: string) => {
      if (selector === 'meta[name="botmux-csrf"]' && options.csrfToken) {
        return { getAttribute: (name: string) => (name === 'content' ? options.csrfToken : null) };
      }
      return null;
    },
  });
}

beforeEach(() => {
  stubBrowserEnv({ csrfToken: 'csrf-token-xyz' });
  ui.setLocale('zh');
});

afterEach(() => {
  if (renderer) {
    act(() => { renderer!.unmount(); });
    renderer = undefined;
  }
  ui.setLocale('zh');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('resolveSameOriginPluginModuleUrl', () => {
  const baseHref = 'https://dash.example.test/app/#/plugins';

  it('resolves same-origin relative and absolute HTTP(S) URLs and merges optional search params', () => {
    expect(resolveSameOriginPluginModuleUrl('/plugins/demo/dash.js', baseHref))
      .toBe('https://dash.example.test/plugins/demo/dash.js');
    expect(resolveSameOriginPluginModuleUrl('./plugins/demo/dash.js', baseHref))
      .toBe('https://dash.example.test/app/plugins/demo/dash.js');
    expect(resolveSameOriginPluginModuleUrl('https://dash.example.test/plugins/demo/dash.js?foo=1', baseHref, {
      searchParams: { managementVersion: '1.2.3', skipped: undefined },
    })).toBe('https://dash.example.test/plugins/demo/dash.js?foo=1&managementVersion=1.2.3');
    expect(resolveSameOriginPluginModuleUrl('/plugins/demo/dash.js', 'http://127.0.0.1:9876/#/plugins'))
      .toBe('http://127.0.0.1:9876/plugins/demo/dash.js');
  });

  it.each([
    ['cross-origin https', 'https://evil.example/pwn.js'],
    ['cross-origin http', 'http://evil.example/pwn.js'],
    ['same-host protocol downgrade', 'http://dash.example.test/plugins/demo/dash.js'],
    ['same-host different port', 'https://dash.example.test:8443/plugins/demo/dash.js'],
    ['protocol-relative cross-origin', '//evil.example/pwn.js'],
    ['protocol-relative same-host', '//dash.example.test/plugins/demo/dash.js'],
    ['triple-slash protocol-relative', '///evil.example/pwn.js'],
    ['data URL', 'data:text/javascript,export default () => null'],
    ['uppercase DATA URL', 'DATA:application/javascript,alert(1)'],
    ['blob URL with same origin', 'blob:https://dash.example.test/550e8400-e29b-41d4-a716-446655440000'],
    ['blob URL cross origin', 'blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000'],
    ['javascript URL', 'javascript:alert(1)'],
    ['file URL', 'file:///etc/passwd'],
    ['backslash prefix', '\\evil.example/pwn.js'],
    ['slash backslash prefix', '/\\evil.example/pwn.js'],
    ['interior backslash', '/plugins\\evil/dash.js'],
    ['embedded credentials', 'https://user:pass@dash.example.test/plugins/demo/dash.js'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['leading whitespace', ' /plugins/demo/dash.js'],
    ['trailing newline', '/plugins/demo/dash.js\n'],
    ['control character', '/plugins/demo/\x00dash.js'],
  ])('rejects unsafe module URL: %s', (_label, badUrl) => {
    expect(() => resolveSameOriginPluginModuleUrl(badUrl, baseHref)).toThrow(PluginModuleOriginError);
  });

  it.each([
    ['empty base', ''],
    ['file base', 'file:///tmp/index.html'],
    ['about blank base', 'about:blank'],
    ['data base', 'data:text/html,<html></html>'],
    ['blob base', 'blob:https://dash.example.test/1234'],
  ])('rejects non-HTTP(S) or opaque baseHref: %s', (_label, badBase) => {
    expect(() => resolveSameOriginPluginModuleUrl('/plugins/demo/dash.js', badBase)).toThrow(PluginModuleOriginError);
  });
});

describe('pluginWriteHeaders and readPluginApiJson', () => {
  it('injects x-botmux-csrf from meta tag and strips spoofed caller CSRF headers', () => {
    stubBrowserEnv({ csrfToken: 'real-csrf-999' });
    expect(pluginWriteHeaders({
      'content-type': 'application/json',
      'X-Botmux-Csrf': 'spoofed-value',
      'x-optional': undefined,
    })).toEqual({
      'content-type': 'application/json',
      'x-botmux-csrf': 'real-csrf-999',
    });

    stubBrowserEnv({ csrfToken: null });
    expect(pluginWriteHeaders({
      'content-type': 'application/json',
      'x-botmux-csrf': 'stale-value',
    })).toEqual({
      'content-type': 'application/json',
    });
  });

  it('parses valid JSON responses and degrades non-JSON/empty error or success bodies to HTTP status without SyntaxError', async () => {
    await expect(readPluginApiJson(new Response(JSON.stringify({ plugins: [1] }), { status: 200 })))
      .resolves.toEqual({ plugins: [1] });

    await expect(readPluginApiJson(new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 })))
      .rejects.toThrow('HTTP 502');
    await expect(readPluginApiJson(new Response('', { status: 502 })))
      .rejects.toThrow('HTTP 502');
    await expect(readPluginApiJson(new Response('<html>Login Page</html>', { status: 200 })))
      .rejects.toThrow('HTTP 200');
    await expect(readPluginApiJson(new Response('', { status: 200 })))
      .rejects.toThrow('HTTP 200');

    try {
      await readPluginApiJson(new Response('<html>502</html>', { status: 502 }));
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).not.toBeInstanceOf(SyntaxError);
      expect((err as Error).message).toBe('HTTP 502');
    }

    await expect(readPluginApiJson(new Response(JSON.stringify({ error: 'control_csrf_invalid' }), { status: 403 })))
      .rejects.toThrow('control_csrf_invalid');
    await expect(readPluginApiJson(new Response(JSON.stringify({ message: 'bad_request' }), { status: 400 })))
      .rejects.toThrow('bad_request');
    await expect(readPluginApiJson(new Response(JSON.stringify({ error: '   ' }), { status: 500 })))
      .rejects.toThrow('HTTP 500');

    // `checkOkField` only rejects `{ ok: false }` when explicitly requested (so plugin settings with `ok: false` remain valid).
    await expect(readPluginApiJson(new Response(JSON.stringify({ ok: false, error: 'nonce_expired' }), { status: 200 }), {
      checkOkField: true,
    })).rejects.toThrow('nonce_expired');
    await expect(readPluginApiJson(new Response(JSON.stringify({ ok: false }), { status: 200 })))
      .resolves.toEqual({ ok: false });
  });
});

describe('createRequestEpochGuard', () => {
  it('invalidates previous epochs on begin and invalidate', () => {
    const guard = createRequestEpochGuard();
    expect(guard.isCurrent(0)).toBe(false);
    const e1 = guard.begin();
    expect(guard.isCurrent(e1)).toBe(true);
    const e2 = guard.begin();
    expect(guard.isCurrent(e1)).toBe(false);
    expect(guard.isCurrent(e2)).toBe(true);
    guard.invalidate();
    expect(guard.isCurrent(e2)).toBe(false);
    expect(guard.current()).toBeGreaterThan(e2);
  });
});

describe('PluginDashboardRoute same-origin enforcement and race guard', () => {
  it.each([
    ['cross-origin URL', 'https://evil.example/steal.js'],
    ['protocol-relative URL', '//evil.example/steal.js'],
    ['data URL', 'data:text/javascript,export default () => null'],
    ['same-origin blob URL', 'blob:https://dash.example.test/550e8400-e29b-41d4-a716-446655440000'],
    ['javascript URL', 'javascript:alert(1)'],
  ])('blocks dynamic import before execution for %s', async (_label, maliciousUrl) => {
    const loadModule = vi.fn(async () => ({ default: () => React.createElement('div', null, 'pwned') }));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input) === '/api/plugins/dashboard') {
        return new Response(JSON.stringify({
          plugins: [{ pluginId: 'evil', id: 'main', route: '#/plugins/evil', url: maliciousUrl }],
        }));
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginDashboardRoute, {
        hash: '#/plugins/evil',
        loadModule,
      }));
    });
    await flush();

    expect(loadModule).not.toHaveBeenCalled();
    expect(textOf(renderer!.root)).toContain('插件管理入口必须来自当前宿主');
    expect(textOf(renderer!.root)).not.toContain('pwned');
  });

  it('loads valid same-origin module and discards stale out-of-order responses when switching plugin routes', async () => {
    const alphaDeferred = deferred<{ default: React.ComponentType<any> }>();
    const betaDeferred = deferred<{ default: React.ComponentType<any> }>();
    const loadedUrls: string[] = [];

    const loadModule = vi.fn((url: string) => {
      loadedUrls.push(url);
      if (url.endsWith('/plugins/alpha/dash.js')) return alphaDeferred.promise;
      if (url.endsWith('/plugins/beta/dash.js')) return betaDeferred.promise;
      throw new Error(`Unexpected module URL: ${url}`);
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input) === '/api/plugins/dashboard') {
        return new Response(JSON.stringify({
          plugins: [
            { pluginId: 'alpha', id: 'main', route: '#/plugins/alpha', url: '/plugins/alpha/dash.js', displayName: 'Alpha' },
            { pluginId: 'beta', id: 'main', route: '#/plugins/beta', url: '/plugins/beta/dash.js', displayName: 'Beta' },
          ],
        }));
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginDashboardRoute, {
        hash: '#/plugins/alpha',
        loadModule,
      }));
    });
    await flush();

    // Quickly switch to beta while alpha module is still loading.
    await act(async () => {
      renderer!.update(React.createElement(PluginDashboardRoute, {
        hash: '#/plugins/beta',
        loadModule,
      }));
    });
    await flush();

    // Beta resolves first.
    betaDeferred.resolve({
      default: ({ pluginId }: { pluginId: string }) => React.createElement('div', { 'data-rendered-plugin': pluginId }, `rendered:${pluginId}`),
    });
    await flush();
    expect(textOf(renderer!.root)).toContain('rendered:beta');

    // Stale alpha resolves later and must be ignored.
    alphaDeferred.resolve({
      default: ({ pluginId }: { pluginId: string }) => React.createElement('div', { 'data-rendered-plugin': pluginId }, `rendered:${pluginId}`),
    });
    await flush();
    expect(textOf(renderer!.root)).toContain('rendered:beta');
    expect(textOf(renderer!.root)).not.toContain('rendered:alpha');
    expect(loadedUrls).toEqual([
      'https://dash.example.test/plugins/alpha/dash.js',
      'https://dash.example.test/plugins/beta/dash.js',
    ]);
  });

  it('degrades 502 HTML error response from /api/plugins/dashboard without SyntaxError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginDashboardRoute, {
        hash: '#/plugins/demo',
        loadModule: vi.fn(),
      }));
    });
    await flush();

    const text = textOf(renderer!.root);
    expect(text).toContain('HTTP 502');
    expect(text).not.toContain('SyntaxError');
  });
});

describe('PluginManagementSurface same-origin enforcement and race guard', () => {
  const management = {
    presentation: { displayName: 'Demo', version: '1.0.0' },
    scope: {
      globalEnabled: false,
      globalPending: false,
      busy: false,
      bots: [],
      onToggle: vi.fn(),
    },
  };

  it.each([
    ['cross-origin', 'https://evil.example/surface.js'],
    ['protocol-relative', '//evil.example/surface.js'],
    ['same-origin blob', 'blob:https://dash.example.test/uuid-1'],
    ['data URL', 'data:text/javascript,export const management = {}'],
    ['javascript URL', 'javascript:alert(1)'],
  ])('refuses %s management surface URL and keeps prerequisite gate closed', async (_label, badUrl) => {
    const loadModule = vi.fn();
    let observedCanEnable = true;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementSurface, {
        plugin: {
          id: 'prep-plugin',
          packageName: 'prep-plugin',
          version: '1.0.0',
          contributions: { prerequisites: { entry: 'prep.js' } },
          dashboard: [{ id: 'main', route: '#/plugins/prep', entry: 'dash.js', url: badUrl }],
        },
        management,
        loadModule,
        children: (canEnable: boolean) => {
          observedCanEnable = canEnable;
          return React.createElement('div', null, `canEnable:${String(canEnable)}`);
        },
      }));
    });
    await flush();

    expect(loadModule).not.toHaveBeenCalled();
    expect(observedCanEnable).toBe(false);
    expect(textOf(renderer!.root)).toContain('插件管理入口必须来自当前宿主');
  });

  it('drops stale management surface resolution after switching plugins', async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const loadModule = vi.fn((url: string) => (url.includes('/p1/') ? first.promise : second.promise));

    const makePlugin = (id: string) => ({
      id,
      packageName: id,
      version: '1.0.0',
      contributions: { prerequisites: { entry: 'prep.js' } },
      dashboard: [{ id: 'main', route: `#/plugins/${id}`, entry: 'dash.js', url: `/plugins/${id}/dash.js` }],
    });

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementSurface, {
        plugin: makePlugin('p1'),
        management,
        loadModule,
        children: (_canEnable: boolean, layout: React.ReactNode) => layout ?? React.createElement('div', null, 'fallback'),
      }));
    });

    await act(async () => {
      renderer!.update(React.createElement(PluginManagementSurface, {
        plugin: makePlugin('p2'),
        management,
        loadModule,
        children: (_canEnable: boolean, layout: React.ReactNode) => layout ?? React.createElement('div', null, 'fallback'),
      }));
    });

    second.resolve({
      management: {
        version: 1,
        placement: 'before-scope-controls',
        Component: () => React.createElement('div', null, 'surface:p2'),
      },
    });
    await flush();
    expect(textOf(renderer!.root)).toContain('surface:p2');

    // Late resolution from p1 must not overwrite p2.
    first.resolve({
      management: {
        version: 1,
        placement: 'before-scope-controls',
        Component: () => React.createElement('div', null, 'surface:p1'),
      },
    });
    await flush();
    expect(textOf(renderer!.root)).toContain('surface:p2');
    expect(textOf(renderer!.root)).not.toContain('surface:p1');
  });
});

describe('PluginManagementPage & createPluginDashboardApi CSRF headers, non-JSON fallback, and out-of-order race guard', () => {
  const samplePlugin = (overrides: Record<string, unknown> = {}) => ({
    id: 'demo',
    packageName: '@demo/plugin',
    version: '1.0.0',
    displayName: 'Demo Plugin',
    source: { type: 'npm', spec: '@demo/plugin@1.0.0' },
    stateHash: 'a'.repeat(64),
    dashboard: [{ id: 'main', route: '#/plugins/demo', entry: 'dash.js', url: '/plugins/demo/dash.js' }],
    service: { mode: 'manual' },
    serviceReport: { pluginId: 'demo', action: 'status', status: 'stopped' },
    pinnedToSidebar: false,
    enabledGlobal: false,
    enabledByBot: {},
    ...overrides,
  });

  it('sends x-botmux-csrf on toggle, pin, service action, market refresh, and dashboard settings write APIs', async () => {
    stubBrowserEnv({ csrfToken: 'csrf-write-42', hash: '#/plugins' });
    const capturedWrites: Array<{ url: string; method: string; csrf: string | null }> = [];
    const recordWrite = (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      capturedWrites.push({
        url,
        method: (init?.method ?? 'GET').toUpperCase(),
        csrf: headers.get('x-botmux-csrf'),
      });
    };

    const currentPlugin = samplePlugin();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') recordWrite(url, init);
      if (url === '/api/plugins') {
        return new Response(JSON.stringify({
          plugins: [currentPlugin],
          globalPlugins: currentPlugin.enabledGlobal ? ['demo'] : [],
          bots: [{ id: 'bot-1', name: 'Bot 1', plugins: [] }],
          gatewayAdapters: [],
        }));
      }
      if (url === '/api/plugins/market' || url === '/api/plugins/market/refresh') {
        return new Response(JSON.stringify({ items: [], stale: false, available: true }));
      }
      if (url === '/api/plugins/demo/global') {
        currentPlugin.enabledGlobal = true;
        return new Response(JSON.stringify({
          plugins: [samplePlugin({ enabledGlobal: true })],
          globalPlugins: ['demo'],
          bots: [{ id: 'bot-1', name: 'Bot 1', plugins: [] }],
          gatewayAdapters: [],
        }));
      }
      if (url === '/api/plugins/demo/pin') {
        return new Response(JSON.stringify({
          plugins: [samplePlugin({ enabledGlobal: true, pinnedToSidebar: true })],
          globalPlugins: ['demo'],
          bots: [{ id: 'bot-1', name: 'Bot 1', plugins: [] }],
          gatewayAdapters: [],
        }));
      }
      if (url === '/api/plugins/demo/services/start') {
        return new Response(JSON.stringify({
          plugins: [samplePlugin({
            enabledGlobal: true,
            pinnedToSidebar: true,
            serviceReport: { pluginId: 'demo', action: 'start', status: 'online' },
          })],
          globalPlugins: ['demo'],
          bots: [{ id: 'bot-1', name: 'Bot 1', plugins: [] }],
          gatewayAdapters: [],
        }));
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementPage));
    });
    await flush();

    // Expand plugin dialog so toggle, pin, and service controls are rendered.
    const expandBtn = renderer!.root.find(node => node.type === 'button' && node.props['data-plugin-expand'] === 'demo');
    await act(async () => { expandBtn.props.onClick(); });
    await flush();

    // 1. Toggle global enable
    const globalToggle = renderer!.root.find(node => node.type === 'input' && node.props['data-plugin-toggle'] === 'global');
    await act(async () => { globalToggle.props.onChange({ currentTarget: { checked: true } }); });
    await flush();

    // 2. Pin to sidebar
    const pinToggle = renderer!.root.find(node => node.type === 'input' && node.props['data-plugin-pin'] === 'demo');
    await act(async () => { pinToggle.props.onChange({ currentTarget: { checked: true } }); });
    await flush();

    // 3. Start service
    const startBtn = renderer!.root.find(node => node.type === 'button' && node.props['data-plugin-service'] === 'demo' && node.props['data-action'] === 'start');
    await act(async () => { startBtn.props.onClick(); });
    await flush();

    // 4. Refresh (triggers POST /api/plugins/market/refresh)
    const refreshBtn = renderer!.root.find(node => node.props['data-plugin-refresh']);
    await act(async () => { refreshBtn.props.onClick(); });
    await flush();

    // 5. createPluginDashboardApi.saveSettings & service actions
    const apiWrites: Array<{ url: string; method: string; csrf: string | null }> = [];
    const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      apiWrites.push({
        url: String(input),
        method: (init?.method ?? 'GET').toUpperCase(),
        csrf: headers.get('x-botmux-csrf'),
      });
      if (String(input).endsWith('/settings')) {
        return new Response(JSON.stringify({ saved: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ plugins: [], globalPlugins: [], bots: [], gatewayAdapters: [] }), { status: 200 });
    }) as typeof fetch;

    const api = createPluginDashboardApi('demo', apiFetch);
    await expect(api.saveSettings({ key: 'value' })).resolves.toEqual({ saved: true });
    await api.restartService();

    expect(capturedWrites).toEqual([
      { url: '/api/plugins/demo/global', method: 'PUT', csrf: 'csrf-write-42' },
      { url: '/api/plugins/demo/pin', method: 'PUT', csrf: 'csrf-write-42' },
      { url: '/api/plugins/demo/services/start', method: 'POST', csrf: 'csrf-write-42' },
      { url: '/api/plugins/market/refresh', method: 'POST', csrf: 'csrf-write-42' },
    ]);
    expect(apiWrites).toEqual([
      { url: '/api/plugins/demo/settings', method: 'PUT', csrf: 'csrf-write-42' },
      { url: '/api/plugins/demo/services/restart', method: 'POST', csrf: 'csrf-write-42' },
    ]);
  });

  it('degrades 502 HTML responses gracefully on toggle write and dashboard saveSettings without SyntaxError', async () => {
    stubBrowserEnv({ csrfToken: 'csrf-write-502', hash: '#/plugins' });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === '/api/plugins') {
        return new Response(JSON.stringify({
          plugins: [samplePlugin()],
          globalPlugins: [],
          bots: [],
          gatewayAdapters: [],
        }));
      }
      if (url === '/api/plugins/market') {
        return new Response(JSON.stringify({ items: [], stale: false, available: true }));
      }
      if (url === '/api/plugins/demo/global') {
        return new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementPage));
    });
    await flush();

    const expandBtn = renderer!.root.find(node => node.type === 'button' && node.props['data-plugin-expand'] === 'demo');
    await act(async () => { expandBtn.props.onClick(); });
    await flush();

    const globalToggle = renderer!.root.find(node => node.type === 'input' && node.props['data-plugin-toggle'] === 'global');
    await act(async () => { globalToggle.props.onChange({ currentTarget: { checked: true } }); });
    await flush();

    const feedbackMsg = renderer!.root.find(node => node.props['data-plugin-feedback-message']);
    expect(textOf(feedbackMsg)).toBe('HTTP 502');

    const api = createPluginDashboardApi('demo', (async () => new Response('<html>502</html>', { status: 502 })) as typeof fetch);
    await expect(api.saveSettings({ a: 1 })).rejects.toThrow('HTTP 502');
  });

  it('ignores stale out-of-order refresh response when a newer refresh or toggle resolves first', async () => {
    stubBrowserEnv({ csrfToken: 'csrf-race-1', hash: '#/plugins' });
    const load1 = deferred<Response>();
    const load2 = deferred<Response>();
    const toggleReq = deferred<Response>();
    let pluginsCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === '/api/plugins') {
        pluginsCalls += 1;
        if (pluginsCalls === 1) {
          return new Response(JSON.stringify({
            plugins: [samplePlugin({ enabledGlobal: false })],
            globalPlugins: [],
            bots: [],
            gatewayAdapters: [],
          }));
        }
        if (pluginsCalls === 2) return load1.promise;
        return load2.promise;
      }
      if (url === '/api/plugins/market' || url === '/api/plugins/market/refresh') {
        return new Response(JSON.stringify({ items: [], stale: false, available: true }));
      }
      if (url === '/api/plugins/demo/global') {
        return toggleReq.promise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementPage));
    });
    await flush();

    // Open manage dialog so we can click toggle while a refresh is in flight.
    const expandBtn = renderer!.root.find(node => node.type === 'button' && node.props['data-plugin-expand'] === 'demo');
    await act(async () => { expandBtn.props.onClick(); });
    await flush();

    // Trigger refresh (pluginsCalls === 2 -> load1, stays pending).
    const refreshBtn = renderer!.root.find(node => node.props['data-plugin-refresh']);
    await act(async () => { refreshBtn.props.onClick(); });

    // While load1 is still pending, user toggles plugin ON.
    const globalToggle = renderer!.root.find(node => node.type === 'input' && node.props['data-plugin-toggle'] === 'global');
    await act(async () => { globalToggle.props.onChange({ currentTarget: { checked: true } }); });

    // Toggle finishes first with enabledGlobal: true.
    toggleReq.resolve(new Response(JSON.stringify({
      plugins: [samplePlugin({ enabledGlobal: true })],
      globalPlugins: ['demo'],
      bots: [],
      gatewayAdapters: [],
    })));
    await flush();
    expect(textOf(renderer!.root)).toContain('1 个已安装 · 1 个全局启用');

    // Now the older slow refresh load1 resolves with stale enabledGlobal: false.
    // It must NOT overwrite the newer enabled state, and refresh button must not stay stuck busy.
    load1.resolve(new Response(JSON.stringify({
      plugins: [samplePlugin({ enabledGlobal: false })],
      globalPlugins: [],
      bots: [],
      gatewayAdapters: [],
    })));
    await flush();
    expect(textOf(renderer!.root)).toContain('1 个已安装 · 1 个全局启用');
    expect(renderer!.root.find(node => node.props['data-plugin-refresh']).props.disabled).toBe(false);
  });

  it('ignores stale out-of-order catalog fetch when a newer catalog refresh finishes first', async () => {
    stubBrowserEnv({ csrfToken: 'csrf-cat-1', hash: '#/plugins?view=market' });
    const initialCatalog = deferred<Response>();
    const refreshedCatalog = deferred<Response>();

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === '/api/plugins') {
        return new Response(JSON.stringify({ plugins: [], globalPlugins: [], bots: [], gatewayAdapters: [] }));
      }
      if (url === '/api/plugins/market') {
        return initialCatalog.promise;
      }
      if (url === '/api/plugins/market/refresh') {
        return refreshedCatalog.promise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementPage));
    });
    await flush();

    // Click refresh while initial catalog is still pending (via onClick directly to simulate concurrent trigger).
    const refreshBtn = renderer!.root.find(node => node.props['data-plugin-refresh']);
    await act(async () => { refreshBtn.props.onClick(); });

    refreshedCatalog.resolve(new Response(JSON.stringify({
      items: [{
        id: 'fresh-plugin',
        package: 'botmux-plugin-fresh',
        displayName: 'Fresh Plugin',
        description: 'Latest catalog item',
        repo: 'https://github.com/example/fresh',
        categories: ['tools'],
        compatibility: { botmux: '>=3.0.0' },
      }],
      stale: false,
      available: true,
    })));
    await flush();
    expect(textOf(renderer!.root)).toContain('Fresh Plugin');

    // Stale initial catalog resolves later with old item; must be discarded.
    initialCatalog.resolve(new Response(JSON.stringify({
      items: [{
        id: 'stale-plugin',
        package: 'botmux-plugin-stale',
        displayName: 'Stale Plugin',
        description: 'Old catalog item',
        repo: 'https://github.com/example/stale',
        categories: ['tools'],
        compatibility: { botmux: '>=3.0.0' },
      }],
      stale: false,
      available: true,
    })));
    await flush();
    expect(textOf(renderer!.root)).toContain('Fresh Plugin');
    expect(textOf(renderer!.root)).not.toContain('Stale Plugin');
  });
});
