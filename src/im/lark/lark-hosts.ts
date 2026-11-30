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
  /**
   * 开放平台的**公网** origin：控制台 (`/app/...` 深链) 与默认的 open-apis 基址。
   *
   * 服务端发起的 OpenAPI 调用（取 token、发消息、SDK `domain`、长连接）不要直接用它，
   * 改用 `open-api-origin.ts` 的 `larkOpenApiOrigin()` / `sdkDomain()`：
   * 那里会叠加机器级 `feishuOpenApiOrigin` 覆盖（企业内网网关）。控制台链接是给
   * 浏览器打开的，始终走这里的公网 origin。
   */
  openApi: string;
  /** OAuth authorize host (`accounts.*`)——`/login` 用户授权码流程用。 */
  accounts: string;
  /** 客户端 AppLink host（不含 scheme）——拼"打开群聊"等深链用。 */
  applink: string;
}

const FEISHU: LarkHosts = {
  openApi: 'https://open.feishu.cn',
  accounts: 'https://accounts.feishu.cn',
  applink: 'applink.feishu.cn',
};

const LARK: LarkHosts = {
  openApi: 'https://open.larksuite.com',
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

/** 取指定 brand 的 host 三元组，缺省 feishu。 */
export function larkHosts(brand: Brand = 'feishu'): LarkHosts {
  return brand === 'lark' ? LARK : FEISHU;
}

/**
 * 校验机器级 `feishuOpenApiOrigin` 配置值（企业内网 OpenAPI 网关）。
 *
 * 只接受纯 https origin：取 token 时 app secret 会发到这个地址，所以拒绝明文
 * http、带账号密码、带路径/查询/片段的写法。不合法一律返回 `undefined`，调用方
 * 回落到公网默认值，行为与未配置时一致。
 */
export function normalizeOpenApiOriginOverride(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (url.pathname !== '/') return undefined;
  return url.origin;
}

/**
 * 服务端 OpenAPI 调用实际使用的 origin（纯函数，配置由调用方传入）。
 *
 * 覆盖只作用于 `feishu`：企业内网网关替代的是 open.feishu.cn；Lark 国际版
 * 应用始终走 open.larksuite.com。SDK 的 `formatDomain` 对未知字符串原样返回，
 * 所以这个 origin 可以直接作为 `Lark.Client({ domain })` 的值。
 */
export function resolveOpenApiOrigin(brand: Brand = 'feishu', feishuOverride?: unknown): string {
  if (brand === 'feishu') {
    const override = normalizeOpenApiOriginOverride(feishuOverride);
    if (override) return override;
  }
  return larkHosts(brand).openApi;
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
 *  Lark's own message AppLinks use `thread_position=-1`; large positive values
 *  stop opening once a topic grows beyond the client's clamp range. */
export function threadAppLink(chatId: string, threadId: string, brand: Brand = 'feishu'): string {
  const host = larkHosts(brand).applink;
  const chat = encodeURIComponent(chatId);
  const thread = encodeURIComponent(threadId);
  return `https://${host}/client/thread/open?open_chat_id=${chat}&open_thread_id=${thread}&openchatid=${chat}&openthreadid=${thread}&thread_position=-1`;
}
