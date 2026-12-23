export type FetchUnauthorizedAction =
  | { kind: 'ignore' }
  | { kind: 'auth-expired'; loginUrl?: string }
  | { kind: 'readonly-toast' };

const PLUGIN_SERVICE_PROXY_PATH_RE = /^\/api\/plugins\/[^/]+\/service(?:\/|$)/;

/**
 * Decide how the Dashboard SPA's global `fetch` wrapper reacts to a `401`
 * response:
 * - Cross-origin 401s are ignored (never open Dashboard login overlays or honor
 *   cross-origin `x-botmux-login-url`).
 * - Same-origin 401s from `/api/plugins/:id/service/*` carrying
 *   `x-botmux-plugin-proxy: 1` came from the upstream plugin service, not
 *   Dashboard session expiry, so pass them straight to the plugin caller.
 * - `x-botmux-auth-scope: workbench` denials are narrow Workbench identities.
 * - `x-botmux-auth-scope: feishu-user` on `/api/feed-groups` is a missing/
 *   revoked Feishu label user OAuth, handled by the label dialog's own
 *   authorize button, not the Dashboard login overlay.
 * - Unmarked 401s (excluding the scoped denials above) indicate Dashboard
 *   session expiry or read-only mode.
 */
export function classifyFetchUnauthorized(params: {
  input: RequestInfo | URL;
  init?: RequestInit;
  response: Pick<Response, 'status' | 'headers'>;
  locationHref: string;
  publicReadOnly: boolean;
}): FetchUnauthorizedAction {
  const { input, init, response, locationHref, publicReadOnly } = params;
  if (response.status !== 401) return { kind: 'ignore' };

  let sameOrigin = true;
  let pathname = '';
  try {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input?.url ?? '';
    const resolved = new URL(rawUrl, locationHref);
    const base = new URL(locationHref);
    sameOrigin = resolved.origin === base.origin;
    pathname = resolved.pathname;
  } catch {
    sameOrigin = true;
  }
  if (!sameOrigin) return { kind: 'ignore' };

  if (
    PLUGIN_SERVICE_PROXY_PATH_RE.test(pathname)
    && response.headers.get('x-botmux-plugin-proxy') === '1'
  ) {
    return { kind: 'ignore' };
  }
  if (response.headers.get('x-botmux-auth-scope') === 'workbench') {
    return { kind: 'ignore' };
  }
  // /api/feed-groups 的 401 user_login_required 表示「飞书标签的 owner 用户授权」
  // 缺失或已被上游吊销，Dashboard 登录本身仍然有效；该失败由标签对话框自己的
  // 「立即授权」入口处理，不能弹 Dashboard 登录失效遮罩。服务端只对这个路由的
  // 授权类 401 打 feishu-user scope，且这里再用路径收窄，避免豁免扩散。
  if (
    response.headers.get('x-botmux-auth-scope') === 'feishu-user'
    && pathname === '/api/feed-groups'
  ) {
    return { kind: 'ignore' };
  }

  const loginUrl = response.headers.get('x-botmux-login-url') ?? undefined;
  const fallbackMethod = typeof Request !== 'undefined' && input instanceof Request
    ? input.method
    : 'GET';
  const method = (init?.method ?? fallbackMethod).toUpperCase();
  const isRead = method === 'GET' || method === 'HEAD';
  if (loginUrl || (isRead && !publicReadOnly)) {
    return { kind: 'auth-expired', ...(loginUrl ? { loginUrl } : {}) };
  }
  return { kind: 'readonly-toast' };
}
