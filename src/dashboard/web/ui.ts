import {
  fetchGroupsNamesSnapshot,
} from './groups-api.js';
import {
  buildGroupLabelMap,
  type GroupDisambiguationInput,
  type GroupLabelParts,
} from './group-disambiguation.js';

import {
  DASHBOARD_LOCALE_STORAGE_KEY,
  createDashboardTranslator,
  readStoredDashboardLocale,
  type DashboardLocale,
} from './i18n.js';
import {
  THEME_STORAGE_KEY,
  SKIN_STORAGE_KEY,
  readStoredThemeMode,
  readStoredSkin,
  resolveThemeMode,
  type ResolvedTheme,
  type ThemeMode,
  type SkinId,
} from './preferences.js';
import { applyCyberFx } from './cyber-fx.js';
import {
  NO_WORKBENCH_CAPABILITIES,
  type WorkbenchCapabilities,
} from './agent-workbench-capabilities.js';
import { larkHosts, normalizeBrand } from '../../im/lark/lark-hosts.js';
import { deriveSessionTaskStatus, type NeedsYouReason } from '../../core/session-task-status.js';
import { originalSessionDisplayTitle, resolveSessionDisplayTitle, type SessionDisplayFields } from '../../core/session-display-title.js';
import { store } from './store.js';

type UiListener = () => void;

class DashboardUiState {
  locale: DashboardLocale = 'zh';
  themeMode: ThemeMode = 'system';
  resolvedTheme: ResolvedTheme = 'light';
  skin: SkinId = 'default';
  // Dashboard cookie-auth state, mirrored from /api/settings by app.tsx's
  // loadAuthState(). Gates write-only affordances rendered per-row (e.g. the
  // writable-terminal "🔑" segment in the sessions board) — read-only visitors
  // must not see a control whose endpoint they'd 401 on. Defaults true so a
  // transient probe failure never hides it from a real token holder.
  authed = true;
  // A legacy owner, H5 session, or platform-dashboard identity may operate the
  // narrow Workbench capability set. Keep this separate from `authed`: the
  // latter alone controls host-management affordances across the rest of the
  // Dashboard.
  workbenchAuthed = true;
  // P1-4：服务端投影的最小操作能力集（GET /api/workbench/capabilities，由
  // app.tsx 的 loadAuthState 严格解析后写入）。与 workbenchAuthed 相反，它默认
  // fail-closed 全 false：workbenchAuthed 只证明可进工作台，三类操作入口（定位/
  // 终端接管/Preview 交互）各自只看对应布尔，绝不回落 true。
  workbenchCapabilities: WorkbenchCapabilities = NO_WORKBENCH_CAPABILITIES;
  // Effective dashboard sharing policy. When enabled, tokenless visitors may
  // read allow-listed dashboard data; it does not downgrade authenticated users.
  publicReadOnly = false;
  // 「终端」页（宿主 shell）只对本机 legacy 管理身份开放——比 `authed` 窄：带平台角色头
  // 的协管者 authed 但不能拿宿主 shell（平台机器 Dashboard `m-` 反代不带角色头，那里进来
  // 的机器主人和协管者就是 legacy 身份）。服务端 /api/settings 的 `hostTerminal` 写入，默认关。
  hostTerminal = false;
  // Configured bot count mirrored from authenticated GET /api/settings:
  // 0 = confirmed empty (show 0-bot onboarding banner); null = unknown or corrupt bots.json.
  configuredBotCount: number | null = null;
  private listeners = new Set<UiListener>();
  private translate = createDashboardTranslator(this.locale);
  private mediaQuery: MediaQueryList | null = null;

  init(): void {
    const w = typeof window !== 'undefined' ? window : undefined;
    this.locale = readStoredDashboardLocale(w?.localStorage, navigatorLanguages());
    this.translate = createDashboardTranslator(this.locale);
    this.themeMode = readStoredThemeMode(w?.localStorage);
    this.skin = readStoredSkin(w?.localStorage);
    this.mediaQuery = w?.matchMedia?.('(prefers-color-scheme: dark)') ?? null;
    this.mediaQuery?.addEventListener('change', () => {
      this.applyTheme();
      this.emit();
    });
    this.applyTheme();
    this.applySkin();
    this.applyLocale();
  }

  t(key: string, params?: Record<string, string | number>): string {
    return this.translate(key, params);
  }

