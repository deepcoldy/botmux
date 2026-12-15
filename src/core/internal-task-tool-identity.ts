import { hasReason } from './refusal-reasons.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import type { BotConfig } from '../bot-registry.js';
import type { IdentityRouteTool, TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import { internalTaskExecutionPrincipal, type InternalTaskAuthorityContext, type InternalTaskExecutor } from '../services/internal-task-authority.js';
import { resolveBoundLarkUserCredential, type BoundLarkUserCredential } from './lark-tool-platform-credential.js';
import { publishTurnCliIdentity } from './turn-cli-identity.js';
import { recallProvenIdentityContent, renderIdentityEnv } from './cli-identity.js';
import { resolveUserToken } from '../utils/user-token.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';

export interface InternalToolIdentityDependencies {
  lark: typeof resolveBoundLarkUserCredential;
  publish: typeof publishTurnCliIdentity;
  recall: typeof recallProvenIdentityContent;
  userToken: typeof resolveUserToken;
}
const dependencies: InternalToolIdentityDependencies = { lark: resolveBoundLarkUserCredential,
  publish: publishTurnCliIdentity, recall: recallProvenIdentityContent, userToken: resolveUserToken };
export function internalToolCredentialPolicy(source: BotConfig, tool: IdentityRouteTool): TriggerUserAuthConfig {
  // This is an execution-local projection, never a persisted configuration edit.
  // Internal original-user execution cannot fall back merely because the child
  // or original conversational bot uses a native default for ordinary tasks.
  return { ...source.triggerUserAuth, enabled: true, tools: [tool === 'lark-cli' ? 'lark-cli' : 'bytedcli'],
    capabilities: tool === 'lark-cli' ? ['lark-user'] : ['bytecloud', 'meego'] };
}
export type InternalToolIdentityResult = { kind:'independent' } | { kind:'blocked'; reason:string }
  | { kind:'ready'; env:string; lark?: Extract<BoundLarkUserCredential,{ok:true}> };
/** Only call after a kernel-peer verified current execution. Source app OAuth
 * credentials stay in the existing provider; no remote delegation accepts them. */
export async function resolveInternalToolIdentity(input: {
  authority: InternalTaskAuthorityContext | undefined; executor: InternalTaskExecutor; tool: IdentityRouteTool;
  dataDir:string; sourceBot:(appId:string)=>BotConfig; isCurrent:()=>boolean; requestedAs?:string;
}, deps: InternalToolIdentityDependencies = dependencies): Promise<InternalToolIdentityResult> {
  const authority=input.authority;
  if (authority?.status==='independent_remote') return {kind:'independent'};
  const origin=authority && internalTaskExecutionPrincipal(authority,input.executor);
  if (!origin || !input.isCurrent() || input.requestedAs!==undefined && input.requestedAs!==origin.userOpenId) return {kind:'blocked',reason:'internal_identity_unverified'};
  let source:BotConfig;
  try { source=input.sourceBot(origin.appId); } catch { return {kind:'blocked',reason:'internal_source_unavailable'}; }
  if(source.larkAppId!==origin.appId) return {kind:'blocked',reason:'internal_source_mismatch'};
  const policy=()=>internalToolCredentialPolicy(input.sourceBot(origin.appId),input.tool);
  const bot={...source,triggerUserAuth:policy()};
  const epochs = [origin.userOpenId, origin.userUnionId].filter((id): id is string => !!id).map(id => [id, readCliAuthEpoch(id)] as const);
  const current = () => {
    try { const latest = input.sourceBot(origin.appId); return input.isCurrent()
      && latest.larkAppId === source.larkAppId && latest.larkAppSecret === source.larkAppSecret
      && JSON.stringify(latest.clientAssertion ?? null) === JSON.stringify(source.clientAssertion ?? null)
      && JSON.stringify(policy()) === JSON.stringify(bot.triggerUserAuth)
      && epochs.every(([id, epoch]) => readCliAuthEpoch(id) === epoch); } catch { return false; }
  };
  if(input.tool==='lark-cli') {
    const credential=await deps.lark({bot,openId:origin.userOpenId,sessionId:input.executor.sessionId,turnId:input.executor.turnId,
      delegated:true,...(origin.userUnionId?{unionId:origin.userUnionId}:{}),
      botAppToken:openId=>deps.userToken(source.larkAppId,source.larkAppSecret,normalizeBrand(source.brand),openId,undefined,source.openApiBaseUrl)});
    if(!current()) return {kind:'blocked',reason:'internal_identity_changed'};
    if(!credential.ok) return {kind:'blocked',reason:credential.reason==='bot_app_missing'
      || hasReason(credential.error, ['platform_not_authorized','platform_consent_missing'])
        ? 'internal_lark_authorization_required' : 'internal_lark_provider_unavailable'};
    return {kind:'ready',lark:credential,env:renderIdentityEnv({tool:'lark-cli',appId:credential.appId,userAccessToken:credential.credential,
      openId:origin.userOpenId,turnId:input.executor.turnId})};
  }
  const outcomes=await deps.publish({botConfig:bot,currentPolicy:policy,tools:['bytedcli'],sessionDataDir:input.dataDir,
    sessionId:input.executor.sessionId,senderOpenId:origin.userOpenId,turnId:input.executor.turnId,
    storageModel:'proven',privateChat:false,validateBeforeWrite:current});
  if(!current()) return {kind:'blocked',reason:'internal_identity_changed'};
  const env=deps.recall(input.dataDir,input.executor.sessionId,input.executor.turnId,input.tool);
  if(outcomes[0]?.state!=='user') {
    const missing = hasReason(env, ['not_authorized','unattended','platform_not_authorized','platform_consent_missing']);
    return {kind:'blocked',reason:outcomes[0]?.state==='needs-authorization' && missing
      ? 'internal_bytecloud_authorization_required' : 'internal_bytecloud_provider_unavailable'};
  }
  // Companion credentials can be denied even when ByteCloud itself is ready.
  // Never let an auth checkpoint treat the denial shell body as a usable grant.
  if (env && /^BOTMUX_IDENTITY_MODE='denied'$/m.test(env)) return {kind:'blocked',reason:'internal_bytecloud_authorization_required'};
  return env?{kind:'ready',env}:{kind:'blocked',reason:'internal_identity_material_unavailable'};
}
