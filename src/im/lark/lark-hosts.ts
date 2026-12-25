import {
  normalizeOpenApiBaseUrl,
  resolveOpenApiBaseUrl,
} from './open-api-base-url.js';

/**
 * 飞书中国版 (Feishu) ↔ 国际版 (Lark) 的 host 单一事实源。
 *
 * brand 是**应用/租户的固有属性**，不是可在运行时切换的偏好：feishu app
 * (open.feishu.cn) 和 lark app (open.larksuite.com) 是两个平台上的两个独立
 * 应用，AppID / 扫码各自独立。所以 botmux 把 brand 做成**每个 bot 一个字段**
 * (BotConfig.brand，持久化进 bots.json)，缺省 / 旧配置 → 'feishu'，向后兼容。
 * 一个部署因此可以同时挂飞书 bot + Lark bot。
 *
 * 所有需要区分品牌的 host 都从这里派生，杜绝散落各处的
 * `brand === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn'` 三元表达式。
 */

export type Brand = 'feishu' | 'lark';

export interface LarkHosts {
  /** OpenAPI 基址，也用于 WSClient 的 `/callback/ws/endpoint` 握手。 */
  openApi: string;
  /** 开放平台网页控制台。永远使用官方域名，不随 OpenAPI 网关覆盖。 */
  console: string;
  /** OAuth authorize host (`accounts.*`)——`/login` 用户授权码流程用。 */
  accounts: string;
  /** 客户端 AppLink host（不含 scheme）——拼"打开群聊"等深链用。 */
  applink: string;
}

const FEISHU: LarkHosts = {
  openApi: 'https://open.feishu.cn',
  console: 'https://open.feishu.cn',
  accounts: 'https://accounts.feishu.cn',
  applink: 'applink.feishu.cn',
};

const LARK: LarkHosts = {
  openApi: 'https://open.larksuite.com',
  console: 'https://open.larksuite.com',
  accounts: 'https://accounts.larksuite.com',
  applink: 'applink.larksuite.com',
};

/**
 * 把任意配置值收敛成合法 {@link Brand}。只有精确等于 `'lark'` 才判国际版，
 * 其余（undefined / '' / 旧配置 / 非字符串 / 大小写不符）一律 → `'feishu'`，
 * 保证旧 bots.json 行为不变。
 */
export function normalizeBrand(v: unknown): Brand {
  return v === 'lark' ? 'lark' : 'feishu';
}

const warnedInvalidOpenApiValues = new Set<string>();

function forgivingOpenApiOverride(raw: unknown, source: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  try { return normalizeOpenApiBaseUrl(raw); }
  catch {
    // Do not print the value: rejected input may contain embedded credentials.
    const key = `${source}:${typeof raw}:${String(raw)}`;
    if (!warnedInvalidOpenApiValues.has(key)) {
      warnedInvalidOpenApiValues.add(key);
      console.warn(`[lark] 忽略非法的 ${source}；继续使用下一优先级或官方默认基址`);
    }
    return undefined;
  }
}

/** Test cleanup for warning de-duplication; no configuration state is changed. */
export function __testOnly_resetOpenApiBaseUrlWarnings(): void {
  warnedInvalidOpenApiValues.clear();
}

/**
 * Pure host projection, safe for browser bundles. `openApiBaseUrl` is an
 * explicit per-call override; Node-only env/config/platform layering lives in
 * lark-runtime-hosts.ts. Console / accounts / applink always stay official.
 */
export function larkHosts(brand: Brand = 'feishu', openApiBaseUrl?: string): LarkHosts {
  const base = brand === 'lark' ? LARK : FEISHU;
  const bot = forgivingOpenApiOverride(openApiBaseUrl, `${brand} Bot openApiBaseUrl`);
  return { ...base, openApi: resolveOpenApiBaseUrl(brand, { bot }) };
}

/**
 * 传给 `new Lark.Client({ domain })` / `new Lark.WSClient({ domain })` 的 domain。
 *
 * SDK 的 `formatDomain` 对已知枚举返回固定 URL，对未知字符串走
 * `default: return domain`——所以直接给 openApi URL 字符串与给
 * `Domain.Lark` 枚举完全等价，且本模块无需依赖 SDK（也让单测无需 mock SDK）。
 */
export function sdkDomain(brand: Brand = 'feishu', openApiBaseUrl?: string): string {
  return larkHosts(brand, openApiBaseUrl).openApi;
}