  setLocale(locale: DashboardLocale): void {
    if (this.locale === locale) return;
    this.locale = locale;
    this.translate = createDashboardTranslator(locale);
    window.localStorage.setItem(DASHBOARD_LOCALE_STORAGE_KEY, locale);
    this.applyLocale();
    this.emit();
  }

  // The topbar exposes a single "Theme" dropdown whose value is either a base
  // colour mode (system/light/dark → the `default` skin) or a named skin id.
  get theme(): string {
    return this.skin === 'default' ? this.themeMode : this.skin;
  }

  setTheme(value: string): void {
    const isMode = value === 'system' || value === 'light' || value === 'dark';
    const nextSkin: SkinId = isMode ? 'default' : (value as SkinId);
    const skinChanged = nextSkin !== this.skin;
    if (isMode && this.themeMode !== value) {
      this.themeMode = value as ThemeMode;
      window.localStorage.setItem(THEME_STORAGE_KEY, this.themeMode);
    }
    if (skinChanged) {
      this.skin = nextSkin;
      window.localStorage.setItem(SKIN_STORAGE_KEY, this.skin);
    }
    this.applyTheme();
    this.applySkin(skinChanged);
    this.emit();
  }

  private configuredBotCountSeq = 0;
  private configuredBotCountInFlight: Promise<void> | null = null;
  private configuredBotCountDirty = false;
  private configuredBotCountPendingFetcher: typeof fetch | null = null;

  setConfiguredBotCount(count: number | null): void {
    if (this.configuredBotCount === count) return;
    this.configuredBotCount = count;
    this.emit();
  }

  refreshConfiguredBotCount(fetcher: typeof fetch = fetch): Promise<void> {
    if (!this.authed) return Promise.resolve();
    if (this.configuredBotCountInFlight) {
      // A newer mutation event arrived while a stale GET /api/settings is still
      // in flight: invalidate the stale response and queue a follow-up fetch so
      // a late 0 response cannot overwrite a just-completed 0->1 onboarding.
      this.configuredBotCountSeq += 1;
      this.configuredBotCountDirty = true;
      this.configuredBotCountPendingFetcher = fetcher;
      return this.configuredBotCountInFlight.then(() => {
        if (this.configuredBotCountInFlight) return this.configuredBotCountInFlight;
        if (this.configuredBotCountDirty && this.authed) {
          const nextFetcher = this.configuredBotCountPendingFetcher ?? fetcher;
          this.configuredBotCountDirty = false;
          this.configuredBotCountPendingFetcher = null;
          return this.refreshConfiguredBotCount(nextFetcher);
        }
        return undefined;
      });
    }
    const seq = ++this.configuredBotCountSeq;
    const req = Promise.resolve()
      .then(() => fetcher('/api/settings', { cache: 'no-store' }))
      .then(r => (r.ok ? r.json() : null))
      .then(body => {
        if (!body || seq !== this.configuredBotCountSeq) return;
        this.setConfiguredBotCount(body.authed && typeof body.configuredBotCount === 'number' ? body.configuredBotCount : null);
      })
      .catch(() => { /* keep previous count on transient fetch error */ })
      .finally(() => {
        if (this.configuredBotCountInFlight === req) {
          this.configuredBotCountInFlight = null;
          if (this.configuredBotCountDirty && this.authed) {
            const nextFetcher = this.configuredBotCountPendingFetcher ?? fetcher;
            this.configuredBotCountDirty = false;
            this.configuredBotCountPendingFetcher = null;
            void this.refreshConfiguredBotCount(nextFetcher);
          }
        }
      });
    this.configuredBotCountInFlight = req;
    return req;
  }

