import type { BotConfig } from '../bot-registry.js';
import type { InternalTaskBlockRequest } from '../services/internal-task-blocked-store.js';
import { internalTaskExecutionPrincipal, type InternalTaskExecutor, type InternalTaskAuthorityContext } from '../services/internal-task-authority.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { checkUserTokenScopes } from '../utils/user-token.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { describeMeegoAuth } from '../services/meego-auth.js';
import { sharedLoginConsented } from '../services/shared-login-consent.js';
import type { MeegoTenant } from '../services/bytedcli-home.js';
import { resolveInternalToolIdentity } from './internal-task-tool-identity.js';
export interface InternalTaskAuthorizationProbeHost {
 dataDir:string;authority(executor:InternalTaskExecutor):InternalTaskAuthorityContext|undefined;
 sourceBot(appId:string):BotConfig;current(executor:InternalTaskExecutor):boolean;
 scopeReady?(executor:InternalTaskExecutor,request:InternalTaskBlockRequest):boolean;
}
export interface InternalTaskAuthorizationProbeDependencies {
 toolIdentity:typeof resolveInternalToolIdentity; scopes:typeof checkUserTokenScopes;
 meego:typeof describeMeegoAuth; consent:typeof sharedLoginConsented;
}
const deps:InternalTaskAuthorizationProbeDependencies={toolIdentity:resolveInternalToolIdentity,scopes:checkUserTokenScopes,meego:describeMeegoAuth,consent:sharedLoginConsented};
/** Program-only credential readiness. Never starts authorization, emits a card,
 * runs business writes, returns credentials, or turns a remote bot into the user.
 * Provider reads/refreshes reuse existing authentication stores and policies. */
export async function probeInternalTaskAuthorization(executor:InternalTaskExecutor,request:InternalTaskBlockRequest,
 host:InternalTaskAuthorizationProbeHost,providers:InternalTaskAuthorizationProbeDependencies=deps):Promise<'ready'|'pending'|'blocked'> {
 const authority=host.authority(executor),origin=authority&&internalTaskExecutionPrincipal(authority,executor);
 if(!origin||authority?.status!=='verified'||!host.current(executor))return'blocked';
 const current=()=>{const a=host.authority(executor);return host.current(executor)&&a?.status==='verified'
  &&a.authorityId===authority.authorityId&&!!internalTaskExecutionPrincipal(a,executor);};
 if(request.kind!=='authentication'||!request.provider)return'pending';
 try {
  const source=host.sourceBot(origin.appId);if(source.larkAppId!==origin.appId)return'blocked';
  if(request.provider==='meego'){
   if(request.tenant!==undefined&&request.tenant!=='dcar')return'blocked';
   if(!providers.consent(origin.appId,origin.userOpenId))return'pending';
   const state=await providers.meego(origin.userOpenId,request.tenant as MeegoTenant|undefined);
   return!current()?'blocked':state==='authorized'?'ready':'pending';
  }
  const result=await providers.toolIdentity({authority,executor,tool:request.provider,dataDir:host.dataDir,
   sourceBot:host.sourceBot,isCurrent:current});
  if(!current())return'blocked';
  if(result.kind!=='ready')return result.kind==='blocked'&&['internal_identity_unverified','internal_identity_changed','internal_source_unavailable','internal_source_mismatch'].includes(result.reason)?'blocked':'pending';
  if(request.provider==='lark-cli'&&request.scopes?.length){
   // Current platform grant protocol has no authoritative scope metadata. A
   // token's existence is not proof of requested incremental permissions.
   if(result.lark?.issuer==='platform'){
    const actual=result.lark.grantedScopes;
    const ready=actual!==undefined?request.scopes.every(s=>actual.some(g=>larkScopeSatisfies(s,g))):host.scopeReady?.(executor,request);
    return ready&&current()?'ready':'pending';
   }
   if(result.lark?.appId!==origin.appId)return'pending';
   const checked=providers.scopes(origin.appId,normalizeBrand(source.brand),origin.userOpenId,request.scopes);
   return!current()?'blocked':checked.state==='ready'?'ready':'pending';
  }
  return'ready';
 }catch{return current()?'pending':'blocked';}
}
