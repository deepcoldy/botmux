import type { BotConfig } from '../bot-registry.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { resolveOwnerUserToken } from '../utils/user-token.js';
import { getOwnerOpenId } from '../bot-registry.js';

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
 * 飞书标签（feed group）owner 用户授权类业务码：owner 的 user token 被吊销/
 * 过期，或该 token 缺少标签 scope 时，飞书在 HTTP 200 信封里返回这些码
 * （`userApi` 会把它们包成 `FeedGroupApiError('feishu_<code>', 200)`）。
 * 码表与 `src/services/feed-group-tagger.ts` 的 AUTH_ERROR_CODES 同源——
 * 同一业务域里那张表用于标签自愈时区分「授权失败」与「标签不存在」。
 * 只放高置信度授权码；99991663 这类语境敏感码（应用凭据无效/限流）不放，
 * 避免把应用级或瞬时问题误导向「用户重新授权飞书标签」。
 */
export const FEED_GROUP_USER_AUTH_CODES: readonly number[] = [99991672, 99991679, 20027, 20005];

/**
 * 一个 feed-groups 错误码是否表示「需要 owner 重新做飞书标签用户授权」。
 * 覆盖两种形态：本地无 token 的 `user_login_required`，以及上游信封码
 * `feishu_<数字>` 命中高置信授权码集合。
 */
export function isFeedGroupUserAuthCode(code: unknown): boolean {
  if (code === 'user_login_required') return true;
  if (typeof code === 'number') return FEED_GROUP_USER_AUTH_CODES.includes(code);
  if (typeof code === 'string') {
    const match = /^feishu_(\d+)$/.exec(code);
    return !!match && FEED_GROUP_USER_AUTH_CODES.includes(Number(match[1]));
  }
  return false;
}

/** 一个抛出值是否为「需要重新授权飞书标签」的 FeedGroupApiError。 */
export function isFeedGroupUserAuthError(error: unknown): error is FeedGroupApiError {
  return error instanceof FeedGroupApiError && isFeedGroupUserAuthCode(error.code);
}

type ApiEnvelope = {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
};

async function userApi(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'ownerOpenId'>,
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
  const token = await resolveOwnerUserToken(bot.larkAppId, bot.larkAppSecret, brand, ownerOpenId, bot.openApiBaseUrl);
  if (!token) throw new FeedGroupApiError('尚未获得飞书标签权限，请点击「立即授权」按钮进行授权。', 'user_login_required', 401);
  const response = await fetchImpl(`${larkHosts(brand, bot.openApiBaseUrl).openApi}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
      ...init.headers,
    },
  });
  const envelope = await response.json().catch(() => ({})) as ApiEnvelope;
  if (!response.ok || (typeof envelope.code === 'number' && envelope.code !== 0)) {
    const code = envelope.code ? `feishu_${envelope.code}` : `http_${response.status}`;
    throw new FeedGroupApiError(envelope.msg || `飞书标签接口请求失败（${code}）`, code, response.status || 502);
  }
  return (envelope.data ?? envelope) as Record<string, unknown>;
}

/** List all live native Feishu/Lark conversation labels for the authorized user. */
export async function listFeedGroups(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl'>,
  fetchImpl: typeof fetch = fetch,
): Promise<FeedGroup[]> {
  const groups: FeedGroup[] = [];
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({ page_size: '50', page_token: pageToken });
    const data = await userApi(bot, `/open-apis/im/v1/groups?${query}`, { method: 'GET' }, fetchImpl);
    for (const raw of Array.isArray(data.groups) ? data.groups : []) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.group_id !== 'string' || typeof item.name !== 'string') continue;
      groups.push({ groupId: item.group_id, name: item.name, type: String(item.type ?? 'normal') });
    }
    if (data.has_more !== true || typeof data.page_token !== 'string' || !data.page_token) break;
    pageToken = data.page_token;
  }
  return groups;
}

export async function createFeedGroup(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl'>,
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
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl'>,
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
