import { describe, expect, it, vi } from 'vitest';
import { resolveInternalToolIdentity, type InternalToolIdentityDependencies } from '../src/core/internal-task-tool-identity.js';
import type { BotConfig } from '../src/bot-registry.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA, type InternalTaskAuthorityContext } from '../src/services/internal-task-authority.js';
const executor={appId:'worker',sessionId:'worker-session',turnId:'trg_runas_internal_child',workerGeneration:3};
function fixture(){
 const authority:InternalTaskAuthorityContext={schema:INTERNAL_TASK_AUTHORITY_SCHEMA,status:'verified',mode:'original_local',authorityId:'9c3feaaa-54cc-4ae5-b213-cd5095fdd564',taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,executor,origin:{appId:'source',userOpenId:'ou_original',userUnionId:'on_original',sessionId:'source-session',turnId:'om_user',chatId:'oc_user'},liveness:'active',purpose:'execute',expiresAt:Date.now()+60_000};
 const source={larkAppId:'source',larkAppSecret:'source-secret',triggerUserAuth:{enabled:false,tools:[],credentialSource:'local'}} as unknown as BotConfig;
 const deps={lark:vi.fn(async()=>({ok:true,appId:'source',credential:'opaque-token'})),publish:vi.fn(async()=>[{tool:'bytedcli',state:'user'}]),recall:vi.fn(()=>'export ORIGINAL_USER=1'),userToken:vi.fn(async()=> 'opaque-token')} as unknown as InternalToolIdentityDependencies;
 const input={authority,executor,tool:'lark-cli' as const,dataDir:'/unused-test-data',sourceBot:vi.fn(()=>source),isCurrent:vi.fn(()=>true)};
 return{input,deps,source};
}
describe('internal same-host actual credential provider adapter',()=>{
 it('uses original app OAuth domain despite executor app and disabled native policy',async()=>{
  const f=fixture(), result=await resolveInternalToolIdentity(f.input,f.deps);
  expect(result).toMatchObject({kind:'ready',lark:{appId:'source'}});
  const arg=vi.mocked(f.deps.lark).mock.calls[0][0];
  expect(arg).toMatchObject({openId:'ou_original',unionId:'on_original',bot:{larkAppId:'source',triggerUserAuth:{enabled:true,credentialSource:'local'}}});
  await arg.botAppToken('ou_original');expect(f.deps.userToken).toHaveBeenCalledWith('source','source-secret',expect.any(String),'ou_original',undefined,undefined);
  expect(f.source.triggerUserAuth?.enabled).toBe(false);expect(f.deps.publish).not.toHaveBeenCalled();
 });
 it('publishes ByteCloud through existing provider for original person only and selected tool',async()=>{
  const f=fixture();expect(await resolveInternalToolIdentity({...f.input,tool:'codebase'},f.deps)).toMatchObject({kind:'ready'});
  expect(f.deps.publish).toHaveBeenCalledWith(expect.objectContaining({senderOpenId:'ou_original',tools:['bytedcli'],storageModel:'proven',privateChat:false,
   botConfig:expect.objectContaining({larkAppId:'source'})}));
  expect(f.deps.recall).toHaveBeenCalledWith('/unused-test-data','worker-session',executor.turnId,'codebase');
  expect(f.deps.lark).not.toHaveBeenCalled();
 });
 it('remote never resolves source bot or calls original credential provider',async()=>{
  const f=fixture();const {origin,...context}=f.input.authority as Extract<InternalTaskAuthorityContext,{status:'verified'}>;
  const remote={...context,status:'independent_remote',mode:'independent_remote'} as InternalTaskAuthorityContext;
  expect(await resolveInternalToolIdentity({...f.input,authority:remote},f.deps)).toEqual({kind:'independent'});
  expect(f.input.sourceBot).not.toHaveBeenCalled();expect(f.deps.lark).not.toHaveBeenCalled();expect(f.deps.publish).not.toHaveBeenCalled();
 });
 it.each(['missing','blocked','named-other','stale'] as const)('does not fall back to owner/native: %s',mode=>{
  const f=fixture();const input={...f.input,...(mode==='missing'?{authority:undefined}:{}),...(mode==='blocked'?{authority:{schema:INTERNAL_TASK_AUTHORITY_SCHEMA,status:'blocked',reason:'expired'} as InternalTaskAuthorityContext}:{}),...(mode==='named-other'?{requestedAs:'ou_owner'}:{}),...(mode==='stale'?{isCurrent:()=>false}:{})};
  return expect(resolveInternalToolIdentity(input,f.deps)).resolves.toMatchObject({kind:'blocked'});
 });
 it('withholds credentials if cancellation occurs during provider wait',async()=>{
  const f=fixture();vi.mocked(f.deps.lark).mockImplementation(async()=>{f.input.isCurrent.mockReturnValue(false);return{ok:true,appId:'source',credential:'opaque-token'};});
  expect(await resolveInternalToolIdentity(f.input,f.deps)).toEqual({kind:'blocked',reason:'internal_identity_changed'});
 });
 it('provider outage is not misreported as a missing authorization',async()=>{
  const f=fixture();vi.mocked(f.deps.lark).mockResolvedValue({ok:false,reason:'platform',error:'timeout [reason=platform_timeout]'});
  expect(await resolveInternalToolIdentity(f.input,f.deps)).toEqual({kind:'blocked',reason:'internal_lark_provider_unavailable'});
 });
 it('returns a structured authorization block without starting a login or issuing another actor',async()=>{
  const f=fixture();vi.mocked(f.deps.lark).mockResolvedValue({ok:false,reason:'bot_app_missing'});
  expect(await resolveInternalToolIdentity(f.input,f.deps)).toEqual({kind:'blocked',reason:'internal_lark_authorization_required'});
 });
});
