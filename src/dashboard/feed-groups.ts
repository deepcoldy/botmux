import type { BotConfig } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { resolveOwnerUserToken } from '../utils/user-token.js';
import { getOwnerOpenId } from '../bot-registry.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';

export const FEED_GROUP_SCOPES = ['im:feed_group_v1:read', 'im:feed_group_v1:write'] as const;

export interface FeedGroup {
  groupId: string;
  name: string;
  type: string;
}

export class FeedGroupApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

/**
 * 飞书标签读取走的是 owner 的 user_access_token。这里按「正确的补救动作」
 * 对授权类错误分类，而不是复用宽泛的权限码桶：`feed-group-tagger` 的
 * AUTH_ERROR_CODES 服务于缓存安全（授权/权限错误绝不能当成「标签不存在」），
 * 把 app scope、user scope、token 失效混在一起；若把它们都导向「立即授权」，
 * 应用未开通 scope（99991672）或授权页 scope 未开通（20027）的用户会陷入
 * 重复 OAuth 也无法成功的循环。
 *
 * 码语义以飞书通用错误码文档与仓库 `src/im/lark/lark-errors.ts` 的具名常量
 * 为准（R3 复审 6238817355 逐项核对官方文档后定稿）：
 * - 99991677：user_access_token 已过期，需更新/重新授权；
 * - 99991679：用户未授予所需权限，应请用户重新授权（OAuth 带 FEED_GROUP_SCOPES）；
 * - 20005：access token 无效（本路径即 owner user token）；
 * - 99991668：user_access_token 异常，但文档同时说明可能是「该接口不支持
 *   user_access_token」——只有 message 明确指向 token 无效/失效时才恢复，
 *   含 "not support / 不支持" 时属接口/配置错误。
 * 明确排除：99991672（应用未申请 API 权限，应用配置）、20027（授权页未开通
 * 所请求 scope，见 src/utils/user-token.ts）、HTTP 403（资源撤回/跨租户等，
 * 见 src/im/lark/client.ts 的 401/403 区分）、限流与语境敏感码。
 */
const FEED_GROUP_USER_TOKEN_REAUTH_CODES: ReadonlySet<number> = new Set([
  99991677, // user token 过期
  99991679, // 用户身份缺 scope（LARK_CODE_USER_SCOPE_MISSING）
  20005,    // access token 无效
]);

/** 99991668 的 message 只有明确说 user token 无效/失效时才算 token 问题。 */
function isInvalidUserTokenMessage(message: unknown): boolean {
  const text = typeof message === 'string' ? message : '';
  if (/not\s*support|不支持/i.test(text)) return false;
  return /invalid|expired|无效|失效|过期/i.test(text)
    && /user|access[_\s-]?token|用户.{0,6}token|token.{0,6}用户/i.test(text);
}

/** 从 FeedGroupApiError.code（`user_login_required` / `feishu_<n>` /
 *  `http_<status>` 形态）或裸数字中提取飞书业务码。 */