  on(fn: UiListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private applyTheme(): void {
    this.resolvedTheme = resolveThemeMode(this.themeMode, !!this.mediaQuery?.matches);
    // A named skin ships its own light/dark palette, so drive data-theme from the
    // skin's intrinsic mode — that way the base theme's light/dark component rules
    // (incl. PR #123's dark-only overrides) match the skin instead of fighting it.
    // The default skin follows the user's system/light/dark choice.
    const themeAttr = this.skin === 'default' ? this.resolvedTheme : SKIN_THEME[this.skin];
    document.documentElement.dataset.theme = themeAttr;
    document.documentElement.dataset.themeMode = this.themeMode;
  }

  // `animate` plays the boot loader — true when the user actively switches in,
  // false on initial load so a refresh doesn't replay the 3s decrypt overlay.
  private applySkin(animate = false): void {
    document.documentElement.dataset.skin = this.skin;
    applyCyberFx(this.skin === 'cyber', animate);
  }

  private applyLocale(): void {
    document.documentElement.lang = this.locale === 'zh' ? 'zh-CN' : 'en';
  }
}

// Each named skin's intrinsic light/dark mode (drives the data-theme attribute).
const SKIN_THEME: Record<SkinId, ResolvedTheme> = {
  default: 'light',
  cyber: 'dark',
  fallout: 'dark',
};

function navigatorLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  return navigator.languages?.length ? navigator.languages : [navigator.language].filter(Boolean);
}

export const ui = new DashboardUiState();

export function t(key: string, params?: Record<string, string | number>): string {
  return ui.t(key, params);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]!));
}

/** Look up a closed label map only for its own keys. A JSON-parsed string
 *  such as "constructor" or "__proto__" must not reach Object.prototype. */
export function ownLabel<K extends string>(map: Record<K, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key as K] : undefined;
}

export function relTime(ms: number): string {
  if (!ms) return '-';
  const diff = Date.now() - ms;
  if (diff < 60_000) return t('common.now');
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + 'm';
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + 'h';
  return Math.floor(diff / 86_400_000) + 'd';
}

// ── 数字员工视觉：每个 bot 一颗专属色相的"数字生命球" ─────────────────────
// 按名字 hash 从固定色板取渐变对，同名永远同色，跨页面一致。
const ORB_PALETTE: Array<{ c1: string; c2: string }> = [
  { c1: '#5be3ff', c2: '#4f8bff' },
  { c1: '#b89bff', c2: '#6b4df0' },
  { c1: '#7ce0c3', c2: '#2e9e8f' },
  { c1: '#8fb4ff', c2: '#3b62d8' },
  { c1: '#ffd28f', c2: '#d8783b' },
  { c1: '#7df0a8', c2: '#1f9e63' },
  { c1: '#9fd0ff', c2: '#4878c8' },
  { c1: '#ff9fb8', c2: '#d84a78' },
];

export function botOrbStyle(name: string): string {
  let h = 0;
  const key = String(name ?? '');
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  const { c1, c2 } = ORB_PALETTE[h % ORB_PALETTE.length];
  return `--c1:${c1};--c2:${c2}`;
}

// 真实头像（飞书 /bot/v3/info 的 avatar_url）→ 渐变球。两套 key：larkAppId 优先，
// 再退回 botName，方便只拿得到名字的渲染点（会话行 / 角色树）也能命中。
const botAvatarByAppId = new Map<string, string>();
const botAvatarByName = new Map<string, string>();

/** 查 bot 头像 URL：larkAppId 是唯一稳定键，在场就只认它——绝不在 appId 落空时
 *  串到 botName 兜底，否则两个同名 bot 会互相借用头像（按名查 last-writer-wins）。
 *  只有完全没有 appId 的渲染点才退回按名查。 */
export function botAvatarUrlFor(name?: string, larkAppId?: string): string | undefined {
  if (larkAppId) return botAvatarByAppId.get(larkAppId);
  return name ? botAvatarByName.get(String(name)) : undefined;
}

/** 该 bot 在飞书/Lark 开放平台的应用后台深链。larkAppId 即开放平台 AppID
 *  （cli_xxx），host 必须按 bot 的 brand 派生:feishu 租户走 open.feishu.cn、
 *  国际版 lark 租户走 open.larksuite.com——两者是**独立平台上的独立应用**
 *  （AppID 各自独立、登录域不同），拿 feishu host 打开 lark 应用后台不通，
 *  反之亦然。brand 缺省 / 非法值经 normalizeBrand 归一为 feishu，向后兼容
 *  旧 payload。非 cli_ 前缀（首屏聚合未回来时的占位键、按名聚合的历史卡、
 *  headless 的 local_ 身份）返回 null，避免拼出无效地址。 */
export function larkConsoleUrl(larkAppId?: string, brand?: string): string | null {
  return larkAppId && larkAppId.startsWith('cli_')
    ? `${larkHosts(normalizeBrand(brand)).console}/app/${encodeURIComponent(larkAppId)}`
    : null;
}

