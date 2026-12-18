import { setTimeout as sleep } from 'node:timers/promises';
import type { BotConfig } from '../../bot-registry.js';
import { boundLarkPlatformPolicy } from '../../core/lark-tool-platform-credential.js';
import { larkHosts, normalizeBrand } from '../../im/lark/lark-runtime-hosts.js';
import {
  buildAppVersionCreatePayload, buildScopeUpdatePayload, createOpenPlatformApiClient, DEFAULT_REVIEW_SETTLE_DELAYS_MS,
  extractOpenPlatformScopeEntries, extractVersionId, findInReviewVersionId, findUncommittedDraftVersionId,
  inspectCachedFeishuOpenPlatformSession, mapManifestScopesToOpenPlatformIds, nextAppVersion,
  openPlatformUnderReview, prepareFeishuWebSession, withOpenPlatformAppLock, writeRedirectWhitelist,
} from '../../setup/open-platform-automation.js';
import { parseOnlineVisibility, VisibilityParseError } from '../../setup/open-platform-visibility.js';
import { oncallAuthorizationDiagnostics } from './authorization-diagnostics.js';
import type { OncallSelfImprovementConfig } from './policy.js';
import { z } from 'zod';

const versionsSchema = z.object({ code: z.literal(0), data: z.object({ versions: z.array(z.object({
  versionId: z.string().optional(), version_id: z.string().optional(), id: z.string().optional(), versionStatus: z.number(),
})) }) });
const defaultDeps = {
  diagnose: oncallAuthorizationDiagnostics,
  inspect: inspectCachedFeishuOpenPlatformSession,
  async open(signal: AbortSignal) {
    const fetchImpl: typeof fetch = (input, init) => fetch(input, { ...init, signal });
    const prepared = await prepareFeishuWebSession({ fetchImpl, signal, disableQrLogin: true, disableBytedcliFallback: true });
    return prepared.ok ? createOpenPlatformApiClient(prepared.cookies, { fetchImpl, signal }) : null;
  },
  lock: withOpenPlatformAppLock,
};

type RepairResult = { ok: true; state: 'published' | 'unchanged' }
  | { ok: false; reason: 'session_required' | 'under_review' | 'pending_approval' | 'diagnostics_unavailable'
    | 'visibility_unreadable' | 'scope_unavailable' | 'redirect_unverified' | 'publication_unverified' | 'repair_failed' | 'platform_only';
    manualUrl: string };