function extractFeishuCode(code: unknown): number | undefined {
  if (typeof code === 'number') return code;
  if (typeof code === 'string') {
    const match = /^feishu_(\d+)$/.exec(code);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * 错误码是否表示「owner 的飞书用户授权需要重做」。99991668 需连同上游
 * message 一起判定；无业务码的直接 HTTP 401（`http_401`）是 token 传输层
 * 失效，同 `src/im/lark/client.ts` 的口径。
 */
export function isFeedGroupUserAuthCode(code: unknown, message?: unknown): boolean {
  if (code === 'user_login_required') return true;
  if (code === 'http_401') return true;
  const numeric = extractFeishuCode(code);
  if (numeric === undefined) return false;
  if (FEED_GROUP_USER_TOKEN_REAUTH_CODES.has(numeric)) return true;
  if (numeric === 99991668) return isInvalidUserTokenMessage(message);
  return false;
}

/**
 * 一个抛出值是否为「需要 owner 重新做飞书标签用户授权」的 FeedGroupApiError。
 * 结构化业务码按语义判定；HTTP 401 仅在没有更具体业务码时按 token 失效处理
 * （若带 99991672 等业务码，以码语义为准，不被状态码 blanket 覆盖）；
 * HTTP 403 永远不在此列。
 */
export function isFeedGroupUserAuthError(error: unknown): error is FeedGroupApiError {
  if (!(error instanceof FeedGroupApiError)) return false;
  if (error.code === 'user_login_required') return true;
  if (isFeedGroupUserAuthCode(error.code, error.message)) return true;
  if (error.status === 401 && extractFeishuCode(error.code) === undefined && error.code !== 'http_401') {
    return true;
  }
  return false;
}

type ApiEnvelope = {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
};

/**
 * 读取飞书响应信封。不能用 `response.json().catch(() => ({}))`：上游 200
 * 响应体中途断流或返回非 JSON 时会得到 `{}`，调用方把它当成「成功但没有
 * groups」，`listFeedGroups` 于是返回权威空列表，把已有标签在 Dashboard 上
 * 显示成空（R3 复审 6238817355 探针复现的既存边界问题，与本 PR「失败不得
 * 画成空状态」同一产品边界）。
 * - 非 2xx 且体不可解析：返回 `{}`，交给下面的 `!response.ok` 分支按 HTTP
 *   状态构造错误；
 * - 2xx 体不是合法 JSON（SyntaxError）或 body 流中断（其它异常）：抛
 *   FeedGroupApiError，由路由按读取失败展示，绝不落成空数据。
 */
async function readFeedGroupEnvelope(response: Response): Promise<ApiEnvelope> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError && !response.ok) return {};
    // 上游响应无法解析/传输中断属于网关失败：用 502，不能继承上游的 200/204
    // 成功状态——204 的无 body 语义会把这里构造的错误体整个吞掉。
    throw new FeedGroupApiError(
      error instanceof SyntaxError
        ? '飞书标签接口返回了无法解析的响应。'
        : '飞书标签接口响应体读取中断，请重试。',
      error instanceof SyntaxError ? 'feed_group_invalid_response' : 'feed_group_stream_failed',
      502,
    );
  }
  return (parsed ?? {}) as ApiEnvelope;
}

