import type { BotConfig } from '../../bot-registry.js';
import { larkHosts, normalizeBrand } from '../../im/lark/lark-runtime-hosts.js';
import {
  createLarkRequestExecutor, larkRequestIdentityFromBot,
} from '../../im/lark/hosted/request-executor.js';
import {
  createOpenPlatformApiClient, extractOpenPlatformRedirectUrls, extractOpenPlatformScopeEntries,
  prepareFeishuWebSession, type OpenPlatformScopeEntry,
} from '../../setup/open-platform-automation.js';
import { resolveOAuthRedirectUri } from '../../utils/user-token.js';
import { larkScopeSatisfies } from '../../utils/lark-scope-match.js';
import { authorizationScopes, ONCALL_APP_SCOPES, requiredScopes, type OncallSelfImprovementConfig } from './policy.js';
import { z } from 'zod';

const names: Record<string, { zh: string; en: string }> = {
  'im:message.group_msg': { zh: '读取群历史消息（机器人身份）', en: 'Read group history as the bot' },
  'im:message:readonly': { zh: '获取单聊、群组消息', en: 'Read direct and group messages' },
  'im:message.group_msg:get_as_user': { zh: '以用户身份获取群聊消息', en: 'Read group messages as a user' },
  'offline_access': { zh: '持续访问已授权的数据', en: 'Maintain access to authorized data' },
  'im:chat.members:write_only': { zh: '邀请机器人入群（自动跟随）', en: 'Invite the bot to groups (auto-follow)' },
  'im:chat:read': { zh: '查看群信息', en: 'Read group information' },
};

type ScopeStatus = 'granted' | 'missing' | 'pending_publication' | 'unknown';
export interface AuthorizationScope {
  scope: string;
  followOnly?: boolean;
  name: { zh: string; en: string };
  status: ScopeStatus;
  url: string | null;
}
export interface AuthorizationDiagnostics {
  /** Tenant scopes used by Bot-owned history reads. */
  appPermissions: { status: ScopeStatus; scopes: AuthorizationScope[] };
  /** Owner scopes used only for expansion listing and optional auto-follow. */
  userPermissions: { status: ScopeStatus; scopes: AuthorizationScope[] };
  redirect: { status: 'configured' | 'missing' | 'unknown'; url: string | null; settingsUrl: string | null };
  publication: { status: 'published' | 'unpublished' | 'draft' | 'in_review' | 'unknown' };
}

const consoleVersions = z.object({ code: z.literal(0), data: z.object({ versions: z.array(z.object({ versionStatus: z.number() })) }) });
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

function consoleScopeStatus(entries: OpenPlatformScopeEntry[] | undefined, scope: string,
  tokenType: 'user' | 'tenant'): ScopeStatus {
  const statuses = new Set(entries?.filter(entry => larkScopeSatisfies(scope, entry.name)
      && (tokenType === 'user' ? entry.bucket !== 'tenant' : entry.bucket !== 'user'))
    .flatMap(entry => {
      const status = tokenType === 'user'
        ? entry.userStatus ?? (entry.bucket === 'user' && entry.tenantStatus === undefined ? entry.status : undefined)
        : entry.tenantStatus ?? (entry.bucket === 'tenant' && entry.userStatus === undefined ? entry.status : undefined);
      return status === undefined ? [] : [status];
    }));
  if (statuses.has(5)) return 'granted';
  if (statuses.has(1) || statuses.has(3) || statuses.has(6)) return 'pending_publication';
  return statuses.size === 1 && statuses.has(0) ? 'missing' : 'unknown';
}

function permissionStatus(scopes: AuthorizationScope[]): ScopeStatus {
  return scopes.some(s => s.status === 'missing') ? 'missing'
    : scopes.some(s => s.status === 'pending_publication') ? 'pending_publication'
      : scopes.every(s => s.status === 'granted') ? 'granted' : 'unknown';
}

/** Read-only tenant/user authorization status; an unavailable or ambiguous response never means missing. */
export async function oncallAuthorizationDiagnostics(bot: BotConfig, settings: OncallSelfImprovementConfig,
  source: 'local' | 'platform' | undefined, { readConsole = readConsoleSnapshot,
    signal = AbortSignal.timeout(8000), createExecutor = createLarkRequestExecutor,
  }: { readConsole?: typeof readConsoleSnapshot; signal?: AbortSignal; createExecutor?: typeof createLarkRequestExecutor } = {},
): Promise<AuthorizationDiagnostics> {
  const brand = normalizeBrand(bot.brand);
  const hosts = larkHosts(brand, bot.openApiBaseUrl);
  const app = `${hosts.console}/app/${encodeURIComponent(bot.larkAppId)}`;
  const requestedUsers = authorizationScopes(settings, bot.ownerGroupFollow);
  const redirectUrl = requestedUsers.length && source === 'local' ? resolveOAuthRedirectUri() : null;
  async function readTenantScopes() {
    try {
      const executor = createExecutor(larkRequestIdentityFromBot(bot));
      const prepared = await executor.prepare({ signal, redirect: 'error' });
      if (!prepared.ok) return;
      const result = tenantScopes.safeParse(await executor.requestJson({
        path: '/open-apis/application/v6/scopes', redirect: 'error', signal,
      }));
      if (result.success) return result.data.data.scopes;
    } catch { /* Readback is optional; do not infer absence from a failed request. */ }
  }
  const [rows, consoleSnapshot] = await Promise.all([readTenantScopes(), source !== 'platform' && brand === 'feishu'
    && bot.larkTransport?.mode !== 'hosted' ? readConsole(bot.larkAppId, signal).catch(() => undefined) : undefined]);
  const buildScope = (scope: string, tokenType: 'user' | 'tenant'): AuthorizationScope => {
    const matching = rows?.filter(row => larkScopeSatisfies(scope, row.scope_name));
    let status = consoleScopeStatus(consoleSnapshot?.scopes, scope, tokenType);
    // A platform user grant belongs to the platform's own Feishu application,
    // not this bound app. Its user bucket cannot prove either grant or absence.
    const boundAppRowsApply = tokenType === 'tenant' || source === 'local';
    if (boundAppRowsApply && matching?.some(row => row.scope_type === tokenType && (row.grant_status === 1 || row.grant_status === 2))) {
      status = 'granted';
    } else if (boundAppRowsApply && status === 'unknown' && matching && matching.every(row => row.scope_type !== undefined)) {
      status = 'missing';
    }
    return { scope, ...(tokenType === 'user' && !requiredScopes(settings).includes(scope) ? { followOnly: true } : {}),
      name: names[scope] ?? { zh: scope, en: scope }, status,
      url: source !== 'platform' ? `${app}/auth?q=${encodeURIComponent(scope)}&op_from=openapi&token_type=${tokenType}` : null };
  };
  const appScopes = ONCALL_APP_SCOPES.map(scope => buildScope(scope, 'tenant'));
  const userScopes = requestedUsers.map(scope => buildScope(scope, 'user'));
  return {
    appPermissions: { status: permissionStatus(appScopes), scopes: appScopes },
    userPermissions: { status: permissionStatus(userScopes), scopes: userScopes },
    redirect: { status: redirectUrl && consoleSnapshot?.redirects
      ? consoleSnapshot.redirects.includes(redirectUrl) ? 'configured' : 'missing' : 'unknown', url: redirectUrl,
      settingsUrl: requestedUsers.length && source !== 'platform' ? `${app}/safe` : null },
    publication: { status: consoleSnapshot?.publication ?? 'unknown' },
  };
}