export async function repairOncallPermissions({ bot, settings, current }: {
  bot: BotConfig; settings: OncallSelfImprovementConfig; current: () => boolean;
}, deps: typeof defaultDeps & { reviewSettleDelaysMs?: readonly number[] } = defaultDeps): Promise<RepairResult> {
  const appId = bot.larkAppId;
  const encodedId = encodeURIComponent(appId);
  let manualUrl = `${larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).console}/app/${encodedId}/auth?token_type=tenant`;
  const fail = (reason: Extract<RepairResult, { ok: false }>['reason']): RepairResult => ({ ok: false, reason, manualUrl });
  if (boundLarkPlatformPolicy(bot) === 'platform-only') return fail('platform_only');
  const signal = AbortSignal.timeout(24_000);
  function assertCurrent() {
    signal.throwIfAborted();
    if (!current()) throw new Error('configuration_changed');
  }
  return deps.lock(appId, async () => {
    try {
      assertCurrent();
      const diagnostic = await deps.diagnose(bot, settings, 'local', { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
      const requestedTenant = diagnostic.appPermissions.scopes.filter(item => item.status === 'missing');
      const requestedUser = diagnostic.userPermissions.scopes.filter(item => item.status === 'missing');
      const requested = [...requestedTenant, ...requestedUser];
      const staged = [...diagnostic.appPermissions.scopes, ...diagnostic.userPermissions.scopes]
        .some(item => item.status === 'pending_publication');
      const needsUser = diagnostic.userPermissions.scopes.length > 0;
      if (!requestedTenant.length && requestedUser.length) {
        manualUrl = `${larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).console}/app/${encodedId}/auth?token_type=user`;
      }
      const redirect = needsUser && diagnostic.redirect.status === 'missing' ? diagnostic.redirect.url : null;
      if (diagnostic.publication.status === 'in_review') return fail('under_review');
      if (!requested.length && !staged && !redirect && diagnostic.publication.status !== 'unpublished') {
        return diagnostic.appPermissions.status === 'granted'
          && (!needsUser || diagnostic.userPermissions.status === 'granted' && diagnostic.redirect.status === 'configured')
          ? { ok: true, state: 'unchanged' } : fail('diagnostics_unavailable');
      }
      const fetchImpl: typeof fetch = (input, init) => fetch(input, { ...init, signal });
      const inspection = await deps.inspect({ fetchImpl });
      if (!inspection.ok) return fail('session_required');
      const opened = await deps.open(signal);
      if (!opened?.ok || opened.identity?.userId !== inspection.identity.userId
        || opened.identity.tenantId !== inspection.identity.tenantId) return fail('session_required');
      const read = (path: string) => opened.client.postJsonIdempotent(path, {}, { signal });
      const write = (path: string, body?: unknown) => {
        assertCurrent();
        return opened.client.postJson(path, body, { signal });
      };
      const versionPath = `/developers/v1/app_version/list/${encodedId}`;
      const versionList = await read(versionPath);
      if (!versionsSchema.safeParse(versionList).success) return fail('publication_unverified');
      if (findInReviewVersionId(versionList)) return fail('under_review');
      const draftId = findUncommittedDraftVersionId(versionList);
      const visibility = draftId ? undefined : parseOnlineVisibility(await read(`/developers/v1/visible/online/${encodedId}`));
      if (requested.length) {
        const catalog = extractOpenPlatformScopeEntries(await read(`/developers/v1/scope/all/${encodedId}`));
        const mapped = mapManifestScopesToOpenPlatformIds({ scopes: {
          tenant: requestedTenant.map(item => item.scope), user: requestedUser.map(item => item.scope),
        } }, catalog);
        if (mapped.missingTenantScopes.length || mapped.missingUserScopes.length) return fail('scope_unavailable');
        await write(`/developers/v1/scope/update/${encodedId}`, buildScopeUpdatePayload(appId, mapped));
      }
      if (redirect) {
        const whitelist = await writeRedirectWhitelist((path, body) => path.includes('/update/') ? write(path, body) : read(path), appId, [redirect]);
        if (!whitelist.redirectUrls.includes(redirect)) return fail('redirect_unverified');
      }
      const versionId = draftId ?? extractVersionId(await write(`/developers/v1/app_version/create/${encodedId}`, {
        ...buildAppVersionCreatePayload(nextAppVersion(versionList)), ...visibility,
      }));
      if (!versionId) return fail('publication_unverified');
      await write(`/developers/v1/publish/commit/${encodedId}/${encodeURIComponent(versionId)}`, { clientId: appId });
      const readCommittedStatus = async () => {
        assertCurrent();
        const after = versionsSchema.safeParse(await read(versionPath));
        assertCurrent();
        return after.success ? after.data.data.versions.find(row => (row.versionId ?? row.version_id ?? row.id) === versionId)?.versionStatus : undefined;
      };
      let status = await readCommittedStatus();
      for (const delay of deps.reviewSettleDelaysMs ?? DEFAULT_REVIEW_SETTLE_DELAYS_MS) {
        if (status !== 1) break;
        assertCurrent();
        await sleep(delay, undefined, { signal });
        status = await readCommittedStatus();
      }
      if (status === 2) return { ok: true, state: 'published' };
      return fail(status === 1 ? 'pending_approval' : 'publication_unverified');
    } catch (error) {
      if (error instanceof Error && error.message === 'configuration_changed') throw error;
      if (openPlatformUnderReview(error)) return fail('under_review');
      return fail(error instanceof VisibilityParseError ? 'visibility_unreadable' : 'repair_failed');
    }
  });
}
