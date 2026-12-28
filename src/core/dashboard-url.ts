import {
  platformMachineBaseUrl,
  platformTerminalBaseUrl,
  publicReverseProxyBaseUrl,
  readPlatformBinding,
} from '../platform/binding.js';
import { isRemoteAccessEnabled } from '../global-config.js';
import { devboxDashboardBaseUrl } from '../platform/devbox-dashboard-export.js';
import { immersiveWorkbenchHash } from './workbench-shell.js';

export interface DashboardUrls {
  /**
   * The link to show first: the central-platform machine subdomain when 远程访问
   * is on and this host is bound, otherwise the local `http://<host>:<port>/`.
   */
  url: string;
  /**
   * The local `http://<host>:<port>/` direct link — populated ONLY when `url`
   * routes through the central platform (i.e. differs from the local form).
   * It's the escape hatch to reach the dashboard directly when the platform is
   * down. When `url` is already local this is undefined (nothing to add).
   */
  localUrl?: string;
  /**
   * Is `url` served through the **central platform** (远程访问 on + bound)?
   *
   * This is the ONLY remote form whose requests arrive already authenticated:
   * the platform injects identity and sends the browser through SSO first, so
   * `dashboard/request-identity.ts` forces `presentedToken` to undefined and the
   * `?t=` token is inert (measured: 401 with `x-botmux-auth-scope: workbench`).
   * Only then may a caller strip the token from a link it shows a human.
   *
   * The other two remote bases — a self-hosted reverse proxy
   * (`BOTMUX_PUBLIC_URL`) and the Devbox short link — merely forward to this
   * dashboard with NOBODY injecting identity, so the token stays the only
   * credential there and stripping it yields an unopenable link.
   *
   * ⚠️ This field exists because `localUrl !== undefined` is NOT a substitute:
   * all three remote bases populate `localUrl`, so that bit answers the broader
   * question "is there any remote base". Deriving the platform question from it
   * shipped a real defect. Callers that decide whether to strip a token MUST
   * read this field rather than re-deriving it — a caller computing it from its
   * own process's config can disagree with the process that built the URL.
   */
  platformHosted: boolean;
}

/**
 * Format a host for use inside a URL. An IPv6 literal (contains ':', e.g. `::1`)
 * must be wrapped in brackets or `http://::1:7891/` is an invalid URL. IPv4,
 * hostnames, and already-bracketed literals pass through unchanged.
 */
