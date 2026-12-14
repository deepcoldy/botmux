import type { BotConfig } from '../../bot-registry.js';
import { fetchTenantAccessToken } from '../../im/lark/lark-auth.js';
import { larkHosts, normalizeBrand } from '../../im/lark/lark-runtime-hosts.js';
import {
  createOpenPlatformApiClient, extractOpenPlatformRedirectUrls, extractOpenPlatformScopeEntries,
  prepareFeishuWebSession, type OpenPlatformScopeEntry,
} from '../../setup/open-platform-automation.js';
import { resolveOAuthRedirectUri } from '../../utils/user-token.js';
import { larkScopeSatisfies } from '../../utils/lark-scope-match.js';
import { authorizationScopes, requiredScopes, type OncallSelfImprovementConfig } from './policy.js';
import { z } from 'zod';

const names: Record<string, { zh: string; en: string }> = {
  'im:message:readonly': { zh: '获取单聊、群组消息', en: 'Read direct and group messages' },
  'im:message.group_msg:get_as_user': { zh: '以用户身份获取群聊消息', en: 'Read group messages as a user' },
  'offline_access': { zh: '持续访问已授权的数据', en: 'Maintain access to authorized data' },
  'im:chat.members:write_only': { zh: '邀请机器人入群（自动跟随）', en: 'Invite the bot to groups (auto-follow)' },
  'im:chat:read': { zh: '查看群信息', en: 'Read group information' },
};

type ScopeStatus = 'granted' | 'missing' | 'pending_publication' | 'unknown';
export interface AuthorizationDiagnostics {
  appPermissions: { status: ScopeStatus; scopes: Array<{
    scope: string; followOnly?: boolean; name: { zh: string; en: string }; status: ScopeStatus; url: string | null;
  }> };
  redirect: { status: 'configured' | 'missing' | 'unknown'; url: string | null; settingsUrl: string | null };
  publication: { status: 'published' | 'unpublished' | 'draft' | 'in_review' | 'unknown' };
}

const consoleVersions = z.object({ code: z.literal(0), data: z.object({ versions: z.array(z.object({ versionStatus: z.number() })) }) });
const tenantToken = z.object({ code: z.literal(0), tenant_access_token: z.string().min(1) });
const tenantScopes = z.object({ code: z.literal(0), data: z.object({ scopes: z.array(z.object({
  scope_name: z.string(), scope_type: z.enum(['user', 'tenant']).optional(), grant_status: z.number(),
})) }) });

interface ConsoleSnapshot {
  redirects: string[] | null;
  scopes: OpenPlatformScopeEntry[];
  publication: AuthorizationDiagnostics['publication']['status'];
}

async function readConsoleSnapshot(appId: string, signal: AbortSignal): Promise<ConsoleSnapshot | undefined> {
  const fetchImpl: typeof fetch = (input, init) => fetch(input, { ...init, signal });
  const session = await prepareFeishuWebSession({ disableQrLogin: true, disableBytedcliFallback: true, fetchImpl, signal });
  if (!session.ok) return;
  const client = await createOpenPlatformApiClient(session.cookies, { fetchImpl, signal });
  if (!client.ok) return;
  const read = (resource: string) => client.client.postJsonIdempotent(`/developers/v1/${resource}/${encodeURIComponent(appId)}`, {})
    .catch(() => undefined);
  const [safe, scopes, versions] = await Promise.all([read('safe_setting'), read('scope/all'), read('app_version/list')]);
  const result = consoleVersions.safeParse(versions);
  const statuses = result.success ? result.data.data.versions.map(version => version.versionStatus) : undefined;
  const publication = statuses?.includes(1) ? 'in_review' : statuses?.includes(0) ? 'draft'
    : statuses?.includes(2) ? 'published' : statuses?.length === 0 ? 'unpublished' : 'unknown';
  return { redirects: extractOpenPlatformRedirectUrls(safe), scopes: extractOpenPlatformScopeEntries(scopes), publication };
}

