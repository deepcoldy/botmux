import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePluginMarket, type PluginMarketEntry } from '../src/dashboard/plugin-market.js';
import {
  localizePluginCategory,
  resolveInstalledPluginText,
  resolveMarketEntryText,
} from '../src/dashboard/web/plugin-i18n.js';
import {
  createPluginDashboardApi,
  installedPluginSourceLabel,
  PluginManagementPage,
} from '../src/dashboard/web/plugin-page.js';
import { ui } from '../src/dashboard/web/ui.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

const officialDingtalkEntry: PluginMarketEntry = {
  id: 'dingtalk',
  package: '@botmux-ai/plugin-dingtalk',
  displayName: 'DingTalk',
  description: 'DingTalk IM channel with per-connection gateways, isolated native cores and host-admin connection management',
  repo: 'https://github.com/botmux-ai/botmux-plugin-dingtalk',
  docs: 'https://github.com/botmux-ai/botmux-plugin-dingtalk#readme',
  categories: ['integration', 'messaging'],
  compatibility: { botmux: '>=3.77.0' },
  official: true,
  distribution: {
    type: 'github-release',
    repo: 'botmux-ai/botmux-plugin-dingtalk',
  },
};

const officialAgentChromeEntry: PluginMarketEntry = {
  id: 'agent-chrome',
  package: '@botmux-ai/plugin-agent-chrome',
  displayName: 'Agent Chrome',
  description: 'Shared Chrome automation with session-isolated MCP tools, noVNC views, and a managed Botmux service.',
  repo: 'https://github.com/botmux-ai/botmux-plugin-agent-chrome',
  docs: 'https://github.com/botmux-ai/botmux-plugin-agent-chrome#readme',
  categories: ['browser', 'mcp'],
  compatibility: { botmux: '>=0.0.0' },
  official: true,
};

const communityWithI18nEntry: PluginMarketEntry = {
  id: 'custom-notes',
  package: 'botmux-plugin-custom-notes',
  displayName: 'Custom Notes',
  description: 'Community note taking plugin',
  repo: 'https://github.com/example/botmux-plugin-custom-notes',
  categories: ['docs', 'custom-tag'],
  compatibility: { botmux: '>=3.70.0' },
  i18n: {
    'zh-CN': {
      displayName: '自定义笔记',
      description: '支持双语目录字段的社区笔记插件',
    },
  },
};

beforeEach(() => {
  const storage = new Map<string, string>();
  const loc = {
    hash: '#/plugins?view=market',
    href: 'http://127.0.0.1:9876/#/plugins?view=market',
    origin: 'http://127.0.0.1:9876',
  };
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
    querySelector: () => null,
  });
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

describe('plugin market schema i18n validation', () => {
  it('accepts optional catalog i18n blocks and rejects malformed locale payloads', () => {
    const normalized = normalizePluginMarket({
      schemaVersion: 1,
      plugins: [communityWithI18nEntry],
    });
    expect(normalized[0]?.i18n?.['zh-CN']).toEqual({
      displayName: '自定义笔记',
      description: '支持双语目录字段的社区笔记插件',
    });

    expect(() => normalizePluginMarket({
      schemaVersion: 1,
      plugins: [{ ...officialDingtalkEntry, i18n: { '../bad': { displayName: 'x' } } }],
    })).toThrow();

    expect(() => normalizePluginMarket({
      schemaVersion: 1,
      plugins: [{ ...officialDingtalkEntry, i18n: { zh: { displayName: '钉钉', extra: 'nope' } } }],
    })).toThrow();

    const tooManyLocales: Record<string, { displayName: string }> = {};
    for (let i = 0; i < 17; i++) {
      const code = `${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`;
      tooManyLocales[code] = { displayName: `Locale ${i}` };
    }
    expect(() => normalizePluginMarket({
      schemaVersion: 1,
      plugins: [{ ...officialDingtalkEntry, i18n: tooManyLocales }],
    })).toThrow();
  });
});

