const REVERT_DIRECT_APP_ID = /^cli_[A-Za-z0-9]{1,64}$/;

export function openPlatformBaseinfoUrl(appId: string, brand?: string): string {
  const host = brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  return `${host}/app/${encodeURIComponent(appId)}/baseinfo`;
}

export function revertDirectBotDefaultsHash(appId: string): string {
  const params = new URLSearchParams({ bot: appId, action: 'revert-direct' });
  return `#/bot-defaults?${params}`;
}

function validAppId(value: string | null): value is string {
  return value !== null && REVERT_DIRECT_APP_ID.test(value);
}

/** Return the one-shot dialog target carried by a Bot Defaults or legacy hash. */
export function revertDirectAppIdFromHash(hash: string): string | null {
  let params: URLSearchParams;
  if (hash.startsWith('#/bot-defaults?')) {
    params = new URLSearchParams(hash.slice(hash.indexOf('?') + 1));
  } else if (hash.startsWith('#bot=')) {
    params = new URLSearchParams(hash.slice(1));
  } else {
    return null;
  }
  if (params.get('action') !== 'revert-direct') return null;
  const appId = params.get('bot');
  return validAppId(appId) ? appId : null;
}

/**
 * Normalize either platform handoff form before the SPA resolves its route.
 * The query parameter is consumed (and other query flags retained) so refreshes
 * do not unexpectedly reopen a dialog that the user already closed.
 */
export function normalizeRevertDirectLocation(
  search: string,
  hash: string,
): { search: string; hash: string } | null {
  const query = new URLSearchParams(search);
  const fromSearch = query.get('revertDirect');
  if (validAppId(fromSearch)) {
    query.delete('revertDirect');
    const rest = query.toString();
    return { search: rest ? `?${rest}` : '', hash: revertDirectBotDefaultsHash(fromSearch) };
  }
  if (hash.startsWith('#bot=')) {
    const appId = revertDirectAppIdFromHash(hash);
    if (appId) return { search, hash: revertDirectBotDefaultsHash(appId) };
  }
  return null;
}
