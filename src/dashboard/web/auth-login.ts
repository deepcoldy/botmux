/** Build the platform SSO jump while preserving only the current SPA hash. */
export function dashboardLoginHref(
  platformLoginUrl: string | undefined,
  hash: string,
): string | undefined {
  if (!platformLoginUrl) return undefined;
  try {
    const url = new URL(platformLoginUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const route = hash.startsWith('#/') && hash.length <= 4_096 && !/[\u0000-\u001f\u007f]/.test(hash)
      ? hash
      : '#/';
    url.searchParams.set('next', `/${route}`);
    return url.toString();
  } catch {
    return undefined;
  }
}

export function dashboardManagementError(response: Pick<Response, 'status' | 'headers'>): string | undefined {
  if (response.status !== 401) return undefined;
  const scope = response.headers.get('x-botmux-auth-scope');
  if (scope !== 'dashboard' && scope !== 'workbench') return undefined;
  const reason = scope === 'workbench' ? '当前登录仅有工作台权限。' : 'Dashboard 管理登录缺失或已失效。';
  return reason + '请在运行 BotMux 的电脑执行 botmux dashboard current，打开第一行链接重新登录。';
}