describe('official plugin and category localization helpers', () => {
  it('localizes official plugin catalog metadata into zh while keeping en verbatim and preferring catalog i18n', () => {
    expect(resolveMarketEntryText(officialDingtalkEntry, 'zh')).toEqual({
      displayName: '钉钉',
      description: '钉钉 IM 通道插件，支持按连接独立网关、隔离原生内核与宿主机管理员连接管理。',
    });
    expect(resolveMarketEntryText(officialDingtalkEntry, 'en')).toEqual({
      displayName: 'DingTalk',
      description: officialDingtalkEntry.description,
    });

    const overridden: PluginMarketEntry = {
      ...officialDingtalkEntry,
      i18n: {
        zh: { displayName: '钉钉官方版', description: '来自目录的中文描述' },
      },
    };
    expect(resolveMarketEntryText(overridden, 'zh')).toEqual({
      displayName: '钉钉官方版',
      description: '来自目录的中文描述',
    });

    expect(resolveMarketEntryText(communityWithI18nEntry, 'zh')).toEqual({
      displayName: '自定义笔记',
      description: '支持双语目录字段的社区笔记插件',
    });
    expect(resolveMarketEntryText(communityWithI18nEntry, 'en')).toEqual({
      displayName: 'Custom Notes',
      description: 'Community note taking plugin',
    });
  });

  it('localizes installed official plugins only when the catalog identity matches', () => {
    const installedDingtalk = {
      id: 'dingtalk',
      packageName: '@botmux-ai/plugin-dingtalk',
      displayName: 'DingTalk',
      description: 'DingTalk IM channel',
    };
    expect(resolveInstalledPluginText(installedDingtalk, officialDingtalkEntry, 'zh').displayName).toBe('钉钉');
    expect(resolveInstalledPluginText(installedDingtalk, officialDingtalkEntry, 'en').displayName).toBe('DingTalk');

    const spoofed = {
      id: 'dingtalk',
      packageName: '@other/not-official',
      displayName: 'DingTalk',
      description: 'Custom fork',
    };
    expect(resolveInstalledPluginText(spoofed, officialDingtalkEntry, 'zh')).toEqual({
      displayName: 'DingTalk',
      description: 'Custom fork',
    });
  });

  it('localizes known category slugs and preserves unknown slugs', () => {
    expect(localizePluginCategory('browser', key => zh[key] ?? key)).toBe('浏览器');
    expect(localizePluginCategory('browser', key => en[key] ?? key)).toBe('Browser');
    expect(localizePluginCategory('custom-tag', key => zh[key] ?? key)).toBe('custom-tag');
  });

  it('does not resolve prototype keys from remote catalog ids or categories', () => {
    for (const badId of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const entry: PluginMarketEntry = {
        ...officialDingtalkEntry,
        id: badId,
        package: '@botmux-ai/plugin-proto',
      };
      expect(() => resolveMarketEntryText(entry, 'zh')).not.toThrow();
      expect(resolveMarketEntryText(entry, 'zh').displayName).toBe(entry.displayName);
    }
    for (const badCategory of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(localizePluginCategory(badCategory, key => zh[key] ?? key)).toBe(badCategory);
    }
  });

  it('keeps 1:1 plugins.* dictionary parity between zh and en', () => {
    const zhPluginKeys = Object.keys(zh).filter(key => key.startsWith('plugins.')).sort();
    const enPluginKeys = Object.keys(en).filter(key => key.startsWith('plugins.')).sort();
    expect(zhPluginKeys.length).toBeGreaterThan(80);
    expect(enPluginKeys).toEqual(zhPluginKeys);
  });
});