export interface BotAvatarOpts {
  /** 展示名 —— 决定回退渐变球的色相，也用于按名查头像。 */
  name?: string;
  /** 主查询键。 */
  larkAppId?: string;
  /** 显式头像 URL（调用方已拿到时传，省一次 map 查询、首屏即出图）。 */
  avatarUrl?: string;
  /** 尺寸：md=42px（默认），sm=24px。 */
  size?: 'sm' | 'md';
  /** 右下角状态点；不传则不渲染圆点。 */
  dot?: 'ok' | 'busy' | 'warn' | 'off';
}

/** 全站统一的 bot 头像渲染：有头像出 <img>（盖在渐变球上、加载失败自动回退到
 *  渐变球），没有就直接渲染渐变球。避免"先球后头像"闪烁靠 CSS 的 .orb-has-img。 */
export function botAvatarHtml(opts: BotAvatarOpts): string {
  const name = opts.name ?? '';
  const url = opts.avatarUrl ?? botAvatarUrlFor(opts.name, opts.larkAppId);
  const sizeCls = opts.size === 'sm' ? ' orb-avatar-sm' : '';
  const hasImg = url ? ' orb-has-img' : '';
  const dot = opts.dot ? `<i class="orb-dot orb-dot-${opts.dot}"></i>` : '';
  const img = url
    ? `<img class="orb-img" src="${escapeHtml(url)}" alt="" decoding="async" referrerpolicy="no-referrer" onerror="this.closest('.orb-avatar')?.classList.remove('orb-has-img');this.remove()"/>`
    : '';
  return `<span class="orb-avatar${sizeCls}${hasImg}" style="${botOrbStyle(name)}" aria-hidden="true">${img}${dot}</span>`;
}

/** 查飞书群头像 URL（按 chatId）。 */
export function chatAvatarUrlFor(chatId?: string): string | undefined {
  return chatId ? chatAvatarById.get(chatId) : undefined;
}

export interface ChatAvatarOpts {
  chatId?: string;
  /** 群名 —— 决定回退占位的色相。 */
  name?: string;
  /** 显式群头像 URL（调用方已有时传，省一次 map 查询）。 */
  avatarUrl?: string;
  /** 尺寸：md=42px（默认），sm=24px。 */
  size?: 'sm' | 'md';
}

/** 飞书群头像渲染：圆角方形（.orb-square）以区别于圆形的 bot 头像；复用同一套
 *  占位 / 淡入 / 加载失败回退机制（.orb-has-img / .orb-img）。 */
export function chatAvatarHtml(opts: ChatAvatarOpts): string {
  const name = opts.name ?? opts.chatId ?? '';
  const url = opts.avatarUrl ?? chatAvatarUrlFor(opts.chatId);
  const sizeCls = opts.size === 'sm' ? ' orb-avatar-sm' : '';
  const hasImg = url ? ' orb-has-img' : '';
  const img = url
    ? `<img class="orb-img" src="${escapeHtml(url)}" alt="" decoding="async" referrerpolicy="no-referrer" onerror="this.closest('.orb-avatar')?.classList.remove('orb-has-img');this.remove()"/>`
    : '';
  return `<span class="orb-avatar orb-square${sizeCls}${hasImg}" style="${botOrbStyle(name)}" aria-hidden="true">${img}</span>`;
}

// ── 跨页共享的展示名解析（bot 友好名 / 群聊标题）────────────────────────────
// daemon IPC 上报的 SessionRow.botName 历史上填的是 larkAppId（friendly name
// probe 回来只回写了注册表 descriptor，没回填 IPC 的 cachedBotName），这里用
// /api/groups 的注册表 + 群列表把 id 解析成人话。加载失败静默降级显示原值——
// 纯展示增强，不挡核心功能。
const botNameByAppId = new Map<string, string>();
/** 注册表里出现过的全部 bot（含还没拿到友好名的），⌘K 按 app id 也要能直达。 */
const registryBotAppIds = new Set<string>();
const chatNameById = new Map<string, string>();
const chatAvatarById = new Map<string, string>();
let knownChatLabelMapCache: Map<string, GroupLabelParts> | null = null;
let nameMapsPromise: Promise<void> | null = null;

