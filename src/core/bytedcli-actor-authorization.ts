import type {BotConfig} from '../bot-registry.js';
import type {Locale} from '../i18n/index.js';
import type {BytedcliFrozenAuthority} from './bytedcli-executor.js';
import type {AuthLinkDelivery} from './auth-link-delivery.js';
import {requestProviderAuth,deliverProviderLink,platformAuthLink,type ProviderAuthDeps,type ProviderAuthStatus} from './provider-auth-request.js';
import {askPlatformToAuthorize,type PlatformAuthorizationRequestArgs,type PlatformAuthorizationRequestResult} from './platform-authorization-request.js';
import {credentialSourceOf} from '../services/trigger-user-auth.js';
import {bytecloudBrokerEnabled} from './identity-policy.js';

export interface BytedcliActorAuthorizationDeps {
  botConfig: () => Pick<BotConfig,'larkAppId'|'larkTransport'|'triggerUserAuth'>;
  bindingKey: () => string | undefined;
  platformPage: () => string | null;
  local: Pick<ProviderAuthDeps,'bytedcliAuthorized'|'startBytedcliLogin'>;
  deliver: (text:string,command:string,isCurrent:()=>boolean,card?:string) => Promise<AuthLinkDelivery>;
  askPlatform?: (args:PlatformAuthorizationRequestArgs) => Promise<PlatformAuthorizationRequestResult>;
  /** Exact hosted speaker turn and frozen inbound position, when this is an
   * attended hosted-bot request rather than a direct-bot authorization. */
  authorizationContext?: Pick<PlatformAuthorizationRequestArgs,'sessionId'|'turnId'|'replyAnchor'|'inPlaceDelivery'>;
  platformOutcome?: (asked:Exclude<PlatformAuthorizationRequestResult,{kind:'legacy'}>,isCurrent:()=>boolean) => Promise<{status:ProviderAuthStatus}>;
  locale?: Locale;
  chatId?: string;
}

/** Host-side notification only. A finished login is acquired by the next
 * business request; it is never exported to the Agent or used to replay a write. */
export async function requestBytedcliActorAuthorization(
  authority: BytedcliFrozenAuthority, signal: AbortSignal | undefined, deps: BytedcliActorAuthorizationDeps,
): Promise<{status:ProviderAuthStatus}> {
  const unavailable = () => ({status:'unavailable' as const});
  const openId = authority.personalAuthOpenId;
  if (!openId || openId !== authority.actor?.credentialOpenId
    || authority.executionIdentity !== 'actor' || !authority.current) return unavailable();
  const cfg = deps.botConfig(), policy = cfg.triggerUserAuth;
  if (cfg.larkAppId !== authority.botAppId || !bytecloudBrokerEnabled(policy)) return unavailable();
  const source = credentialSourceOf(policy,'bytecloud');
  if (source !== authority.actor.source) return unavailable();
  const policyKey = JSON.stringify(policy), binding = deps.bindingKey(), page = deps.platformPage();
  const isCurrent = () => {
    try {
      const live = deps.botConfig();
      return !signal?.aborted && authority.current!() === undefined
        && live.larkAppId === cfg.larkAppId && live.triggerUserAuth === policy
        && JSON.stringify(live.triggerUserAuth) === policyKey
        && deps.bindingKey() === binding && deps.platformPage() === page;
    } catch { return false; }
  };
  if (!isCurrent()) return unavailable();
  const input = {provider:'bytedcli' as const,openId,locale:deps.locale,chatId:deps.chatId};
  const deliver = (text:string,command:string,card?:string) => deps.deliver(text,command,isCurrent,card);
  if (source !== 'local' && page) {
    const asked = await (deps.askPlatform ?? askPlatformToAuthorize)({botConfig:cfg,openId,...deps.authorizationContext,isCurrent,stillAllowed:isCurrent});
    if (!isCurrent()) return unavailable();
    if (asked.kind === 'legacy') {
      const result = await deliverProviderLink(input,platformAuthLink(page,deps.locale),{deliver});
      return {status:result.status};
    }
    if (deps.platformOutcome) return {status:(await deps.platformOutcome(asked,isCurrent)).status};
    switch (asked.kind) {
      case 'sent': return {status:asked.deduped?'pending':'delivered'};
      case 'ready': return {status:'ready'};
      case 'undeliverable': return {status:'undeliverable'};
      default: return unavailable();
    }
  }
  if (source === 'platform') return unavailable();
  const authorized = await deps.local.bytedcliAuthorized(openId);
  // An unknown provider state is not proof the person needs a new login.
  if (!isCurrent() || authorized === 'unknown') return unavailable();
  const result = await requestProviderAuth(input,{
    ...deps.local,bytedcliAuthorized:async()=>authorized,
    requestMeegoLogin:async()=>({state:'unavailable',detail:'unsupported'}),
    adoptBytedcliForTurn:async()=>isCurrent()?'already':'superseded',
    deliver,isCurrent,
  });
  return {status:result.status};
}