describe('PluginManagementPage zh/en switching and pluginDashboardApi locale hooks', () => {
  it('switches page chrome, official plugin descriptions, categories, dialogs and source labels between zh and en', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === '/api/plugins') {
        return new Response(JSON.stringify({
          plugins: [],
          globalPlugins: [],
          bots: [],
          gatewayAdapters: [],
        }));
      }
      if (url === '/api/plugins/market') {
        return new Response(JSON.stringify({
          items: [officialDingtalkEntry, officialAgentChromeEntry, communityWithI18nEntry],
          stale: false,
          available: true,
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementPage));
    });
    await flush();

    // Chinese locale: header, tabs, official plugin metadata and categories are all localized.
    const zhRootText = textOf(renderer!.root);
    expect(zhRootText).toContain('插件');
    expect(zhRootText).toContain('0 个已安装 · 0 个全局启用');
    expect(zhRootText).toContain('插件市场');
    expect(zhRootText).toContain('钉钉');
    expect(zhRootText).toContain('钉钉 IM 通道插件');
    expect(zhRootText).toContain('浏览器');
    expect(zhRootText).toContain('消息通道');
    expect(zhRootText).toContain('自定义笔记');
    expect(installedPluginSourceLabel({ source: { type: 'local', spec: '/tmp/demo' } })).toBe('本地安装');
    expect(installedPluginSourceLabel({ source: { type: 'npm', spec: 'demo@1.0.0' } })).toBe('npm 安装');

    // Search supports localized Chinese name and category tags.
    const searchInput = renderer!.root.find(node => node.type === 'input' && node.props.type === 'search');
    await act(async () => {
      searchInput.props.onChange({ currentTarget: { value: '浏览器' } });
    });
    expect(renderer!.root.findAll(node => node.props['data-market-plugin']).map(n => n.props['data-market-plugin']))
      .toEqual(['agent-chrome']);
    await act(async () => {
      searchInput.props.onChange({ currentTarget: { value: '' } });
    });

    // Switch live to English locale.
    await act(async () => {
      ui.setLocale('en');
    });
    const enRootText = textOf(renderer!.root);
    expect(enRootText).toContain('Plugins');
    expect(enRootText).toContain('0 installed · 0 enabled globally');
    expect(enRootText).toContain('Plugin Market');
    expect(enRootText).toContain('Official');
    expect(enRootText).toContain('DingTalk');
    expect(enRootText).toContain('DingTalk IM channel with per-connection gateways');
    expect(enRootText).toContain('Browser');
    expect(enRootText).toContain('Messaging');
    expect(enRootText).toContain('Custom Notes');
    expect(installedPluginSourceLabel({ source: { type: 'local', spec: '/tmp/demo' } })).toBe('Local install');
    expect(installedPluginSourceLabel({ source: { type: 'npm', spec: 'demo@1.0.0' } })).toBe('npm install');

    // Open official plugin detail modal in English.
    const detailBtn = renderer!.root.find(node => node.type === 'button' && node.props['data-market-detail'] === 'dingtalk');
    await act(async () => { detailBtn.props.onClick(); });
    const dialog = renderer!.root.find(node => node.type === 'dialog' && node.props['aria-label'] === 'DingTalk');
    const dialogText = textOf(dialog);
    expect(dialogText).toContain('Botmux Official Plugin');
    expect(dialogText).toContain('Compatibility');
    expect(dialogText).toContain('Distribution');
    expect(dialogText).toContain('Publisher');
    expect(dialogText).toContain('Docs');
    expect(dialogText).toContain('Source code');
    expect(dialogText).toContain('Install plugin');
  });

  it('localizes the installed plugin card through its market entry in both locales', async () => {
    const installedDingtalk = {
      id: 'dingtalk',
      packageName: '@botmux-ai/plugin-dingtalk',
      version: '0.1.3',
      displayName: 'DingTalk',
      source: { type: 'npm', spec: '@botmux-ai/plugin-dingtalk@0.1.3' },
      stateHash: 'c'.repeat(64),
      enabledGlobal: true,
      enabledByBot: {},
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === '/api/plugins') {
        return new Response(JSON.stringify({
          plugins: [installedDingtalk],
          globalPlugins: [],
          bots: [],
          gatewayAdapters: [],
        }));
      }
      if (url === '/api/plugins/market') {
        return new Response(JSON.stringify({ items: [officialDingtalkEntry], stale: false, available: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PluginManagementPage));
    });
    await flush();

    // The hash defaults to the market tab; switch to installed.
    const installedTab = renderer!.root.find(node => node.type === 'button' && node.props['data-plugin-view'] === 'installed');
    await act(async () => { installedTab.props.onClick(); });
    await flush();

    const zhCardText = textOf(renderer!.root);
    expect(zhCardText).toContain('钉钉');
    expect(zhCardText).toContain('钉钉 IM 通道插件，支持按连接独立网关');

    await act(async () => { ui.setLocale('en'); });
    const enCardText = textOf(renderer!.root);
    expect(enCardText).toContain('DingTalk');
    expect(enCardText).toContain('DingTalk IM channel with per-connection gateways, isolated native cores');
  });

  it('exposes live locale and onLocaleChange subscription on createPluginDashboardApi', () => {
    const api = createPluginDashboardApi('dingtalk');
    expect(api.locale).toBe('zh');
    expect(api.getLocale()).toBe('zh');

    const seen: string[] = [];
    const unsubscribe = api.onLocaleChange(next => seen.push(next));
    ui.setLocale('en');
    expect(api.locale).toBe('en');
    expect(api.getLocale()).toBe('en');
    expect(seen).toEqual(['en']);

    unsubscribe();
    ui.setLocale('zh');
    expect(api.locale).toBe('zh');
    expect(seen).toEqual(['en']);
  });
});
