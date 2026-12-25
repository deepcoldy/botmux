import type { PluginMarketEntry, PluginMarketLocalizedText } from '../plugin-market.js';
import { normalizeDashboardLocale, type DashboardLocale } from './i18n.js';

type OfficialPluginCopy = Record<DashboardLocale, { displayName: string; description: string }>;

const CJK_RE = /[\u3400-\u9fff]/;

// Map instead of a plain object: catalog ids/categories are remote data and a
// prototype key such as "constructor" must resolve to nothing, not Object.
const OFFICIAL_PLUGIN_COPY: ReadonlyMap<string, OfficialPluginCopy> = new Map([
  ['agent-chrome', {
    zh: {
      displayName: 'Agent Chrome',
      description: '共享 Chrome 自动化插件，提供按会话隔离的 MCP 工具、noVNC 视图和托管后台服务。',
    },
    en: {
      displayName: 'Agent Chrome',
      description: 'Shared Chrome automation with session-isolated MCP tools, noVNC views, and a managed Botmux service.',
    },
  }],
  ['dingtalk', {
    zh: {
      displayName: '钉钉',
      description: '钉钉 IM 通道插件，支持按连接独立网关、隔离原生内核与宿主机管理员连接管理。',
    },
    en: {
      displayName: 'DingTalk',
      description: 'DingTalk IM channel with per-connection gateways, isolated native cores and host-admin connection management',
    },
  }],
  ['github', {
    zh: {
      displayName: 'GitHub',
      description: '通过 ETag 轮询与可选本机 Webhook 监听 GitHub Pull Request，自动创建防崩溃的 Botmux 代码评审群。',
    },
    en: {
      displayName: 'GitHub',
      description: 'Monitor GitHub pull requests via ETag polling and optional loopback webhooks, and automatically create crash-safe Botmux review groups.',
    },
  }],
  ['open-lark', {
    zh: {
      displayName: 'Open Lark',
      description: '官方轻量级 IM 用户桥接与 MCP 客户端插件，将 Botmux 连接到自托管的 Open Lark /agent/v1 服务。',
    },
    en: {
      displayName: 'Open Lark',
      description: 'Official lightweight IM User Bridge and MCP client plugin connecting Botmux to your self-hosted Open Lark /agent/v1 service.',
    },
  }],
]);

const KNOWN_CATEGORY_KEYS: ReadonlyMap<string, string> = new Map([
  ['automation', 'plugins.category.automation'],
  ['browser', 'plugins.category.browser'],
  ['code-review', 'plugins.category.codeReview'],
  ['docs', 'plugins.category.docs'],
  ['feishu', 'plugins.category.feishu'],
  ['github', 'plugins.category.github'],
  ['im-bridge', 'plugins.category.imBridge'],
  ['integration', 'plugins.category.integration'],
  ['lark', 'plugins.category.lark'],
  ['mcp', 'plugins.category.mcp'],
  ['messaging', 'plugins.category.messaging'],
  ['monitoring', 'plugins.category.monitoring'],
  ['operations', 'plugins.category.operations'],
  ['tools', 'plugins.category.tools'],
  ['vcs', 'plugins.category.vcs'],
]);

function findCatalogLocaleEntry(
  i18n: PluginMarketEntry['i18n'],
  locale: DashboardLocale,
): PluginMarketLocalizedText | undefined {
  if (!i18n) return undefined;
  if (i18n[locale]) return i18n[locale];
  for (const [key, value] of Object.entries(i18n)) {
    if (normalizeDashboardLocale(key) === locale) return value;
  }
  return undefined;
}

function resolveOfficialFallback(
  entry: Pick<PluginMarketEntry, 'id' | 'package' | 'official'>,
): OfficialPluginCopy | undefined {
  if (entry.official !== true && !entry.package.startsWith('@botmux-ai/')) return undefined;
  return OFFICIAL_PLUGIN_COPY.get(entry.id);
}

export function resolveMarketEntryText(
  entry: Pick<PluginMarketEntry, 'id' | 'package' | 'official' | 'displayName' | 'description' | 'i18n'>,
  locale: DashboardLocale,
): { displayName: string; description: string } {
  const catalogLocalized = findCatalogLocaleEntry(entry.i18n, locale);
  const officialFallback = resolveOfficialFallback(entry);

  let displayName = catalogLocalized?.displayName ?? entry.displayName;
  let description = catalogLocalized?.description ?? entry.description;

  if (!catalogLocalized?.displayName && officialFallback) {
    if (locale === 'zh' && !CJK_RE.test(entry.displayName)) {
      displayName = officialFallback.zh.displayName;
    } else if (locale === 'en' && CJK_RE.test(entry.displayName)) {
      displayName = officialFallback.en.displayName;
    }
  }

  if (!catalogLocalized?.description && officialFallback) {
    if (locale === 'zh' && !CJK_RE.test(entry.description)) {
      description = officialFallback.zh.description;
    } else if (locale === 'en' && CJK_RE.test(entry.description)) {
      description = officialFallback.en.description;
    }
  }

  return { displayName, description };
}

export function resolveInstalledPluginText(
  plugin: { id: string; packageName: string; displayName?: string; description?: string },
  marketEntry: Pick<PluginMarketEntry, 'id' | 'package' | 'official' | 'displayName' | 'description' | 'i18n'> | undefined,
  locale: DashboardLocale,
): { displayName: string; description?: string } {
  const matchedOfficialMarket = marketEntry
    && marketEntry.id === plugin.id
    && marketEntry.package === plugin.packageName
    && (marketEntry.official === true || marketEntry.package.startsWith('@botmux-ai/'))
    ? marketEntry
    : undefined;

  if (matchedOfficialMarket) {
    const localized = resolveMarketEntryText(matchedOfficialMarket, locale);
    const rawName = plugin.displayName || plugin.id;
    const rawDesc = plugin.description;
    const displayName = !plugin.displayName
      || (locale === 'zh' && !CJK_RE.test(rawName))
      || (locale === 'en' && CJK_RE.test(rawName))
      ? localized.displayName
      : rawName;
    const description = !rawDesc
      || (locale === 'zh' && !CJK_RE.test(rawDesc))
      || (locale === 'en' && CJK_RE.test(rawDesc))
      ? localized.description
      : rawDesc;
    return { displayName, description };
  }

  const catalogLocalized = marketEntry?.id === plugin.id && marketEntry.package === plugin.packageName
    ? resolveMarketEntryText(marketEntry, locale)
    : undefined;
  return {
    displayName: plugin.displayName || catalogLocalized?.displayName || plugin.id,
    description: plugin.description || catalogLocalized?.description,
  };
}

export function localizePluginCategory(
  category: string,
  translate: (key: string) => string,
): string {
  const key = KNOWN_CATEGORY_KEYS.get(category);
  if (!key) return category;
  const translated = translate(key);
  return translated === key ? category : translated;
}