/** 构造"在客户端打开群聊"的 AppLink，按 brand 选 applink host。 */
export function chatAppLink(chatId: string, brand: Brand = 'feishu'): string {
  return `https://${larkHosts(brand).applink}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

/**
 * 构造「在飞书/Lark 客户端内，以 appCenter 标签页形态打开一个网页」的 AppLink。
 *
 * 为什么是 appCenter 而不是 sidebar-semi（见 card-builder.ts:sidebarUrl）：
 * sidebar 是一次性侧边浮层，关掉就没了；appCenter 打开的是客户端左侧的应用标签
 * 页，用户可以右键固定，等于给工作台一个常驻入口——这正是「零门槛拿到入口」要
 * 的形态。
 *
 * `targetUrl` 必须整体 encodeURIComponent：工作台目标 URL 自带 `?t=<token>`
 * 查询串和 `#/agent-workbench` fragment，不转义会被客户端当成 AppLink 自己的
 * 参数、并在 `#` 处截断。
 */
export function appCenterAppLink(targetUrl: string, brand: Brand = 'feishu'): string {
  const host = larkHosts(brand).applink;
  return `https://${host}/client/web_url/open?mode=appCenter&url=${encodeURIComponent(targetUrl)}`;
}

/** Build an AppLink for a topic inside a topic group. `threadId` is the
 *  `omt_...` topic id, not the `om_...` root-message id used for routing.
 *  The default opens the root; latest requires an exact native message position. */
export function threadAppLink(chatId: string, threadId: string, brand: Brand = 'feishu', mode: 'top' | 'latest' = 'top', latestPosition?: number): string {
  const host = larkHosts(brand).applink;
  const chat = encodeURIComponent(chatId);
  const thread = encodeURIComponent(threadId);
  const position = mode === 'latest' && typeof latestPosition === 'number' && Number.isSafeInteger(latestPosition) && latestPosition >= 0 ? latestPosition : -1;
  return `https://${host}/client/thread/open?open_chat_id=${chat}&open_thread_id=${thread}&openchatid=${chat}&openthreadid=${thread}&thread_position=${position}`;
}

export const SIDEBAR_LINK_DOMAINS_MAX = 50;

const APPLINK_HOSTS: ReadonlySet<string> = new Set([FEISHU.applink, LARK.applink]);
const SIDEBAR_LINK_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isAppLinkHost(host: string): boolean {
  return APPLINK_HOSTS.has(host) || host.startsWith('applink.');
}

/** Build a brand-aware `mode=sidebar-semi` AppLink; encodes `*` so Markdown destinations stay link-safe. */
export function sidebarWebUrlAppLink(targetUrl: string, brand: Brand = 'feishu'): string {
  const qs = new URLSearchParams({
    mode: 'sidebar-semi',
    min_width: '350',
    width: '900',
    max_width: '1400',
    reload: 'false',
    url: targetUrl,
  }).toString().replace(/\*/g, '%2A');
  return `https://${larkHosts(brand).applink}/client/web_url/open?${qs}`;
}

/** Extract the original HTTP(S) URL from a `mode=sidebar-semi` AppLink, or undefined for all other URLs. */
export function unwrapSidebarWebUrlAppLink(rawUrl: string): string | undefined {
  if (!/applink\.(?:feishu\.cn|larksuite\.com)/i.test(rawUrl)) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || !APPLINK_HOSTS.has(parsed.hostname.toLowerCase())
      || parsed.pathname !== '/client/web_url/open'
      || parsed.searchParams.get('mode') !== 'sidebar-semi'
      || parsed.searchParams.getAll('url').length !== 1
    ) {
      return undefined;
    }
    const target = parsed.searchParams.get('url')?.trim();
    if (!target || /[\s\u0000-\u001f\u007f]/.test(target)) return undefined;
    const inner = new URL(target);
    if ((inner.protocol !== 'http:' && inner.protocol !== 'https:') || !inner.hostname || inner.username || inner.password) {
      return undefined;
    }
    return target;
  } catch {
    return undefined;
  }
}

/** Normalize one sidebar-link rule (exact host `code.example.com` or suffix `.internal.example` / `*.internal.example`). */
export function normalizeSidebarLinkDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /[\s\u0000-\u001f\u007f/:?#@]/.test(trimmed)) return null;
  const normalized = trimmed.startsWith('*.') ? trimmed.slice(1) : trimmed;
  const suffix = normalized.startsWith('.');
  const host = suffix ? normalized.slice(1) : normalized;
  if (!host || host.length > 253 || !SIDEBAR_LINK_HOST_RE.test(host)) return null;
  if (isAppLinkHost(host) || (suffix && (FEISHU.applink.endsWith(normalized) || LARK.applink.endsWith(normalized)))) {
    return null;
  }
  return suffix ? `.${host}` : host;
}

/** Strict list validator for write APIs: returns null on non-array, >50 entries, or any invalid entry. */
export function parseSidebarLinkDomains(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > SIDEBAR_LINK_DOMAINS_MAX) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const rule = normalizeSidebarLinkDomain(entry);
    if (!rule) return null;
    if (!seen.has(rule)) {
      seen.add(rule);
      out.push(rule);
    }
  }
  return out;
}

/** Forgiving list reader for config projection: drops invalid entries, deduplicates, caps at 50. */
export function normalizeSidebarLinkDomains(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const rule = normalizeSidebarLinkDomain(entry);
    if (!rule || seen.has(rule)) continue;
    seen.add(rule);
    out.push(rule);
    if (out.length >= SIDEBAR_LINK_DOMAINS_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Whether `hostname` matches any rule in `domains` (never matches `applink.*` hosts). */
export function matchesSidebarLinkDomain(hostname: string, domains: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || !domains.length || isAppLinkHost(host)) return false;
  for (const entry of domains) {
    const rule = normalizeSidebarLinkDomain(entry);
    if (!rule) continue;
    if (rule.startsWith('.')) {
      if (host === rule.slice(1) || host.endsWith(rule)) return true;
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

