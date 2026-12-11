import {afterEach,describe,it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {InternalTaskBlockedStore} from '../src/services/internal-task-blocked-store.js';
import {recordInternalTaskScopeReceipt,internalTaskScopesReady} from '../src/core/internal-task-scope-receipt.js';
import type {InternalTaskAuthorityContext} from '../src/services/internal-task-authority.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'scope-receipt-'));dirs.push(dir);const store=new InternalTaskBlockedStore(dir,'child');
 const executor={appId:'child',sessionId:'session',turnId:'offer',workerGeneration:1};
 const request={kind:'authentication' as const,provider:'lark-cli' as const,scopes:['docs:write']};
 const authority:InternalTaskAuthorityContext={schema:'botmux.internal-task-authority.v1',status:'verified',mode:'original_local',authorityId:'38e81c83-ae73-43fe-b81d-e2f5e6d849eb',executor,taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,
  origin:{appId:'source',userOpenId:'ou_original',userUnionId:'on_original',sessionId:'original',turnId:'om_user',chatId:'oc_user'},purpose:'execute',liveness:'active',expiresAt:Date.now()+60000};
 const host={store,authority:()=>authority,current:()=>true,binding:()=> 'platform-binding',epoch:()=>0,now:()=>1000};
 const receipt={appId:'source',openId:'ou_original',unionId:'on_original',tools:['lark-cli' as const],scopes:['docs:write'],bindingKey:'platform-binding',epoch:0,unionEpoch:0,issuedAt:100,expiresAt:10000};
 store.create({executor,request,parentTaskId:'parent',taskId:'task',planRevision:1,attempt:1});
 return{host,receipt,executor,request,dir};
}
describe('existing platform exact-scope readiness bridge',()=>{
 it('persists exact origin/tool/scope receipt across host restart, without credentials',()=>{
  const f=fixture();expect(internalTaskScopesReady(f.host,f.executor,f.request)).toBe(false);
  recordInternalTaskScopeReceipt(f.host,f.receipt);
  const host={...f.host,store:new InternalTaskBlockedStore(f.dir,'child')};
  expect(internalTaskScopesReady(host,f.executor,f.request)).toBe(true);
  expect(JSON.stringify(host.store.list())).not.toMatch(/access_token|credential|cookie/i);
 });
 it.each(['app','user','union','scope','binding','epoch','unionEpoch','expired','staleExecutor'] as const)('does not accept mismatching evidence: %s',kind=>{
  const f=fixture();
  if(kind==='app')f.receipt.appId='other';if(kind==='user')f.receipt.openId='ou_other';if(kind==='union')f.receipt.unionId='on_other';
  if(kind==='scope')f.receipt.scopes=['docs:read'];if(kind==='binding')f.receipt.bindingKey='other';if(kind==='epoch')f.receipt.epoch=1;
  if(kind==='unionEpoch')f.receipt.unionEpoch=1;if(kind==='expired')f.receipt.expiresAt=999;if(kind==='staleExecutor')f.host.current=()=>false;
  recordInternalTaskScopeReceipt(f.host,f.receipt);expect(internalTaskScopesReady(f.host,f.executor,f.request)).toBe(false);
 });
 it('rechecks revocation and platform rebinding after evidence was recorded',()=>{
  const f=fixture();recordInternalTaskScopeReceipt(f.host,f.receipt);f.host.epoch=()=>1;
  expect(internalTaskScopesReady(f.host,f.executor,f.request)).toBe(false);f.host.epoch=()=>0;f.host.binding=()=> 'new';
  expect(internalTaskScopesReady(f.host,f.executor,f.request)).toBe(false);
 });
});
