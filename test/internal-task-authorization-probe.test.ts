import { describe, expect, it, vi } from 'vitest';
import { probeInternalTaskAuthorization, type InternalTaskAuthorizationProbeDependencies } from '../src/core/internal-task-authorization-probe.js';
import type { InternalTaskAuthorityContext } from '../src/services/internal-task-authority.js';
import type { BotConfig } from '../src/bot-registry.js';
const executor={appId:'child',sessionId:'session',turnId:'offer',workerGeneration:1};
function fixture(){
 let authority:InternalTaskAuthorityContext={schema:'botmux.internal-task-authority.v1',status:'verified',mode:'original_local',authorityId:'38e81c83-ae73-43fe-b81d-e2f5e6d849eb',executor,taskId:'t',parentTaskId:'p',attempt:1,planRevision:1,
  origin:{appId:'source',userOpenId:'ou_original',sessionId:'original',turnId:'om_user',chatId:'oc_user'},purpose:'execute',liveness:'active',expiresAt:Date.now()+60000};
 const host={dataDir:'/unused',authority:()=>authority,current:vi.fn(()=>true),sourceBot:vi.fn(()=>({larkAppId:'source',larkAppSecret:'secret',triggerUserAuth:{enabled:false,tools:[]}} as unknown as BotConfig))};
 const providers={toolIdentity:vi.fn(async()=>({kind:'ready',env:'never expose this token',lark:{ok:true,appId:'source',credential:'secret-token'}})),scopes:vi.fn(()=>({state:'ready',grantedScopes:['scope'],missingScopes:[]})),meego:vi.fn(async()=> 'authorized'),consent:vi.fn(()=>true)} as unknown as InternalTaskAuthorizationProbeDependencies;
 return{host,providers,revoke:()=>authority={schema:'botmux.internal-task-authority.v1',status:'blocked',reason:'inactive'},remote:()=>authority={...authority,status:'independent_remote',mode:'independent_remote'} as InternalTaskAuthorityContext};
}
describe('read-only internal authorization checkpoint probes',()=>{
 it('returns only readiness and queries the original app/user rather than child credentials',async()=>{
  const f=fixture();expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'lark-cli',scopes:['scope']},f.host,f.providers)).toBe('ready');
  expect(f.providers.scopes).toHaveBeenCalledWith('source','feishu','ou_original',['scope']);
  expect(f.host.sourceBot).toHaveBeenCalledWith('source');
 });
 it('does not use another app token as evidence for original-app incremental scopes',async()=>{
  const f=fixture();vi.mocked(f.providers.toolIdentity).mockResolvedValue({kind:'ready',env:'token',lark:{ok:true,appId:'platform-app',credential:'secret',issuer:'platform'}});
  expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'lark-cli',scopes:['new.scope']},f.host,f.providers)).toBe('pending');
  expect(f.providers.scopes).not.toHaveBeenCalled();
 });
 it('missing scopes remain pending even when an existing basic token exists',async()=>{
  const f=fixture();vi.mocked(f.providers.scopes).mockReturnValue({state:'missing',grantedScopes:[],missingScopes:['new.scope']});
  expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'lark-cli',scopes:['new.scope']},f.host,f.providers)).toBe('pending');
 });
 it('Meego checks exact tenant and original application consent without beginning login',async()=>{
  const f=fixture();expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'meego',tenant:'dcar'},f.host,f.providers)).toBe('ready');
  expect(f.providers.meego).toHaveBeenCalledWith('ou_original','dcar');expect(f.providers.consent).toHaveBeenCalledWith('source','ou_original');
  vi.mocked(f.providers.consent).mockReturnValue(false);expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'meego'},f.host,f.providers)).toBe('pending');
 });
 it('unknown tenant does not borrow a default tenant login',async()=>{
  const f=fixture();expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'meego',tenant:'other'},f.host,f.providers)).toBe('blocked');expect(f.providers.meego).not.toHaveBeenCalled();
 });
 it('remote and revoked contexts never query original credentials',async()=>{
  const f=fixture();f.remote();expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'bytedcli'},f.host,f.providers)).toBe('blocked');
  expect(f.providers.toolIdentity).not.toHaveBeenCalled();f.revoke();expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'bytedcli'},f.host,f.providers)).toBe('blocked');
 });
 it('revocation during a provider await cannot consume the checkpoint',async()=>{
  const f=fixture();vi.mocked(f.providers.toolIdentity).mockImplementation(async()=>{f.revoke();return{kind:'ready',env:'secret'};});
  expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'bytedcli'},f.host,f.providers)).toBe('blocked');
 });
 it('provider outage stays pending, and confirmation does not fall through to authentication',async()=>{
  const f=fixture();vi.mocked(f.providers.toolIdentity).mockRejectedValue(new Error('offline'));
  expect(await probeInternalTaskAuthorization(executor,{kind:'authentication',provider:'bitscli'},f.host,f.providers)).toBe('pending');
  vi.mocked(f.providers.toolIdentity).mockClear();expect(await probeInternalTaskAuthorization(executor,{kind:'confirmation',question:'confirm write'},f.host,f.providers)).toBe('pending');expect(f.providers.toolIdentity).not.toHaveBeenCalled();
 });
});

it('platform actual scope metadata releases programmatic wait without a new card, unknown token does not',async()=>{
 const f=fixture(),request={kind:'authentication' as const,provider:'lark-cli' as const,scopes:['docs:write']};
 vi.mocked(f.providers.toolIdentity).mockResolvedValue({kind:'ready',env:'secret',lark:{ok:true,appId:'platform-app',credential:'secret',issuer:'platform',grantedScopes:['docs:write']}});
 expect(await probeInternalTaskAuthorization(executor,request,f.host,f.providers)).toBe('ready');
 vi.mocked(f.providers.toolIdentity).mockResolvedValue({kind:'ready',env:'secret',lark:{ok:true,appId:'platform-app',credential:'secret',issuer:'platform',grantedScopes:[]}});
 expect(await probeInternalTaskAuthorization(executor,request,{...f.host,scopeReady:()=>true},f.providers)).toBe('pending');
});
