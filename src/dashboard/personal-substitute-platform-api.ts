import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BotConfig } from '../bot-registry.js';
import { isPersonalSubstituteDmScope, type PersonalSubstituteGlobalConfig } from '../core/personal-substitute-config.js';
import { PlatformReadInboundSource } from '../core/personal-substitute-inbound-source.js';
import type { PlatformBinding } from '../platform/binding.js';
import {
  ownerSendReady,
  probeLarkCapabilities,
  type LarkCapabilitiesProbe,
} from '../platform/lark-capabilities-client.js';
import { evaluateNativeOwnerSendGate } from '../core/native-owner-send-policy.js';
import { jsonRes } from './http.js';
import { isLegacyDashboardHostAdmin, type DashboardRequestIdentity } from './request-identity.js';

export interface PersonalSubstitutePlatformApiDeps {
  readPersonal(): PersonalSubstituteGlobalConfig | undefined;
  loadBot(appId: string): Pick<BotConfig, 'larkAppId' | 'apiOnly' | 'larkTransport' | 'ownerGroupFollow' | 'substituteMode' | 'nativeOwnerSendEnabled'> | undefined;
  readBinding(platformUrl?: string): Pick<PlatformBinding, 'platformUrl' | 'machineToken' | 'machineId'> | null;
  probe: typeof probeLarkCapabilities;
}

export interface PersonalSubstitutePlatformStatus {
  targetBotAppId: string;
  ownerGroupFollow: { enabled: boolean };
  /** True only when every configured human owner has a valid tenant-stable id. */
  ownerIdentityComplete: boolean;
  platform: LarkCapabilitiesProbe;
  platformInbound: Record<'group' | 'p2p', ReturnType<PlatformReadInboundSource['probe']>>;
}

export type PersonalSubstitutePlatformQuery =
  | { ok: true; value: PersonalSubstitutePlatformStatus }
  | { ok: false; error: 'personalSubstitute_target_required' | 'personalSubstitute_target_unknown' | 'personalSubstitute_platform_unavailable' | 'native_owner_send_disabled' };

/** Enabling the platform transport is a live capability assertion. Plugin and
 * disabled drafts never need platform network access. */
export async function validatePersonalSubstitutePlatformConfig(
  config: PersonalSubstituteGlobalConfig,
  deps: PersonalSubstitutePlatformApiDeps,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (config.dmScope !== undefined && !isPersonalSubstituteDmScope(config.dmScope)) {
    return { ok: false, error: 'invalid_personalSubstitute_dmScope' };
  }
  if (config.enabled !== true || config.transport !== 'platform') return { ok: true };
  if (config.targetBotAppId) {
    const targetBot = deps.loadBot(config.targetBotAppId);
    if (targetBot && !evaluateNativeOwnerSendGate(targetBot, 'personal_substitute_platform').allowed) {
      return { ok: false, error: 'native_owner_send_disabled' };
    }
  }
  const result = await queryPersonalSubstitutePlatformStatus(config, {}, deps);
  if (!result.ok) return result;
  const probe = result.value.platform;
  if (probe.reason === 'unbound' || probe.reason === 'missing_machine_token') {
    return { ok: false, error: 'personalSubstitute_platform_unbound' };
  }
  if (probe.reason === 'not_deployed') return { ok: false, error: 'personalSubstitute_platform_not_deployed' };
  if (probe.reason || !probe.bound || !probe.endpointDeployed || probe.larkUserScopesStatus !== 'known') {
    return { ok: false, error: 'personalSubstitute_platform_unavailable' };
  }
  if (!probe.sendAsUserSupported) return { ok: false, error: 'personalSubstitute_send_as_user_unsupported' };
  if (!result.value.ownerIdentityComplete) return { ok: false, error: 'personalSubstitute_owner_identity_required' };
  if (!probe.userAuthorizedSendAsUser) return { ok: false, error: 'personalSubstitute_owner_authorization_required' };
  return { ok: true };
}

/** Shared by the read-only route and the pre-write validator. The platform URL
 * and credential always come from the server-side Bot binding. */