// 头像 URL / 展示名本地持久化：飞书 CDN 的图本身有 14 天 HTTP 缓存，但「先渲染
// 渐变球 + cli_xxx 原始 id、等 /api/groups 回来再换头像/友好名」这一刷会在每次
// 冷加载/切页时出现。把 URL 和名字映射都存进 localStorage 并在模块加载时同步
// 回灌，让任意页面首屏就拿得到头像 URL 与人话名字 —— 配合浏览器图片缓存即时
// 出图，彻底消除「球→头像」「cli_xxx→名字」那一刷。
const AVATAR_CACHE_KEY = 'botmux.avatarCache.v1';

function hydrateAvatarCache(): void {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(AVATAR_CACHE_KEY) : null;
    if (!raw) return;
    const c = JSON.parse(raw) as {
      botByAppId?: Record<string, string>;
      botByName?: Record<string, string>;
      chatById?: Record<string, string>;
      nameByAppId?: Record<string, string>;
      chatNameById?: Record<string, string>;
    };
    for (const [k, v] of Object.entries(c.botByAppId ?? {})) botAvatarByAppId.set(k, v);
    for (const [k, v] of Object.entries(c.botByName ?? {})) botAvatarByName.set(k, v);
    for (const [k, v] of Object.entries(c.chatById ?? {})) chatAvatarById.set(k, v);
    for (const [k, v] of Object.entries(c.nameByAppId ?? {})) botNameByAppId.set(k, v);
    for (const [k, v] of Object.entries(c.chatNameById ?? {})) chatNameById.set(k, v);
    knownChatLabelMapCache = null;
  } catch { /* 损坏/无 localStorage 时静默 */ }
}

function persistAvatarCache(): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(AVATAR_CACHE_KEY, JSON.stringify({
      botByAppId: Object.fromEntries(botAvatarByAppId),
      botByName: Object.fromEntries(botAvatarByName),
      chatById: Object.fromEntries(chatAvatarById),
      nameByAppId: Object.fromEntries(botNameByAppId),
      chatNameById: Object.fromEntries(chatNameById),
    }));
  } catch { /* 配额/SSR 时静默 */ }
}

hydrateAvatarCache(); // 模块加载即回灌，先于任何页面渲染

/** Bot 改头像成功后本地即时生效：更新内存映射 + localStorage 缓存，让所有
 *  渲染点（配置页 / 会话行 / 总览）下一次重绘就用新图，不必等 /api/groups
 *  的注册表数据收敛。 */
export function overrideBotAvatar(larkAppId: string, name: string | undefined, url: string): void {
  if (!larkAppId || !url) return;
  botAvatarByAppId.set(larkAppId, url);
  if (name) botAvatarByName.set(String(name), url);
  persistAvatarCache();
}

/** 名称 / 头像映射每次从服务端刷新成功就 +1；按会话行缓存展示文本的地方（⌘K 面板）据此失效。 */
let nameMapsGeneration = 0;
const nameMapListeners = new Set<() => void>();

export function subscribeNameMaps(listener: () => void): () => void {
  nameMapListeners.add(listener);
  return () => { nameMapListeners.delete(listener); };
}

/** Reset page-lifetime name/avatar state, then hydrate from the current storage. */
export function __testOnly_resetNameMaps(): void {
  botAvatarByAppId.clear();
  botAvatarByName.clear();
  botNameByAppId.clear();
  registryBotAppIds.clear();
  chatNameById.clear();
  chatAvatarById.clear();
  knownChatLabelMapCache = null;
  nameMapsPromise = null;
  nameMapsGeneration = 0;
  hydrateAvatarCache();
}

export function nameMapsVersion(): number {
  return nameMapsGeneration;
}