function consoleUserScopeStatus(entries: OpenPlatformScopeEntry[] | undefined, scope: string): ScopeStatus {
  const statuses = new Set(entries?.filter(entry => larkScopeSatisfies(scope, entry.name) && entry.bucket !== 'tenant')
    .flatMap(entry => {
      const status = entry.userStatus ?? (entry.bucket === 'user' && entry.tenantStatus === undefined ? entry.status : undefined);
      return status === undefined ? [] : [status];
    }));
  if (statuses.has(5)) return 'granted';
  if (statuses.has(1) || statuses.has(3) || statuses.has(6)) return 'pending_publication';
  return statuses.size === 1 && statuses.has(0) ? 'missing' : 'unknown';
}

/** Read-only tenant authorization status; an unavailable or ambiguous response never means missing. */
export async function oncallAuthorizationDiagnostics(bot: BotConfig, settings: OncallSelfImprovementConfig,
  source: 'local' | 'platform' | undefined, { fetcher = fetch, readConsole = readConsoleSnapshot,
    signal = AbortSignal.timeout(8000) }: { fetcher?: typeof fetch; readConsole?: typeof readConsoleSnapshot; signal?: AbortSignal } = {},
): Promise<AuthorizationDiagnostics> {
  const brand = normalizeBrand(bot.brand);
  const hosts = larkHosts(brand, bot.openApiBaseUrl);
  const app = `${hosts.console}/app/${encodeURIComponent(bot.larkAppId)}`;
  const requested = authorizationScopes(settings, bot.ownerGroupFollow);
  const redirectUrl = source === 'local' ? resolveOAuthRedirectUri() : null;
  async function readTenantScopes() {
    if (source !== 'local') return;
    try {
      let tenantAccessToken: string | undefined;
      if (bot.clientAssertion) {
        const res = await fetchTenantAccessToken({
          appId: bot.larkAppId,
          brand,
          openApiBaseUrl: bot.openApiBaseUrl,
          clientAssertion: bot.clientAssertion,
          signal,
          redirect: 'error',
          fetchFn: fetcher,
        });
        if (!res.ok || !res.token) return;
        tenantAccessToken = res.token;
      } else {
        const token = tenantToken.safeParse(await fetcher(`${hosts.openApi}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ app_id: bot.larkAppId, app_secret: bot.larkAppSecret }), signal,
        }).then(r => r.json()));
        if (!token.success) return;
        tenantAccessToken = token.data.tenant_access_token;
      }
      const result = tenantScopes.safeParse(await fetcher(`${hosts.openApi}/open-apis/application/v6/scopes`, {
        redirect: 'error', headers: { authorization: `Bearer ${tenantAccessToken}` }, signal,
      }).then(r => r.json()));
      if (result.success) return result.data.data.scopes;
    } catch { /* Readback is optional; do not infer absence from a failed request. */ }
  }
  const [rows, consoleSnapshot] = await Promise.all([readTenantScopes(), source === 'local' && brand === 'feishu'
    ? readConsole(bot.larkAppId, signal).catch(() => undefined) : undefined]);
  const scopes = requested.map(scope => {
    const matching = rows?.filter(row => larkScopeSatisfies(scope, row.scope_name));
    let status = consoleUserScopeStatus(consoleSnapshot?.scopes, scope);
    if (matching?.some(row => row.scope_type === 'user' && (row.grant_status === 1 || row.grant_status === 2))) {
      status = 'granted';
    } else if (status === 'unknown' && matching && matching.every(row => row.scope_type !== undefined)) {
      status = 'missing';
    }
    return { scope, ...(!requiredScopes(settings).includes(scope) ? { followOnly: true } : {}), name: names[scope] ?? { zh: scope, en: scope }, status,
      url: source === 'local' ? `${app}/auth?q=${encodeURIComponent(scope)}&op_from=openapi&token_type=user` : null };
  });
  return {
    appPermissions: { status: scopes.some(s => s.status === 'missing') ? 'missing'
      : scopes.some(s => s.status === 'pending_publication') ? 'pending_publication'
      : scopes.every(s => s.status === 'granted') ? 'granted' : 'unknown', scopes },
    redirect: { status: redirectUrl && consoleSnapshot?.redirects
      ? consoleSnapshot.redirects.includes(redirectUrl) ? 'configured' : 'missing' : 'unknown', url: redirectUrl,
      settingsUrl: source === 'local' ? `${app}/safe` : null },
    publication: { status: consoleSnapshot?.publication ?? 'unknown' },
  };
}