export async function queryPersonalSubstitutePlatformStatus(
  config: PersonalSubstituteGlobalConfig | undefined,
  options: { appId?: string; unionIds?: readonly string[] },
  deps: PersonalSubstitutePlatformApiDeps,
): Promise<PersonalSubstitutePlatformQuery> {
  const appId = options.appId ?? config?.targetBotAppId ?? '';
  if (!/^cli_[a-z0-9]+$/.test(appId)) return { ok: false, error: 'personalSubstitute_target_required' };
  const bot = deps.loadBot(appId);
  if (!bot || bot.apiOnly === true) return { ok: false, error: 'personalSubstitute_target_unknown' };
  if (!evaluateNativeOwnerSendGate(bot, 'personal_substitute_platform').allowed) {
    return { ok: false, error: 'native_owner_send_disabled' };
  }
  const rawOwnerIds = options.unionIds ?? (config?.targets ?? bot.substituteMode?.targets ?? [])
    .map(target => target.appId ? '' : target.unionId?.trim() ?? '');
  const ownerIdentityComplete = rawOwnerIds.length > 0
    && rawOwnerIds.every(unionId => /^on_[A-Za-z0-9_-]{1,125}$/.test(unionId));
  const unionIds = ownerIdentityComplete ? [...new Set(rawOwnerIds)] : [];
  const platformUrl = bot.larkTransport?.mode === 'hosted' ? bot.larkTransport.platformUrl : undefined;
  // Missing owner identity still permits an application-level read-only probe,
  // but its userAuthorized bit is never accepted as evidence for any person.
  let probes: LarkCapabilitiesProbe[];
  try {
    const binding = deps.readBinding(platformUrl);
    probes = await Promise.all((unionIds.length ? unionIds : [''])
      .map(unionId => deps.probe(unionId ? { unionId } : {}, { binding })));
  } catch {
    return { ok: false, error: 'personalSubstitute_platform_unavailable' };
  }
  const first = probes[0]!;
  const platform: LarkCapabilitiesProbe = {
    bound: probes.every(probe => probe.bound),
    endpointDeployed: probes.every(probe => probe.endpointDeployed),
    sendAsUserSupported: probes.every(probe => probe.sendAsUserSupported),
    larkUserScopesStatus: probes.every(probe => probe.larkUserScopesStatus === 'known') ? 'known' : 'unknown',
    ...(probes.find(probe => probe.larkUserScopesError)?.larkUserScopesError
      ? { larkUserScopesError: probes.find(probe => probe.larkUserScopesError)!.larkUserScopesError } : {}),
    userAuthorizedSendAsUser: ownerIdentityComplete && probes.every(ownerSendReady),
    readGroupAsUserSupported: probes.every(probe => probe.readGroupAsUserSupported),
    readP2pAsUserSupported: probes.every(probe => probe.readP2pAsUserSupported),
    ...(probes.find(probe => probe.platformCredentialsUrl)?.platformCredentialsUrl
      ? { platformCredentialsUrl: probes.find(probe => probe.platformCredentialsUrl)!.platformCredentialsUrl } : {}),
    ...(probes.find(probe => probe.reason)?.reason
      ? { reason: probes.find(probe => probe.reason)!.reason } : {}),
    ...(first.status !== undefined ? { status: first.status } : {}),
  };
  const reader = new PlatformReadInboundSource(platform);
  return {
    ok: true,
    value: {
      targetBotAppId: appId,
      platformInbound: { group: reader.probe('group'), p2p: reader.probe('p2p') },
      ownerGroupFollow: { enabled: bot.ownerGroupFollow?.enabled === true },
      ownerIdentityComplete,
      platform,
    },
  };
}

/** Authenticated, uncached, read-only capability probe. No upstream response
 * body or machine credential is ever copied into the wire response. */
export async function handlePersonalSubstitutePlatformStatusApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  identity: DashboardRequestIdentity | null,
  deps: PersonalSubstitutePlatformApiDeps,
): Promise<boolean> {
  if (url.pathname !== '/api/settings/personal-substitute/platform-status') return false;
  res.setHeader('Cache-Control', 'no-store');
  if (!isLegacyDashboardHostAdmin(identity)) {
    jsonRes(res, 403, { ok: false, error: 'personalSubstitute_admin_required' });
    return true;
  }
  if (req.method !== 'GET') {
    jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  const config = deps.readPersonal();
  const result = await queryPersonalSubstitutePlatformStatus(config, {
    ...(url.searchParams.has('appId') ? { appId: url.searchParams.get('appId') ?? '' } : {}),
    ...(url.searchParams.has('unionId') ? { unionIds: url.searchParams.getAll('unionId') } : {}),
  }, deps);
  if (!result.ok) {
    jsonRes(res, result.error === 'native_owner_send_disabled' ? 403 : 400, result);
    return true;
  }
  jsonRes(res, 200, { ok: true, ...result.value });
  return true;
}