export function loadNameMaps(options: { force?: boolean } = {}): Promise<void> {
  nameMapsPromise ??= (async () => {
    try {
      // 轻量视图：只要 bots 的名称/头像 + chats 的 chatId/name/avatar。完整矩阵
      // 实测 12.59MB（memberBots 独占 12341KB），而这里一个字节都不用它——换成
      // `?view=names` 后 372KB 级别，且省掉主线程 38-70ms 的 JSON.parse。
      //
      // 新鲜度**未被本次改动触及**：命中/失效时机完全照旧（成功后由下面的
      // nameMapsPromise memo 持有，失败才清空重试），变的只有同一次请求传多少
      // 字节。注意这个 memo 意味着名称/头像每个页面生命周期只真拉一次——这是
      // 既有行为，不是本次引入的：bot 名称另有更快通路（/api/bots 每次刷新都带
      // botName，Bot 配置页优先用它），头像则由 overrideBotAvatar() 在改完后
      // 就地写内存+localStorage 生效，都不依赖本函数重跑。
      const data = await fetchGroupsNamesSnapshot(options.force ? { force: true } : {});
      // localStorage 回灌的名字只是首屏占位：服务端这次没确认的（下线 bot、已删
      // bot）一律丢掉，免得一个旧名永远盖过服务端按 appId 现查好的行内名字。
      const confirmed = new Set((data.bots ?? []).map(b => String(b.larkAppId ?? '')).filter(Boolean));
      for (const appId of [...botNameByAppId.keys()]) {
        if (!confirmed.has(appId)) botNameByAppId.delete(appId);
      }
      for (const b of data.bots ?? []) {
        if (b.larkAppId) registryBotAppIds.add(String(b.larkAppId));
        if (b.larkAppId && b.botName && b.botName !== b.larkAppId) {
          botNameByAppId.set(b.larkAppId, String(b.botName));
        }
        if (b.botAvatarUrl) {
          if (b.larkAppId) botAvatarByAppId.set(b.larkAppId, String(b.botAvatarUrl));
          if (b.botName) botAvatarByName.set(String(b.botName), String(b.botAvatarUrl));
        }
      }
      for (const c of data.chats ?? []) {
        if (c.chatId && c.name) chatNameById.set(c.chatId, String(c.name));
        if (c.chatId && c.avatar) chatAvatarById.set(c.chatId, String(c.avatar));
      }
      knownChatLabelMapCache = null;
      persistAvatarCache(); // 刷新本地缓存，下次冷加载首屏即出头像
      nameMapsGeneration += 1;
      for (const listener of nameMapListeners) listener();
    } catch {
      // 失败不缓存（dashboard 刚启动 /api/groups 可能短暂 503）——
      // 清掉 memo，下一个页面 mount / strip 重绘再重试；期间显示原始 id。
      nameMapsPromise = null;
    }
  })();
  return nameMapsPromise;
}

/**
 * Bot 名册变了（SSE `bots.changed`：改名 / 增删 bot，daemon 每次刷新飞书名片后
 * descriptor 的 botName 变化都会触发）→ 丢掉本页的名称映射 memo 并强制重拉，
 * 让长时间开着的页面也在一个刷新周期内换成新名字，而不是等到下次整页加载。
 */
export function reloadNameMaps(): Promise<void> {
  nameMapsPromise = null;
  return loadNameMaps({ force: true });
}

/** 按 larkAppId 查注册表友好名（含 localStorage 回灌的缓存）；查不到返回 undefined。 */
export function botNameForAppId(appId?: string): string | undefined {
  return appId ? botNameByAppId.get(appId) : undefined;
}

/**
 * 已知的全部 bot（⌘K 面板的「机器人」条目）：有友好名的用友好名，注册表里还没友好名的以 app id 充当
 * 名字。来自 loadNameMaps / 本地缓存回灌，所以首屏名称映射到达前可能只有缓存里的那部分。
 */
export function knownBots(): Array<{ larkAppId: string; name: string }> {
  const appIds = new Set([...botNameByAppId.keys(), ...registryBotAppIds]);
  return [...appIds].map(larkAppId => ({ larkAppId, name: botNameByAppId.get(larkAppId) ?? larkAppId }));
}

/** 会话所属 bot 的显示名：注册表友好名 → 会话自带 botName（非 id 时）→ id。 */
export function botDisplayName(s: Record<string, any>): string {
  const mapped = s.larkAppId ? botNameByAppId.get(s.larkAppId) : undefined;
  if (mapped) return mapped;
  if (s.botName && s.botName !== s.larkAppId) return String(s.botName);
  return String(s.botName ?? s.larkAppId ?? '-');
}

/** 会话所在聊天的标题；p2p 优先使用后端行上的直聊显示名，群聊走 /api/groups 名字表。 */
export function chatDisplayTitle(s: Record<string, any>): string | null {
  const rowName = String(s.chatDisplayName ?? '').trim();
  if (rowName) return rowName;
  return (s.chatId && chatNameById.get(s.chatId)) || null;
}

