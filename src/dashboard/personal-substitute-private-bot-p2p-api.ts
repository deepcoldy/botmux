import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BotConfig } from '../bot-registry.js';
import { jsonRes } from './http.js';
import { isLegacyDashboardHostAdmin, type DashboardRequestIdentity } from './request-identity.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  checkUserTokenScopes,
  generateAuthUrl,
} from '../utils/user-token.js';
import {
  personalSubstituteNativeP2pOwnerTransport,
  type PersonalSubstituteGlobalConfig,
} from '../core/personal-substitute-config.js';
import { privateBotP2pSubstituteScopes } from '../utils/lark-scope-catalog.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';
import { evaluateNativeOwnerSendGate } from '../core/native-owner-send-policy.js';

const PATH_PREFIX = '/api/settings/personal-substitute/private-bot-p2p';

export interface PersonalSubstitutePrivateBotP2pApiDeps {
  loadBot(appId: string): BotConfig | undefined;
  readPersonal(): PersonalSubstituteGlobalConfig | undefined;
  checkScopes?: typeof checkUserTokenScopes;
  authorize?: typeof generateAuthUrl;
  syncHosted?: typeof syncHostedOAuthTransport;
}

function identityFrom(url: URL): { appId: string; openId: string } | undefined {
  const appId = url.searchParams.get('appId')?.trim() ?? '';
  const openId = url.searchParams.get('openId')?.trim() ?? '';
  return /^cli_[a-z0-9]+$/.test(appId) && isUsableOpenId(openId) ? { appId, openId } : undefined;
}

function identityFromBody(raw: unknown): { appId: string; openId: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const body = raw as Record<string, unknown>;
  const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
  const openId = typeof body.openId === 'string' ? body.openId.trim() : '';
  return /^cli_[a-z0-9]+$/.test(appId) && isUsableOpenId(openId) ? { appId, openId } : undefined;
}

function usableBot(bot: BotConfig | undefined): bot is BotConfig {
  return !!bot && bot.apiOnly !== true;
}

function requiredScopes(deps: PersonalSubstitutePrivateBotP2pApiDeps): readonly string[] {
  return privateBotP2pSubstituteScopes(
    personalSubstituteNativeP2pOwnerTransport(deps.readPersonal()),
  );
}

/** Host-admin-only local OAuth entry. Responses contain only the fixed required
 * scope projection; token contents, app secrets and upstream bodies never leave
 * the daemon. The ordinary /login scope bundle is not modified. */
export async function handlePersonalSubstitutePrivateBotP2pApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  identity: DashboardRequestIdentity | null,
  deps: PersonalSubstitutePrivateBotP2pApiDeps,
  readBody: (req: IncomingMessage) => Promise<unknown>,
): Promise<boolean> {
  if (url.pathname !== `${PATH_PREFIX}-status` && url.pathname !== `${PATH_PREFIX}-authorize`) return false;
  res.setHeader('Cache-Control', 'no-store');
  if (!isLegacyDashboardHostAdmin(identity)) {
    jsonRes(res, 403, { ok: false, error: 'personalSubstitute_admin_required' });
    return true;
  }

  if (req.method === 'GET' && url.pathname === `${PATH_PREFIX}-status`) {
    const target = identityFrom(url);
    if (!target) {
      jsonRes(res, 400, { ok: false, error: 'personalSubstitute_native_p2p_identity_required' });
      return true;
    }
    const bot = deps.loadBot(target.appId);
    if (!usableBot(bot)) {
      jsonRes(res, 404, { ok: false, error: 'personalSubstitute_target_unknown' });
      return true;
    }
    const scopes = requiredScopes(deps);
    if (!evaluateNativeOwnerSendGate(bot, 'personal_substitute_private_bot').allowed) {
      jsonRes(res, 200, {
        ok: true,
        state: 'disabled',
        ready: false,
        reason: 'native_owner_send_disabled',
        requiredScopes: [...scopes],
        grantedScopes: [],
        missingScopes: [],
      });
      return true;
    }
    const result = (deps.checkScopes ?? checkUserTokenScopes)(
      bot.larkAppId, normalizeBrand(bot.brand), target.openId, scopes,
    );
    jsonRes(res, 200, {
      ok: true,
      state: result.state,
      ready: result.state === 'ready',
      requiredScopes: [...scopes],
      grantedScopes: result.grantedScopes,
      missingScopes: result.missingScopes,
    });
    return true;
  }

  if (req.method === 'POST' && url.pathname === `${PATH_PREFIX}-authorize`) {
    let raw: unknown;
    try { raw = await readBody(req); }
    catch {
      jsonRes(res, 400, { ok: false, error: 'bad_json' });
      return true;
    }
    const target = identityFromBody(raw);
    if (!target) {
      jsonRes(res, 400, { ok: false, error: 'personalSubstitute_native_p2p_identity_required' });
      return true;
    }
    const bot = deps.loadBot(target.appId);
    if (!usableBot(bot)) {
      jsonRes(res, 404, { ok: false, error: 'personalSubstitute_target_unknown' });
      return true;
    }
    if (!evaluateNativeOwnerSendGate(bot, 'personal_substitute_private_bot').allowed) {
      jsonRes(res, 403, { ok: false, error: 'native_owner_send_disabled' });
      return true;
    }
    try {
      const scopes = requiredScopes(deps);
      (deps.syncHosted ?? syncHostedOAuthTransport)(bot);
      const authorization = (deps.authorize ?? generateAuthUrl)(
        bot.larkAppId,
        bot.larkAppSecret,
        normalizeBrand(bot.brand),
        [...scopes],
        target.openId,
        bot.openApiBaseUrl,
        bot.clientAssertion,
      );
      jsonRes(res, 200, {
        ok: true,
        authUrl: authorization.authUrl,
        expiresAt: authorization.expiresAt,
        requestedScopes: [...scopes],
      });
    } catch {
      jsonRes(res, 502, { ok: false, error: 'personalSubstitute_native_p2p_authorization_unavailable' });
    }
    return true;
  }

  jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
  return true;
}
