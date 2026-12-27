import {beforeEach,afterEach,expect,it,vi} from 'vitest';
import {requestBytedcliActorAuthorization} from '../src/core/bytedcli-actor-authorization.js';
import {deliverAuthLink} from '../src/core/auth-link-delivery.js';
import {__resetProviderAuthForTest,LINK_RESEND_MS} from '../src/core/provider-auth-request.js';
import {askPlatformToAuthorize,__resetPlatformAuthorizationRequestForTest} from '../src/core/platform-authorization-request.js';

beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(1_000_000);__resetProviderAuthForTest();__resetPlatformAuthorizationRequestForTest();});
afterEach(()=>vi.useRealTimers());
const url='https://auth.example/device?code=secret';
function fixture(source:'local'|'platform'|'auto'='local'){
  let policy:any={enabled:true,capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor',credentialSource:source};
  let cfg:any={larkAppId:'cli_auth',triggerUserAuth:policy},binding:string|undefined=source==='local'?undefined:'bound',stale=false;
  const deliveries:{to:string,text:string}[]=[],notes:string[]=[];
  const authority:any={botAppId:'cli_auth',executionIdentity:'actor',personalAuthOpenId:'ou_A',actor:{credentialOpenId:'ou_A',source},
    current:()=>stale?'execution_stale':undefined};
  const controller=new AbortController();
  const local={bytedcliAuthorized:vi.fn(async()=>false as boolean|'unknown'),startBytedcliLogin:vi.fn(async()=>({state:'challenge' as const,challenge:{authUrl:url,completeToken:'secret'}}))};
  const request=vi.fn(async()=>({ok:true as const,status:'sent' as const,deduped:false}));
  const lookup=vi.fn(async()=> 'on_A');
  const send=vi.fn(async(to:string,text:string)=>{deliveries.push({to,text});});
  const deps={botConfig:()=>cfg,bindingKey:()=>binding,platformPage:()=>binding?'https://platform.example/credentials':null,
    local,chatId:'oc_topic',locale:'zh' as const,
    deliver:(text:string,command:string,current:()=>boolean,card?:string)=>deliverAuthLink({privateChat:false,openId:'ou_A',text,privateCommand:command,isCurrent:current,
      sendDirect:send,...(card?{card,sendDirectCard:send}:{}),replyInPlace:async text=>{notes.push(text);}}),
    askPlatform:(args:any)=>askPlatformToAuthorize(args,{request,unionIdFor:lookup})};
  return {authority,controller,deps,local,request,lookup,send,deliveries,notes,
    ask:()=>requestBytedcliActorAuthorization(authority,controller.signal,deps),
    change:(kind:string)=>{if(kind==='turn')stale=true;if(kind==='binding')binding='rebound';if(kind==='policy')cfg={...cfg,triggerUserAuth:{...policy,credentialSource:'platform'}};}};
}
it('delivers a missing local login only to the frozen requester and returns no link',async()=>{
  const f=fixture();expect(await f.ask()).toEqual({status:'delivered'});
  expect(f.deliveries).toHaveLength(1);expect(f.deliveries[0]).toMatchObject({to:'ou_A'});
  expect(f.deliveries[0].text).toContain(url);expect(f.notes.join('')).not.toContain(url);
  const card=JSON.parse(f.deliveries[0].text);expect(card.schema).toBe('2.0');
  expect(card.body.elements.find((element:any)=>element.tag==='button').behaviors).toEqual([{type:'open_url',default_url:url}]);
  expect(f.request).not.toHaveBeenCalled();
});
it('concurrent refusals share the existing challenge delivery window',async()=>{
  const f=fixture();await Promise.all([f.ask(),f.ask(),f.ask()]);expect(f.deliveries).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(LINK_RESEND_MS);expect(await f.ask()).toEqual({status:'delivered'});expect(f.deliveries).toHaveLength(2);
});
it('uses the bound platform for auto without beginning any local login',async()=>{
  const f=fixture('auto');await Promise.all([f.ask(),f.ask()]);
  expect(f.request).toHaveBeenCalledOnce();expect(f.request.mock.calls[0][0]).toMatchObject({unionId:'on_A',appId:'cli_auth',tools:['bytedcli']});
  expect(f.local.bytedcliAuthorized).not.toHaveBeenCalled();expect(f.deliveries).toHaveLength(0);
});
it('forwards the exact hosted speaker turn and reply anchor in mixed actor mode',async()=>{
  const f=fixture('auto'),seen:any[]=[];
  f.deps.askPlatform=async args=>{seen.push(args);return{kind:'sent' as const,deduped:false};};
  Object.assign(f.deps,{authorizationContext:{sessionId:'sess_hosted',turnId:'om_steer_b',
    replyAnchor:{replyToMessageId:'om_steer_b',rootMessageId:'om_root',replyInThread:true}}});
  expect(await f.ask()).toEqual({status:'delivered'});
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({openId:'ou_A',sessionId:'sess_hosted',turnId:'om_steer_b',
    replyAnchor:{replyToMessageId:'om_steer_b',rootMessageId:'om_root',replyInThread:true}});
});
it.each(['turn','policy','binding','abort'])('does not send after %s changes during the provider wait',async kind=>{
  const f=fixture();let release!:(value:boolean)=>void;
  f.local.bytedcliAuthorized.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  const pending=f.ask();if(kind==='abort')f.controller.abort();else f.change(kind);release(false);
  expect(await pending).toEqual({status:'unavailable'});expect(f.local.startBytedcliLogin).not.toHaveBeenCalled();expect(f.deliveries).toHaveLength(0);
});
it('a platform union lookup finishing after turn replacement cannot send to the next turn',async()=>{
  const f=fixture('auto');let release!:(value:string)=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  f.lookup.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;entered();}));
  const pending=f.ask();await started;f.change('turn');release('on_A');
  expect(await pending).toEqual({status:'unavailable'});expect(f.request).not.toHaveBeenCalled();
});
it('an explicitly platform source without a binding cannot fall back to local login',async()=>{
  const f=fixture('platform');f.deps.bindingKey=()=>undefined;f.deps.platformPage=()=>null;
  expect(await f.ask()).toEqual({status:'unavailable'});expect(f.local.bytedcliAuthorized).not.toHaveBeenCalled();
});
it('existing local authorization is ready without starting a challenge or publishing credentials to the Agent',async()=>{
  const f=fixture();f.local.bytedcliAuthorized.mockResolvedValueOnce(true);
  expect(await f.ask()).toEqual({status:'ready'});expect(f.local.startBytedcliLogin).not.toHaveBeenCalled();expect(f.deliveries).toHaveLength(0);
});
it('unknown local provider state cannot start another login automatically',async()=>{
  const f=fixture();f.local.bytedcliAuthorized.mockResolvedValueOnce('unknown');
  expect(await f.ask()).toEqual({status:'unavailable'});expect(f.local.startBytedcliLogin).not.toHaveBeenCalled();expect(f.deliveries).toHaveLength(0);
});
it('a missing platform endpoint uses the private page and never a local login',async()=>{
  const f=fixture('auto');f.deps.askPlatform=async()=>({kind:'legacy'} as any);
  expect(await f.ask()).toEqual({status:'delivered'});expect(f.deliveries[0].text).toContain('https://platform.example/credentials');expect(f.local.startBytedcliLogin).not.toHaveBeenCalled();
  const card=JSON.parse(f.deliveries[0].text);expect(card.schema).toBe('2.0');
  expect(card.body.elements.find((element:any)=>element.tag==='button').behaviors[0].default_url).toBe('https://platform.example/credentials');
});
it('a delivery with an uncertain outcome is not repeated in the same window',async()=>{
  const f=fixture();f.send.mockRejectedValue(new Error('provider accepted, reply lost'));
  expect(await f.ask()).toEqual({status:'undeliverable'});expect(await f.ask()).toEqual({status:'undeliverable'});
  expect(f.send).toHaveBeenCalledOnce();expect(f.notes.join('')).not.toContain(url);
});
it.each(['no-personal','other-person','machine','no-fence'])('refuses automatic login for %s authority',async kind=>{
  const f=fixture();if(kind==='no-personal')delete f.authority.personalAuthOpenId;
  if(kind==='other-person')f.authority.personalAuthOpenId='ou_B';if(kind==='machine')f.authority.executionIdentity='machine';if(kind==='no-fence')delete f.authority.current;
  expect(await f.ask()).toEqual({status:'unavailable'});expect(f.local.bytedcliAuthorized).not.toHaveBeenCalled();expect(f.deliveries).toHaveLength(0);
});