/**
 * 基于已加载的全局 `/api/groups?view=names` 群名表（及调用方额外已知群条目）
 * 构建同名群消歧映射。未传 `extraChats` 时复用模块级缓存。
 *
 * 传入的 `extraChats`（如定时任务行保存的 `chatDisplayName`）会覆盖同 ID 的
 * 名册名参与碰撞计算：卡片实际展示的是行内有效名，碰撞关系必须按有效名重建。
 * 显示名本身仍由 `resolveGroupLabelParts` 的调用方 fallback 决定，因此共享
 * map 中其它任务行的名称不会改写当前卡片的展示。
 */
export function buildKnownChatLabelMap(
  extraChats?: ReadonlyArray<GroupDisambiguationInput>,
): Map<string, GroupLabelParts> {
  if (!extraChats || extraChats.length === 0) {
    knownChatLabelMapCache ??= buildGroupLabelMap(
      [...chatNameById.entries()].map(([chatId, name]) => ({ chatId, name })),
    );
    return knownChatLabelMapCache;
  }
  const merged = new Map<string, string>(chatNameById);
  for (const chat of extraChats) {
    const id = String(chat.chatId ?? '').trim();
    const name = typeof chat.name === 'string' ? chat.name.trim() : '';
    if (id && name) merged.set(id, name);
  }
  return buildGroupLabelMap(
    [...merged.entries()].map(([chatId, name]) => ({ chatId, name })),
  );
}

export function sessionDisplayTitle(row: Record<string, any>): string {
  return resolveSessionDisplayTitle(row, store.getSnapshot().sessionTitleMode, chatDisplayTitle(row) ?? undefined);
}

export function sessionTitleTooltip(row: SessionDisplayFields, title = sessionDisplayTitle(row)): string {
  const original = originalSessionDisplayTitle(row);
  return original && original !== title ? `${title}\n${t('settings.sessionTitleMode.original')} · ${original}` : title;
}

export function sessionRuntimeLabel(row: SessionDisplayFields | null) {
  const info = row?.previewRuntime;
  const text = [info?.model, info?.reasoningEffort].filter(Boolean).join(' · ');
  const hint = text && t(info?.source === 'saved' ? 'sessions.runtime.saved' : 'sessions.runtime.observed', { runtime: text });
  return { text, hint };
}

/** 话题首条消息常以 "@bot " 开头（群里要 @ 才能触发）——展示时剥掉开头的
 *  连续 mention，只留真正的消息内容；剥空了（纯 @ 消息）就保留原文。 */
export function stripMentionPrefix(title: unknown): string {
  const raw = String(title ?? '');
  const out = raw.replace(/^(?:@\S+\s*)+/, '').trim();
  return out || raw;
}

const NEEDS_YOU_REASON_KEYS: Record<NeedsYouReason, string> = {
  attention: 'sessions.task.reasonAttention',
  tui_prompt: 'sessions.task.reasonPrompt',
  pending_repo: 'sessions.board.signalRepo',
  limited: 'sessions.board.signalLimited',
  stalled: 'sessions.board.signalStalled',
  interrupted: 'sessions.task.reasonInterrupted',
};

/** 「需要你」的原因短语（等你拍板或回答 / 等你选 / 待选仓库 / … / 本轮中断）。 */
export function needsYouReasonLabel(reason: NeedsYouReason): string {
  return t(NEEDS_YOU_REASON_KEYS[reason]);
}

/** 会话当前是否卡在等人，以及等什么（全局 strip、工作台、看板共用会话任务状态）。 */
export function attentionReason(s: Record<string, any>): string | null {
  const status = deriveSessionTaskStatus(s);
  if (status.kind !== 'needs_you') return null;
  if (status.reason === 'attention') return status.detail ?? needsYouReasonLabel(status.reason);
  const label = needsYouReasonLabel(status.reason);
  return status.detail ? `${label} · ${status.detail}` : label;
}

export function attentionWaitSince(s: Record<string, any>): number {
  const status = deriveSessionTaskStatus(s);
  const ms = Number((status.kind === 'needs_you' ? status.at : undefined) ?? s.agentAttention?.at ?? s.lastMessageAt ?? 0);
  if (Number.isFinite(ms)) return ms;
  const fallback = Number(s.lastMessageAt ?? 0);
  return Number.isFinite(fallback) ? fallback : 0;
}