export function formatUrlHost(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

/** Origin of a page this machine serves itself; the Lark local-address
 * policy recognizes the paths built on it (see core/host-capability-link). */
export function localHttpOrigin(host: string, port: number | string): string {
  return `http://${formatUrlHost(String(host))}:${port}`;
}

/**
 * Builds the dashboard URL(s) for a token.
 *
 * When 远程访问 is enabled AND this machine is bound to the central platform, the
 * primary `url` routes through the machine subdomain
 * (`https://m-<machineId>.<platformHost>/?t=<token>`): the platform
 * reverse-proxies that subdomain to this host's local dashboard, which still
 * enforces the `?t=` token itself, so the link is reachable centrally with no
 * `:port`. Failing that, if `BOTMUX_PUBLIC_URL` is set (self-hosted reverse
 * proxy in front of the dashboard, e.g. nginx), the primary `url` uses that base
 * — same no-`:port` form, token still enforced. In either remote case `localUrl`
 * additionally carries the local `http://<externalHost>:<port>/?t=<token>` form
 * so callers can advertise a direct fallback. When neither applies the primary
 * `url` is already the local form and `localUrl` is left undefined.
 *
 * Mirrors buildTerminalUrl (terminal-url.ts) and publicWebhookUrl
 * (dashboard/connector-api.ts) so dashboard, terminal, and webhook links all
 * flip to the platform together under the single 远程访问 switch — instead of the
 * dashboard link being the one place that always stays local.
 */
export function buildDashboardUrls(opts: { host: string; port: number | string; token?: string }): DashboardUrls {
  const localOrigin = localHttpOrigin(opts.host, opts.port);
  // Ask for the platform leg separately from the whole precedence chain: the two
  // answers differ exactly in the reverse-proxy / Devbox cases, which is the
  // distinction every token-stripping caller needs (see DashboardUrls.platformHosted).
  const platformBase = platformCentralBaseUrl();
  const remoteBase = platformBase ?? nonPlatformRemoteBase();
  const primaryOrigin = remoteBase ?? localOrigin;
  const suffix = opts.token ? `/?t=${opts.token}` : '/';
  return {
    url: `${primaryOrigin}${suffix}`,
    localUrl: remoteBase ? `${localOrigin}${suffix}` : undefined,
    // True only when the PRIMARY url is the platform's — not merely when this
    // host happens to be bound. A bound host with 远程访问 off serves its links
    // through the reverse proxy / locally, and those still need the token.
    platformHosted: remoteBase !== null && remoteBase === platformBase,
  };
}

/** Convenience: just the primary dashboard URL (see {@link buildDashboardUrls}). */
export function buildDashboardUrl(opts: { host: string; port: number | string; token?: string }): string {
  return buildDashboardUrls(opts).url;
}

/**
 * 去掉一条 Dashboard URL 上的 `?t=<token>`，保留 origin / 路径 / 其它查询参数。
 *
 * 用于「绑定中心化平台后不再把长期 token 印在链接上」：走平台子域时 token 对访问
 * 毫无贡献（平台注入身份，`dashboard/request-identity.ts` 对 `platform-dashboard`
 * 身份恒把 `presentedToken` 压成 undefined），只剩被复制 / 转发 / 截图时的泄漏
 * 风险。不可解析时返回 null，调用方据此回退到原串，绝不拼出半截链接。
 *
 * 只删 `t`：其余查询参数（将来可能有的 `next`、诊断开关等）原样保留，因为这个函数
 * 的职责是「摘掉凭证」，不是「清空查询串」。
 */
export function stripDashboardToken(dashboardUrl: string): string | null {
  const u = parseHttpUrl(dashboardUrl);
  if (!u) return null;
  u.searchParams.delete('t');
  return u.toString();
}

/**
 * 收敛一组 Dashboard 链接，供**持久化载体**（飞书卡片：重启报告 DM、CLI 运行时更新
 * 提醒）使用。
 *
 * 与终端输出（`cli/dashboard-command.ts:formatDashboardSuccessLines`）的区别在于
 * 载体：卡片是**永久聊天记录**，可转发、可截图、可搜索，所以这里比终端更严格 ——
 * 平台托管时不但摘掉主链接的 `?t=`，还**整条不返回 `localUrl`**（那一条恒定带
 * token，是给终端里的 owner 当平台异常兜底的，不该主动推进聊天记录；owner 需要时
 * 在终端用 `botmux dashboard` 的显式参数取）。
 *
 * `platformHosted` 直接读 {@link DashboardUrls.platformHosted}（生成 URL 的那个
 * 进程如实标注的），**不再由调用方另算** —— 另算过一次就出过缺陷：`bind.ts` 曾
 * 硬编码 `true`，而 `cmdBind` 只在 `remoteAccess === undefined` 时才写 `true`，
 * 用户显式设过 `false` 时仍保持 `false`，此时若配了反代就会确定性摘成死链。
 *
 * fail-safe：URL 不可解析（摘不掉）时保留原串，但仍然扣下 `localUrl`。
 */
export function reportDashboardUrls(urls: DashboardUrls): DashboardUrls {
  if (!urls.platformHosted) return urls;
  return { url: stripDashboardToken(urls.url) ?? urls.url, platformHosted: true };
}

/** Agent Workbench 在 Dashboard SPA 里的 hash 路由（见 dashboard/web/dashboard-routes.ts）。 */
export const WORKBENCH_HASH_ROUTE = '#/agent-workbench';

/**
 * 把一条 Dashboard 登录 URL（`<base>/?t=<token>`，见 {@link buildDashboardUrls}）
 * 改写成**工作台直达** URL：`<base>/?t=<token>#/agent-workbench?botmuxWorkbenchShell=immersive`。
 *
 * 用于飞书卡片的「打开工作台」按钮与平台托管时 CLI 打印的工作台链接：token 留在
 * 查询串里（Dashboard 的鉴权只认 `?t=`），hash 只负责选路由，所以两者可以共存。
 * hash 里的沉浸式标记让直达入口落成无边框壳（不带 Dashboard 侧栏），登录跳转剥
 * 查询串时它跟着 fragment 一起活下来（见 core/workbench-shell.ts）。非 http/https
 * 或不可解析的输入返回 null，调用方据此不渲染按钮，绝不拼出半截链接。
 */
export function workbenchSpaUrl(dashboardUrl: string): string | null {
  const u = parseHttpUrl(dashboardUrl);
  if (!u) return null;
  u.hash = immersiveWorkbenchHash(WORKBENCH_HASH_ROUTE);
  return u.toString();
}

/**
 * 无 fragment 的工作台入口：`<base>/workbench?t=<token>`。
 *
 * Dashboard 自己 302 到 `/?t=…#/agent-workbench?botmuxWorkbenchShell=immersive`
 * （见 dashboard.ts 的 `/workbench` 分支；直达入口落沉浸式无边框壳，标记的来龙去脉
 * 见 core/workbench-shell.ts）。终端/脚本里复制粘贴一条不带 `#` 的 URL 更不容易被
 * 截断或被 shell 当注释，所以 CLI 打印这一形态。同样在无法解析时返回 null。
 *
 * ⚠️ 这是**唯一**保留「长期 token 直拼进 URL」的形态，只出现在两个**私人上下文**：
 *   1. `botmux dashboard` 的终端输出（cli/dashboard-command.ts，终端是私人环境）；
 *   2. owner 在工作台里自取常驻链接的响应（`GET /api/workbench/standing-link`，
 *      仅本机完整管理身份可取、同源、`no-store`、每次落审计，见
 *      dashboard/standing-link.ts）。
 * 飞书卡片等**持久化载体**一律走 {@link workbenchTicketRedeemUrl} 的短时票据
 * （P2-1）——长期 token 不进聊天记录这条红线不变。
 */
export function workbenchEntryUrl(dashboardUrl: string): string | null {
  const u = parseHttpUrl(dashboardUrl);
  if (!u) return null;
  u.pathname = '/workbench';
  u.hash = '';
  return u.toString();
}

/**
 * 短时票据兑换入口：`<base>/workbench-ticket/<ticket>`（P2-1）。
 *
 * 飞书卡片「打开工作台」按钮的目标形态：URL 只携带 30 分钟 TTL 的票据，不再
 * 内嵌长期 Dashboard token。Dashboard 验票后按既有 `?t=` 流程种 legacy cookie
 * 并 302 到 `/#/agent-workbench`（见 dashboard/workbench-ticket.ts）。base 沿用
 * {@link buildDashboardUrls} 的远程访问翻转；查询串与 hash 一律清空——票据是
 * 这条 URL 上唯一的凭证性内容。不可解析时返回 null，调用方据此不渲染按钮。
 */
export function workbenchTicketRedeemUrl(dashboardUrl: string, ticket: string): string | null {
  const u = parseHttpUrl(dashboardUrl);
  if (!u || !ticket) return null;
  u.pathname = `/workbench-ticket/${encodeURIComponent(ticket)}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

function parseHttpUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * The **central-platform** base only (远程访问 on + this host bound), or null.
 *
 * Split out from {@link remotePublicBase} because it answers a different
 * question: not "is there any remote base" but "is the base one that
 * authenticates the request for us". Only this leg does — see
 * {@link DashboardUrls.platformHosted}.
 */
function platformCentralBaseUrl(): string | null {
  return isRemoteAccessEnabled() ? platformMachineBaseUrl() : null;
}

/** Permanent reply cards may link to the SSO console without exporting a
 * dashboard token. Other dashboard routes still require owner credentials. */
export function buildReplyConsoleUrl(): string | undefined {
  const base = platformCentralBaseUrl();
  return base ? `${base.replace(/\/+$/, '')}/` : undefined;
}

/** Permanent reply cards may link to the SSO Data Insights trajectory view
 *  for this exact session without exporting a dashboard token. */
export function buildReplyTraceUrl(sessionId: string): string | undefined {
  const base = platformCentralBaseUrl();
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!base || !sid || /[\s()[\]<>"'`\\/?#]/.test(sid)) return undefined;
  return `${base.replace(/\/+$/, '')}/#/insights?tab=sessions&sess=${encodeURIComponent(sid)}&detail=trajectory`;
}

/** The central-platform terminal surface (`t-<machineId>...`) only, or null. */
function platformCentralTerminalBaseUrl(): string | null {
  return isRemoteAccessEnabled() ? platformTerminalBaseUrl() : null;
}

/**
 * The remote bases that merely FORWARD to this dashboard: a self-hosted reverse
 * proxy (`BOTMUX_PUBLIC_URL`) and the Devbox short link. Reachable from outside,
 * but nobody injects identity, so the `?t=` token remains the only credential.
 */
function nonPlatformRemoteBase(): string | null {
  // The Devbox candidate validates itself against `~/.botmux/.dashboard-port`
  // rather than against `opts.port`: the tunnel belongs to whichever port the
  // dashboard actually bound, and several callers here pass the CONFIGURED port
  // (v3 cards use config.dashboard.port), which goes stale the moment the
  // dashboard probes upward on EADDRINUSE. Checking the caller's port would
  // demote those links to an equally-stale local URL; checking the bound port
  // answers the real question — is this cache still for the port we serve?
  return publicReverseProxyBaseUrl() ?? devboxDashboardBaseUrl();
}

/**
 * The remote public base for dashboard-family links, or null when neither the
 * central platform (远程访问 on + bound) nor a self-hosted reverse proxy
 * (`BOTMUX_PUBLIC_URL`) applies — callers then fall back to local `host:port`.
 * Single source for the platform/public flip shared by {@link buildDashboardUrls}
 * and {@link buildV3RunDetailUrl}, so dashboard links and v3 card deep-links
 * flip to the platform together under the one 远程访问 switch.
 *
 * 对外基址：中心平台优先（远程访问开 + 已绑定），否则自建反代基址 BOTMUX_PUBLIC_URL。
 *
 * ⚠️ Do NOT use this to decide whether a token may be stripped — it collapses
 * three bases with different authentication into one bit. Read
 * {@link DashboardUrls.platformHosted} instead.
 */
function remotePublicBase(): string | null {
  return platformCentralBaseUrl() ?? nonPlatformRemoteBase();
}

/**
 * Build the token-free deep link to a v3 run detail page (`…/#/v3/<runId>`),
 * applying the same 远程访问 flip as {@link buildDashboardUrls}: central-platform
 * machine subdomain first (远程访问 on + bound), then a self-hosted reverse proxy
 * (`BOTMUX_PUBLIC_URL`), else the local `http://<externalHost>:<port>` form.
 *
 * Workflow / gate / blocked cards advertise this as「Web 详情（需登录）」. Routing it
 * through the platform base is what lets a REMOTE recipient actually reach the
 * SPA: the page then hits the same-origin management API, gets a 401 carrying
 * `X-Botmux-Login-Url`, and offers the one-click platform owner login (see
 * {@link buildPlatformDashboardLoginUrl}). The prior local-only form was
 * unreachable off-LAN, so that login flow could never trigger for remote users.
 *
 * No token is appended: v3 run projections stay behind the dashboard auth gate
 * and are reached only after the owner login sets the cookie. `runId` is
 * URL-encoded.
 */
export function buildV3RunDetailUrl(runId: string, opts: { host: string; port: number | string }): string {
  const origin = remotePublicBase() ?? localHttpOrigin(opts.host, opts.port);
  return `${origin}/#/v3/${encodeURIComponent(runId)}`;
}

/**
 * Build a deep link to a v3 run's live terminal page (the mobile-friendly
 * `getTerminalHtml` view), used by the progress card's「终端」button.
 *
 * On the central HTTPS platform the terminal-subdomain `/s/<sessionId>` reverse proxy
 * reaches the worker; on a self-hosted LAN box the worker's own `webPort` is
 * used directly (mirrors `buildSessionTerminalUrl`). Both forms carry the
 * worker's per-boot read capability. Returns null when that capability is
 * absent, or when LAN mode has no reachable webPort.
 */
export function buildV3TerminalUrl(
  sessionId: string,
  opts: { host: string; webPort?: number; viewToken?: string },
): string | null {
  if (!opts.viewToken) return null;
  const capability = `?viewToken=${encodeURIComponent(opts.viewToken)}`;
  const base = platformCentralTerminalBaseUrl() ?? nonPlatformRemoteBase();
  if (base) return `${base}/s/${encodeURIComponent(sessionId)}/${capability}`;
  if (!opts.webPort || opts.webPort <= 0) return null;
  return `${localHttpOrigin(opts.host, opts.webPort)}/${capability}`;
}

/**
 * Build the platform owner-login URL advertised by an unauthenticated
 * Dashboard response. The SPA replaces only the hash-route `next` value, so
 * the server never exposes the Dashboard token or machine tunnel credential.
 *
 * `next` is where the platform lands the browser AFTER it mints this machine's
 * host-only proxy-session cookie (the credential the owner check reads; the
 * cross-subdomain SSO cookie alone does NOT make a request owner-writable). It
 * defaults to the SPA home `/#/`; pass a terminal path `/s/<sessionId>` so an
 * owner opening the read-only web terminal is returned to that very terminal
 * WITH the freshly-minted proxy cookie in place — the platform routes a
 * `/s/`-prefixed `next` to the terminal subdomain surface, so the round-trip
 * lands the owner back on a now-writable terminal instead of the dashboard.
 */
export function buildPlatformDashboardLoginUrl(next: string = '/#/'): string | undefined {
  if (!isRemoteAccessEnabled()) return undefined;
  const binding = readPlatformBinding();
  const machineId = binding?.machineId.trim();
  if (!binding || !machineId) return undefined;
  try {
    const platform = new URL(binding.platformUrl);
    if (!['http:', 'https:'].includes(platform.protocol) || platform.username || platform.password) {
      return undefined;
    }
    const loginUrl = new URL(`/open/${encodeURIComponent(machineId)}`, platform);
    // searchParams.set percent-encodes the whole value, so pass the raw path.
    loginUrl.searchParams.set('next', next);
    return loginUrl.toString();
  } catch {
    return undefined;
  }
}
