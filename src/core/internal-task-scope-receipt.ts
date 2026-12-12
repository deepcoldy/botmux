import { canonicalJson } from '../utils/canonical-input-hash.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import type { InternalTaskBlockedStore,InternalTaskBlockRequest } from '../services/internal-task-blocked-store.js';
import { internalTaskExecutionPrincipal,type InternalTaskExecutor,type InternalTaskAuthorityContext } from '../services/internal-task-authority.js';
import type { PlatformAuthorizationReadyReceipt } from './platform-authorization-request.js';
import { activePlatformCredentialBindingKey } from './platform-credential-source.js';
export interface ScopeReceiptHost {
 store:InternalTaskBlockedStore;authority(e:InternalTaskExecutor):InternalTaskAuthorityContext|undefined;
 current(e:InternalTaskExecutor):boolean;
 binding?():string|undefined;epoch?(id:string):number;now?():number;
}
function matches(host:ScopeReceiptHost,e:InternalTaskExecutor,r:InternalTaskBlockRequest,receipt:PlatformAuthorizationReadyReceipt):boolean {
 const a=host.authority(e),o=a&&internalTaskExecutionPrincipal(a,e),epoch=host.epoch??readCliAuthEpoch;
 return !!o&&host.current(e)&&r.kind==='authentication'&&r.provider==='lark-cli'&&!!r.scopes?.length
  &&receipt.appId===o.appId&&receipt.openId===o.userOpenId&&(!o.userUnionId||receipt.unionId===o.userUnionId)
  &&receipt.tools.includes('lark-cli')&&r.scopes.every(s=>receipt.scopes.includes(s))
  &&receipt.bindingKey===(host.binding??activePlatformCredentialBindingKey)()
  &&receipt.epoch===epoch(o.userOpenId)&&receipt.unionEpoch===epoch(receipt.unionId)
  &&receipt.expiresAt>(host.now??Date.now)();
}
/** Only ready responses from the existing platform request endpoint are stored.
 * No message, token-presence check or model assertion can create evidence. */
export function recordInternalTaskScopeReceipt(host:ScopeReceiptHost,receipt:PlatformAuthorizationReadyReceipt):void {
 for(const r of host.store.list())if(['waiting','ready'].includes(r.phase)&&matches(host,r.executor,r.request,receipt))host.store.recordScopeReceipt(r.id,receipt);
}
export function internalTaskScopesReady(host:ScopeReceiptHost,executor:InternalTaskExecutor,request:InternalTaskBlockRequest):boolean {
 return host.store.list().some(r=>canonicalJson(r.executor)===canonicalJson(executor)
  &&['waiting','ready','consumed'].includes(r.phase)&&r.scopeReceipt&&matches(host,executor,request,r.scopeReceipt));
}