async function userApi(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport' | 'brand' | 'openApiBaseUrl' | 'ownerOpenId' | 'clientAssertion'>,
  path: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const brand = normalizeBrand(bot.brand);
  // 「消息分组」只存在于某个人的收件箱里 —— 始终用 owner 本人的 token。
  //
  // owner 优先从注册表派生（resolvedAllowedUsers 的首个 ou_），`ownerOpenId`
  // 只作兜底：那是 bots.json 里的原始字段，实际部署里几乎没人填。token 现在按人
  // 存，owner 解析不出来就等于用一个空 key 去查——查不到，界面显示「未授权」，
  // 而那个人明明刚授权过。
  const ownerOpenId = getOwnerOpenId(bot.larkAppId) ?? bot.ownerOpenId;
  // Dashboard is a separate process from every bot daemon. Reconcile the
  // current config before resolving an expired owner token in this process.
  syncHostedOAuthTransport(bot);
  const token = await resolveOwnerUserToken(
    bot.larkAppId,
    bot.larkAppSecret,
    brand,
    ownerOpenId,
    bot.openApiBaseUrl,
    bot.clientAssertion,
  );
  if (!token) throw new FeedGroupApiError('尚未获得飞书标签权限，请点击「立即授权」按钮进行授权。', 'user_login_required', 401);
  const response = await fetchImpl(`${larkHosts(brand, bot.openApiBaseUrl).openApi}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
      ...init.headers,
    },
  });
  const envelope = await readFeedGroupEnvelope(response);
  if (!response.ok || (typeof envelope.code === 'number' && envelope.code !== 0)) {
    const code = envelope.code ? `feishu_${envelope.code}` : `http_${response.status}`;
    throw new FeedGroupApiError(envelope.msg || `飞书标签接口请求失败（${code}）`, code, response.status || 502);
  }
  return (envelope.data ?? envelope) as Record<string, unknown>;
}

/** 成功信封结构不合法（groups 缺失/非数组、条目或 id/name 类型错误）。 */
export const FEED_GROUP_INVALID_DIRECTORY = 'feed_group_invalid_directory';

/**
 * 严格校验一页 `/im/v1/groups` 成功响应。契约与同域
 * `src/services/chat-feed-groups.ts` 的 groups() 一致：`groups` 必须是数组，
 * 每个条目必须是对象且 `group_id`（非空字符串）/`name`（字符串）合法。
 * 合法的空数组 `{ groups: [] }` 正常返回 []；结构畸形一律抛错，绝不能把
 * 缺失/非法条目过滤成「权威空列表」——那会让 Dashboard 把已有标签显示成空。
 */
function parseFeedGroupPage(data: Record<string, unknown>): FeedGroup[] {
  if (!Array.isArray(data.groups)) {
    throw new FeedGroupApiError('飞书标签接口返回的分组目录格式不正确（缺少 groups 数组）。', FEED_GROUP_INVALID_DIRECTORY, 502);
  }
  const page: FeedGroup[] = [];
  for (const raw of data.groups) {
    if (!raw || typeof raw !== 'object') {
      throw new FeedGroupApiError('飞书标签接口返回了非法的分组条目。', FEED_GROUP_INVALID_DIRECTORY, 502);
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.group_id !== 'string' || !item.group_id || typeof item.name !== 'string') {
      throw new FeedGroupApiError('飞书标签接口返回的分组条目缺少有效的 group_id 或 name。', FEED_GROUP_INVALID_DIRECTORY, 502);
    }
    page.push({ groupId: item.group_id, name: item.name, type: String(item.type ?? 'normal') });
  }
  return page;
}

/** List all live native Feishu/Lark conversation labels for the authorized user. */
export async function listFeedGroups(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport' | 'brand' | 'openApiBaseUrl' | 'clientAssertion'>,
  fetchImpl: typeof fetch = fetch,
): Promise<FeedGroup[]> {
  const groups: FeedGroup[] = [];
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({ page_size: '50', page_token: pageToken });
    const data = await userApi(bot, `/open-apis/im/v1/groups?${query}`, { method: 'GET' }, fetchImpl);
    groups.push(...parseFeedGroupPage(data));
    if (data.has_more !== true || typeof data.page_token !== 'string' || !data.page_token) break;
    pageToken = data.page_token;
  }
  return groups;
}

export async function createFeedGroup(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport' | 'brand' | 'openApiBaseUrl' | 'clientAssertion'>,
  name: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const data = await userApi(bot, '/open-apis/im/v1/groups', {
    method: 'POST',
    body: JSON.stringify({ feed_group_creator: { type: 'normal', name } }),
  }, fetchImpl);
  if (typeof data.group_id !== 'string' || !data.group_id) {
    throw new FeedGroupApiError('飞书创建标签成功，但响应中缺少标签 ID。', 'missing_group_id');
  }
  return data.group_id;
}

export async function addChatToFeedGroup(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport' | 'brand' | 'openApiBaseUrl' | 'clientAssertion'>,
  feedGroupId: string,
  chatId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const data = await userApi(bot, `/open-apis/im/v1/groups/${encodeURIComponent(feedGroupId)}/batch_add_item`, {
    method: 'POST',
    body: JSON.stringify({ items: [{ feed_id: chatId, feed_type: 'chat' }] }),
  }, fetchImpl);
  const failures = Array.isArray(data.failed_items) ? data.failed_items : [];
  if (failures.length > 0) {
    const first = failures[0] as Record<string, unknown>;
    throw new FeedGroupApiError(String(first.error_message ?? '飞书未能把群聊加入标签。'), 'feed_group_add_failed');
  }
}
